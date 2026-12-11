import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import {
    ImageMimeTypeSchema,
    OutputMimeTypeSchema,
} from '@image-web-convert/schemas';
import { z } from 'zod';
import type {
    OutputDestination,
    ProcessInput,
    ProcessOutput,
    StagedProcessOutput,
} from './image.service';
import { ConversionStorageIoError } from './conversion-storage.service';
import { ConversionTransitionError } from './conversions.service';

const maxOutputBytes = 128 * 1024 * 1024;
export async function checkImageWorkerInstallation(): Promise<void> {
    await fs.access(path.join(__dirname, 'image-worker.js'), constants.R_OK);
    if (process.platform === 'linux')
        await fs.access('/bin/sh', constants.X_OK);
}

const positiveInteger = z.number().int().positive();
const metadataSchema = z.object({
    outputMime: OutputMimeTypeSchema,
    info: z.object({
        width: positiveInteger,
        height: positiveInteger,
        sizeBytes: positiveInteger.max(maxOutputBytes),
        colorSpace: z.literal('srgb'),
        animated: z.literal(false),
        exifStripped: z.literal(true),
    }),
    inputMeta: z.object({
        mime: ImageMimeTypeSchema,
        width: positiveInteger,
        height: positiveInteger,
        pages: positiveInteger,
        hasAlpha: z.boolean(),
    }),
});

async function collect(stream: Readable, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > limit) throw new Error('Encoder output exceeds its budget');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, bytes);
}

async function stagingIO<T>(action: () => Promise<T>): Promise<T> {
    try {
        return await action();
    } catch (cause) {
        if (
            ['ENOSPC', 'EDQUOT'].includes(
                (cause as NodeJS.ErrnoException).code ?? '',
            )
        )
            throw new ConversionTransitionError(
                'conversion_capacity_exceeded',
                'Insufficient storage for converted output',
            );
        throw new ConversionStorageIoError(
            'Unable to stage converted output',
            cause,
        );
    }
}

async function stageOutput(
    stream: Readable,
    declaredBytes: number,
    destination: OutputDestination,
    signal?: AbortSignal,
) {
    await destination.reserve(declaredBytes);
    signal?.throwIfAborted();
    const handle = await stagingIO(() =>
        fs.open(destination.stage, 'wx', 0o600),
    );
    try {
        try {
            let bytes = 0;
            const hash = createHash('sha256');
            for await (const chunk of stream) {
                signal?.throwIfAborted();
                bytes += chunk.length;
                if (bytes > declaredBytes)
                    throw new Error('Oversized encoder result');
                await stagingIO(() => handle.writeFile(chunk));
                hash.update(chunk);
            }
            if (bytes !== declaredBytes)
                throw new Error('Incomplete encoder result');
            await stagingIO(() => handle.sync());
            return { bytes, sha256: hash.digest('hex') };
        } finally {
            await stagingIO(() => handle.close());
        }
    } catch (error) {
        await fs.unlink(destination.stage).catch((cause) => {
            throw new ConversionStorageIoError(
                'Unable to discard partial output',
                cause,
            );
        });
        throw error;
    }
}

