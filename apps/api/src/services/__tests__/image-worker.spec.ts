import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import type { Socket } from 'node:net';
import path from 'node:path';
import { runImageWorker } from '../image-worker.service';

vi.mock('node:child_process', { spy: true });

beforeAll(() => fs.mkdir(path.resolve('tmp'), { recursive: true }));

it('reaps a blocked encoder before releasing the caller on deadline', async () => {
    const directory = await fs.mkdtemp(path.resolve('tmp/image-worker-'));
    const entry = path.join(directory, 'encoder.cjs');
    const stop = new AbortController();
    try {
        // The unprivileged child only needs read access to the test script.
        await fs.chmod(directory, 0o755);
        await fs.writeFile(
            entry,
            [
                "require('node:fs').writeSync(3, 'started');",
                'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);',
            ].join('\n'),
            { mode: 0o644 },
        );
        const work = runImageWorker(
            { inputPath: entry, outputMime: 'image/webp', signal: stop.signal },
            entry,
        );
        const rejected = expect(work).rejects.toThrow();
        await vi.waitFor(
            () => {
                const child = vi.mocked(spawn).mock.results.at(-1)?.value;
                const output = child?.stdio[3] as Socket | undefined;
                expect(output?.bytesRead).toBeGreaterThan(0);
            },
            { timeout: 5000 },
        );
        stop.abort();
        await rejected;
        const child = vi.mocked(spawn).mock.results.at(-1)?.value;
        expect(child?.signalCode).toBe('SIGKILL');
    } finally {
        stop.abort();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

it('rejects a child crash and malformed result before publication', async () => {
    const directory = await fs.mkdtemp(path.resolve('tmp/image-worker-'));
    const entry = path.join(directory, 'encoder.cjs');
    const input = { inputPath: entry, outputMime: 'image/webp' } as const;
    try {
        await fs.chmod(directory, 0o755);
        await fs.writeFile(entry, 'process.exitCode = 1;', { mode: 0o644 });
        await expect(runImageWorker(input, entry)).rejects.toThrow(
            'Encoder failed',
        );
        await fs.writeFile(entry, "require('node:fs').writeSync(3, '{}');");
        await expect(runImageWorker(input, entry)).rejects.toThrow();
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
});

describe('parent-owned encoder staging', () => {
    const bytes = 256 * 1024;
    let dir: string;
    let entry: string;
    let stage: string;
    beforeEach(async () => {
        dir = await fs.mkdtemp(path.resolve('tmp/image-worker-'));
        await fs.chmod(dir, 0o755);
        entry = path.join(dir, 'encoder.cjs');
        stage = path.join(dir, 'stage');
    });
    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(dir, { recursive: true, force: true });
    });
    function writeWorker(
        length = bytes,
        outputMime = 'image/webp',
        exitCode = 0,
        declared = bytes,
    ) {
        const metadata = {
            outputMime,
            info: {
                width: 1,
                height: 1,
                sizeBytes: declared,
                colorSpace: 'srgb',
                animated: false,
                exifStripped: true,
            },
            inputMeta: {
                mime: 'image/png',
                width: 1,
                height: 1,
                pages: 1,
                hasAlpha: false,
            },
        };
        return fs.writeFile(
            entry,
            [
                "const fs = require('node:fs');",
                `fs.writeFileSync(3, JSON.stringify(${JSON.stringify(metadata)}));`,
                'fs.closeSync(3);',
                `process.stdout.write(Buffer.alloc(${length}, 7));`,
                `process.exitCode = ${exitCode};`,
            ].join('\n'),
            { mode: 0o644 },
        );
    }
    function run(
        reserve: (size: number) => Promise<void> = async () => undefined,
    ) {
        return runImageWorker(
            { inputPath: entry, outputMime: 'image/webp' },
            entry,
            { stage, reserve },
        );
    }
    it('reserves the validated size and writes a private file with its digest', async () => {
        await writeWorker();
        const reserve = vi.fn(async () => {
            await expect(fs.stat(stage)).rejects.toMatchObject({
                code: 'ENOENT',
            });
        });
        const result = await run(reserve);
        expect(reserve).toHaveBeenCalledWith(bytes);
        expect(result).not.toHaveProperty('buffer');
        const content = await fs.readFile(stage);
        expect(content.equals(Buffer.alloc(bytes, 7))).toBe(true);
        expect((await fs.stat(stage)).mode & 0o777).toBe(0o600);
        expect(result.fingerprint).toEqual({
            bytes,
            sha256: createHash('sha256').update(content).digest('hex'),
        });
    });

    it('preserves a small complete result if the child exits during disk admission', async () => {
        await writeWorker(40, 'image/webp', 0, 40);
        const result = await run(async () => {
            await new Promise((resolve) => setTimeout(resolve, 80));
        });
        expect(result.fingerprint.bytes).toBe(40);
        expect((await fs.readFile(stage)).equals(Buffer.alloc(40, 7))).toBe(
            true,
        );
    });

    it.each([bytes - 1, bytes + 1])(
        'discards an output with an unexpected byte count (%s)',
        async (length) => {
            await writeWorker(length);
            await expect(run()).rejects.toThrow('encoder result');
            await expect(fs.stat(stage)).rejects.toMatchObject({
                code: 'ENOENT',
            });
        },
    );

    it('discards output from a child that fails after sending it', async () => {
        await writeWorker(bytes, 'image/webp', 1);
        await expect(run()).rejects.toThrow('Encoder failed');
        await expect(fs.stat(stage)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('validates the MIME before reserving or writing', async () => {
        await writeWorker(bytes, 'image/jpeg');
        const reserve = vi.fn();
        await expect(run(reserve)).rejects.toThrow('Invalid encoder result');
        expect(reserve).not.toHaveBeenCalled();
        await expect(fs.stat(stage)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.each([
        ['ENOSPC', 'conversion_capacity_exceeded'],
        ['EDQUOT', 'conversion_capacity_exceeded'],
        ['EIO', 'storage_error'],
    ])(
        'discards partial output and classifies a staging %s',
        async (code, type) => {
            await writeWorker();
            const open = fs.open.bind(fs);
            vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
                const handle = await open(...args);
                if (args[0] === stage)
                    vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(
                        Object.assign(new Error('disk'), { code }),
                    );
                return handle;
            });
            await expect(run()).rejects.toMatchObject({ type });
            await expect(fs.stat(stage)).rejects.toMatchObject({
                code: 'ENOENT',
            });
        },
    );
});
