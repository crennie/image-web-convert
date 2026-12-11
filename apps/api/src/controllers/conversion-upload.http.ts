import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { MIMEType } from 'node:util';
import type { Request } from 'express';
import type { Fingerprint } from '../services/conversion-storage.schema';
import { ConversionTransitionError } from '../services/conversions.service';

export const MULTIPART_FRAMING_BYTES = 64 * 1024;
const HEADER_END = Buffer.from('\r\n\r\n');
type ReadChunk = () => Promise<Buffer | undefined>;

// A rejected envelope leaves the slot retryable. A fully received file with a
// mismatched or excessive payload is rejected permanently by conversion storage.
export class MultipartFramingLimitError extends ConversionTransitionError {
    constructor() {
        super(
            'upload_limit_exceeded',
            'Multipart request exceeds slot and framing limits',
        );
    }
}

function malformed() {
    return new ConversionTransitionError(
        'invalid_request',
        'Expected one multipart file and no fields',
    );
}

function boundaryFor(contentType: string) {
    try {
        const type = new MIMEType(contentType);
        const boundary = type.params.get('boundary') ?? '';
        if (
            type.essence === 'multipart/form-data' &&
            /^[0-9A-Za-z'()+_,./:=? -]{1,70}$/.test(boundary) &&
            !boundary.endsWith(' ')
        )
            return boundary;
    } catch {
        // Treat invalid HTTP media types as request validation errors.
    }
    throw malformed();
}

// Delegate disposition, filename and header parsing to the platform using a
// fixed probe body. Only framing bytes are ever passed to formData().
async function readHeaders(
    next: ReadChunk,
    boundary: string,
    contentType: string,
) {
    const prefix = Buffer.allocUnsafe(MULTIPART_FRAMING_BYTES);
    const marker = Buffer.from('--' + boundary);
    let used = 0;
    let lineStart = 0;
    let headerStart = -1;
    for (let chunk = await next(); chunk; chunk = await next()) {
        const previous = used;
        used += chunk.copy(
            prefix,
            used,
            0,
            Math.min(chunk.length, prefix.length - used),
        );
        const header = prefix.subarray(0, used);
        if (headerStart < 0) {
            let eol = header.indexOf('\r\n', Math.max(lineStart, previous - 1));
            while (eol >= 0) {
                const line = header.subarray(lineStart, eol);
                lineStart = eol + 2;
                if (line.subarray(0, marker.length).equals(marker)) {
                    const padding = line.toString('latin1', marker.length);
                    if (/^--[ \t]*$/.test(padding)) throw malformed();
                    if (/^[ \t]*$/.test(padding)) {
                        headerStart = lineStart;
                        break;
                    }
                }
                eol = header.indexOf('\r\n', lineStart);
            }
        }
        if (headerStart >= 0) {
            const end = header.indexOf(
                HEADER_END,
                Math.max(headerStart, previous - HEADER_END.length + 1),
            );
            if (end !== -1) {
                const bodyStart = end + HEADER_END.length;
                const probe = Buffer.concat([
                    marker,
                    Buffer.from('\r\n'),
                    header.subarray(headerStart, bodyStart),
                    Buffer.from('YQ==\r\n--' + boundary + '--'),
                ]);
                let form: FormData;
                try {
                    form = await new Response(probe, {
                        headers: { 'content-type': contentType },
                    }).formData();
                } catch {
                    throw malformed();
                }
                const entry = form.values().next().value;
                if (!entry || typeof entry === 'string') throw malformed();
                return {
                    first: chunk.subarray(bodyStart - previous),
                    base64: entry.size === 1,
                };
            }
        }
        if (used === prefix.length) throw malformed();
    }
    throw malformed();
}

// A boundary line ends with optional transport padding and CRLF. A closing
// delimiter may also end at EOF. Inspect across chunks without rescanning or
// swallowing delimiter lookalikes from a valid binary file.
async function delimiterLine(next: ReadChunk, first: Buffer) {
    const consumed: Buffer[] = [];
    let chunk = first;
    let offset = 0;
    let read = 0;
    async function peek() {
        if (offset === chunk.length) {
            if (offset) consumed.push(chunk);
            chunk = (await next()) ?? Buffer.alloc(0);
            offset = 0;
        }
        return chunk[offset];
    }
    async function take(byte: number) {
        if ((await peek()) !== byte) return false;
        offset++;
        read++;
        return true;
    }
    const dash = await take(45);
    const closing = dash && (await take(45));
    if (!dash || closing) {
        let byte = await peek();
        while ((byte === 32 || byte === 9) && read < MULTIPART_FRAMING_BYTES) {
            offset++;
            read++;
            byte = await peek();
        }
        if (
            (closing && byte === undefined) ||
            ((await take(13)) && (await take(10)))
        )
            return { matched: true as const, closing };
    }
    consumed.push(chunk.subarray(0, offset));
    return { matched: false as const, consumed, rest: chunk.subarray(offset) };
}

async function* singlePart(next: ReadChunk, first: Buffer, boundary: string) {
    const delimiter = Buffer.from('\r\n--' + boundary);
    let tail: Buffer = Buffer.alloc(0);
    let chunk: Buffer | undefined = first;
    while (chunk) {
        const data: Buffer = tail.length ? Buffer.concat([tail, chunk]) : chunk;
        const at = data.indexOf(delimiter);
        if (at === -1) {
            const keepFrom = Math.max(0, data.length - delimiter.length + 1);
            if (keepFrom) yield data.subarray(0, keepFrom);
            tail = Buffer.from(data.subarray(keepFrom));
            chunk = await next();
            continue;
        }
        if (at) yield data.subarray(0, at);
        const line = await delimiterLine(
            next,
            data.subarray(at + delimiter.length),
        );
        if (line.matched) {
            if (line.closing) return;
            throw malformed(); // Second part.
        }
        yield delimiter;
        for (const bytes of line.consumed) if (bytes.length) yield bytes;
        tail = Buffer.alloc(0);
        chunk = line.rest.length ? line.rest : await next();
    }
    throw malformed();
}

// Preserve the platform parser's handling of base64 Content-Transfer-Encoding.
async function* decodedBase64(parts: AsyncIterable<Buffer>) {
    let pending = '';
    let padded = false;
    for await (const part of parts) {
        if (padded) continue;
        const encoded =
            pending + part.toString('latin1').replace(/[^0-9A-Za-z+/_=-]/g, '');
        const padding = encoded.indexOf('=');
        padded = padding >= 0;
        const end = padded ? padding : encoded.length - (encoded.length % 4);
        if (end) yield Buffer.from(encoded.slice(0, end), 'base64');
        pending = padded ? '' : encoded.slice(end);
    }
    if (pending) yield Buffer.from(pending, 'base64');
}

export async function receiveConversionUpload(
    req: Request,
    stage: string,
    maxBytes: number,
    signal: AbortSignal,
    touch: () => void,
): Promise<Fingerprint> {
    const contentType = req.header('content-type') ?? '';
    const socket = req.socket;
    const input = req.iterator({ destroyOnReturn: false });
    let received = 0;
    const next: ReadChunk = async () => {
        const { value, done } = await input.next();
        if (done) return;
        touch();
        const chunk: Buffer = value;
        received += chunk.length;
        if (received > maxBytes + MULTIPART_FRAMING_BYTES)
            throw new MultipartFramingLimitError();
        return chunk;
    };
    const hash = createHash('sha256');
    let bytes = 0;
    const abort = () => {
        if (!req.complete) socket?.destroy();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
        signal.throwIfAborted();
        await pipeline(
            async function* () {
                const boundary = boundaryFor(contentType);
                const { first, base64 } = await readHeaders(
                    next,
                    boundary,
                    contentType,
                );
                const parts = singlePart(next, first, boundary);
                for await (const chunk of base64
                    ? decodedBase64(parts)
                    : parts) {
                    bytes += chunk.length;
                    hash.update(chunk);
                    yield chunk;
                }
            },
            createWriteStream(stage, { flags: 'wx', mode: 0o600 }),
            { signal },
        );
        // Include the epilogue in the raw transport budget and wait for EOF
        // before the API can publish or release its upload admission.
        while (await next()) {
            /* drain */
        }
        return { bytes, sha256: hash.digest('hex') };
    } catch (error) {
        if (
            error instanceof ConversionTransitionError &&
            error.type === 'invalid_request'
        ) {
            // Normal 400 responses stay deliverable for complete malformed bodies.
            try {
                while (await next()) {
                    /* drain bounded remainder */
                }
            } catch (drainError) {
                if (!req.complete) socket?.destroy();
                if (drainError instanceof MultipartFramingLimitError)
                    throw drainError;
                throw new ConversionTransitionError(
                    'upload_error',
                    'Upload was interrupted',
                );
            }
            throw error;
        }
        if (!req.complete) socket?.destroy();
        if (error instanceof ConversionTransitionError) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        if (
            signal.aborted ||
            code === 'ERR_STREAM_PREMATURE_CLOSE' ||
            code === 'ECONNRESET'
        )
            throw new ConversionTransitionError(
                'upload_error',
                'Upload was interrupted',
            );
        throw error;
    } finally {
        signal.removeEventListener('abort', abort);
        await input.return?.();
    }
}

/** Startup only, before HTTP admissions. These uniquely named request directories
 * cannot contain authoritative inputs/results; a crash never acknowledges them. */
export async function recoverConversionRequestStaging(
    root: string,
): Promise<void> {
    await fs.mkdir(root, { recursive: true });
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        if (
            entry.isDirectory() &&
            /^conversion-[A-Za-z0-9]{6}$/.test(entry.name)
        )
            await fs.rm(path.join(root, entry.name), {
                recursive: true,
                force: true,
            });
    }
}
