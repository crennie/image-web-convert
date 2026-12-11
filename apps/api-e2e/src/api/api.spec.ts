import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import {
    ApiCreateSessionResponseSchema,
    ApiErrorSchema,
    ApiConversionOperationSchema,
    type ApiConversionOperation,
    UploadMetaSchema,
} from '@image-web-convert/schemas';
import { startApi, type TestApi } from '../support/api-process';
import { zipEntries } from '../support/zip';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
let api: TestApi;
let directory: string;
let png: Buffer;
type Session = { sid: string; token: string };
const headers = (session: Session) => ({
    Authorization: `Bearer ${session.token}`,
});
const base = (session: Session) => `${api.url}/api/sessions/${session.sid}`;
async function session() {
    const response = await fetch(`${api.url}/api/sessions`, { method: 'POST' });
    expect(response.status).toBe(201);
    return ApiCreateSessionResponseSchema.parse(await response.json());
}
async function create(
    s: Session,
    count = 2,
    names?: string[],
    declaredBytes = png.length,
) {
    const response = await fetch(`${base(s)}/conversions`, {
        method: 'POST',
        headers: { ...headers(s), 'Content-Type': 'application/json' },
        body: JSON.stringify({
            requestId: 'intent-1',
            options: { outputMime: 'image/webp' },
            files: Array.from({ length: count }, (_, i) => ({
                clientId: `client-${i}`,
                name: names?.[i] ?? `${i}.png`,
                sizeBytes: declaredBytes,
            })),
        }),
    });
    expect(response.status).toBe(201);
    return ApiConversionOperationSchema.parse(await response.json());
}
function upload(
    s: Session,
    op: ApiConversionOperation,
    index = 0,
    token = s.token,
    content = png,
) {
    const form = new FormData();
    form.append(
        'file',
        new Blob([new Uint8Array(content)], { type: 'image/png' }),
        `${index}.png`,
    );
    return fetch(
        `${base(s)}/conversions/${op.id}/files/${op.files[index].id}`,
        {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}` },
            body: form,
        },
    );
}
function partialUpload(s: Session, op: ApiConversionOperation) {
    const request = http.request(
        `${base(s)}/conversions/${op.id}/files/${op.files[0].id}`,
        {
            method: 'PUT',
            headers: {
                ...headers(s),
                'Content-Type': 'multipart/form-data; boundary=deadline',
            },
        },
    );
    let closed = false;
    request.on('error', () => undefined);
    request.on('response', (response) => response.resume());
    request.once('close', () => {
        closed = true;
    });
    request.write(
        '--deadline\r\nContent-Disposition: form-data; name="file"; filename="0.png"\r\nContent-Type: image/png\r\n\r\npartial',
    );
    return { request, isClosed: () => closed };
}
async function status(s: Session, op: ApiConversionOperation) {
    const response = await fetch(`${base(s)}/conversions/${op.id}`, {
        headers: headers(s),
    });
    expect(response.status).toBe(200);
    return ApiConversionOperationSchema.parse(await response.json());
}
async function diskStatus(s: Session, expected: string) {
    await vi.waitFor(
        async () =>
            expect((await api.readOperation(s.sid)).status).toBe(expected),
        { timeout: 10_000, interval: 25 },
    );
}
async function output(s: Session, op: ApiConversionOperation, index = 0) {
    const response = await fetch(`${base(s)}/files/${op.files[index].id}`, {
        headers: headers(s),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/webp');
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(await sharp(bytes).metadata()).toMatchObject({
        format: 'webp',
        width: 32,
        height: 24,
    });
    return bytes;
}
async function expectApiError(response: Response, code: number, type: string) {
    expect(response.status).toBe(code);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(ApiErrorSchema.parse(await response.json()).type).toBe(type);
}

async function productionApi(
    options: {
        maxTotalBytes?: number;
        corsOrigin?: string;
        uploadIdleMs?: number;
        uploadTotalMs?: number;
        sweepIntervalMs?: number;
        shutdownGraceMs?: number;
        enableOtel?: boolean;
        otelSampler?: string;
        otelEndpoint?: string;
        otelExportTimeoutMs?: number;
    } = {},
) {
    await api.stop();
    api = await startApi(
        directory,
        path.resolve(
            __dirname,
            '../../test-output/lifecycle',
            path.basename(directory),
        ),
        false,
        options,
    );
}

it.each([false, true])(
    'stops the production API within its grace period with telemetry enabled=%s',
    async (enableOtel) => {
        await productionApi({ enableOtel, shutdownGraceMs: 3000 });
        const response = await fetch(`${api.url}/readyz`);
        expect(response.status).toBe(200);
        await api.stop();
        expect(api.running).toBe(false);
    },
);

it('refuses a second storage owner before cleanup and hands ownership over after a crash', async () => {
    await productionApi();
    const abandoned = path.join(api.incoming, 'conversion-ABC123');
    await fs.mkdir(abandoned);
    const logs = path.join(directory, 'contender-logs');
    // startApi gives the contender a separate port. A port conflict cannot
    // stand in for the storage lock, and the owner must keep serving.
    let contender: TestApi | undefined;
    try {
        await expect(
            startApi(directory, logs).then((started) => (contender = started)),
        ).rejects.toThrow('Test server exited (1, null)');
        expect(await fs.readFile(path.join(logs, 'api.log'), 'utf8')).toContain(
            'EBUSY',
        );
        expect((await fs.stat(abandoned)).isDirectory()).toBe(true);
        expect((await fetch(api.url + '/readyz')).status).toBe(200);
    } finally {
        await contender?.stop();
    }
    await api.restart(true);
    expect((await fetch(api.url + '/readyz')).status).toBe(200);
    await expect(fs.stat(abandoned)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('exits at the shutdown deadline when the local telemetry collector stalls', async () => {
    let received = 0;
    const collector = http.createServer((request) => {
        received += 1;
        request.resume();
        // Keep the export request open until the API process grace period ends.
    });
    await new Promise<void>((resolve) =>
        collector.listen(0, '127.0.0.1', resolve),
    );
    const address = collector.address();
    if (!address || typeof address === 'string')
        throw new Error('Missing collector port');
    try {
        await productionApi({
            enableOtel: true,
            otelSampler: 'always_on',
            otelEndpoint: `http://127.0.0.1:${address.port}`,
            shutdownGraceMs: 800,
        });
        const response = await fetch(`${api.url}/readyz`);
        expect(response.status).toBe(200);
        await response.body?.cancel();
        const started = Date.now();
        expect(api.signal('SIGTERM')).toBe(true);
        await api.expectExitCode(1);
        expect(Date.now() - started).toBeLessThan(4000);
        expect(received).toBeGreaterThan(0);
    } finally {
        collector.closeAllConnections();
        await new Promise<void>((resolve) => collector.close(() => resolve()));
    }
});

