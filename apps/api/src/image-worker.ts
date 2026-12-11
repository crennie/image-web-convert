import { closeSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import type { ProcessInput } from './services/image.service';

async function encode({ outputMime, options, timeoutSeconds }: ProcessInput) {
    const [{ default: sharp }, { encodeImage }] = await Promise.all([
        import('sharp'),
        import('./services/image.service.js'),
    ]);
    sharp.concurrency(1);
    const { buffer, ...metadata } = await encodeImage(
        readFileSync(0),
        outputMime,
        options,
        timeoutSeconds,
    );
    writeFileSync(3, JSON.stringify(metadata));
    // The API reserves the exact encoded size before consuming stdout.
    closeSync(3);
    await new Promise<void>((resolve, reject) =>
        process.stdout.write(buffer, (error) =>
            error ? reject(error) : resolve(),
        ),
    );
}

async function main() {
    if (!isMainThread) return encode(workerData);
    if (process.getuid?.() === 0) {
        if (!process.setgroups || !process.setgid || !process.setuid)
            throw new Error('Unable to drop encoder privileges');
        process.setgroups([]);
        process.setgid(65534);
        process.setuid(65534);
    }
    // Catch an API that exited even before our launcher had armed its guard.
    if (process.ppid !== Number(process.argv[2])) throw new Error();
    const input = JSON.parse(process.argv[3]) as ProcessInput;
    if (process.argv[4] === 'kernel') return encode(input);

    // A dedicated pipe closes when the API exits. Keep this thread responsive
    // while the codec thread is in native code. A fixed byte avoids parsing
    // arbitrary IPC messages in the API.
    const heartbeat = Buffer.alloc(1);
    const checkParent = () => {
        try {
            writeSync(4, heartbeat);
        } catch {
            process.kill(process.pid, 'SIGKILL');
        }
    };
    checkParent();
    const watchdog = setInterval(checkParent, 250);
    try {
        const worker = new Worker(__filename, { workerData: input });
        await new Promise<void>((resolve, reject) => {
            worker.once('error', reject);
            worker.once('exit', (code) =>
                code === 0 ? resolve() : reject(new Error()),
            );
        });
    } finally {
        clearInterval(watchdog);
    }
}

void main().catch(() => {
    // The API supplies a stable public error. Decoder diagnostics can contain
    // internal paths and must not be returned to the browser.
    process.exitCode = 1;
});
