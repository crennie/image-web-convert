import { spawn } from 'node:child_process';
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
                "require('node:fs').writeSync(1, 'started');",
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
                const output = child?.stdout as Socket | undefined;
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
