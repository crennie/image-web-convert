// Test-only executable. All HTTP/storage/encoding behavior is production code;
// IPC gates only when an encoder invocation may proceed. Never shipped by api:build.
import path from 'node:path';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { createApp } from '../../../api/src/app';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { createConversionRuntime } from '../../../api/src/services/conversion-runtime.service';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { runImageWorker } from '../../../api/src/services/image-worker.service';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { recoverConversionRequestStaging } from '../../../api/src/controllers/conversion-upload.http';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { ownStorageForProcess } from '../../../api/src/services/storage-ownership';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { UPLOAD_DIR } from '../../../api/src/services/storage.paths';

let calls = 0;
let gate: { at: number; release(): void; wait: Promise<void> } | undefined;
process.on(
    'message',
    (message: { command: string; after?: number; id: number }) => {
        if (message.command === 'hold') {
            if (gate) throw new Error('A conversion gate is already armed');
            let release!: () => void;
            const wait = new Promise<void>((resolve) => {
                release = resolve;
            });
            gate = { at: calls + (message.after ?? 1), release, wait };
        } else if (message.command === 'release') {
            gate?.release();
            gate = undefined;
        }
        process.send?.({ id: message.id });
    },
);
const runtime = createConversionRuntime({
    convert: async (input, destination) => {
        calls++;
        if (gate?.at === calls) {
            process.send?.({ event: 'held' });
            await gate.wait;
        }
        return runImageWorker(
            input,
            path.resolve('apps/api/dist/image-worker.js'),
            destination,
        );
    },
});
const incoming = process.env.UPLOAD_TMP_DIR;
if (!incoming) throw new Error('Test upload directory is required');
await ownStorageForProcess(UPLOAD_DIR);
await recoverConversionRequestStaging(incoming);
await runtime.start();
const app = await createApp({ conversions: runtime });
app.locals.setReady(true);
const server = app.listen(Number(process.env.PORT), '127.0.0.1');
let stopping = false;
async function stop() {
    if (stopping) return;
    stopping = true;
    gate?.release();
    const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
    );
    const result = await runtime.stop();
    await closed;
    process.exit(result.drained ? 0 : 1);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
