import path from 'node:path';
import fs from 'node:fs/promises';
import { claimSessionWork } from './session-work.service';
import { readSessionInfo } from './sessions.service';
import { isDeepStrictEqual } from 'node:util';
import { secureId } from '@image-web-convert/node-shared';
import { safeErrorSummary } from '@image-web-convert/observability';
import {
    ApiCreateConversionRequestSchema,
    ConversionIdSchema,
    type SessionImageConfig,
    type ConversionStopReason,
    type ConversionFileError,
} from '@image-web-convert/schemas';
import {
    getConversionRuntimeConfig,
    getSessionImageConfig,
    type ConversionRuntimeConfig,
} from '../env';
import {
    createConversionStorage,
    ConversionStorageError,
    isStorageIoFailure,
    type UploadSource,
} from './conversion-storage.service';
import {
    createSessionRetention,
    InvalidSessionRecordError,
} from './session-retention.service';
import type { StoredConversion } from './conversion-storage.schema';
import { conversionStoragePaths, UPLOAD_DIR } from './storage.paths';
import { DEFAULT_IMG_OPTS } from './image.config';
import type {
    OutputDestination,
    ProcessInput,
    ProcessOutput,
    StagedProcessOutput,
} from './image.service';
import { runImageWorker } from './image-worker.service';
import {
    createConversionOperation,
    sanitizeConversionFileName,
    isConversionTerminal,
    requestConversionStop,
    startConversionFile,
    rejectConversionUpload,
    ConversionTransitionError,
} from './conversions.service';