it('shuts down cleanly when the local telemetry collector rejects exports', async () => {
    let received = 0;
    const collector = http.createServer((request, response) => {
        received += 1;
        request.resume();
        request.on('end', () => {
            response.statusCode = 503;
            response.end('unavailable');
        });
    });
    await new Promise<void>((resolve) =>
        collector.listen(0, '127.0.0.1', resolve),
    );
    const address = collector.address();
    if (!address || typeof address === 'string')
        throw new Error('Missing collector port');
    try {
        await productionApi({
            enableOtel: true,
            otelSampler: 'always_on',
            otelEndpoint: `http://127.0.0.1:${address.port}`,
            shutdownGraceMs: 3000,
            otelExportTimeoutMs: 250,
        });
        const response = await fetch(`${api.url}/readyz`);
        expect(response.status).toBe(200);
        await api.stop();
        expect(api.running).toBe(false);
        expect(received).toBeGreaterThan(0);
    } finally {
        collector.closeAllConnections();
        await new Promise<void>((resolve) => collector.close(() => resolve()));
    }
});

beforeAll(async () => {
    png = await sharp({
        create: { width: 32, height: 24, channels: 3, background: '#1450a0' },
    })
        .png()
        .toBuffer();
});
beforeEach(async () => {
    const root = path.resolve(__dirname, '../../../../tmp/api-lifecycle');
    await fs.mkdir(root, { recursive: true });
    directory = await fs.mkdtemp(path.join(root, 'run-'));
    api = await startApi(
        directory,
        path.resolve(
            __dirname,
            '../../test-output/lifecycle',
            path.basename(directory),
        ),
        true,
    );
});
afterEach(async () => {
    try {
        await api?.stop();
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
});

it('creates, validates authorization, converts without polling, reads metadata and ZIP contents', async () => {
    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    const s = await session();
    expect(s.imageConfig).toMatchObject({
        ttlMinutes: 15,
        maxFiles: 20,
        maxBytesPerFile: 20_000_000,
        maxTotalBytes: 500_000_000,
    });
    const op = await create(s);
    await expectApiError(await upload(s, op, 0, 'wrong'), 401, 'invalid_token');
    const other = await session();
    await expectApiError(
        await upload(s, op, 0, other.token),
        401,
        'invalid_token',
    );
    expect((await upload(s, op)).status).toBe(200);
    expect((await api.readOperation(s.sid)).status).toBe('awaiting_uploads');
    expect((await upload(s, op, 1)).status).toBe(200);
    // Observe disk only: no GET can be responsible for scheduling work.
    await diskStatus(s, 'completed');
    const done = await status(s, op);
    expect(done.counts.completed).toBe(2);
    const first = await output(s, op);
    const metaResponse = await fetch(
        `${base(s)}/files/${op.files[0].id}/meta`,
        { headers: headers(s) },
    );
    expect(metaResponse.status).toBe(200);
    expect(
        UploadMetaSchema.parse(await metaResponse.json()).original.name,
    ).toBe('0.png');
    const zip = await fetch(`${base(s)}/files/download`, {
        method: 'POST',
        headers: { ...headers(s), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: op.files.map((file) => file.id) }),
    });
    expect(zip.status).toBe(200);
    const entries = zipEntries(Buffer.from(await zip.arrayBuffer()));
    expect([...entries.keys()]).toEqual(['0.webp', '1.webp']);
    expect(entries.get('0.webp')).toEqual(first);
    expect(entries.get('1.webp')).toEqual(await output(s, op, 1));
    // The same slot acknowledgement is idempotent and cannot overwrite output.
    expect((await upload(s, op)).status).toBe(200);
    expect(await output(s, op)).toEqual(first);
});

it('rejects foreign bearer access to status, cancellation, metadata and downloads', async () => {
    const activeSession = await session();
    const active = await create(activeSession, 1);
    const finishedSession = await session();
    const finished = await create(finishedSession, 1);
    expect((await upload(finishedSession, finished)).status).toBe(200);
    await diskStatus(finishedSession, 'completed');
    const foreign = await session();
    const foreignHeaders = headers(foreign);

    const requests = [
        fetch(`${base(activeSession)}/conversions/${active.id}`, {
            headers: foreignHeaders,
        }),
        fetch(`${base(activeSession)}/conversions/${active.id}/cancel`, {
            method: 'POST',
            headers: foreignHeaders,
        }),
        fetch(`${base(finishedSession)}/files/${finished.files[0].id}/meta`, {
            headers: foreignHeaders,
        }),
        fetch(`${base(finishedSession)}/files/${finished.files[0].id}`, {
            headers: foreignHeaders,
        }),
        fetch(`${base(finishedSession)}/files/download`, {
            method: 'POST',
            headers: { ...foreignHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [finished.files[0].id] }),
        }),
    ];
    for (const response of await Promise.all(requests))
        await expectApiError(response, 401, 'invalid_token');

    expect((await status(activeSession, active)).cancelRequestedAt).toBeNull();
    expect((await api.readOperation(activeSession.sid)).status).toBe(
        'awaiting_uploads',
    );
    await output(finishedSession, finished);
});

it('limits session creation to three requests per minute without invalidating existing sessions', async () => {
    const first = await session();
    await session();
    await session();
    const limited = await fetch(`${api.url}/api/sessions`, { method: 'POST' });
    expect(limited.status).toBe(429);
    const operation = await create(first, 1);
    expect(operation.sessionId).toBe(first.sid);
});

