import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Request } from 'express';
import { receiveConversionUpload } from '../controllers/conversion-upload.http';

const type = 'multipart/form-data; boundary="batch"';
const header =
    'Content-Disposition: form-data; name="file"; filename="sample.png"';
let directory: string;

beforeEach(async () => {
    await fs.mkdir('tmp', { recursive: true });
    directory = await fs.mkdtemp(path.resolve('tmp/stream-upload-'));
});
afterEach(() => fs.rm(directory, { recursive: true, force: true }));

async function receive(
    body: string,
    options: { width?: number; type?: string; max?: number } = {},
) {
    const raw = Buffer.from(body, 'latin1');
    const chunks: Buffer[] = [];
    for (let i = 0; i < raw.length; i += options.width ?? 3)
        chunks.push(raw.subarray(i, i + (options.width ?? 3)));
    const req = Object.assign(Readable.from(chunks), {
        header: () => options.type ?? type,
        complete: true,
    });
    return receiveConversionUpload(
        req as unknown as Request,
        path.join(directory, 'stage'),
        options.max ?? raw.length,
        new AbortController().signal,
        () => undefined,
    );
}
it.each([1, 2, 7, 64])(
    'preserves binary delimiter lookalikes across %s-byte fragments',
    async (width) => {
        const payload = Buffer.from(
            '\u0000\u00ff\r\n--batch--X\r\n--batchZ\r\n--batch-\r\n--batch-----\r\n--batch \tX\r\n--batch\rX',
            'latin1',
        );
        const body =
            'preamble\r\n--batch \t\r\n' +
            header +
            '\r\n\r\n' +
            payload.toString('latin1') +
            '\r\n--batch-- \t\r\nepilogue';
        expect(await receive(body, { width })).toEqual({
            bytes: payload.length,
            sha256: createHash('sha256').update(payload).digest('hex'),
        });
        expect(await fs.readFile(path.join(directory, 'stage'))).toEqual(
            payload,
        );
        expect(
            (await fs.stat(path.join(directory, 'stage'))).mode & 0o777,
        ).toBe(0o600);
    },
);
it('accepts an empty file with a closing boundary at EOF', async () => {
    expect(
        await receive('--batch\r\n' + header + '\r\n\r\n\r\n--batch--', {
            width: 1,
        }),
    ).toMatchObject({ bytes: 0 });
});
it.each(['ZmlsZSBieXRlcw==', 'ZmlsZSBieXRlcw'])(
    'decodes base64 transfer encoding across chunks',
    async (encoded) => {
        const body =
            '--batch\r\n' +
            header +
            '\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
            encoded +
            '\r\n--batch--';
        expect(await receive(body, { width: 1 })).toMatchObject({ bytes: 10 });
        expect(await fs.readFile(path.join(directory, 'stage'), 'utf8')).toBe(
            'file bytes',
        );
    },
);
it.each([
    ['text/plain', 'data'],
    ['not a media type', 'data'],
    [type, 'preamble--batch\r\n' + header + '\r\n\r\nx\r\n--batch--'],
    [type, '--batch--\r\n--batch\r\n' + header + '\r\n\r\nx\r\n--batch--'],
    [type, '--batch\r\nnot-a-header\r\n\r\nx\r\n--batch--'],
    [
        type,
        '--batch\r\nContent-Disposition: form-data; name="text"\r\n\r\nx\r\n--batch--',
    ],
    [
        type,
        '--batch\r\n' +
            header +
            '\r\n\r\nx\r\n--batch \t\r\n' +
            header +
            '\r\n\r\nx\r\n--batch--',
    ],
    [type, '--batch\r\n' + header + '\r\n\r\nunterminated'],
])('rejects malformed envelopes and extra parts %#', async (type, body) => {
    await expect(receive(body, { type, width: 1 })).rejects.toMatchObject({
        type: 'invalid_request',
    });
});
it('bounds the part header and includes the epilogue in the transport budget', async () => {
    await expect(
        receive('--batch\r\n' + 'a'.repeat(65536), { width: 32768 }),
    ).rejects.toMatchObject({ type: 'invalid_request' });
    await fs.unlink(path.join(directory, 'stage'));
    await expect(
        receive(
            '--batch\r\n' +
                header +
                '\r\n\r\n1\r\n--batch--\r\n' +
                'a'.repeat(65536),
            { max: 1, width: 1024 },
        ),
    ).rejects.toMatchObject({ type: 'upload_limit_exceeded' });
});