export function runImageWorker(
    input: ProcessInput,
    entry?: string,
): Promise<ProcessOutput>;
export function runImageWorker(
    input: ProcessInput,
    entry: string | undefined,
    destination: OutputDestination,
): Promise<StagedProcessOutput>;
export async function runImageWorker(
    input: ProcessInput,
    entry = path.join(__dirname, 'image-worker.js'),
    destination?: OutputDestination,
): Promise<ProcessOutput | StagedProcessOutput> {
    const {
        inputPath,
        signal,
        outputMime,
        options,
        timeoutSeconds = 120,
    } = input;
    const source = await fs.open(
        inputPath,
        constants.O_RDONLY |
            (constants.O_NOFOLLOW ?? 0) |
            (constants.O_NONBLOCK ?? 0),
    );
    try {
        if (!(await source.stat()).isFile())
            throw new Error('Encoder input must be a regular file');
        signal?.throwIfAborted();
        // Only constants and positional arguments reach the shell. Both execs
        // preserve the direct API -> encoder parent relationship. Failing to
        // apply a limit or privilege setting stops the job before decoding.
        const nodeArgs = [
            '--disable-wasm-trap-handler',
            '--max-old-space-size=256',
            entry,
            String(process.pid),
            JSON.stringify({ outputMime, options, timeoutSeconds }),
        ];
        const linux = process.platform === 'linux';
        const launcherArgs = linux
            ? [
                  '-c',
                  'ulimit -c 0 && ulimit -v 2097152 && ulimit -t "$1" && shift || exit 1\n' +
                      'if [ -x /usr/bin/setpriv ]; then exec /usr/bin/setpriv --no-new-privs --pdeathsig KILL ' +
                      (process.getuid?.() === 0
                          ? '--clear-groups --regid=65534 --reuid=65534 '
                          : '') +
                      '-- "$@" kernel; fi\nexec "$@" supervised',
                  'image-worker',
                  String(timeoutSeconds),
                  process.execPath,
                  ...nodeArgs,
              ]
            : [...nodeArgs, 'supervised'];
        const child = spawn(
            linux ? '/bin/sh' : process.execPath,
            launcherArgs,
            {
                cwd: path.dirname(entry),
                env: {
                    MALLOC_ARENA_MAX: '2',
                    UV_THREADPOOL_SIZE: '2',
                    ...(process.platform === 'win32'
                        ? { SystemRoot: process.env.SystemRoot }
                        : {}),
                },
                stdio: [source.fd, 'pipe', 'ignore', 'pipe', 'pipe'],
            },
        );
        // Attach immediately: Node drains otherwise unread child pipes on exit.
        // This bounded stream backpressures stdout while the parent inspects
        // metadata and waits for the disk reservation.
        const stdout = child.stdout as Readable;
        const stream = new PassThrough();
        stdout.pipe(stream);
        stdout.on('error', (cause) => stream.destroy(cause));
        stream.on('error', () => {
            // Keep an early pipe error for the async iterator during admission.
        });
        (child.stdio[4] as Readable).resume();
        const abort = () => {
            child.kill('SIGKILL');
        };
        const closed = new Promise<number | null>((resolve) => {
            // A spawn error is also followed by close with a failing code.
            let failed = false;
            child.on('error', () => {
                failed = true;
            });
            child.once('close', (code) => resolve(failed ? null : code));
        });
        signal?.addEventListener('abort', abort, { once: true });
        let staged = false;
        try {
            const raw = await collect(child.stdio[3] as Readable, 4096);
            signal?.throwIfAborted();
            if (!raw.length) throw new Error('Encoder failed');
            const meta = metadataSchema.parse(JSON.parse(raw.toString('utf8')));
            if (
                meta.outputMime !== outputMime ||
                (options?.maxDimension &&
                    Math.max(meta.info.width, meta.info.height) >
                        options.maxDimension) ||
                (options?.limitInputPixels &&
                    meta.inputMeta.width * meta.inputMeta.height >
                        options.limitInputPixels)
            )
                throw new Error('Invalid encoder result');
            const size = meta.info.sizeBytes;
            let result: ProcessOutput | StagedProcessOutput;
            if (destination) {
                const fingerprint = await stageOutput(
                    stream,
                    size,
                    destination,
                    signal,
                );
                staged = true;
                result = { ...meta, stage: destination.stage, fingerprint };
            } else {
                const buffer = await collect(stream, size);
                if (buffer.length !== size)
                    throw new Error('Incomplete encoder result');
                result = { ...meta, buffer };
            }
            if ((await closed) !== 0) throw new Error('Encoder failed');
            signal?.throwIfAborted();
            return result;
        } catch (error) {
            if (staged && destination)
                await fs.unlink(destination.stage).catch((cause) => {
                    throw new ConversionStorageIoError(
                        'Unable to discard encoder output',
                        cause,
                    );
                });
            throw error;
        } finally {
            signal?.removeEventListener('abort', abort);
            if (child.exitCode === null && child.signalCode === null) abort();
            stdout.destroy();
            stream.destroy();
            // On an oversized or interrupted result, release the runtime's
            // worker lease only after the child and its pipes have closed.
            await closed;
        }
    } finally {
        await source.close();
    }
}
