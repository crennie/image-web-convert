import express from 'express';
import { createServer, type Server } from 'node:http';
import { errorTranslator } from '@image-web-convert/observability';
import { createApp } from '../app';
import { loadEnv } from '../env';
import type { ConversionRuntime } from '../services/conversion-runtime.service';

const auth = vi.hoisted(() => vi.fn());
const readOperation = vi.hoisted(() => vi.fn());
const completedOutput = vi.hoisted(() => vi.fn());
const resolved = vi.hoisted(() => vi.fn());
const acquireArchiveSlot = vi.hoisted(() => vi.fn());
const leaseRelease = vi.hoisted(() => vi.fn());
const acquireLease = vi.hoisted(() => vi.fn(() => leaseRelease));
const onStorageFault = vi.hoisted(() => vi.fn());

vi.mock('../services/auth.service', () => ({
    validateRequestWithToken: auth,
}));
vi.mock('../services/files.service', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../services/files.service')>()),
    resolveFilesByIds: resolved,
    ARCHIVE_TIMEOUT_MS: 500,
    acquireArchiveSlot,
}));

let server: Server;
let base: string;
let parsedRequests: ReturnType<typeof vi.fn<express.RequestHandler>>;

async function listen(app: express.Express) {
    if (app.locals.parseConversionJson) {
        parsedRequests = vi.fn<express.RequestHandler>(
            app.locals.parseConversionJson,
        );
        app.locals.parseConversionJson = parsedRequests;
    }
    server = createServer(app);
    await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
        throw new Error('Missing port');
    base = `http://127.0.0.1:${address.port}`;
}

beforeEach(async () => {
    vi.stubEnv('ENABLE_OTEL', 'false');
    vi.stubEnv('BODY_LIMIT_JSON', '32b');
    vi.stubEnv('RATE_LIMIT_MAX', '1000');
    auth.mockResolvedValue({ valid: true, info: { sealedAt: '2025-01-01' } });
    readOperation.mockResolvedValue({ operation: { id: 'operation' } });
    completedOutput.mockResolvedValue({ meta: { id: 'file' } });
    resolved.mockResolvedValue({ found: [], missing: ['file'] });
    acquireArchiveSlot.mockImplementation(() => () => undefined);
    const runtime = {
        acquireSessionUse: acquireLease,
        read: readOperation,
        completedOutput,
    } as unknown as ConversionRuntime;
    await listen(await createApp({ conversions: runtime, onStorageFault }));
});

afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
    vi.clearAllMocks();
});

function post(
    contentType: string,
    body: string,
    path = '/api/sessions/sid/conversions',
) {
    return fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body,
    });
}

it('normalizes malformed and oversized JSON without reflecting input', async () => {
    const malformed = await post('application/json', '{"token":"secret"');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({
        error: { code: 'INVALID_BODY', message: 'Invalid request body' },
    });
    const oversized = await post(
        'application/json',
        JSON.stringify({ key: 'secret-secret-secret-secret' }),
    );
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({
        error: { code: 'PAYLOAD_TOO_LARGE' },
    });
    expect(auth).toHaveBeenCalledTimes(2);
    expect(parsedRequests).toHaveBeenCalledTimes(2);
});

it('keeps private cache policy on errors and only permits the configured preflight origin', async () => {
    const malformed = await post('application/json', '{');
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get('cache-control')).toBe('private, no-store');

    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.stubEnv('CORS_ORIGIN', 'https://convert.example');
    const runtime = {
        acquireSessionUse: acquireLease,
        read: readOperation,
        completedOutput,
    } as unknown as ConversionRuntime;
    await listen(await createApp({ conversions: runtime, onStorageFault }));
    for (const origin of ['https://convert.example', 'https://other.example']) {
        const response = await fetch(base + '/api/sessions', {
            method: 'OPTIONS',
            headers: {
                Origin: origin,
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'authorization,content-type',
            },
        });
        expect(response.status).toBe(204);
        expect(response.headers.get('access-control-allow-origin')).toBe(
            'https://convert.example',
        );
        if (origin !== 'https://convert.example')
            expect(
                response.headers.get('access-control-allow-origin'),
            ).not.toBe(origin);
        expect(response.headers.get('cache-control')).toBeNull();
    }
});

