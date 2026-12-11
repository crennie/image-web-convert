import fs from 'node:fs/promises';
import { ReadStream } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { DEFAULT_SESSION_IMAGE_CONFIG } from '@image-web-convert/schemas';
import {
    createConversionStorage,
    ConversionStorageError,
    isStorageIoFailure,
} from '../conversion-storage.service';
import { conversionStoragePaths } from '../storage.paths';
import {
    createConversionOperation,
    conversionSnapshot,
    ConversionTransitionError,
    finishConversionFile,
    rejectConversionUpload,
    requestConversionStop,
    startConversionFile,
} from '../conversions.service';
import { processImageToMimeType, type ProcessOutput } from '../image.service';

const sid = 'session-1';
const oid = 'operation-1';
let directory: string;
let root: string;
let clock: Date;
let store: ReturnType<typeof createConversionStorage>;
let locations: ReturnType<typeof conversionStoragePaths>;
let requestNumber: number;
const initialTime = '2026-09-08T12:00:00.000Z';
const expiry = '2026-09-08T12:15:00.000Z';
const diskFailure = () =>
    Object.assign(new Error('Injected disk failure'), { code: 'EIO' });

it('isolates a malformed operation path without treating it as a storage outage', async () => {
    await create();
    vi.spyOn(fs, 'lstat').mockRejectedValueOnce(
        Object.assign(new Error('Invalid path component'), { code: 'ENOTDIR' }),
    );
    const failure = await store.read(sid, oid).then(
        () => null,
        (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ConversionStorageError);
    expect(isStorageIoFailure(failure)).toBe(false);
});

beforeEach(async () => {
    await fs.mkdir(path.resolve('tmp'), { recursive: true });
    directory = await fs.mkdtemp(path.resolve('tmp/conversion-storage-'));
    root = path.join(directory, 'uploads');
    clock = new Date(initialTime);
    store = createConversionStorage({ root, now: () => clock });
    locations = conversionStoragePaths(sid, root);
    requestNumber = 0;
});

afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
});

async function create(count = 2, bytes = 4) {
    return store.create(
        createConversionOperation(
            {
                requestId: 'request-1',
                options: { outputMime: 'image/webp' },
                files: Array.from({ length: count }, (_, i) => ({
                    clientId: `client-${i}`,
                    name: `${i}.png`,
                    sizeBytes: bytes,
                })),
            },
            {
                id: oid,
                sessionId: sid,
                fileIds: Array.from({ length: count }, (_, i) => `file-${i}`),
                expiresAt: expiry,
                limits: DEFAULT_SESSION_IMAGE_CONFIG,
                now: clock,
            },
        ),
    );
}

async function requestFile(contents: Buffer = Buffer.from('data')) {
    const file = path.join(directory, `request-${++requestNumber}`);
    await fs.writeFile(file, contents);
    return file;
}

async function upload(fileId: string, contents?: Buffer) {
    return store.acceptUpload(sid, oid, fileId, await requestFile(contents));
}

async function ready(count = 2) {
    await create(count);
    for (let i = 0; i < count; i++) await upload(`file-${i}`);
    return store.read(sid, oid);
}

async function start(fileId = 'file-0') {
    return store.update(sid, oid, (operation) =>
        startConversionFile(operation, fileId, clock),
    );
}

const processed = (): ProcessOutput => ({
    buffer: Buffer.from('converted'),
    outputMime: 'image/webp',
    info: {
        width: 1,
        height: 1,
        sizeBytes: 9,
        colorSpace: 'srgb',
        animated: false,
        exifStripped: true,
    },
    inputMeta: { mime: 'image/png', width: 1, height: 1 },
});

function failRenameTo(target: string) {
    const original = fs.rename.bind(fs);
    return vi
        .spyOn(fs, 'rename')
        .mockImplementation(async (source, destination) => {
            if (destination === target) throw diskFailure();
            return original(source, destination);
        });
}

async function absent(target: string) {
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
}