it('exposes missing ZIP IDs and retry deadlines to the configured browser origin', async () => {
    const origin = 'https://convert.example';
    await productionApi({ corsOrigin: origin });
    const exposed = (response: Response) =>
        (response.headers.get('access-control-expose-headers') ?? '')
            .toLowerCase()
            .split(',')
            .map((header) => header.trim());
    const owner = await session();
    const operation = await create(owner);
    expect((await upload(owner, operation)).status).toBe(200);
    expect(
        (
            await upload(
                owner,
                operation,
                1,
                owner.token,
                Buffer.alloc(png.length),
            )
        ).status,
    ).toBe(200);
    await diskStatus(owner, 'partially_completed');

    const zip = await fetch(`${base(owner)}/files/download`, {
        method: 'POST',
        headers: {
            ...headers(owner),
            Origin: origin,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ids: operation.files.map((file) => file.id) }),
    });
    expect(zip.status).toBe(200);
    expect(zip.headers.get('access-control-allow-origin')).toBe(origin);
    expect(zip.headers.get('x-missing-ids')).toBe(operation.files[1].id);
    expect(exposed(zip)).toEqual(
        expect.arrayContaining([
            'content-disposition',
            'content-length',
            'x-missing-ids',
        ]),
    );
    await zip.arrayBuffer();

    for (let count = 0; count < 2; count++)
        expect(
            (
                await fetch(`${api.url}/api/sessions`, {
                    method: 'POST',
                    headers: { Origin: origin },
                })
            ).status,
        ).toBe(201);
    const limited = await fetch(`${api.url}/api/sessions`, {
        method: 'POST',
        headers: { Origin: origin },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('access-control-allow-origin')).toBe(origin);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(exposed(limited)).toContain('retry-after');
});

it('returns file_not_found when every requested ZIP member lacks a committed output', async () => {
    const s = await session();
    const op = await create(s, 1);
    const response = await fetch(`${base(s)}/files/download`, {
        method: 'POST',
        headers: { ...headers(s), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [op.files[0].id, 'missing-file'] }),
    });
    await expectApiError(response, 404, 'file_not_found');
    expect(response.headers.get('content-disposition')).toBeNull();
});