it('rejects unsupported command media types before authentication or body parsing', async () => {
    const path = '/api/sessions/sid/files/download';
    for (const body of ['ids[0]=file', 'ids=file&ids=other']) {
        const response = await post(
            'application/x-www-form-urlencoded',
            body,
            path,
        );
        expect(response.status).toBe(415);
        expect(response.headers.get('content-type')).toContain(
            'application/json',
        );
    }
    const absent = await fetch(base + path, { method: 'POST' });
    expect(absent.status).toBe(415);
    const wrongType = await post('text/plain', 'ids=file', path);
    expect(wrongType.status).toBe(415);
    const manifestType = await post(
        'text/plain',
        '{}',
        '/api/sessions/sid/conversions',
    );
    expect(manifestType.status).toBe(415);
    expect(auth).not.toHaveBeenCalled();
    expect(parsedRequests).not.toHaveBeenCalled();
});

it('authenticates both JSON commands before consuming their bodies', async () => {
    auth.mockResolvedValue({
        valid: false,
        status: 401,
        apiError: { type: 'invalid_token' },
    });
    for (const path of [
        '/api/sessions/sid/conversions',
        '/api/sessions/sid/files/download',
    ]) {
        expect((await post('application/json', '{}', path)).status).toBe(401);
    }
    expect(auth).toHaveBeenCalledTimes(2);
    expect(parsedRequests).not.toHaveBeenCalled();
});

it('keeps probes, status, and multipart uploads outside the JSON parser', async () => {
    auth.mockResolvedValue({
        valid: false,
        status: 401,
        apiError: { type: 'invalid_token' },
    });
    expect((await fetch(base + '/healthz')).status).toBe(200);
    expect((await fetch(base + '/readyz')).status).toBe(503);
    const operation = base + '/api/sessions/sid/conversions/op';
    expect((await fetch(operation)).status).toBe(401);
    const form = new FormData();
    form.append('file', new Blob(['file']), 'file.png');
    expect(
        (await fetch(operation + '/files/file', { method: 'PUT', body: form }))
            .status,
    ).toBe(401);
    expect(parsedRequests).not.toHaveBeenCalled();
});

it('keeps merged route parameters distinct from repeated queries and rejects encoded separators', async () => {
    const metadata = await fetch(
        base + '/api/sessions/sid/files/file/meta?file=other&file=third',
    );
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toEqual({ id: 'file' });
    expect(completedOutput).toHaveBeenCalledWith(
        'sid',
        { operation: { id: 'operation' } },
        'file',
        expect.any(AbortSignal),
    );

    auth.mockClear();
    completedOutput.mockClear();
    const encoded = await fetch(
        base + '/api/sessions/sid/files/file%2Fother/meta',
    );
    expect(encoded.status).toBe(400);
    expect(await encoded.json()).toMatchObject({ type: 'invalid_request' });
    expect(auth).not.toHaveBeenCalled();
    expect(completedOutput).not.toHaveBeenCalled();
});

it('does not expose rejected conversion metadata reads', async () => {
    const logged = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
    completedOutput.mockRejectedValueOnce(new Error('private storage path'));
    const response = await fetch(base + '/api/sessions/sid/files/file/meta');
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain('Conversion storage is unavailable');
    expect(body).not.toContain('private storage path');
    expect(logged).toHaveBeenCalledWith('Conversion request failed', {
        kind: 'exception',
    });
    logged.mockRestore();
});

it('returns 503 and reports an unexpected filesystem read fault', async () => {
    const failure = Object.assign(new Error('private disk detail'), {
        code: 'ESTALE',
    });
    resolved.mockRejectedValueOnce(failure);
    const response = await fetch(base + '/api/sessions/sid/files/file');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ type: 'storage_error' });
    expect(onStorageFault).toHaveBeenCalledExactlyOnceWith(failure);
});