describe('durable conversion records', () => {
    it('distinguishes an empty root from a root lost after startup', async () => {
        await fs.mkdir(root);
        expect(await store.listSessions()).toEqual([]);
        await fs.rename(root, path.join(directory, 'moved-uploads'));
        await expect(store.listSessions()).rejects.toMatchObject({
            type: 'storage_error',
            cause: { code: 'ENOENT' },
        });
    });

    it('tags an unlabelled session discovery stat failure as storage I/O', async () => {
        await create(1);
        const stat = fs.stat.bind(fs);
        vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
            if (target === locations.info)
                throw new Error('Unlabelled disk failure');
            return stat(target);
        });
        const failure = await store.listSessions().then(
            () => null,
            (error: unknown) => error,
        );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
    });

    it('keeps a malformed session discovery path isolated from storage I/O', async () => {
        await create(1);
        const stat = fs.stat.bind(fs);
        vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
            if (target === locations.info)
                throw Object.assign(new Error('Invalid path'), {
                    code: 'ENOTDIR',
                });
            return stat(target);
        });
        const failure = await store.listSessions().then(
            () => null,
            (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ConversionStorageError);
        expect(isStorageIoFailure(failure)).toBe(false);
    });

    it('keeps conversion directories and artifacts private, including reused directories', async () => {
        for (const directory of [
            root,
            locations.directory,
            locations.inputs,
            locations.staging,
            locations.receipts,
        ]) {
            await fs.mkdir(directory, { recursive: true });
            await fs.chmod(directory, 0o755);
        }
        await create(1);
        for (const directory of [
            root,
            locations.directory,
            locations.inputs,
            locations.staging,
            locations.receipts,
        ]) {
            expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
        }
        expect((await fs.stat(locations.info)).mode & 0o777).toBe(0o600);

        const source = await requestFile();
        await fs.chmod(source, 0o644);
        await store.acceptUpload(sid, oid, 'file-0', source);
        expect((await fs.stat(locations.input('file-0'))).mode & 0o777).toBe(
            0o600,
        );
        await start();
        await store.commitOutput(sid, oid, 'file-0', processed());
        for (const file of [
            locations.info,
            locations.output('file-0', 'image/webp'),
            locations.meta('file-0'),
            locations.receipt('file-0'),
        ]) {
            expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
        }

        await fs.chmod(locations.directory, 0o755);
        await fs.chmod(locations.receipts, 0o755);
        const olderFiles = [
            locations.info,
            locations.output('file-0', 'image/webp'),
            locations.meta('file-0'),
            locations.receipt('file-0'),
        ];
        for (const file of olderFiles) await fs.chmod(file, 0o644);
        const outside = path.join(directory, 'outside');
        await fs.writeFile(outside, 'keep');
        await fs.chmod(outside, 0o644);
        const link = path.join(locations.staging, 'old-link');
        await fs.symlink(outside, link);
        await store.recoverAfterRestart(sid);
        expect((await fs.stat(locations.directory)).mode & 0o777).toBe(0o700);
        expect((await fs.stat(locations.receipts)).mode & 0o777).toBe(0o700);
        for (const file of olderFiles)
            expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
        expect((await fs.stat(outside)).mode & 0o777).toBe(0o644);
    });

    it('round-trips an operation across independent instances without persisting counts', async () => {
        const created = await create();
        const reloaded = await createConversionStorage({ root }).read(sid, oid);
        expect(reloaded).toEqual(created);
        expect(
            JSON.parse(await fs.readFile(locations.info, 'utf8')).operation,
        ).not.toHaveProperty('counts');
        expect(conversionSnapshot(reloaded.operation)).not.toHaveProperty(
            'inputs',
        );
        await expect(store.read(sid, 'other-operation')).rejects.toMatchObject({
            type: 'operation_not_found',
        });
        await expect(store.read('other-session', oid)).rejects.toMatchObject({
            type: 'operation_not_found',
        });
        await expect(store.read('../outside', oid)).rejects.toThrow();
    });

    it('allows only one operation creation per session, across instances', async () => {
        const first = await create();
        const otherStore = createConversionStorage({ root });
        await expect(
            otherStore.create({ ...first.operation, id: 'second-operation' }),
        ).rejects.toMatchObject({ type: 'conversion_conflict' });
        expect((await store.read(sid)).operation.id).toBe(oid);
    });

    it('tags an unlabelled existing-operation stat failure without creating a record', async () => {
        const stat = fs.stat.bind(fs);
        const spy = vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
            if (target === locations.info)
                throw new Error('Unlabelled disk failure');
            return stat(target);
        });
        const failure = await create(1).then(
            () => null,
            (error: unknown) => error,
        );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        spy.mockRestore();
        await absent(locations.info);
    });

    it('tags an unlabelled operation-directory sync failure without publishing a record', async () => {
        vi.spyOn(fs, 'open').mockRejectedValueOnce(
            new Error('Unlabelled disk failure'),
        );
        const failure = await create(1).then(
            () => null,
            (error: unknown) => error,
        );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        await absent(locations.info);
    });

    it('distinguishes corrupt state and I/O errors from not-found', async () => {
        await create();
        await fs.writeFile(locations.info, '{partial');
        await expect(store.read(sid)).rejects.toBeInstanceOf(
            ConversionStorageError,
        );
        vi.spyOn(fs, 'readFile').mockRejectedValueOnce(diskFailure());
        await expect(store.read(sid)).rejects.toThrow(
            'Unable to read operation',
        );
    });

    it('does not publish a short operation record write', async () => {
        const writeFile = fs.writeFile.bind(fs);
        vi.spyOn(fs, 'writeFile').mockImplementation(
            async (target, data, options) => {
                if (String(target).startsWith(`${locations.info}.`))
                    return writeFile(
                        target,
                        (data as Buffer).subarray(0, 8),
                        options,
                    );
                return writeFile(target, data, options);
            },
        );
        const failure = await create(1).then(
            () => null,
            (error: unknown) => error,
        );
        expect(failure).toMatchObject({
            message:
                'Unable to persist operation; reread or recover before continuing',
        });
        expect(isStorageIoFailure(failure)).toBe(true);
        await absent(locations.info);
        expect(await fs.readdir(locations.directory)).not.toContain(
            'conversion.info.json',
        );
    });

    it('tags an unlabelled snapshot rename failure while keeping the old record', async () => {
        await create(1);
        const original = await fs.readFile(locations.info, 'utf8');
        const rename = fs.rename.bind(fs);
        vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
            if (target === locations.info)
                throw new Error('Unlabelled disk failure');
            return rename(source, target);
        });
        const failure = await upload('file-0').then(
            () => null,
            (error: unknown) => error,
        );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(await fs.readFile(locations.info, 'utf8')).toBe(original);
    });

    it('tags an unlabelled snapshot cleanup failure after publication', async () => {
        const unlink = fs.unlink.bind(fs);
        vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
            if (String(target).startsWith(`${locations.info}.`))
                throw new Error('Unlabelled disk failure');
            return unlink(target);
        });
        const failure = await create(1).then(
            () => null,
            (error: unknown) => error,
        );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect((await store.read(sid)).operation.id).toBe(oid);
    });

    it.each(['version', 'association', 'lifecycle', 'input'])(
        'rejects invalid persisted %s',
        async (kind) => {
            await ready(1);
            const raw = JSON.parse(await fs.readFile(locations.info, 'utf8'));
            if (kind === 'version') raw.operation.schemaVersion = 999;
            if (kind === 'association')
                raw.operation.sessionId = 'foreign-session';
            if (kind === 'lifecycle') raw.operation.status = 'awaiting_uploads';
            if (kind === 'input')
                raw.inputs['file-0'].storedName = '../outside';
            await fs.writeFile(locations.info, JSON.stringify(raw));
            await expect(store.read(sid)).rejects.toThrow(
                'Invalid persisted operation',
            );
        },
    );

    it('serializes independent mutations without losing updates and releases failed locks', async () => {
        await create();
        const second = createConversionStorage({ root });
        await Promise.all([
            store.update(sid, oid, (operation) =>
                rejectConversionUpload(
                    operation,
                    'file-0',
                    { type: 'unsupported_image', message: 'Bad A' },
                    clock,
                ),
            ),
            second.update(sid, oid, (operation) =>
                rejectConversionUpload(
                    operation,
                    'file-1',
                    { type: 'unsupported_image', message: 'Bad B' },
                    clock,
                ),
            ),
        ]);
        expect((await store.read(sid)).operation).toMatchObject({
            revision: 2,
            status: 'failed',
        });
        await expect(
            store.update(sid, oid, () => {
                throw new Error('Rejected transition');
            }),
        ).rejects.toThrow('Rejected transition');
        expect(
            (await store.update(sid, oid, (operation) => operation)).operation
                .revision,
        ).toBe(2);
    });

    it('rejects intent changes and direct publication through generic updates', async () => {
        await ready(1);
        await expect(
            store.update(sid, oid, (operation) => ({
                ...operation,
                options: { outputMime: 'image/jpeg' },
            })),
        ).rejects.toThrow('intent is immutable');
        await expect(
            store.update(sid, oid, (operation) => ({
                ...operation,
                files: [],
            })),
        ).rejects.toThrow('intent is immutable');
        await start();
        await store.commitOutput(sid, oid, 'file-0', processed());
        const completed = await store.read(sid);
        await expect(
            store.update(sid, oid, (operation) => ({
                ...operation,
                files: [{ ...operation.files[0], name: 'replacement' }],
            })),
        ).rejects.toThrow('intent is immutable');
        expect(await store.read(sid)).toEqual(completed);
    });
});