it('rejects duplicate and excessive ZIP requests before resolving members', async () => {
    const s = await session();
    const op = await create(s, 1);
    for (const body of [
        { ids: [op.files[0].id, op.files[0].id] },
        { ids: Array.from({ length: 33 }, (_, index) => `missing-${index}`) },
        { ids: [op.files[0].id], archiveName: 'x'.repeat(129) },
        { ids: ['bad\r\nheader'] },
    ]) {
        const response = await fetch(`${base(s)}/files/download`, {
            method: 'POST',
            headers: { ...headers(s), 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        await expectApiError(response, 400, 'invalid_request');
    }
});

it('downloads all colliding filenames once, in requested order, with missing IDs reported', async () => {
    const s = await session();
    const op = await create(s, 3, ['a.png', 'a.png', 'a (2).png']);
    for (let i = 0; i < 3; i++)
        expect((await upload(s, op, i)).status).toBe(200);
    await diskStatus(s, 'completed');
    const zip = await fetch(`${base(s)}/files/download`, {
        method: 'POST',
        headers: { ...headers(s), 'Content-Type': 'application/json' },
        body: JSON.stringify({
            ids: [...op.files.map((file) => file.id), 'missing-file'],
            archiveName: 'photos é',
        }),
    });
    expect(zip.status).toBe(200);
    expect(zip.headers.get('content-type')).toContain('application/zip');
    expect(zip.headers.get('content-disposition')).toContain(
        "filename*=UTF-8''photos%20%C3%A9.zip",
    );
    expect(zip.headers.get('x-missing-ids')).toBe('missing-file');
    const entries = zipEntries(Buffer.from(await zip.arrayBuffer()));
    const names = ['a.webp', 'a (3).webp', 'a (2).webp'];
    expect([...entries.keys()]).toEqual(names);
    for (let i = 0; i < names.length; i++)
        expect(entries.get(names[i])).toEqual(await output(s, op, i));
});

it('rejects manifests above the effective size limit before staging bytes', async () => {
    const s = await session();
    const response = await fetch(`${base(s)}/conversions`, {
        method: 'POST',
        headers: { ...headers(s), 'Content-Type': 'application/json' },
        body: JSON.stringify({
            requestId: 'large',
            options: { outputMime: 'image/webp' },
            files: [
                {
                    clientId: 'large',
                    name: 'large.png',
                    sizeBytes: s.imageConfig.maxBytesPerFile + 1,
                },
            ],
        }),
    });
    await expectApiError(response, 413, 'upload_limit_exceeded');
    expect(await fs.readdir(path.join(api.storage, s.sid))).toEqual([
        'session.info.json',
    ]);
});

it('rejects malformed manifests, unsupported MIME and excess counts without consuming the session', async () => {
    await productionApi();
    const s = await session();
    const valid = {
        requestId: 'validation',
        options: { outputMime: 'image/webp' },
        files: [{ clientId: 'one', name: 'one.png', sizeBytes: png.length }],
    };
    for (const [body, code, type] of [
        [{ ...valid, files: [] }, 400, 'invalid_request'],
        [
            { ...valid, options: { outputMime: 'text/plain' } },
            400,
            'invalid_request',
        ],
        [
            {
                ...valid,
                files: Array.from(
                    { length: s.imageConfig.maxFiles + 1 },
                    (_, i) => ({
                        clientId: `file-${i}`,
                        name: 'one.png',
                        sizeBytes: png.length,
                    }),
                ),
            },
            413,
            'upload_limit_exceeded',
        ],
    ] as const) {
        await expectApiError(
            await fetch(`${base(s)}/conversions`, {
                method: 'POST',
                headers: { ...headers(s), 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            }),
            code,
            type,
        );
        expect(await fs.readdir(path.join(api.storage, s.sid))).toEqual([
            'session.info.json',
        ]);
        expect(await fs.readdir(api.incoming)).toEqual([]);
    }
    const op = await create(s, 1);
    expect((await upload(s, op)).status).toBe(200);
    await diskStatus(s, 'completed');
    await output(s, op);
});

it('enforces the backend aggregate-byte limit independently of the per-file ceiling', async () => {
    await productionApi({ maxTotalBytes: png.length });
    const s = await session();
    expect(s.imageConfig.maxTotalBytes).toBe(png.length);
    expect(s.imageConfig.maxBytesPerFile).toBeGreaterThan(png.length);
    const response = await fetch(`${base(s)}/conversions`, {
        method: 'POST',
        headers: { ...headers(s), 'Content-Type': 'application/json' },
        body: JSON.stringify({
            requestId: 'aggregate',
            options: { outputMime: 'image/webp' },
            files: [
                { clientId: 'a', name: 'a.png', sizeBytes: png.length },
                { clientId: 'b', name: 'b.png', sizeBytes: png.length },
            ],
        }),
    });
    await expectApiError(response, 413, 'upload_limit_exceeded');
    expect(await fs.readdir(path.join(api.storage, s.sid))).toEqual([
        'session.info.json',
    ]);
    const op = await create(s, 1);
    expect((await upload(s, op)).status).toBe(200);
    await diskStatus(s, 'completed');
    await output(s, op);
});

it('cleans missing and malformed multipart uploads and permits the same slot to retry', async () => {
    await productionApi();
    const s = await session();
    const op = await create(s, 1);
    const missingFile = new FormData();
    missingFile.append('name', 'no file attached');
    const endpoint = `${base(s)}/conversions/${op.id}/files/${op.files[0].id}`;
    for (const options of [
        { headers: headers(s), body: missingFile },
        {
            headers: {
                ...headers(s),
                'Content-Type': 'multipart/form-data; boundary=broken',
            },
            body: '--broken\r\n',
        },
    ]) {
        await expectApiError(
            await fetch(endpoint, { method: 'PUT', ...options }),
            400,
            'invalid_request',
        );
        await vi.waitFor(async () =>
            expect(await stagedUploads(s.sid)).toEqual([]),
        );
        expect((await status(s, op)).files[0].status).toBe('awaiting_upload');
        expect(
            await fs.readdir(path.join(api.storage, s.sid, 'inputs')),
        ).toEqual([]);
    }
    expect((await upload(s, op)).status).toBe(200);
    await diskStatus(s, 'completed');
    await output(s, op);
});

it('records a real byte mismatch as a permanent failure while a sibling completes', async () => {
    await productionApi();
    const s = await session();
    const op = await create(s);
    await expectApiError(
        await upload(s, op, 0, s.token, png.subarray(0, -1)),
        400,
        'upload_size_mismatch',
    );
    const failed = await status(s, op);
    expect(failed.files[0]).toMatchObject({
        status: 'failed',
        error: { type: 'upload_size_mismatch' },
    });
    expect(failed.files[1].status).toBe('awaiting_upload');
    await expectApiError(await upload(s, op), 409, 'stale_file_upload');
    expect((await upload(s, op, 1)).status).toBe(200);
    await diskStatus(s, 'partially_completed');
    const completed = await status(s, op);
    expect(completed.files.map((file) => file.status)).toEqual([
        'failed',
        'completed',
    ]);
    await output(s, op, 1);
    expect(await fs.readdir(api.incoming)).toEqual([]);
    expect(await fs.readdir(path.join(api.storage, s.sid, 'inputs'))).toEqual(
        [],
    );
});

function stagedUploads(sid: string) {
    return fs.readdir(path.join(api.storage, sid, '.conversion-staging'));
}

async function expectTimedOutUploadIsRetryable(
    options: { uploadIdleMs: number; uploadTotalMs: number },
    keepActive: boolean,
) {
    await productionApi(options);
    const s = await session();
    const op = await create(s, 1);
    const { request, isClosed } = partialUpload(s, op);
    const activity = keepActive
        ? setInterval(() => {
              if (!request.destroyed) request.write('a');
          }, 100)
        : undefined;
    try {
        await vi.waitFor(
            async () => expect(await stagedUploads(s.sid)).toHaveLength(1),
            { timeout: 10_000 },
        );
        await vi.waitFor(() => expect(isClosed()).toBe(true), {
            timeout: 10_000,
        });
        await vi.waitFor(
            async () => expect(await stagedUploads(s.sid)).toEqual([]),
            { timeout: 10_000 },
        );
        expect((await status(s, op)).files[0].status).toBe('awaiting_upload');
        expect(
            await fs.readdir(path.join(api.storage, s.sid, 'inputs')),
        ).toEqual([]);
        expect((await upload(s, op)).status).toBe(200);
        await diskStatus(s, 'completed');
        await output(s, op);
    } finally {
        if (activity) clearInterval(activity);
        request.destroy();
    }
}

it('aborts an idle upload in the production process and accepts a retry', async () => {
    await expectTimedOutUploadIsRetryable(
        { uploadIdleMs: 1_200, uploadTotalMs: 5_000 },
        false,
    );
});

it('enforces the total upload deadline despite activity in the production process', async () => {
    await expectTimedOutUploadIsRetryable(
        { uploadIdleMs: 5_000, uploadTotalMs: 1_800 },
        true,
    );
});

it('rejects an expired test session through real authentication without creating operation data', async () => {
    await productionApi();
    const s = await session();
    // Only this test's disposable session is aged; no sleeping or fake server clock.
    const infoPath = path.join(api.storage, s.sid, 'session.info.json');
    const info = JSON.parse(await fs.readFile(infoPath, 'utf8'));
    await fs.writeFile(
        infoPath,
        JSON.stringify({
            ...info,
            createdAt: new Date(Date.now() - 2000).toISOString(),
            expiresAt: new Date(Date.now() - 1000).toISOString(),
        }),
    );
    await expectApiError(
        await fetch(`${base(s)}/conversions`, {
            method: 'POST',
            headers: { ...headers(s), 'Content-Type': 'application/json' },
            body: '{}',
        }),
        403,
        'session_expired',
    );
    // Retention may remove the expired session between authentication and this
    // inspection; either state must contain no operation data.
    const files = await fs
        .readdir(path.join(api.storage, s.sid))
        .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });
    expect([[], ['session.info.json']]).toContainEqual(files);
    expect(await fs.readdir(api.incoming)).toEqual([]);
});

it('defers expired operation cleanup until active conversion settles', async () => {
    const s = await session();
    const op = await create(s, 1);
    await api.hold();
    expect((await upload(s, op)).status).toBe(200);
    await vi.waitFor(() => expect(api.held).toBe(true), { timeout: 10_000 });
    expect((await api.readOperation(s.sid)).files[0].status).toBe('processing');

    const sessionDirectory = path.join(api.storage, s.sid);
    const inputPath = path.join(sessionDirectory, 'inputs', op.files[0].id);
    const operationPath = path.join(sessionDirectory, 'conversion.info.json');
    const sessionPath = path.join(sessionDirectory, 'session.info.json');
    const expiredAt = new Date(Date.now() - 1000).toISOString();
    const operationRecord = JSON.parse(
        await fs.readFile(operationPath, 'utf8'),
    );
    const sessionRecord = JSON.parse(await fs.readFile(sessionPath, 'utf8'));
    // The isolated fixture ages both durable records without a minute-long wait.
    // Rename the operation atomically because the live sweeper reads it.
    const stagedOperation = `${operationPath}.expiry-test`;
    await fs.writeFile(
        stagedOperation,
        JSON.stringify({
            ...operationRecord,
            operation: { ...operationRecord.operation, expiresAt: expiredAt },
        }),
    );
    await fs.rename(stagedOperation, operationPath);
    await fs.writeFile(
        sessionPath,
        JSON.stringify({ ...sessionRecord, expiresAt: expiredAt }),
    );

    try {
        await vi.waitFor(async () => {
            const record = JSON.parse(await fs.readFile(operationPath, 'utf8'));
            expect(record.operation.stopReason).toBe('session_expired');
        });
        expect(await fs.readFile(inputPath)).toEqual(png);
        expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    } finally {
        await api.release();
    }
    await vi.waitFor(
        async () => {
            await expect(fs.stat(sessionDirectory)).rejects.toMatchObject({
                code: 'ENOENT',
            });
        },
        { timeout: 10_000, interval: 50 },
    );
    expect(await fs.readdir(api.storage)).toEqual(['.api-owner.sqlite']);
});

it('preserves real successful conversions beside decode failures and gates downloads by committed file', async () => {
    await productionApi();
    const s = await session();
    const op = await create(s);
    await expectApiError(
        await fetch(`${base(s)}/files/${op.files[0].id}`, {
            headers: headers(s),
        }),
        404,
        'file_not_found',
    );
    await expectApiError(
        await fetch(`${base(s)}/files/missing-file/meta`, {
            headers: headers(s),
        }),
        404,
        'file_not_found',
    );
    expect((await upload(s, op)).status).toBe(200);
    // Accepted bytes are deliberately invalid image data with the declared size.
    expect(
        (await upload(s, op, 1, s.token, Buffer.alloc(png.length))).status,
    ).toBe(200);
    await diskStatus(s, 'partially_completed');
    const result = await status(s, op);
    expect(result.files.map((file) => file.status)).toEqual([
        'completed',
        'failed',
    ]);
    const bytes = await output(s, op);
    await expectApiError(
        await fetch(`${base(s)}/files/${op.files[1].id}`, {
            headers: headers(s),
        }),
        404,
        'file_not_found',
    );
    const zip = await fetch(`${base(s)}/files/download`, {
        method: 'POST',
        headers: { ...headers(s), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: op.files.map((file) => file.id) }),
    });
    expect(zip.status).toBe(200);
    expect(zip.headers.get('x-missing-ids')).toBe(op.files[1].id);
    const entries = zipEntries(Buffer.from(await zip.arrayBuffer()));
    expect([...entries.keys()]).toEqual(['0.webp']);
    expect(entries.get('0.webp')).toEqual(bytes);
    await vi.waitFor(async () => {
        expect(await fs.readdir(api.incoming)).toEqual([]);
        expect(
            await fs.readdir(path.join(api.storage, s.sid, 'inputs')),
        ).toEqual([]);
        expect(
            await fs.readdir(
                path.join(api.storage, s.sid, '.conversion-staging'),
            ),
        ).toEqual([]);
    });
    const files = await fs.readdir(path.join(api.storage, s.sid));
    expect(files).not.toContain(`${op.files[1].id}.webp`);
    expect(files).not.toContain(`${op.files[1].id}.json`);
});

it('cleans a genuinely disconnected multipart stream and accepts a retry on the same slot', async () => {
    const s = await session();
    const op = await create(s, 1);
    const request = http.request(
        `${base(s)}/conversions/${op.id}/files/${op.files[0].id}`,
        {
            method: 'PUT',
            headers: {
                ...headers(s),
                'Content-Type': 'multipart/form-data; boundary=boundary',
            },
        },
    );
    request.on('error', () => undefined);
    request.write(
        '--boundary\r\nContent-Disposition: form-data; name="file"; filename="0.png"\r\n\r\npartial',
    );
    try {
        await vi.waitFor(async () =>
            expect((await stagedUploads(s.sid)).length).toBe(1),
        );
    } finally {
        request.destroy();
    }
    await vi.waitFor(async () =>
        expect(await stagedUploads(s.sid)).toEqual([]),
    );
    expect((await status(s, op)).files[0].status).toBe('awaiting_upload');
    expect((await upload(s, op)).status).toBe(200);
    await diskStatus(s, 'completed');
    await output(s, op);
});

it('serializes concurrent operation intents and isolates active slot claims across sessions', async () => {
    const s = await session();
    const [op, same] = await Promise.all([create(s), create(s)]);
    expect(same.id).toBe(op.id);
    expect(same.files).toEqual(op.files);
    const conflict = await fetch(`${base(s)}/conversions`, {
        method: 'POST',
        headers: { ...headers(s), 'Content-Type': 'application/json' },
        body: JSON.stringify({
            requestId: 'different-intent',
            options: { outputMime: 'image/webp' },
            files: [
                {
                    clientId: 'different',
                    name: 'different.png',
                    sizeBytes: png.length,
                },
            ],
        }),
    });
    expect(conflict.status).toBe(409);
    expect(ApiErrorSchema.parse(await conflict.json()).type).toBe(
        'conversion_conflict',
    );
    const other = await session();
    const independent = await create(other, 1);
    const request = http.request(
        `${base(s)}/conversions/${op.id}/files/${op.files[0].id}`,
        {
            method: 'PUT',
            headers: {
                ...headers(s),
                'Content-Type': 'multipart/form-data; boundary=held',
            },
        },
    );
    request.on('error', () => undefined);
    request.write(
        '--held\r\nContent-Disposition: form-data; name="file"; filename="0.png"\r\n\r\n',
    );
    try {
        // Actual staging is the synchronization barrier: the first transport
        // owns the slot before its duplicate or independent uploads arrive.
        await vi.waitFor(async () =>
            expect(await stagedUploads(s.sid)).toHaveLength(1),
        );
        const staging = await stagedUploads(s.sid);
        const duplicate = await upload(s, op);
        expect(duplicate.status).toBe(409);
        expect(ApiErrorSchema.parse(await duplicate.json()).type).toBe(
            'upload_in_progress',
        );
        expect(await stagedUploads(s.sid)).toEqual(staging);
        expect(
            (await api.readOperation(s.sid)).files.map((file) => file.status),
        ).toEqual(['awaiting_upload', 'awaiting_upload']);

        // A sibling and then another session make real progress while slot 0
        // still holds its admission. No global/session-wide lock is permitted.
        expect((await upload(s, op, 1)).status).toBe(200);
        await vi.waitFor(async () =>
            expect(await stagedUploads(s.sid)).toEqual(staging),
        );
        expect((await upload(other, independent)).status).toBe(200);
        await diskStatus(other, 'completed');
        await output(other, independent);
        const waiting = await api.readOperation(s.sid);
        expect(waiting.status).toBe('awaiting_uploads');
        expect(waiting.files.map((file) => file.status)).toEqual([
            'awaiting_upload',
            'uploaded',
        ]);
    } finally {
        request.destroy();
    }
    await vi.waitFor(async () =>
        expect(await stagedUploads(s.sid)).toEqual([]),
    );
    expect((await upload(s, op)).status).toBe(200);
    await diskStatus(s, 'completed');
    const before = await status(s, op);
    const first = await output(s, op);
    expect((await upload(s, op)).status).toBe(200);
    expect(await status(s, op)).toEqual(before);
    expect(await output(s, op)).toEqual(first);
    expect(await stagedUploads(s.sid)).toEqual([]);
});

it('recovers across a process crash, retains committed output and does not replay the interrupted file', async () => {
    const s = await session();
    const op = await create(s, 3);
    await api.hold(2);
    for (let index = 0; index < 3; index++)
        expect((await upload(s, op, index)).status).toBe(200);
    await vi.waitFor(() => expect(api.held).toBe(true), { timeout: 10_000 });
    const first = await output(s, op);
    expect((await status(s, op)).files.map((file) => file.status)).toEqual([
        'completed',
        'processing',
        'uploaded',
    ]);
    await api.restart(true);
    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    await diskStatus(s, 'partially_completed');
    const recovered = await status(s, op);
    expect(recovered.files.map((file) => file.status)).toEqual([
        'completed',
        'failed',
        'completed',
    ]);
    expect(recovered.files[1]).toMatchObject({
        error: { type: 'processing_interrupted' },
    });
    expect(await output(s, op)).toEqual(first);
    await output(s, op, 2);
    // Completed data survives a subsequent graceful production restart, too.
    await api.restart();
    expect(await output(s, op)).toEqual(first);
    expect((await status(s, op)).revision).toBe(recovered.revision);
});

it('resumes an unfinished upload manifest after restart without replacing accepted slots', async () => {
    const s = await session();
    const op = await create(s);
    expect((await upload(s, op)).status).toBe(200);
    const sessionDirectory = path.join(api.storage, s.sid);
    const olderFiles = [
        path.join(sessionDirectory, 'conversion.info.json'),
        path.join(sessionDirectory, 'inputs', op.files[0].id),
    ];
    for (const file of olderFiles) await fs.chmod(file, 0o644);
    await api.restart(true);
    for (const file of olderFiles)
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await status(s, op)).files.map((file) => file.status)).toEqual([
        'uploaded',
        'awaiting_upload',
    ]);
    expect((await upload(s, op, 1)).status).toBe(200);
    await diskStatus(s, 'completed');
    await output(s, op);
});