it('reports a filesystem read fault after download headers have started', async () => {
    const failure = Object.assign(new Error('private disk detail'), {
        code: 'EBUSY',
    });
    resolved.mockResolvedValueOnce({
        found: [
            {
                absPath: '/test/output.webp',
                contentType: 'image/webp',
                contentDisposition: 'attachment; filename="file.webp"',
            },
        ],
        missing: [],
    });
    const sendFile = vi
        .spyOn(express.response, 'sendFile')
        .mockImplementation(function (this: express.Response, ...args) {
            this.write('partial');
            const callback = args.at(-1) as (error: Error) => void;
            callback(failure);
        });
    try {
        await expect(
            fetch(base + '/api/sessions/sid/files/file').then((response) =>
                response.text(),
            ),
        ).rejects.toThrow();
        expect(onStorageFault).toHaveBeenCalledExactlyOnceWith(failure);
    } finally {
        sendFile.mockRestore();
    }
});

it('does not treat a disconnected download client as a storage fault', async () => {
    const disconnect = Object.assign(new Error('client disconnected'), {
        code: 'EPIPE',
    });
    resolved.mockResolvedValueOnce({
        found: [
            {
                absPath: '/test/output.webp',
                contentType: 'image/webp',
                contentDisposition: 'attachment; filename="file.webp"',
            },
        ],
        missing: [],
    });
    const sendFile = vi
        .spyOn(express.response, 'sendFile')
        .mockImplementation(function (this: express.Response, ...args) {
            this.write('partial');
            const callback = args.at(-1) as (error: Error) => void;
            callback(disconnect);
        });
    try {
        await expect(
            fetch(base + '/api/sessions/sid/files/file').then((response) =>
                response.text(),
            ),
        ).rejects.toThrow();
        expect(onStorageFault).not.toHaveBeenCalled();
    } finally {
        sendFile.mockRestore();
    }
});

it('holds the request lease until a conversion metadata response settles', async () => {
    let finish!: (value: { meta: { id: string } }) => void;
    completedOutput.mockReturnValueOnce(
        new Promise((resolve) => (finish = resolve)),
    );
    const response = fetch(base + '/api/sessions/sid/files/file/meta');
    await vi.waitFor(() => expect(completedOutput).toHaveBeenCalled());
    expect(acquireLease).toHaveBeenCalledExactlyOnceWith('sid');
    expect(leaseRelease).not.toHaveBeenCalled();
    finish({ meta: { id: 'file' } });
    expect((await response).status).toBe(200);
    await vi.waitFor(() => expect(leaseRelease).toHaveBeenCalled());
});

it('skips JSON parsing for a full archive budget and resumes validation when it frees', async () => {
    const { acquireArchiveSlot: acquire } = await vi.importActual<
        typeof import('../services/files.service')
    >('../services/files.service');
    const first = acquire();
    const second = acquire();
    try {
        expect(first).toBeTypeOf('function');
        expect(second).toBeTypeOf('function');
        const path = '/api/sessions/sid/files/download';
        expect((await post('text/plain', '{', path)).status).toBe(415);
        expect(auth).not.toHaveBeenCalled();
        const busy = await post('application/json', '{', path);
        expect(busy.status).toBe(503);
        expect(await busy.json()).toMatchObject({ type: 'archive_busy' });
        expect(auth).toHaveBeenCalledOnce();
        expect(parsedRequests).not.toHaveBeenCalled();
        expect(readOperation).not.toHaveBeenCalled();
        first?.();
        expect((await post('application/json', '{', path)).status).toBe(400);
        expect(parsedRequests).toHaveBeenCalledOnce();
        expect(acquireArchiveSlot).not.toHaveBeenCalled();
    } finally {
        first?.();
        second?.();
    }
});

it('rechecks archive capacity after parsing and before resolving members', async () => {
    acquireArchiveSlot.mockReturnValueOnce(null);
    const response = await post(
        'application/json',
        JSON.stringify({ ids: ['file'] }),
        '/api/sessions/sid/files/download',
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ type: 'archive_busy' });
    expect(parsedRequests).toHaveBeenCalledOnce();
    expect(resolved).not.toHaveBeenCalled();
    expect(readOperation).not.toHaveBeenCalled();
});