describe('staged upload ownership', () => {
    it('promotes accepted input and persists its fingerprint before acknowledgement', async () => {
        await create(1);
        const source = await requestFile();
        const record = await store.acceptUpload(sid, oid, 'file-0', source);
        expect(record.operation.status).toBe('queued');
        expect(record.inputs['file-0']).toMatchObject({
            storedName: 'file-0',
            bytes: 4,
            sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(await fs.readFile(locations.input('file-0'), 'utf8')).toBe(
            'data',
        );
        await absent(source);
        expect(await fs.readdir(locations.staging)).toEqual([]);
        expect(await store.read(sid)).toEqual(record);
    });

    it('copies into destination staging instead of renaming a cross-filesystem request source', async () => {
        await create(1);
        const source = await requestFile();
        const rename = fs.rename.bind(fs);
        const spy = vi
            .spyOn(fs, 'rename')
            .mockImplementation(async (from, to) => {
                if (from === source)
                    throw Object.assign(new Error('Different devices'), {
                        code: 'EXDEV',
                    });
                return rename(from, to);
            });
        await store.acceptUpload(sid, oid, 'file-0', source);
        expect(spy.mock.calls.every(([from]) => from !== source)).toBe(true);
        expect(await fs.readFile(locations.input('file-0'), 'utf8')).toBe(
            'data',
        );
    });

    it('does not credit interrupted or mismatched bytes and cleans request staging', async () => {
        await create(1);
        const source = await requestFile(Buffer.from('da'));
        await expect(
            store.acceptUpload(sid, oid, 'file-0', source),
        ).rejects.toMatchObject({ type: 'upload_size_mismatch' });
        await absent(source);
        expect((await store.read(sid)).operation.status).toBe(
            'awaiting_uploads',
        );
        await absent(locations.input('file-0'));
    });

    it('preserves accepted bytes on replay and refuses operation-owned request sources', async () => {
        const accepted = await ready(1);
        expect(await upload('file-0', Buffer.from('replacement'))).toEqual(
            accepted,
        );
        expect(await fs.readFile(locations.input('file-0'), 'utf8')).toBe(
            'data',
        );
        await expect(
            store.acceptUpload(sid, oid, 'file-0', locations.input('file-0')),
        ).rejects.toThrow('outside operation-owned');
        expect(await fs.readFile(locations.input('file-0'), 'utf8')).toBe(
            'data',
        );
    });

    it('cleans failed copy and permits retry', async () => {
        await create(1);
        vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(diskFailure());
        await expect(upload('file-0')).rejects.toMatchObject({
            type: 'storage_error',
            cause: { code: 'EIO' },
        });
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'awaiting_upload',
        );
        expect(await fs.readdir(locations.staging)).toEqual([]);
        expect((await upload('file-0')).operation.status).toBe('queued');
    });

    it('tags an unlabelled upload copy failure without accepting the file', async () => {
        await create(1);
        const source = await requestFile();
        vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(
            new Error('Unlabelled disk failure'),
        );
        const failure = await store
            .acceptUpload(sid, oid, 'file-0', source)
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'awaiting_upload',
        );
        await absent(source);
        await absent(locations.input('file-0'));
    });

    it.each(['stage', 'source'] as const)(
        'waits for both upload cleanup paths when %s removal fails',
        async (failurePath) => {
            await create(1);
            const source = await requestFile();
            const unlink = fs.unlink.bind(fs);
            const spy = vi
                .spyOn(fs, 'unlink')
                .mockImplementation(async (target) => {
                    const selected =
                        failurePath === 'source'
                            ? target === source
                            : String(target).startsWith(
                                  `${locations.staging}${path.sep}`,
                              );
                    if (selected) throw new Error('Unlabelled disk failure');
                    return unlink(target);
                });
            const failure = await store
                .acceptUpload(sid, oid, 'file-0', source)
                .then(
                    () => null,
                    (error: unknown) => error,
                );
            expect(isStorageIoFailure(failure)).toBe(true);
            expect(failure).toMatchObject({
                cause: { message: 'Unlabelled disk failure' },
            });
            spy.mockRestore();
            expect((await store.read(sid)).operation.files[0].status).toBe(
                'uploaded',
            );
            expect(await fs.readFile(locations.input('file-0'), 'utf8')).toBe(
                'data',
            );
            if (failurePath === 'stage') await absent(source);
            else expect(await fs.readdir(locations.staging)).toEqual([]);
        },
    );

    it('keeps request cancellation separate from storage I/O after staging', async () => {
        await create(1);
        const source = await requestFile();
        const failure = await store
            .acceptUpload(sid, oid, 'file-0', source, () => {
                throw new ConversionTransitionError(
                    'upload_error',
                    'Request cancelled',
                );
            })
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(failure).toMatchObject({ type: 'upload_error' });
        expect(isStorageIoFailure(failure)).toBe(false);
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'awaiting_upload',
        );
        await absent(source);
        await absent(locations.input('file-0'));
    });

    it('treats a missing request source as cancellation only when the request became inactive', async () => {
        await create(1);
        const source = await requestFile();
        const lstat = fs.lstat.bind(fs);
        let active = true;
        vi.spyOn(fs, 'lstat').mockImplementation(async (target) => {
            if (target === source) {
                active = false;
                throw Object.assign(new Error('Source removed'), {
                    code: 'ENOENT',
                });
            }
            return lstat(target);
        });
        const failure = await store
            .acceptUpload(sid, oid, 'file-0', source, () => {
                if (!active)
                    throw new ConversionTransitionError(
                        'upload_error',
                        'Request cancelled',
                    );
            })
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(failure).toMatchObject({ type: 'upload_error' });
        expect(isStorageIoFailure(failure)).toBe(false);
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'awaiting_upload',
        );
        await absent(source);
    });

    it('treats a missing source for an active request as storage I/O', async () => {
        await create(1);
        const source = await requestFile();
        await fs.unlink(source);
        const failure = await store
            .acceptUpload(sid, oid, 'file-0', source, () => undefined)
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'awaiting_upload',
        );
    });

    it('treats a source lost during copy as cancellation when the request is inactive', async () => {
        await create(1);
        const source = await requestFile();
        let active = true;
        vi.spyOn(fs, 'copyFile').mockImplementationOnce(async () => {
            await fs.unlink(source);
            active = false;
            throw Object.assign(new Error('Source removed'), {
                code: 'ENOENT',
            });
        });
        const failure = await store
            .acceptUpload(sid, oid, 'file-0', source, () => {
                if (!active)
                    throw new ConversionTransitionError(
                        'upload_error',
                        'Request cancelled',
                    );
            })
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(failure).toMatchObject({ type: 'upload_error' });
        expect(isStorageIoFailure(failure)).toBe(false);
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'awaiting_upload',
        );
        expect(await fs.readdir(locations.staging)).toEqual([]);
    });

    it('keeps a copy ENOENT as storage I/O when its request source still exists', async () => {
        await create(1);
        const source = await requestFile();
        let active = true;
        vi.spyOn(fs, 'copyFile').mockImplementationOnce(async () => {
            active = false;
            throw Object.assign(new Error('Staging path missing'), {
                code: 'ENOENT',
            });
        });
        const failure = await store
            .acceptUpload(sid, oid, 'file-0', source, () => {
                if (!active)
                    throw new ConversionTransitionError(
                        'upload_error',
                        'Request cancelled',
                    );
            })
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { code: 'ENOENT', message: 'Staging path missing' },
        });
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'awaiting_upload',
        );
        await absent(source);
    });

    it('holds upload ownership until both cleanup paths settle', async () => {
        await create(1);
        const source = await requestFile();
        const unlink = fs.unlink.bind(fs);
        let entered!: () => void;
        let release!: () => void;
        const cleaning = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
            if (String(target).startsWith(`${locations.staging}${path.sep}`)) {
                entered();
                await held;
            }
            return unlink(target);
        });
        const first = store.acceptUpload(sid, oid, 'file-0', source);
        await cleaning;
        const duplicate = await requestFile();
        await expect(
            store.acceptUpload(sid, oid, 'file-0', duplicate),
        ).rejects.toMatchObject({ type: 'upload_in_progress' });
        await fs.unlink(duplicate);
        release();
        expect((await first).operation.files[0].status).toBe('uploaded');
    });

    it('rejects duplicate concurrent slot uploads without blocking cancellation during copy', async () => {
        await create(1);
        const copy = fs.copyFile.bind(fs);
        let copying!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
            copying = resolve;
        });
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (...args) => {
            copying();
            await held;
            return copy(...args);
        });
        const first = upload('file-0');
        await started;
        const duplicateSource = await requestFile();
        await expect(
            store.acceptUpload(sid, oid, 'file-0', duplicateSource),
        ).rejects.toMatchObject({ type: 'upload_in_progress' });
        // Admission rejection does not transfer ownership; middleware cleans this source.
        await fs.unlink(duplicateSource);
        const cancelled = await store.update(sid, oid, (operation) =>
            requestConversionStop(operation, 'user_cancelled', clock),
        );
        expect(cancelled.operation.status).toBe('cancelled');
        release();
        await expect(first).rejects.toMatchObject({
            type: 'conversion_conflict',
        });
        await absent(locations.input('file-0'));
        expect(await fs.readdir(locations.staging)).toEqual([]);
    });

    it('serializes simultaneous final uploads and does not lose either input reference', async () => {
        await create();
        await Promise.all([upload('file-0'), upload('file-1')]);
        const result = await store.read(sid);
        expect(result.operation).toMatchObject({
            revision: 2,
            status: 'queued',
        });
        expect(Object.keys(result.inputs)).toEqual(
            expect.arrayContaining(['file-0', 'file-1']),
        );
    });

    it('keeps an unacknowledged input orphan after snapshot failure and removes it on recovery', async () => {
        await create(1);
        const spy = failRenameTo(locations.info);
        await expect(upload('file-0')).rejects.toThrow(
            'Unable to persist operation',
        );
        spy.mockRestore();
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'awaiting_upload',
        );
        expect(await fs.readFile(locations.input('file-0'), 'utf8')).toBe(
            'data',
        );
        await store.recoverAfterRestart(sid);
        await absent(locations.input('file-0'));
        expect((await upload('file-0')).operation.status).toBe('queued');
    });

    it('tags an unlabelled promotion acknowledgement failure and recovers the orphan', async () => {
        await create(1);
        const rename = fs.rename.bind(fs);
        const spy = vi
            .spyOn(fs, 'rename')
            .mockImplementation(async (source, target) => {
                await rename(source, target);
                if (target === locations.input('file-0'))
                    throw new Error('Unlabelled disk failure');
            });
        const failure = await upload('file-0').then(
            () => null,
            (error: unknown) => error,
        );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        spy.mockRestore();
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'awaiting_upload',
        );
        expect(await fs.readFile(locations.input('file-0'), 'utf8')).toBe(
            'data',
        );
        await store.recoverAfterRestart(sid);
        await absent(locations.input('file-0'));
    });
});