it('drops readiness after a durable upload failure and recovers on restart', async () => {
    const s = await session();
    const op = await create(s, 1);
    const inputs = path.join(api.storage, s.sid, 'inputs');
    await fs.chmod(inputs, 0o500);
    try {
        await expectApiError(await upload(s, op), 503, 'storage_error');
        expect((await fetch(`${api.url}/readyz`)).status).toBe(503);
        expect(await fs.readdir(inputs)).toEqual([]);
    } finally {
        await fs.chmod(inputs, 0o700);
    }
    await api.restart();
    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    expect((await upload(s, op)).status).toBe(200);
    await diskStatus(s, 'completed');
    await output(s, op);
});

it('shuts down the production API after a fatal storage fault', async () => {
    await productionApi();
    const s = await session();
    const op = await create(s, 1);
    const inputs = path.join(api.storage, s.sid, 'inputs');
    await fs.chmod(inputs, 0o500);
    try {
        await expectApiError(await upload(s, op), 503, 'storage_error');
        await api.expectExitCode(1);
    } finally {
        await fs.chmod(inputs, 0o700);
    }
    await api.restart();
    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    expect((await upload(s, op)).status).toBe(200);
    await diskStatus(s, 'completed');
    await output(s, op);
});

it('shuts down the production API after a session authentication read fault', async () => {
    await productionApi();
    const s = await session();
    const op = await create(s, 1);
    const info = path.join(api.storage, s.sid, 'session.info.json');
    await fs.chmod(info, 0o000);
    try {
        await expectApiError(
            await fetch(`${base(s)}/conversions/${op.id}`, {
                headers: headers(s),
            }),
            503,
            'storage_error',
        );
        await api.expectExitCode(1);
    } finally {
        await fs.chmod(info, 0o600);
    }
    await api.restart();
    expect((await status(s, op)).id).toBe(op.id);
});