it.each(['disconnect', 'deadline'])(
    'releases an archive stopped by %s during member verification',
    async (reason) => {
        const release = vi.fn();
        acquireArchiveSlot.mockReturnValueOnce(release);
        resolved.mockImplementationOnce(async (sid, ids, read) => {
            for (const id of ids) await read(sid, id);
            return { found: [], missing: ids };
        });
        completedOutput.mockResolvedValueOnce({ meta: { id: 'first' } });
        completedOutput.mockImplementationOnce(
            (_sid, _record, _id, signal: AbortSignal) =>
                new Promise((_resolve, reject) =>
                    signal.addEventListener(
                        'abort',
                        () => reject(signal.reason),
                        { once: true },
                    ),
                ),
        );
        const client = new AbortController();
        const response = fetch(base + '/api/sessions/sid/files/download', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: ['a', 'b', 'c'] }),
            signal: client.signal,
        });
        await vi.waitFor(() =>
            expect(completedOutput).toHaveBeenCalledTimes(2),
        );
        if (reason === 'disconnect') {
            client.abort();
            await expect(response).rejects.toThrow();
        } else {
            const limited = await response;
            expect(limited.status).toBe(503);
            expect(await limited.json()).toMatchObject({
                type: 'archive_busy',
            });
        }
        await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
        expect(acquireLease).toHaveBeenCalledExactlyOnceWith('sid');
        expect(leaseRelease).toHaveBeenCalled();
        expect(readOperation).toHaveBeenCalledOnce();
        expect(completedOutput.mock.calls[0][1]).toBe(
            completedOutput.mock.calls[1][1],
        );
        expect(completedOutput).toHaveBeenCalledTimes(2);
        expect(onStorageFault).not.toHaveBeenCalled();
    },
);

it('releases the response lease when the client leaves during operation lookup', async () => {
    let finish!: (record: { operation: { id: string } }) => void;
    readOperation.mockReturnValueOnce(
        new Promise((resolve) => (finish = resolve)),
    );
    const controller = new AbortController();
    const response = fetch(base + '/api/sessions/sid/files/file/meta', {
        signal: controller.signal,
    });
    await vi.waitFor(() => expect(readOperation).toHaveBeenCalled());
    controller.abort();
    await expect(response).rejects.toThrow();
    await vi.waitFor(() => expect(leaseRelease).toHaveBeenCalled());
    finish({ operation: { id: 'operation' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(acquireLease).toHaveBeenCalledExactlyOnceWith('sid');
    expect(completedOutput).not.toHaveBeenCalled();
});

it('handles sendFile failure before headers and terminates after headers', async () => {
    resolved.mockResolvedValueOnce({
        found: [
            {
                absPath: '/definitely/missing/file.webp',
                contentType: 'image/webp',
                contentDisposition: 'attachment; filename="file.webp"',
            },
        ],
        missing: [],
    });
    const missing = await fetch(base + '/api/sessions/sid/files/file');
    expect(missing.status).toBe(500);
    expect(await missing.json()).toMatchObject({ type: 'storage_error' });
    expect(onStorageFault).not.toHaveBeenCalled();

    const app = express();
    app.get('/stream', (_req, res, next) => {
        res.write('partial');
        next(new Error('private stream failure'));
    });
    app.use(errorTranslator());
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await listen(app);
    await expect(
        fetch(base + '/stream').then((res) => res.text()),
    ).rejects.toThrow();
});

it('rejects an invalid JSON parser limit at startup', () => {
    expect(() => loadEnv({ BODY_LIMIT_JSON: '0mb' })).toThrow(
        'BODY_LIMIT_JSON',
    );
});

it('keeps the JSON error boundary when HTTP logging is enabled', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.stubEnv('ENABLE_OTEL', 'true');
    await listen(
        await createApp({
            conversions: {
                acquireSessionUse: acquireLease,
            } as unknown as ConversionRuntime,
        }),
    );
    const response = await post('application/json', '{');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
        error: { code: 'INVALID_BODY' },
    });
});