describe('per-file commits and recovery', () => {
    it.each(['EACCES', 'ENOSPC'])(
        'classifies %s upload staging failure as a storage error',
        async (code) => {
            await create(1);
            const source = await requestFile();
            vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(
                Object.assign(new Error('Injected disk failure'), { code }),
            );
            await expect(
                store.acceptUpload(sid, oid, 'file-0', source),
            ).rejects.toMatchObject({ type: 'storage_error' });
            expect((await store.read(sid)).operation.files[0].status).toBe(
                'awaiting_upload',
            );
        },
    );

    it('checks parent-staged contents against the received digest before publishing', async () => {
        await ready(1);
        await start();
        const { buffer, ...metadata } = processed();
        const stage = locations.staged('stream');
        await fs.writeFile(stage, buffer, { mode: 0o600 });
        await expect(
            store.commitOutput(sid, oid, 'file-0', {
                ...metadata,
                stage,
                fingerprint: { bytes: buffer.length, sha256: '0'.repeat(64) },
            }),
        ).rejects.toThrow('Incomplete stored file write');
        await absent(locations.output('file-0', 'image/webp'));
        await absent(locations.receipt('file-0'));
    });

    it.each(['short', 'ENOSPC'])(
        'does not publish output after %s staging failure',
        async (failure) => {
            await ready(1);
            await start();
            const writeFile = fs.writeFile.bind(fs);
            vi.spyOn(fs, 'writeFile').mockImplementation(
                async (target, data, options) => {
                    if (
                        String(target).startsWith(
                            `${locations.staging}${path.sep}`,
                        )
                    ) {
                        if (failure === 'short')
                            return writeFile(
                                target,
                                (data as Buffer).subarray(0, 3),
                                options,
                            );
                        throw Object.assign(new Error('Disk full'), {
                            code: 'ENOSPC',
                        });
                    }
                    return writeFile(target, data, options);
                },
            );
            await expect(
                store.commitOutput(sid, oid, 'file-0', processed()),
            ).rejects.toMatchObject({ type: 'storage_error' });
            await absent(locations.output('file-0', 'image/webp'));
            await absent(locations.receipt('file-0'));
            expect((await store.read(sid)).operation.files[0].status).toBe(
                'processing',
            );
        },
    );

    it('tags an unlabelled output rename failure without publishing a receipt', async () => {
        await ready(1);
        await start();
        const spy = vi
            .spyOn(fs, 'rename')
            .mockImplementation(async (_, target) => {
                if (target === locations.output('file-0', 'image/webp'))
                    throw new Error('Unlabelled disk failure');
                throw new Error('Unexpected rename');
            });
        const failure = await store
            .commitOutput(sid, oid, 'file-0', processed())
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        spy.mockRestore();
        await absent(locations.receipt('file-0'));
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'processing',
        );
        expect(
            (await store.recoverAfterRestart(sid)).operation.files[0].status,
        ).toBe('failed');
    });

    it('waits for an in-flight publication before acknowledging an upload replay', async () => {
        await ready(1);
        await start();
        const rename = fs.rename.bind(fs);
        let publishing!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
            publishing = resolve;
        });
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        vi.spyOn(fs, 'rename').mockImplementation(
            async (source, destination) => {
                if (destination === locations.info) {
                    publishing();
                    await held;
                }
                return rename(source, destination);
            },
        );
        const commit = store.commitOutput(sid, oid, 'file-0', processed());
        await started; // Receipt exists, but snapshot has not been published.
        await expect(
            store.commitOutput(sid, oid, 'file-0', processed()),
        ).rejects.toThrow('already in progress');
        const replaySource = await requestFile();
        const replay = store.acceptUpload(sid, oid, 'file-0', replaySource);
        release();
        expect((await replay).operation.status).toBe('completed');
        expect((await commit).operation.status).toBe('completed');
    });

    it('stores a real converted image without letting conversion delete accepted input', async () => {
        const input = await sharp({
            create: { width: 2, height: 2, channels: 3, background: 'red' },
        })
            .png()
            .toBuffer();
        await create(1, input.length);
        await upload('file-0', input);
        await start();
        const result = await processImageToMimeType({
            inputPath: locations.input('file-0'),
            outputMime: 'image/webp',
        });
        expect(await fs.readFile(locations.input('file-0'))).toEqual(input);
        const record = await store.commitOutput(sid, oid, 'file-0', result);
        expect(record.operation.status).toBe('completed');
        await absent(locations.input('file-0'));
        expect(
            (await sharp(locations.output('file-0', 'image/webp')).metadata())
                .format,
        ).toBe('webp');
        expect((await store.completedOutput(sid, oid, 'file-0')).meta.id).toBe(
            'file-0',
        );
        expect(await store.recoverAfterRestart(sid)).toEqual(record);
    });

    it.each(['output', 'metadata', 'receipt', 'snapshot'])(
        'preserves earlier successes across %s write failure',
        async (step) => {
            await ready();
            await start();
            await store.commitOutput(sid, oid, 'file-0', processed());
            const previous = await store.completedOutput(sid, oid, 'file-0');
            await start('file-1');
            const targets = {
                output: locations.output('file-1', 'image/webp'),
                metadata: locations.meta('file-1'),
                receipt: locations.receipt('file-1'),
                snapshot: locations.info,
            };
            const spy = failRenameTo(targets[step as keyof typeof targets]);
            await expect(
                store.commitOutput(sid, oid, 'file-1', processed()),
            ).rejects.toThrow();
            spy.mockRestore();
            expect(await store.completedOutput(sid, oid, 'file-0')).toEqual(
                previous,
            );
            await expect(
                store.completedOutput(sid, oid, 'file-1'),
            ).rejects.toMatchObject({ type: 'file_not_found' });
            expect((await store.read(sid)).operation.files[1].status).toBe(
                'processing',
            );
            const recovered = await createConversionStorage({
                root,
                now: () => clock,
            }).recoverAfterRestart(sid);
            expect(recovered.operation.files[0]).toMatchObject({
                status: 'completed',
                output: previous,
            });
            expect(recovered.operation.files[1].status).toBe(
                step === 'snapshot' ? 'completed' : 'failed',
            );
            expect(recovered.operation.status).toBe(
                step === 'snapshot' ? 'completed' : 'partially_completed',
            );
            await absent(locations.input('file-1'));
            if (step !== 'snapshot') {
                await absent(locations.output('file-1', 'image/webp'));
                await absent(locations.meta('file-1'));
            }
        },
    );

    it('recovers a receipt whose rename succeeded but reported failure', async () => {
        await ready(1);
        await start();
        const rename = fs.rename.bind(fs);
        const spy = vi
            .spyOn(fs, 'rename')
            .mockImplementation(async (source, target) => {
                await rename(source, target);
                if (target === locations.receipt('file-0')) throw diskFailure();
            });
        await expect(
            store.commitOutput(sid, oid, 'file-0', processed()),
        ).rejects.toMatchObject({ type: 'storage_error' });
        spy.mockRestore();
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'processing',
        );
        await expect(
            fs.stat(locations.receipt('file-0')),
        ).resolves.toBeDefined();
        const recovered = await store.recoverAfterRestart(sid);
        expect(recovered.operation.files[0].status).toBe('completed');
        expect((await store.completedOutput(sid, oid, 'file-0')).meta.id).toBe(
            'file-0',
        );
    });

    it('tags an unlabelled receipt rename failure and recovers its published commit', async () => {
        await ready(1);
        await start();
        const rename = fs.rename.bind(fs);
        const spy = vi
            .spyOn(fs, 'rename')
            .mockImplementation(async (source, target) => {
                await rename(source, target);
                if (target === locations.receipt('file-0'))
                    throw new Error('Unlabelled disk failure');
            });
        const failure = await store
            .commitOutput(sid, oid, 'file-0', processed())
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        spy.mockRestore();
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'processing',
        );
        expect(
            (await store.recoverAfterRestart(sid)).operation.files[0].status,
        ).toBe('completed');
    });

    it('preserves a receipt failure when staging cleanup also fails', async () => {
        await ready(1);
        await start();
        const rename = fs.rename.bind(fs);
        vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
            if (target === locations.receipt('file-0'))
                throw Object.assign(new Error('Receipt publication failed'), {
                    code: 'EIO',
                });
            return rename(source, target);
        });
        const unlink = fs.unlink.bind(fs);
        let cleanupAttempted = false;
        vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
            if (String(target).startsWith(`${locations.staging}${path.sep}`)) {
                cleanupAttempted = true;
                throw Object.assign(new Error('Staging cleanup failed'), {
                    code: 'EACCES',
                });
            }
            return unlink(target);
        });
        const failure = await store
            .commitOutput(sid, oid, 'file-0', processed())
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(cleanupAttempted).toBe(true);
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Receipt publication failed' },
        });
        vi.restoreAllMocks();
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'processing',
        );
        const recovered = await store.recoverAfterRestart(sid);
        expect(recovered.operation.files[0].status).toBe('failed');
        expect(await fs.readdir(locations.staging)).toEqual([]);
    });

    it('recovers a receipt after its directory sync reports failure', async () => {
        await ready(1);
        await start();
        const open = fs.open.bind(fs);
        const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
            const handle = await open(...args);
            if (args[0] === locations.receipts)
                vi.spyOn(handle, 'sync').mockRejectedValueOnce(diskFailure());
            return handle;
        });
        await expect(
            store.commitOutput(sid, oid, 'file-0', processed()),
        ).rejects.toMatchObject({ type: 'storage_error' });
        spy.mockRestore();
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'processing',
        );
        await expect(
            fs.stat(locations.receipt('file-0')),
        ).resolves.toBeDefined();
        const recovered = await store.recoverAfterRestart(sid);
        expect(recovered.operation.files[0].status).toBe('completed');
        expect((await store.completedOutput(sid, oid, 'file-0')).meta.id).toBe(
            'file-0',
        );
    });

    it('requires recovery after receipt publication before accepting more mutations', async () => {
        await ready(1);
        await start();
        const spy = failRenameTo(locations.info);
        await expect(
            store.commitOutput(sid, oid, 'file-0', processed()),
        ).rejects.toThrow('Unable to persist');
        spy.mockRestore();
        await expect(
            store.update(sid, oid, (operation) =>
                requestConversionStop(operation, 'user_cancelled', clock),
            ),
        ).rejects.toThrow('requires recovery');
        await expect(
            store.commitFailure(sid, oid, 'file-0', {
                type: 'storage_error',
                message: 'Do not roll back',
            }),
        ).rejects.toThrow('requires recovery');
        expect((await store.recoverAfterRestart(sid)).operation.status).toBe(
            'completed',
        );
    });

    it('tags an unlabelled pending-receipt stat failure as storage I/O', async () => {
        await ready(1);
        await start();
        const stat = fs.stat.bind(fs);
        vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
            if (target === locations.receipt('file-0'))
                throw new Error('Unlabelled disk failure');
            return stat(target);
        });
        const failure = await store
            .update(sid, oid, (operation) =>
                requestConversionStop(operation, 'user_cancelled', clock),
            )
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'processing',
        );
    });

    it('keeps completed state when input cleanup fails and cleans it on restart', async () => {
        await ready(1);
        await start();
        const unlink = fs.unlink.bind(fs);
        const spy = vi
            .spyOn(fs, 'unlink')
            .mockImplementation(async (target) => {
                if (target === locations.input('file-0')) throw diskFailure();
                return unlink(target);
            });
        await expect(
            store.commitOutput(sid, oid, 'file-0', processed()),
        ).rejects.toMatchObject({
            type: 'storage_error',
            cause: { code: 'EIO' },
        });
        spy.mockRestore();
        expect((await store.read(sid)).operation.status).toBe('completed');
        await store.recoverAfterRestart(sid);
        await absent(locations.input('file-0'));
        expect((await store.completedOutput(sid, oid, 'file-0')).meta.id).toBe(
            'file-0',
        );
    });

    it('tags unlabelled post-commit input cleanup failure without losing output', async () => {
        await ready(1);
        await start();
        const unlink = fs.unlink.bind(fs);
        const spy = vi
            .spyOn(fs, 'unlink')
            .mockImplementation(async (target) => {
                if (target === locations.input('file-0'))
                    throw new Error('Unlabelled disk failure');
                return unlink(target);
            });
        const failure = await store
            .commitOutput(sid, oid, 'file-0', processed())
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        spy.mockRestore();
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'completed',
        );
        await store.recoverAfterRestart(sid);
        await absent(locations.input('file-0'));
        expect((await store.completedOutput(sid, oid, 'file-0')).meta.id).toBe(
            'file-0',
        );
    });

    it('tags unlabelled output staging cleanup failure after commit', async () => {
        await ready(1);
        await start();
        const unlink = fs.unlink.bind(fs);
        const spy = vi
            .spyOn(fs, 'unlink')
            .mockImplementation(async (target) => {
                if (
                    String(target).startsWith(`${locations.staging}${path.sep}`)
                )
                    throw new Error('Unlabelled disk failure');
                return unlink(target);
            });
        const failure = await store
            .commitOutput(sid, oid, 'file-0', processed())
            .then(
                () => null,
                (error: unknown) => error,
            );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        spy.mockRestore();
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'completed',
        );
        expect((await store.completedOutput(sid, oid, 'file-0')).meta.id).toBe(
            'file-0',
        );
    });

    it('tags unlabelled settled-input cleanup failure and permits retry', async () => {
        await ready(1);
        await start();
        await store.commitOutput(sid, oid, 'file-0', processed());
        await fs.writeFile(locations.input('file-0'), 'orphan');
        const unlink = fs.unlink.bind(fs);
        const spy = vi
            .spyOn(fs, 'unlink')
            .mockImplementation(async (target) => {
                if (target === locations.input('file-0'))
                    throw new Error('Unlabelled disk failure');
                return unlink(target);
            });
        const failure = await store.pruneSettledInputs(sid).then(
            () => null,
            (error: unknown) => error,
        );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        expect((await store.read(sid)).operation.status).toBe('completed');
        spy.mockRestore();
        await store.pruneSettledInputs(sid);
        await absent(locations.input('file-0'));
    });

    it('keeps active input through cancellation, then commits success and preserves it on restart', async () => {
        await ready();
        await start();
        await store.update(sid, oid, (operation) =>
            requestConversionStop(operation, 'user_cancelled', clock),
        );
        expect(await fs.readFile(locations.input('file-0'), 'utf8')).toBe(
            'data',
        );
        const record = await store.commitOutput(
            sid,
            oid,
            'file-0',
            processed(),
        );
        expect(record.operation.status).toBe('cancelled');
        const recovered = await store.recoverAfterRestart(sid);
        expect(recovered.operation.files[0].status).toBe('completed');
        expect(recovered.operation.files[1].status).toBe('cancelled');
        await absent(locations.input('file-1'));
    });

    it.each(['conversion_timeout', 'session_expired'] as const)(
        'does not publish late success after %s',
        async (reason) => {
            await ready();
            await start();
            if (reason === 'session_expired') clock = new Date(expiry);
            await store.update(sid, oid, (operation) =>
                requestConversionStop(operation, reason, clock),
            );
            const result = await store.commitOutput(
                sid,
                oid,
                'file-0',
                processed(),
            );
            expect(result.operation.status).toBe('failed');
            expect(result.operation.files[0]).toMatchObject({
                status: 'failed',
                error: { type: reason },
            });
            await absent(locations.output('file-0', 'image/webp'));
            await absent(locations.receipt('file-0'));
        },
    );

    it('rechecks stop state after output staging, without holding a mutation lock during staging', async () => {
        await ready(1);
        await start();
        const writeFile = fs.writeFile.bind(fs);
        let started!: () => void;
        let release!: () => void;
        const writing = new Promise<void>((resolve) => {
            started = resolve;
        });
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
            started();
            await held;
            return writeFile(...args);
        });
        const commit = store.commitOutput(sid, oid, 'file-0', processed());
        await writing;
        await store.update(sid, oid, (operation) =>
            requestConversionStop(operation, 'conversion_timeout', clock),
        );
        release();
        expect((await commit).operation.status).toBe('failed');
        await absent(locations.receipt('file-0'));
    });

    it('recovers interrupted processing without retry and retains queued siblings', async () => {
        await ready();
        await start();
        const result = await store.recoverAfterRestart(sid);
        expect(result.operation.files[0]).toMatchObject({
            status: 'failed',
            error: { type: 'processing_interrupted' },
        });
        expect(result.operation.files[1].status).toBe('uploaded');
        expect(await fs.readFile(locations.input('file-1'), 'utf8')).toBe(
            'data',
        );
        await start('file-1');
        expect(
            (await store.commitOutput(sid, oid, 'file-1', processed()))
                .operation.status,
        ).toBe('partially_completed');
    });

    it.each(['missing', 'corrupt'])(
        'fails %s accepted input without pretending conversion started',
        async (kind) => {
            await create();
            await upload('file-0');
            if (kind === 'missing') await fs.unlink(locations.input('file-0'));
            else await fs.writeFile(locations.input('file-0'), 'evil');
            const recovered = await store.recoverAfterRestart(sid);
            expect(recovered.operation.status).toBe('awaiting_uploads');
            expect(recovered.operation.startedAt).toBeNull();
            expect(recovered.operation.files[0]).toMatchObject({
                status: 'failed',
                error: { type: 'storage_error' },
            });
            expect(recovered.operation.files[1].status).toBe('awaiting_upload');
            expect((await upload('file-1')).operation.status).toBe('queued');
        },
    );

    it('tags an unlabelled accepted-input read failure without failing the file', async () => {
        await ready(1);
        const lstat = fs.lstat.bind(fs);
        vi.spyOn(fs, 'lstat').mockImplementation(async (target) => {
            if (target === locations.input('file-0'))
                throw new Error('Unlabelled disk failure');
            return lstat(target);
        });
        const failure = await store.recoverAfterRestart(sid).then(
            () => null,
            (error: unknown) => error,
        );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'uploaded',
        );
    });

    it('tags unlabelled recovery cleanup failure and permits retry', async () => {
        await create(1);
        await fs.writeFile(locations.staged('abandoned'), 'partial');
        const unlink = fs.unlink.bind(fs);
        const failureSpy = vi
            .spyOn(fs, 'unlink')
            .mockImplementation(async (target) => {
                if (target === locations.staged('abandoned'))
                    throw new Error('Unlabelled disk failure');
                return unlink(target);
            });
        const failure = await store.recoverAfterRestart(sid).then(
            () => null,
            (error: unknown) => error,
        );
        expect(isStorageIoFailure(failure)).toBe(true);
        expect(failure).toMatchObject({
            cause: { message: 'Unlabelled disk failure' },
        });
        failureSpy.mockRestore();
        await store.recoverAfterRestart(sid);
        expect(await fs.readdir(locations.staging)).toEqual([]);
    });

    it('expires unstarted work but restores a pre-expiry commit before applying expiry', async () => {
        await ready();
        await start();
        const spy = failRenameTo(locations.info);
        await expect(
            store.commitOutput(sid, oid, 'file-0', processed()),
        ).rejects.toThrow();
        spy.mockRestore();
        clock = new Date(expiry);
        const record = await store.recoverAfterRestart(sid);
        expect(record.operation.files[0].status).toBe('completed');
        expect(record.operation.files[1]).toMatchObject({
            status: 'cancelled',
            reason: 'session_expired',
        });
        expect(record.operation.status).toBe('partially_completed');
        await expect(
            store.completedOutput(sid, oid, 'file-0'),
        ).rejects.toMatchObject({ type: 'session_expired' });
    });

    it('reports damaged committed artifacts without deleting unaffected successes', async () => {
        await ready();
        await start();
        await store.commitOutput(sid, oid, 'file-0', processed());
        await start('file-1');
        await store.commitOutput(sid, oid, 'file-1', processed());
        await fs.writeFile(
            locations.output('file-1', 'image/webp'),
            'corrupted',
        );
        await expect(store.recoverAfterRestart(sid)).rejects.toThrow(
            'Invalid file commit evidence',
        );
        expect((await store.completedOutput(sid, oid, 'file-0')).meta.id).toBe(
            'file-0',
        );
        expect((await store.read(sid)).operation.files[0].status).toBe(
            'completed',
        );
    });

    it.each(['receipt', 'metadata', 'output'] as const)(
        'tags an unlabelled %s evidence stat failure as storage I/O',
        async (artifact) => {
            await ready(1);
            await start();
            await store.commitOutput(sid, oid, 'file-0', processed());
            const target = {
                receipt: locations.receipt('file-0'),
                metadata: locations.meta('file-0'),
                output: locations.output('file-0', 'image/webp'),
            }[artifact];
            const lstat = fs.lstat.bind(fs);
            vi.spyOn(fs, 'lstat').mockImplementation(async (path) => {
                if (path === target) throw new Error('Unlabelled disk failure');
                return lstat(path);
            });
            const failure = await store
                .completedOutput(sid, oid, 'file-0')
                .then(
                    () => null,
                    (error: unknown) => error,
                );
            expect(isStorageIoFailure(failure)).toBe(true);
            expect(failure).toMatchObject({
                type: 'storage_error',
                cause: { message: 'Unlabelled disk failure' },
            });
        },
    );

    it.each(['receipt', 'metadata'] as const)(
        'tags an unlabelled %s evidence read failure as storage I/O',
        async (artifact) => {
            await ready(1);
            await start();
            await store.commitOutput(sid, oid, 'file-0', processed());
            const target = {
                receipt: locations.receipt('file-0'),
                metadata: locations.meta('file-0'),
            }[artifact];
            const readFile = fs.readFile.bind(fs);
            vi.spyOn(fs, 'readFile').mockImplementation(
                async (path, options) => {
                    if (path === target)
                        throw new Error('Unlabelled disk failure');
                    return readFile(path, options);
                },
            );
            const failure = await store
                .completedOutput(sid, oid, 'file-0')
                .then(
                    () => null,
                    (error: unknown) => error,
                );
            expect(isStorageIoFailure(failure)).toBe(true);
            expect(failure).toMatchObject({
                type: 'storage_error',
                cause: { message: 'Unlabelled disk failure' },
            });
        },
    );

    it('uses one session snapshot and verifies each requested receipt before expiry', async () => {
        await ready(2);
        await start();
        await store.commitOutput(sid, oid, 'file-0', processed());
        await start('file-1');
        await store.commitOutput(sid, oid, 'file-1', processed());
        const reads = vi.spyOn(fs, 'readFile');
        const snapshot = await store.read(sid, oid);
        for (const id of ['file-1', 'file-0']) {
            expect(
                (await store.completedOutput(sid, snapshot, id)).meta.id,
            ).toBe(id);
            expect(
                reads.mock.calls.filter(
                    ([file]) => file === locations.receipt(id),
                ),
            ).toHaveLength(1);
        }
        expect(
            reads.mock.calls.filter(([file]) => file === locations.info),
        ).toHaveLength(1);
        await expect(
            store.completedOutput('another-session', snapshot, 'file-0'),
        ).rejects.toThrow('Session association');
        clock = new Date(expiry);
        await expect(
            store.completedOutput(sid, snapshot, 'file-0'),
        ).rejects.toMatchObject({ type: 'session_expired' });
    });

    it('cancels the output hashing stream without classifying cancellation as storage failure', async () => {
        await ready(1);
        await start();
        const output = processed();
        output.buffer = Buffer.alloc(2 * 1024 * 1024);
        output.info.sizeBytes = output.buffer.length;
        const snapshot = await store.commitOutput(sid, oid, 'file-0', output);
        const controller = new AbortController();
        let bytesRead = 0;
        const push = ReadStream.prototype.push;
        vi.spyOn(ReadStream.prototype, 'push').mockImplementation(function (
            this: ReadStream,
            chunk,
            encoding,
        ) {
            if (
                this.path === locations.output('file-0', 'image/webp') &&
                Buffer.isBuffer(chunk)
            ) {
                bytesRead += chunk.length;
                controller.abort(new Error('Download cancelled'));
            }
            return push.call(this, chunk, encoding);
        });
        const failure = await store
            .completedOutput(sid, snapshot, 'file-0', controller.signal)
            .catch((err: unknown) => err);
        expect(bytesRead).toBeGreaterThan(0);
        expect(bytesRead).toBeLessThan(output.buffer.length);
        expect(failure).toBe(controller.signal.reason);
        expect(isStorageIoFailure(failure)).toBe(false);
    });

    it('keeps malformed commit evidence isolated from storage I/O faults', async () => {
        await ready(1);
        await start();
        await store.commitOutput(sid, oid, 'file-0', processed());
        await fs.writeFile(locations.receipt('file-0'), '{broken');
        const failure = await store.completedOutput(sid, oid, 'file-0').then(
            () => null,
            (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ConversionStorageError);
        expect(isStorageIoFailure(failure)).toBe(false);
    });

    it('removes orphan staging and incomplete artifacts without treating sidecars as completed', async () => {
        await create(1);
        await fs.writeFile(locations.staged('abandoned'), 'partial');
        await fs.writeFile(`${locations.info}.abc123.tmp`, 'partial');
        await fs.writeFile(locations.output('file-0', 'image/webp'), 'partial');
        await fs.writeFile(locations.meta('file-0'), '{}');
        await expect(
            store.completedOutput(sid, oid, 'file-0'),
        ).rejects.toMatchObject({ type: 'file_not_found' });
        const result = await store.recoverAfterRestart(sid);
        expect(result.operation.status).toBe('awaiting_uploads');
        expect(await fs.readdir(locations.staging)).toEqual([]);
        await absent(`${locations.info}.abc123.tmp`);
        await absent(locations.output('file-0', 'image/webp'));
        await absent(locations.meta('file-0'));
    });

    it('records a settled conversion failure and cannot overwrite a completed result', async () => {
        await ready();
        await start();
        await store.commitOutput(sid, oid, 'file-0', processed());
        await start('file-1');
        const result = await store.commitFailure(sid, oid, 'file-1', {
            type: 'conversion_failed',
            message: 'Bad image',
        });
        expect(result.operation.status).toBe('partially_completed');
        await absent(locations.input('file-1'));
        await expect(
            store.commitOutput(sid, oid, 'file-0', processed()),
        ).rejects.toThrow('not processing');
        await expect(
            store.update(sid, oid, (operation) =>
                finishConversionFile(
                    operation,
                    'file-0',
                    {
                        error: {
                            type: 'storage_error',
                            message: 'Do not remove',
                        },
                    },
                    clock,
                ),
            ),
        ).rejects.toThrow('Only a processing file');
        expect((await store.completedOutput(sid, oid, 'file-0')).meta.id).toBe(
            'file-0',
        );
    });
});