it('finishes an active download before fatal storage shutdown exits', async () => {
    await productionApi();
    const owner = await session();
    const width = 2048;
    const height = 2048;
    const source = await sharp(randomBytes(width * height * 3), {
        raw: { width, height, channels: 3 },
    })
        .png()
        .toBuffer();
    const operation = await create(owner, 1, undefined, source.length);
    expect(
        (await upload(owner, operation, 0, owner.token, source)).status,
    ).toBe(200);
    await diskStatus(owner, 'completed');

    const chunks: Buffer[] = [];
    const download = await new Promise<http.IncomingMessage>(
        (resolve, reject) => {
            const request = http.get(
                `${base(owner)}/files/${operation.files[0].id}`,
                { headers: headers(owner), agent: false },
                (response) => {
                    if (response.statusCode !== 200) {
                        response.resume();
                        reject(
                            new Error(
                                `Download returned ${response.statusCode}`,
                            ),
                        );
                        return;
                    }
                    response.once('data', (chunk: Buffer) => {
                        chunks.push(chunk);
                        response.pause();
                        resolve(response);
                    });
                    response.once('error', reject);
                },
            );
            request.once('error', reject);
        },
    );
    const completed = new Promise<Buffer>((resolve, reject) => {
        download.on('data', (chunk: Buffer) => chunks.push(chunk));
        download.once('end', () => resolve(Buffer.concat(chunks)));
        download.once('error', reject);
        download.once('aborted', () => reject(new Error('Download aborted')));
    });
    void completed.catch(() => undefined);

    const faulty = await session();
    const record = path.join(api.storage, faulty.sid, 'session.info.json');
    await fs.chmod(record, 0o000);
    try {
        await expectApiError(
            await fetch(`${base(faulty)}/files/missing`, {
                headers: headers(faulty),
            }),
            503,
            'storage_error',
        );
        expect(api.running).toBe(true);
        const refused = await new Promise<boolean>((resolve) => {
            const request = http.get(
                `${api.url}/readyz`,
                { agent: false },
                (response) => {
                    response.resume();
                    resolve(false);
                },
            );
            request.once('error', () => resolve(true));
        });
        expect(refused).toBe(true);
        download.resume();
        const bytes = await completed;
        expect(bytes.length).toBeGreaterThan(1_000_000);
        expect(await sharp(bytes).metadata()).toMatchObject({
            format: 'webp',
            width,
            height,
        });
        await api.expectExitCode(1);
    } finally {
        download.destroy();
        await fs.chmod(record, 0o600);
    }
});