type Store = ReturnType<typeof createConversionStorage>;
type Timer = ReturnType<typeof setTimeout>;
export type ConversionRuntimeClock = {
    now(): Date;
    setTimeout(callback: () => void, ms: number): Timer;
    clearTimeout(timer: Timer): void;
};
const systemClock: ConversionRuntimeClock = {
    now: () => new Date(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (timer) => clearTimeout(timer),
};
// Prevent two runtimes from executing the same local storage in one process.
const owners = new Set<string>();

export function createConversionRuntime(
    options: {
        root?: string;
        store?: Store;
        config?: ConversionRuntimeConfig;
        imageLimits?: SessionImageConfig;
        clock?: ConversionRuntimeClock;
        convert?: (
            input: ProcessInput,
            destination: OutputDestination,
        ) => Promise<ProcessOutput | StagedProcessOutput>;
        onError?: (error: unknown, sessionId?: string) => void;
        onFault?: (error: unknown) => void;
    } = {},
) {
    const root = path.resolve(options.root ?? UPLOAD_DIR);
    const clock = options.clock ?? systemClock;
    const config = options.config ?? getConversionRuntimeConfig();
    const imageLimits = options.imageLimits ?? getSessionImageConfig();
    const store =
        options.store ??
        createConversionStorage({ root, now: () => clock.now() });
    const retention = createSessionRetention(root, () => clock.now());
    const convert =
        options.convert ??
        ((input, destination) => runImageWorker(input, undefined, destination));
    const report =
        options.onError ??
        ((error) =>
            console.error('Conversion runtime error', safeErrorSummary(error)));
    const blockedSessions = new Set<string>();
    const invalidSessions = new Set<string>();
    // Scheduling and admission re-read these candidates from disk. The periodic
    // sweep rebuilds membership from persisted operations, including lost wakes.
    const activeSessions = new Set<string>();
    const prunedStops = new Set<string>();
    const leases = new Map<string, number>();
    const deleting = new Set<string>();
    const uploads = new Set<string>();
    const reservations = new Map<string | symbol, bigint>();
    let reservationVersion = 0;
    const drainListeners = new Set<() => void>();
    let started = false;
    let initializing = false;
    let accepting = false;
    let closing = false;
    let ownsRoot = false;
    let fault: unknown;
    let maintenanceTimer: Timer | undefined;
    let maintenance: Promise<void> | null = null;
    let worker: Promise<void> | null = null;
    let initialization: Promise<void> | undefined;
    let stopping: Promise<{ drained: boolean }> | undefined;
    let admissionTail: Promise<void> = Promise.resolve();
    let active: {
        sessionId: string;
        operationId: string;
        fileId: string;
    } | null = null;
    let wakeRequested = false;

    function notifyDrained() {
        if (initializing || worker || maintenance || leases.size) return;
        if (closing && ownsRoot) {
            owners.delete(root);
            ownsRoot = false;
        }
        for (const listener of drainListeners) listener();
    }

    function halt(error: unknown, sid?: string) {
        if (fault) return;
        fault = error;
        if (maintenanceTimer) clock.clearTimeout(maintenanceTimer);
        maintenanceTimer = undefined;
        report(error, sid);
        options.onFault?.(error);
    }

    async function durableMutation<T>(
        sid: string,
        action: () => Promise<T>,
    ): Promise<T> {
        try {
            return await action();
        } catch (error) {
            if (error instanceof ConversionTransitionError) throw error;
            const failure =
                error instanceof ConversionStorageError
                    ? error
                    : new ConversionStorageError(
                          'Unable to persist conversion mutation',
                          error,
                      );
            halt(failure, sid);
            throw failure;
        }
    }

    function assertAccepting() {
        if (fault)
            throw new ConversionStorageError(
                'Conversion runtime requires recovery',
                fault,
            );
        if (!accepting)
            throw new ConversionTransitionError(
                'conversion_conflict',
                'Conversion runtime is not accepting work',
            );
    }

    /** Hold from request admission until actual transfer/download/conversion
     * settlement. Timers and cancellation do not release resource ownership. */
    function acquireSessionUse(sid: string): () => void {
        assertAccepting();
        ConversionIdSchema.parse(sid);
        if (deleting.has(sid))
            throw new ConversionTransitionError(
                'session_expired',
                'Expired session is being removed',
            );
        if (blockedSessions.has(sid))
            throw new ConversionStorageError(
                'Session requires storage recovery',
            );
        leases.set(sid, (leases.get(sid) ?? 0) + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const remaining = (leases.get(sid) ?? 1) - 1;
            if (remaining) leases.set(sid, remaining);
            else leases.delete(sid);
            notifyDrained();
        };
    }

    async function records(
        sessions: Iterable<string>,
    ): Promise<StoredConversion[]> {
        const results: StoredConversion[] = [];
        for (const sid of sessions) {
            if (blockedSessions.has(sid) || deleting.has(sid)) continue;
            try {
                const record = await store.read(sid);
                if (isConversionTerminal(record.operation))
                    activeSessions.delete(sid);
                else activeSessions.add(sid);
                results.push(record);
            } catch (error) {
                if (
                    error instanceof ConversionTransitionError &&
                    error.type === 'operation_not_found'
                )
                    continue;
                if (isStorageIoFailure(error)) {
                    halt(error, sid);
                    throw error;
                }
                activeSessions.delete(sid);
                blockedSessions.add(sid);
                report(error, sid);
            }
        }
        return results;
    }

    function canProcess(record: StoredConversion) {
        const operation = record.operation;
        return (
            !isConversionTerminal(operation) &&
            !operation.stopReason &&
            new Date(operation.expiresAt).getTime() > clock.now().getTime() &&
            operation.files.some((file) => file.status === 'uploaded') &&
            !operation.files.some(
                (file) =>
                    file.status === 'awaiting_upload' ||
                    file.status === 'processing',
            )
        );
    }

    async function stopOperation(
        sid: string,
        oid: string,
        reason: ConversionStopReason,
    ) {
        return store.update(sid, oid, (operation) =>
            requestConversionStop(operation, reason, clock.now()),
        );
    }

    async function reserveStorage(
        key: string | symbol,
        bytes: bigint,
        assertActive: () => void,
    ) {
        // A claim can be released after its bytes hit disk while statfs is in
        // flight. Resample whenever our view of outstanding claims changed.
        let version: number;
        let available: bigint;
        do {
            assertActive();
            version = reservationVersion;
            const disk = await fs
                .statfs(root, { bigint: true })
                .catch((cause) => {
                    const error = new ConversionStorageError(
                        'Unable to inspect storage capacity',
                        cause,
                    );
                    halt(error);
                    throw error;
                });
            assertActive();
            available = disk.bavail * disk.bsize;
        } while (version !== reservationVersion);
        // No await between checking other live reservations and claiming this one.
        let required = bytes + BigInt(config.minFreeBytes);
        for (const [other, reserved] of reservations)
            if (other !== key) required += reserved;
        if (available < required)
            throw new ConversionTransitionError(
                'conversion_capacity_exceeded',
                'Insufficient free storage',
            );
        reservations.set(key, bytes);
        reservationVersion++;
    }

    function releaseStorage(key: string | symbol) {
        if (reservations.delete(key)) reservationVersion++;
    }

    async function processFile(record: StoredConversion, fileId: string) {
        const { sessionId: sid, id: oid } = record.operation;
        const release = acquireSessionUse(sid);
        let timer: Timer | undefined;
        let deadlineWrite: Promise<unknown> | undefined;
        const reservation = Symbol('converted output');
        let staged: StagedProcessOutput | undefined;
        try {
            const claimed = await store.update(sid, oid, (operation) => {
                assertAccepting();
                return startConversionFile(operation, fileId, clock.now());
            });
            active = { sessionId: sid, operationId: oid, fileId };
            const beganAt = clock.now().getTime();
            const expiresAt = new Date(claimed.operation.expiresAt).getTime();
            const deadline = Math.min(
                beganAt + config.fileTimeoutMs,
                expiresAt,
            );
            const encoder = new AbortController();
            const requestDeadline = () => {
                if (!deadlineWrite) {
                    encoder.abort();
                    const reason =
                        clock.now().getTime() >= expiresAt
                            ? 'session_expired'
                            : 'conversion_timeout';
                    deadlineWrite = stopOperation(sid, oid, reason).catch(
                        (error) => halt(error, sid),
                    );
                }
            };
            timer = clock.setTimeout(
                requestDeadline,
                Math.max(0, deadline - clock.now().getTime()),
            );
            // Atomic publication also creates an updated snapshot, receipt and
            // metadata while the input, stage and old snapshot still exist.
            const commitHeadroom =
                Buffer.byteLength(JSON.stringify(claimed, null, 2)) + 64 * 1024;
            const destination: OutputDestination = {
                stage: conversionStoragePaths(sid, root).staged(secureId()),
                reserve: (bytes) =>
                    reserveStorage(
                        reservation,
                        BigInt(bytes + commitHeadroom),
                        () => encoder.signal.throwIfAborted(),
                    ),
            };
            let result: ProcessOutput | StagedProcessOutput | undefined;
            let error: ConversionFileError | undefined;
            try {
                const converted = await convert(
                    {
                        signal: encoder.signal,
                        inputPath: conversionStoragePaths(sid, root).input(
                            fileId,
                        ),
                        outputMime: claimed.operation.options.outputMime,
                        options: {
                            ...claimed.operation.processingOptions,
                            limitInputPixels: Math.min(
                                claimed.operation.processingOptions
                                    .limitInputPixels,
                                config.maxInputPixels,
                            ),
                            maxDimension:
                                claimed.operation.processingOptions
                                    .maxDimension > 0
                                    ? Math.min(
                                          claimed.operation.processingOptions
                                              .maxDimension,
                                          config.maxDimension,
                                      )
                                    : config.maxDimension,
                        },
                        timeoutSeconds: Math.max(
                            1,
                            Math.min(
                                3600,
                                Math.ceil((deadline - beganAt) / 1000),
                            ),
                        ),
                    },
                    destination,
                );
                if ('stage' in converted) {
                    if (converted.stage !== destination.stage)
                        throw new ConversionStorageError(
                            'Unexpected converted output staging path',
                        );
                    staged = converted;
                } else await destination.reserve(converted.buffer.length);
                result = converted;
            } catch (failure) {
                if (failure instanceof ConversionStorageError) throw failure;
                error =
                    failure instanceof ConversionTransitionError &&
                    failure.type === 'conversion_capacity_exceeded'
                        ? {
                              type: 'storage_error',
                              message:
                                  'Insufficient storage for converted output',
                          }
                        : {
                              type: 'conversion_failed',
                              message: 'Image conversion failed',
                          };
            }
            clock.clearTimeout(timer);
            timer = undefined;
            // A result and the deadline can become ready in the same turn.
            if (clock.now().getTime() >= deadline) requestDeadline();
            await deadlineWrite;
            if (fault) return; // Leave state/input for recovery, never guess a commit.
            if (result) await store.commitOutput(sid, oid, fileId, result);
            else
                await store.commitFailure(
                    sid,
                    oid,
                    fileId,
                    error ?? {
                        type: 'conversion_failed',
                        message: 'Converter returned no result',
                    },
                );
        } catch (error) {
            // Cancellation/expiry/shutdown may win before the durable claim.
            if (
                !active &&
                error instanceof ConversionTransitionError &&
                ['conversion_conflict', 'session_expired'].includes(error.type)
            )
                return;
            halt(error, sid);
        } finally {
            if (staged) {
                await fs.rm(staged.stage, { force: true }).catch((cause) => {
                    halt(
                        new ConversionStorageError(
                            'Unable to clean staged output',
                            cause,
                        ),
                        sid,
                    );
                });
            }
            releaseStorage(reservation);
            if (timer) clock.clearTimeout(timer);
            active = null;
            release();
        }
    }

    async function drain() {
        while (accepting && !fault) {
            const ready = (await records([...activeSessions]))
                .filter(canProcess)
                .sort(
                    (a, b) =>
                        (
                            a.operation.queuedAt ?? a.operation.createdAt
                        ).localeCompare(
                            b.operation.queuedAt ?? b.operation.createdAt,
                        ) || a.operation.id.localeCompare(b.operation.id),
                );
            if (!ready.length) return;
            const selected = ready[0].operation;
            // Retain FIFO operation ownership through its sequential file list.
            while (accepting && !fault) {
                const record = await store.read(
                    selected.sessionId,
                    selected.id,
                );
                if (!accepting || fault || !canProcess(record)) break;
                const file = record.operation.files.find(
                    (candidate) => candidate.status === 'uploaded',
                );
                if (!file) break;
                await processFile(record, file.id);
            }
        }
    }

    function wake() {
        if (!accepting || fault) return;
        wakeRequested = true;
        if (worker) return;
        worker = Promise.resolve()
            .then(async () => {
                do {
                    wakeRequested = false;
                    await drain();
                } while (wakeRequested && accepting && !fault);
            })
            .catch((error) => halt(error))
            .finally(() => {
                worker = null;
                notifyDrained();
                if (wakeRequested && accepting && !fault) wake();
            });
    }

    /** Periodic discovery covers a lost wakeup without requiring status polling. */
    function sweep(): Promise<void> {
        if (maintenance) return maintenance;
        if (!started || closing || fault) return Promise.resolve();
        maintenance = (async () => {
            const candidates = await retention.candidates();
            const operations = await records(candidates);
            const operationSessions = new Set(
                operations.map(({ operation }) => operation.sessionId),
            );
            for (const record of operations) {
                if (closing || fault) break;
                const operation = record.operation;
                const sid = operation.sessionId;
                if (
                    clock.now().getTime() >=
                    new Date(operation.expiresAt).getTime()
                ) {
                    if (!isConversionTerminal(operation))
                        await stopOperation(
                            sid,
                            operation.id,
                            'session_expired',
                        );
                    if (!leases.has(sid)) {
                        deleting.add(sid);
                        try {
                            if (await store.deleteExpired(sid)) {
                                activeSessions.delete(sid);
                                prunedStops.delete(sid);
                            }
                        } finally {
                            deleting.delete(sid);
                        }
                    }
                } else if (
                    operation.stopReason &&
                    !prunedStops.has(sid) &&
                    operation.files.some(
                        (file) =>
                            file.status === 'cancelled' &&
                            record.inputs[file.id],
                    )
                ) {
                    // Publishing a result already removes its input. A stop can
                    // also cancel accepted siblings before their encoder starts.
                    if (await store.pruneSettledInputs(sid))
                        prunedStops.add(sid);
                }
            }
            for (const sid of candidates) {
                if (closing || fault) break;
                if (
                    operationSessions.has(sid) ||
                    blockedSessions.has(sid) ||
                    deleting.has(sid)
                )
                    continue;
                try {
                    const expired = await retention.expired(sid);
                    invalidSessions.delete(sid);
                    if (!expired || leases.has(sid)) continue;
                    deleting.add(sid);
                    try {
                        await retention.removeExpired(sid);
                    } finally {
                        deleting.delete(sid);
                    }
                    invalidSessions.delete(sid);
                } catch (error) {
                    if (error instanceof InvalidSessionRecordError) {
                        if (!invalidSessions.has(sid)) report(error, sid);
                        invalidSessions.add(sid);
                    } else throw error;
                }
            }
            if (operations.some(canProcess)) wake();
        })()
            .catch((error) => halt(error))
            .finally(() => {
                maintenance = null;
                notifyDrained();
            });
        return maintenance;
    }

    function armMaintenance() {
        if (closing || fault) return;
        maintenanceTimer = clock.setTimeout(() => {
            maintenanceTimer = undefined;
            void sweep().then(armMaintenance);
        }, config.sweepIntervalMs);
        maintenanceTimer.unref?.();
    }

    function start(): Promise<void> {
        if (initialization) return initialization;
        initialization = (async () => {
            if (closing || owners.has(root))
                throw new ConversionTransitionError(
                    'conversion_conflict',
                    'A runtime already owns this storage, or this runtime is stopped',
                );
            owners.add(root);
            ownsRoot = true;
            initializing = true;
            try {
                await retention.ensureRoot();
                for (const sid of await store.listSessions()) {
                    try {
                        await store.recoverAfterRestart(sid);
                    } catch (error) {
                        if (isStorageIoFailure(error)) throw error;
                        blockedSessions.add(sid);
                        report(error, sid);
                    }
                }
                if (closing) return;
                started = true;
                accepting = true;
                await sweep();
                if (fault) throw fault;
                armMaintenance();
            } catch (error) {
                halt(error);
                accepting = false;
                closing = true;
                throw error;
            } finally {
                initializing = false;
                notifyDrained();
            }
        })();
        return initialization;
    }

    async function createOperation(sid: string, request: unknown) {
        const release = acquireSessionUse(sid);
        let releaseClaim: (() => void) | undefined;
        const previous = admissionTail;
        let unlock!: () => void;
        admissionTail = new Promise<void>((resolve) => {
            unlock = resolve;
        });
        await previous;
        try {
            assertAccepting();
            // Application ownership also protects callers outside the HTTP adapter.
            releaseClaim = claimSessionWork(sid);
            let session;
            try {
                session = await readSessionInfo(sid, root);
            } catch (error) {
                if (error instanceof InvalidSessionRecordError) {
                    blockedSessions.add(sid);
                    report(error, sid);
                    throw new ConversionStorageError(
                        'Invalid persisted session',
                        error,
                    );
                }
                if (
                    error &&
                    typeof error === 'object' &&
                    'code' in error &&
                    error.code === 'ENOENT'
                )
                    throw new ConversionTransitionError(
                        'session_not_found',
                        'Session not found',
                    );
                const failure = new ConversionStorageError(
                    'Unable to read session during operation creation',
                    error,
                );
                halt(failure, sid);
                throw failure;
            }
            if (session.sealedAt || session.counts.files)
                throw new ConversionTransitionError(
                    'conversion_conflict',
                    'Session already used by legacy upload',
                );
            const parsed = ApiCreateConversionRequestSchema.safeParse(request);
            if (!parsed.success)
                throw new ConversionTransitionError(
                    'invalid_request',
                    'Invalid conversion manifest or options',
                );
            const intent = parsed.data;
            const existing = await records(new Set([...activeSessions, sid]));
            if (blockedSessions.has(sid))
                throw new ConversionStorageError(
                    'Session requires storage recovery',
                );
            const prior = existing.find(
                (record) => record.operation.sessionId === session.id,
            );
            if (prior) {
                if (
                    prior.operation.requestId !== intent.requestId ||
                    prior.operation.files.length !== intent.files.length
                )
                    throw new ConversionTransitionError(
                        'conversion_conflict',
                        'Session already has a different conversion intent',
                    );
                const existingManifest = prior.operation.files.map((file) => ({
                    clientId: file.clientId,
                    name: file.name,
                    sizeBytes: file.declaredBytes,
                }));
                const requestedManifest = intent.files.map((file) => ({
                    ...file,
                    name: sanitizeConversionFileName(file.name),
                }));
                if (
                    !isDeepStrictEqual(
                        prior.operation.options,
                        intent.options,
                    ) ||
                    !isDeepStrictEqual(existingManifest, requestedManifest)
                )
                    throw new ConversionTransitionError(
                        'conversion_conflict',
                        'Session already has a different conversion intent',
                    );
                return prior;
            }
            if (
                existing.filter(
                    (record) => !isConversionTerminal(record.operation),
                ).length +
                    blockedSessions.size >=
                config.maxOperations
            )
                throw new ConversionTransitionError(
                    'conversion_capacity_exceeded',
                    'Too many active conversion operations',
                );
            const operation = createConversionOperation(intent, {
                id: secureId(),
                sessionId: session.id,
                fileIds: intent.files.map(() => secureId()),
                expiresAt: session.expiresAt,
                limits: imageLimits,
                now: clock.now(),
                processingOptions: {
                    ...DEFAULT_IMG_OPTS,
                    limitInputPixels: config.maxInputPixels,
                    maxDimension: config.maxDimension,
                },
            });
            const created = await durableMutation(sid, () =>
                store.create(operation),
            );
            activeSessions.add(sid);
            return created;
        } finally {
            releaseClaim?.();
            unlock();
            release();
        }
    }

    async function acceptUpload(
        sid: string,
        oid: string,
        fileId: string,
        source: UploadSource,
        assertRequestActive?: () => void,
    ) {
        const release = acquireSessionUse(sid);
        try {
            const accepted = await durableMutation(sid, () =>
                store.acceptUpload(
                    sid,
                    oid,
                    fileId,
                    source,
                    assertRequestActive,
                ),
            );
            if (canProcess(accepted)) wake();
            return accepted;
        } finally {
            release();
        }
    }

    async function rejectUpload(
        sid: string,
        oid: string,
        fileId: string,
        error: ConversionFileError,
    ) {
        const release = acquireSessionUse(sid);
        try {
            const rejected = await durableMutation(sid, () =>
                store.update(sid, oid, (operation) =>
                    rejectConversionUpload(
                        operation,
                        fileId,
                        error,
                        clock.now(),
                    ),
                ),
            );
            if (canProcess(rejected)) wake();
            return rejected;
        } finally {
            release();
        }
    }

    async function cancel(sid: string, oid: string) {
        const release = acquireSessionUse(sid);
        try {
            return await durableMutation(sid, () =>
                stopOperation(sid, oid, 'user_cancelled'),
            );
        } finally {
            release();
        }
    }

    /** Process-local per-slot admission, acquired by the HTTP adapter before
     * parsing bytes. Different slots/sessions may proceed within maxUploads.
     * The adapter touches on data and checks validity before durable acceptance.
     * Timeout/cancellation does not release capacity: transport and temporary
     * cleanup must settle before the owner calls release (which is idempotent). */
    function beginUpload(
        sid: string,
        fileId: string,
        expiresAt: string,
        onTimeout: (reason: 'idle' | 'total' | 'expired') => void,
    ) {
        ConversionIdSchema.parse(fileId);
        assertAccepting();
        const remaining = new Date(expiresAt).getTime() - clock.now().getTime();
        if (!Number.isFinite(remaining) || remaining <= 0)
            throw new ConversionTransitionError(
                'session_expired',
                'Session expired',
            );
        const key = `${sid}/${fileId}`;
        if (uploads.has(key))
            throw new ConversionTransitionError(
                'upload_in_progress',
                'Slot already has an active upload',
            );
        if (uploads.size >= config.maxUploads)
            throw new ConversionTransitionError(
                'upload_slots_full',
                'Too many active uploads',
            );
        const releaseUse = acquireSessionUse(sid);
        uploads.add(key);
        let released = false;
        let timedOut = false;
        let idle: Timer;
        const beganAt = clock.now().getTime();
        let lastActivity = beganAt;
        const expire = (reason: 'idle' | 'total' | 'expired') => {
            if (released || timedOut) return;
            timedOut = true;
            try {
                onTimeout(reason);
            } catch (error) {
                report(error, sid);
            }
        };
        const total = clock.setTimeout(
            () =>
                expire(remaining <= config.uploadTotalMs ? 'expired' : 'total'),
            Math.min(remaining, config.uploadTotalMs),
        );
        const checkDeadline = () => {
            const now = clock.now().getTime();
            if (now >= beganAt + Math.min(remaining, config.uploadTotalMs))
                expire(remaining <= config.uploadTotalMs ? 'expired' : 'total');
            else if (now >= lastActivity + config.uploadIdleMs) expire('idle');
        };
        const touch = () => {
            checkDeadline();
            if (released || timedOut) return;
            lastActivity = clock.now().getTime();
            if (idle) clock.clearTimeout(idle);
            idle = clock.setTimeout(() => expire('idle'), config.uploadIdleMs);
        };
        const assertActive = () => {
            checkDeadline();
            if (
                released ||
                timedOut ||
                clock.now().getTime() >= new Date(expiresAt).getTime()
            )
                throw new ConversionTransitionError(
                    'upload_error',
                    'Upload expired or timed out',
                );
        };
        touch();
        return {
            touch,
            assertActive,
            reserveStorage: (maxStagedBytes: bigint) =>
                reserveStorage(key, maxStagedBytes, assertActive),
            release() {
                if (released) return;
                released = true;
                clock.clearTimeout(total);
                clock.clearTimeout(idle);
                uploads.delete(key);
                releaseStorage(key);
                releaseUse();
            },
        };
    }

    function stop(): Promise<{ drained: boolean }> {
        if (stopping) return stopping;
        closing = true;
        accepting = false;
        if (maintenanceTimer) clock.clearTimeout(maintenanceTimer);
        maintenanceTimer = undefined;
        stopping = new Promise((resolve) => {
            const complete = () => {
                drainListeners.delete(complete);
                clock.clearTimeout(timer);
                resolve({ drained: true });
            };
            const timer = clock.setTimeout(() => {
                drainListeners.delete(complete);
                resolve({ drained: false }); // Do not release live work or delete input.
            }, config.shutdownGraceMs);
            drainListeners.add(complete);
            notifyDrained();
        });
        return stopping;
    }

    return {
        read: async (...args: Parameters<Store['read']>) => {
            try {
                return await store.read(...args);
            } catch (error) {
                if (isStorageIoFailure(error)) halt(error, args[0]);
                throw error;
            }
        },
        completedOutput: async (
            ...args: Parameters<Store['completedOutput']>
        ) => {
            try {
                return await store.completedOutput(...args);
            } catch (error) {
                if (isStorageIoFailure(error)) halt(error, args[0]);
                throw error;
            }
        },
        start,
        stop,
        wake,
        sweep,
        createOperation,
        acceptUpload,
        rejectUpload,
        cancel,
        beginUpload,
        acquireSessionUse,
        isReady: () => started && accepting && !fault,
        whenIdle: async () => {
            while (worker) await worker;
        },
        diagnostics: () => ({
            active: active ? { ...active } : null,
            blockedSessions: [...blockedSessions],
            invalidSessions: [...invalidSessions],
            failed: Boolean(fault),
        }),
    };
}
export type ConversionRuntime = ReturnType<typeof createConversionRuntime>;
