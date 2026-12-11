import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, open } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
    ImageMimeTypeSchema,
    OutputMimeTypeSchema,
} from '@image-web-convert/schemas';
import { z } from 'zod';
import type { ProcessInput, ProcessOutput } from './image.service';

const maxOutputBytes = 128 * 1024 * 1024;
export async function checkImageWorkerInstallation(): Promise<void> {
    await access(path.join(__dirname, 'image-worker.js'), constants.R_OK);
    if (process.platform === 'linux') await access('/bin/sh', constants.X_OK);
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

export async function runImageWorker(
    input: ProcessInput,
    entry = path.join(__dirname, 'image-worker.js'),
): Promise<ProcessOutput> {
    const {
        inputPath,
        signal,
        outputMime,
        options,
        timeoutSeconds = 120,
    } = input;
    const source = await open(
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
        try {
            const [status, buffer, raw] = await Promise.all([
                closed,
                collect(child.stdout as Readable, maxOutputBytes),
                collect(child.stdio[3] as Readable, 4096),
            ]);
            signal?.throwIfAborted();
            if (status !== 0) throw new Error('Encoder failed');
            const meta = metadataSchema.parse(JSON.parse(raw.toString('utf8')));
            if (
                meta.outputMime !== outputMime ||
                meta.info.sizeBytes !== buffer.length ||
                (options?.maxDimension &&
                    Math.max(meta.info.width, meta.info.height) >
                        options.maxDimension) ||
                (options?.limitInputPixels &&
                    meta.inputMeta.width * meta.inputMeta.height >
                        options.limitInputPixels)
            )
                throw new Error('Invalid encoder result');
            return { ...meta, buffer };
        } finally {
            signal?.removeEventListener('abort', abort);
            if (child.exitCode === null && child.signalCode === null) abort();
            // On an oversized or interrupted result, release the runtime's
            // worker lease only after the child and its pipes have closed.
            await closed;
        }
    } finally {
        await source.close();
    }
}