it('cuts off a stalled upload at the fatal shutdown grace deadline', async () => {
    await productionApi({ shutdownGraceMs: 800 });
    const active = await session();
    const operation = await create(active, 1);
    const stalled = partialUpload(active, operation);
    await vi.waitFor(async () => {
        expect((await stagedUploads(active.sid)).length).toBeGreaterThan(0);
    });

    const faulty = await session();
    const record = path.join(api.storage, faulty.sid, 'session.info.json');
    await fs.chmod(record, 0o000);
    try {
        const started = Date.now();
        await expectApiError(
            await fetch(`${base(faulty)}/files/missing`, {
                headers: headers(faulty),
            }),
            503,
            'storage_error',
        );
        expect(api.running).toBe(true);
        expect(stalled.isClosed()).toBe(false);
        await api.expectExitCode(1);
        expect(Date.now() - started).toBeLessThan(3000);
        await vi.waitFor(() => expect(stalled.isClosed()).toBe(true));
    } finally {
        stalled.request.destroy();
        await fs.chmod(record, 0o600);
    }
});

it('drops readiness after a persisted operation read fails and recovers on restart', async () => {
    const s = await session();
    const op = await create(s, 1);
    const info = path.join(api.storage, s.sid, 'conversion.info.json');
    await fs.chmod(info, 0o000);
    try {
        await expectApiError(
            await fetch(`${base(s)}/conversions/${op.id}`, {
                headers: headers(s),
            }),
            503,
            'storage_error',
        );
        expect((await fetch(`${api.url}/readyz`)).status).toBe(503);
    } finally {
        await fs.chmod(info, 0o600);
    }
    await api.restart();
    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    expect((await status(s, op)).id).toBe(op.id);
});

it('recovers an interrupted output after a conversion staging write fails', async () => {
    const s = await session();
    const op = await create(s, 1);
    await api.hold();
    expect((await upload(s, op)).status).toBe(200);
    await vi.waitFor(() => expect(api.held).toBe(true), { timeout: 10_000 });
    const staging = path.join(api.storage, s.sid, '.conversion-staging');
    await fs.chmod(staging, 0o500);
    try {
        await api.release();
        await vi.waitFor(
            async () =>
                expect((await fetch(`${api.url}/readyz`)).status).toBe(503),
            { timeout: 10_000 },
        );
        expect((await api.readOperation(s.sid)).files[0].status).toBe(
            'processing',
        );
    } finally {
        await fs.chmod(staging, 0o700);
    }
    await api.restart();
    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    const recovered = await status(s, op);
    expect(recovered.files[0]).toMatchObject({
        status: 'failed',
        error: { type: 'processing_interrupted' },
    });
    await expectApiError(
        await fetch(`${base(s)}/files/${op.files[0].id}`, {
            headers: headers(s),
        }),
        404,
        'file_not_found',
    );
});

