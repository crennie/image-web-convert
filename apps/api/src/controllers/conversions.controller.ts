import type { Request, Response } from 'express';
import {
    conversionSnapshot,
    acceptConversionUpload,
    ConversionTransitionError,
} from '../services/conversions.service';
import {
    MULTIPART_FRAMING_BYTES,
    receiveConversionUpload,
    MultipartFramingLimitError,
} from './conversion-upload.http';
import {
    authorizeConversion,
    conversionParam,
    conversionRuntime,
} from './conversions.http';

export async function create(req: Request, res: Response) {
    const session = await authorizeConversion(req, res);
    if (!session) return;
    const record = await conversionRuntime(req).createOperation(
        session.id,
        req.body,
    );
    res.status(201).json(conversionSnapshot(record.operation));
}
export async function show(req: Request, res: Response) {
    if (!(await authorizeConversion(req, res))) return;
    const runtime = conversionRuntime(req);
    const sid = conversionParam(req, 'sid');
    const release = runtime.acquireSessionUse(sid);
    try {
        const record = await runtime.read(
            sid,
            conversionParam(req, 'operationId'),
        );
        res.json(conversionSnapshot(record.operation));
    } finally {
        release();
    }
}
export async function cancel(req: Request, res: Response) {
    if (!(await authorizeConversion(req, res))) return;
    const record = await conversionRuntime(req).cancel(
        conversionParam(req, 'sid'),
        conversionParam(req, 'operationId'),
    );
    res.json(conversionSnapshot(record.operation));
}
export async function upload(req: Request, res: Response) {
    const session = await authorizeConversion(req, res);
    if (!session) return;
    const runtime = conversionRuntime(req);
    const sid = conversionParam(req, 'sid');
    const operationId = conversionParam(req, 'operationId');
    const fileId = conversionParam(req, 'fileId');
    const record = await runtime.read(sid, operationId);
    const slot = record.operation.files.find((file) => file.id === fileId);
    if (!slot)
        throw new ConversionTransitionError(
            'file_not_found',
            'File does not belong to operation',
        );
    // Validate before consuming bytes, including immutable accepted-slot retries.
    acceptConversionUpload(
        record.operation,
        fileId,
        slot.declaredBytes,
        new Date(),
    );
    if ('uploadedAt' in slot && slot.uploadedAt) {
        res.json(conversionSnapshot(record.operation));
        req.resume();
        return;
    }
    const abort = new AbortController();
    const admission = runtime.beginUpload(
        sid,
        fileId,
        session.expiresAt,
        () => {
            // Capture before abort: pipeline teardown can detach req.socket.
            const socket = req.socket;
            abort.abort();
            socket?.destroy();
        },
    );
    const disconnect = () => abort.abort();
    req.once('aborted', disconnect);
    res.once('close', disconnect);
    const assertActive = () => {
        admission.assertActive();
        if (abort.signal.aborted || req.aborted || res.destroyed)
            throw new ConversionTransitionError(
                'upload_error',
                'Upload interrupted',
            );
    };
    try {
        assertActive();
        await admission.reserveStorage(
            BigInt(slot.declaredBytes) + BigInt(MULTIPART_FRAMING_BYTES),
        );
        assertActive();
        const accepted = await runtime.acceptUpload(
            sid,
            operationId,
            fileId,
            (stage) =>
                receiveConversionUpload(
                    req,
                    stage,
                    slot.declaredBytes,
                    abort.signal,
                    admission.touch,
                ),
            assertActive,
        );
        res.json(conversionSnapshot(accepted.operation));
    } catch (error) {
        if (
            error instanceof ConversionTransitionError &&
            !(error instanceof MultipartFramingLimitError) &&
            (error.type === 'upload_size_mismatch' ||
                error.type === 'upload_limit_exceeded')
        ) {
            await runtime.rejectUpload(sid, operationId, fileId, {
                type: error.type,
                message: error.message,
            });
        }
        throw error;
    } finally {
        req.off('aborted', disconnect);
        res.off('close', disconnect);
        admission.release();
    }
}