it('removes unpublished output after commit receipt persistence fails', async () => {
    const s = await session();
    const op = await create(s, 1);
    await api.hold();
    expect((await upload(s, op)).status).toBe(200);
    await vi.waitFor(() => expect(api.held).toBe(true), { timeout: 10_000 });
    const directory = path.join(api.storage, s.sid);
    const fileId = op.files[0].id;
    const outputPath = path.join(directory, `${fileId}.webp`);
    const metaPath = path.join(directory, `${fileId}.json`);
    const receipts = path.join(directory, '.conversion-commits');
    await fs.chmod(receipts, 0o500);
    try {
        await api.release();
        await vi.waitFor(
            async () =>
                expect((await fetch(`${api.url}/readyz`)).status).toBe(503),
            { timeout: 10_000 },
        );
        expect((await api.readOperation(s.sid)).files[0].status).toBe(
            'processing',
        );
        await expect(fs.stat(outputPath)).resolves.toBeDefined();
        await expect(fs.stat(metaPath)).resolves.toBeDefined();
        await expect(
            fs.stat(path.join(receipts, `${fileId}.json`)),
        ).rejects.toMatchObject({
            code: 'ENOENT',
        });
    } finally {
        await fs.chmod(receipts, 0o700);
    }
    await api.restart();
    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    expect((await status(s, op)).files[0]).toMatchObject({
        status: 'failed',
        error: { type: 'processing_interrupted' },
    });
    await expect(fs.stat(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(metaPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expectApiError(
        await fetch(`${base(s)}/files/${fileId}`, { headers: headers(s) }),
        404,
        'file_not_found',
    );
});

it('preserves committed output when input cleanup fails after publication', async () => {
    const s = await session();
    const op = await create(s, 1);
    await api.hold();
    expect((await upload(s, op)).status).toBe(200);
    await vi.waitFor(() => expect(api.held).toBe(true), { timeout: 10_000 });
    const input = path.join(api.storage, s.sid, 'inputs', op.files[0].id);
    await fs.chmod(path.dirname(input), 0o500);
    try {
        await api.release();
        await vi.waitFor(
            async () =>
                expect((await fetch(`${api.url}/readyz`)).status).toBe(503),
            { timeout: 10_000 },
        );
        expect((await api.readOperation(s.sid)).files[0].status).toBe(
            'completed',
        );
        await expect(fs.stat(input)).resolves.toBeDefined();
    } finally {
        await fs.chmod(path.dirname(input), 0o700);
    }
    await api.restart();
    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    expect((await status(s, op)).files[0].status).toBe('completed');
    await expect(fs.stat(input)).rejects.toMatchObject({ code: 'ENOENT' });
    await output(s, op);
});

it('isolates a corrupt stored session while a healthy operation completes after restart', async () => {
    const damaged = await session();
    const damagedOp = await create(damaged, 1);
    const healthy = await session();
    const healthyOp = await create(healthy);
    expect((await upload(healthy, healthyOp)).status).toBe(200);

    await api.stop();
    const damagedRecord = path.join(
        api.storage,
        damaged.sid,
        'conversion.info.json',
    );
    await fs.writeFile(damagedRecord, '{broken');
    await api.restart();

    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    await expectApiError(
        await fetch(`${base(damaged)}/conversions/${damagedOp.id}`, {
            headers: headers(damaged),
        }),
        503,
        'storage_error',
    );
    expect(await fs.readFile(damagedRecord, 'utf8')).toBe('{broken');
    expect(
        (await status(healthy, healthyOp)).files.map((file) => file.status),
    ).toEqual(['uploaded', 'awaiting_upload']);
    expect((await upload(healthy, healthyOp, 1)).status).toBe(200);
    await diskStatus(healthy, 'completed');
    await output(healthy, healthyOp);
    await output(healthy, healthyOp, 1);
});

it('removes abandoned request staging before the production API becomes ready', async () => {
    const abandoned = await fs.mkdtemp(path.join(api.incoming, 'conversion-'));
    await fs.writeFile(path.join(abandoned, 'request.multipart'), 'incomplete');
    await fs.writeFile(path.join(api.incoming, 'legacy-upload'), 'keep');
    expect(await fs.readdir(api.incoming)).toHaveLength(2);

    await api.restart();
    expect(await fs.readdir(api.incoming)).toEqual(['legacy-upload']);
    expect((await fetch(`${api.url}/readyz`)).status).toBe(200);
    const fresh = await session();
    expect((await create(fresh, 1)).sessionId).toBe(fresh.sid);
});

it('finishes without polling when the client disappears without delivering exit cancellation', async () => {
    const s = await session();
    const op = await create(s);
    await api.hold();
    expect((await upload(s, op)).status).toBe(200);
    expect((await upload(s, op, 1)).status).toBe(200);
    await vi.waitFor(() => expect(api.held).toBe(true));
    // No further client commands/status requests; only the test encoder gate releases.
    await api.release();
    await diskStatus(s, 'completed');
    expect((await status(s, op)).counts.completed).toBe(2);
    await output(s, op);
});

it('returns 404 for retired uploads without consuming the session or staging a conversion', async () => {
    const s = await session();
    const form = new FormData();
    form.append('outputMime', 'image/webp');
    form.append('image', new Blob([new Uint8Array(png)]), 'legacy.png');
    const response = await fetch(`${base(s)}/uploads`, {
        method: 'POST',
        headers: headers(s),
        body: form,
    });
    expect(response.status).toBe(404);
    expect(await fs.readdir(api.incoming)).toEqual([]);
    expect(await fs.readdir(path.join(api.storage, s.sid))).toEqual([
        'session.info.json',
    ]);
    const operation = await create(s, 1);
    expect((await upload(s, operation)).status).toBe(200);
    await diskStatus(s, 'completed');
});

it('does not serve sealed legacy sidecars after the read fallback is retired', async () => {
    const source = await session();
    const operation = await create(source, 1);
    expect((await upload(source, operation)).status).toBe(200);
    await diskStatus(source, 'completed');
    const bytes = await output(source, operation);
    const metadataResponse = await fetch(
        `${base(source)}/files/${operation.files[0].id}/meta`,
        { headers: headers(source) },
    );
    const meta = UploadMetaSchema.parse(await metadataResponse.json());
    const legacy = await session();
    const directory = path.join(api.storage, legacy.sid);
    // Seed only this test's legacy-format data; no operation record is created.
    const infoPath = path.join(directory, 'session.info.json');
    const info = JSON.parse(await fs.readFile(infoPath, 'utf8'));
    await fs.writeFile(path.join(directory, meta.output.storedName), bytes);
    await fs.writeFile(
        path.join(directory, `${meta.id}.json`),
        JSON.stringify(meta),
    );
    const sealed = {
        ...info,
        sealedAt: new Date().toISOString(),
        counts: { files: 1, totalBytes: png.length },
    };
    await fs.writeFile(infoPath, JSON.stringify(sealed));
    await expectApiError(
        await fetch(`${base(legacy)}/files/${meta.id}`, {
            headers: headers(legacy),
        }),
        404,
        'operation_not_found',
    );
    await expectApiError(
        await fetch(`${base(legacy)}/files/${meta.id}/meta`, {
            headers: headers(legacy),
        }),
        404,
        'operation_not_found',
    );
    await expectApiError(
        await fetch(`${base(legacy)}/files/download`, {
            method: 'POST',
            headers: { ...headers(legacy), 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [meta.id] }),
        }),
        404,
        'operation_not_found',
    );
});

it('rejects symlinked session and committed files at download entrypoints', async () => {
    // A periodic sweep may intentionally fail readiness while a temporary
    // symlink is present; keep this test focused on the download guards.
    await productionApi({ sweepIntervalMs: 60_000 });
    const s = await session();
    const operation = await create(s, 1);
    expect((await upload(s, operation)).status).toBe(200);
    await diskStatus(s, 'completed');
    const id = operation.files[0].id;
    const directory = path.join(api.storage, s.sid);
    const metaResponse = await fetch(`${base(s)}/files/${id}/meta`, {
        headers: headers(s),
    });
    expect(metaResponse.status).toBe(200);
    const meta = UploadMetaSchema.parse(await metaResponse.json());
    const imageUrl = `${base(s)}/files/${id}`;
    const metaUrl = `${imageUrl}/meta`;
    const assertStorageError = async (url: string) => {
        await expectApiError(
            await fetch(url, { headers: headers(s) }),
            503,
            'storage_error',
        );
    };
    const withSymlink = async (target: string, check: () => Promise<void>) => {
        const backup = `${target}.original`;
        await fs.rename(target, backup);
        try {
            await fs.symlink(backup, target);
            await check();
        } finally {
            await fs.unlink(target);
            await fs.rename(backup, target);
        }
    };

    await withSymlink(path.join(directory, 'session.info.json'), () =>
        assertStorageError(metaUrl),
    );
    await withSymlink(path.join(directory, 'conversion.info.json'), () =>
        assertStorageError(metaUrl),
    );
    await withSymlink(path.join(directory, '.conversion-commits'), () =>
        assertStorageError(metaUrl),
    );
    await withSymlink(
        path.join(directory, '.conversion-commits', `${id}.json`),
        () => assertStorageError(metaUrl),
    );
    await withSymlink(path.join(directory, `${id}.json`), () =>
        assertStorageError(metaUrl),
    );
    await withSymlink(
        path.join(directory, meta.output.storedName),
        async () => {
            await assertStorageError(imageUrl);
            await expectApiError(
                await fetch(`${base(s)}/files/download`, {
                    method: 'POST',
                    headers: {
                        ...headers(s),
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ ids: [id] }),
                }),
                503,
                'storage_error',
            );
        },
    );
    await withSymlink(directory, () => assertStorageError(metaUrl));
    expect(await output(s, operation)).toBeInstanceOf(Buffer);
});
