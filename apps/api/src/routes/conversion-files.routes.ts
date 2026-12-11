import { Router, type Request, type Response } from 'express';
import {
    ApiDownloadFilesRequestSchema,
    ConversionIdSchema,
} from '@image-web-convert/schemas';
import {
    requireAuthorizedConversion,
    conversionHandler,
    conversionParam,
    conversionRuntime,
} from '../controllers/conversions.http';
import { ConversionTransitionError } from '../services/conversions.service';
import { parseConversionJson, requireJson } from '../controllers/request.http';
import {
    resolveFilesByIds,
    archiveDownloadHeaders,
    archiveSlotAvailable,
    writeZip,
    ArchiveClientAbortError,
    acquireArchiveSlot,
    ARCHIVE_TIMEOUT_MS,
    ArchiveLimitError,
} from '../services/files.service';

// File routes serve only outputs committed by the current conversion operation.
const router: Router = Router({ mergeParams: true });
router.post('/download', requireJson);
// Validate decoded file segments before the shared authentication/read middleware.
router.use('/:fileId', (req, res, next) => {
    if (!ConversionIdSchema.safeParse(req.params.fileId).success) {
        res.status(400).json({
            type: 'invalid_request',
            message: 'Invalid identifier',
        });
        return;
    }
    next();
});
router.use(requireAuthorizedConversion);

function sendArchiveBusy(
    res: Response,
    message = 'Too many active archive downloads',
) {
    res.status(503).json({ type: 'archive_busy', message });
}

function downloadHandler(
    handle: (req: Request, res: Response, signal: AbortSignal) => Promise<void>,
    timeoutMs?: number,
) {
    return conversionHandler(async (req, res) => {
        if (res.destroyed) return;
        const controller = new AbortController();
        const disconnected = () => {
            if (!res.writableFinished)
                controller.abort(new ArchiveClientAbortError());
        };
        res.once('close', disconnected);
        const timer =
            timeoutMs === undefined
                ? undefined
                : setTimeout(
                      () =>
                          controller.abort(
                              new ArchiveLimitError(
                                  'Archive download timed out',
                              ),
                          ),
                      timeoutMs,
                  ).unref();
        try {
            await handle(req, res, controller.signal);
        } catch (error) {
            if (error instanceof ArchiveClientAbortError) return;
            if (!res.headersSent) {
                res.removeHeader('Content-Disposition');
                res.removeHeader('Content-Type');
            }
            if (error instanceof ArchiveLimitError) {
                if (res.headersSent) res.destroy();
                else sendArchiveBusy(res, error.message);
                return;
            }
            throw error;
        } finally {
            if (timer) clearTimeout(timer);
            res.off('close', disconnected);
        }
    });
}

async function committedReader(req: Request, signal: AbortSignal) {
    const runtime = conversionRuntime(req);
    const sid = conversionParam(req, 'sid');
    const record = await runtime.read(sid, undefined, signal);
    signal.throwIfAborted();
    return async (sessionId: string, id: string) => {
        try {
            return (
                await runtime.completedOutput(sessionId, record, id, signal)
            ).meta;
        } catch (error) {
            if (
                error instanceof ConversionTransitionError &&
                error.type === 'file_not_found'
            )
                return null;
            throw error;
        }
    };
}

router.get(
    '/:fileId/meta',
    downloadHandler(async (req, res, signal) => {
        const read = await committedReader(req, signal);
        const meta = await read(
            conversionParam(req, 'sid'),
            conversionParam(req, 'fileId'),
        );
        signal.throwIfAborted();
        if (!meta)
            throw new ConversionTransitionError(
                'file_not_found',
                'No completed output for this file',
            );
        res.json(meta);
    }),
);
router.get(
    '/:fileId',
    downloadHandler(async (req, res, signal) => {
        const { found } = await resolveFilesByIds(
            conversionParam(req, 'sid'),
            [conversionParam(req, 'fileId')],
            await committedReader(req, signal),
            signal,
        );
        signal.throwIfAborted();
        if (!found.length)
            throw new ConversionTransitionError(
                'file_not_found',
                'No completed output for this file',
            );
        res.setHeader('Content-Type', found[0].contentType);
        res.setHeader('Content-Disposition', found[0].contentDisposition);
        await new Promise<void>((resolve, reject) =>
            res.sendFile(found[0].absPath, (error) =>
                error ? reject(error) : resolve(),
            ),
        );
    }),
);

router.post(
    '/download',
    (req, res, next) => {
        // Check capacity before consuming JSON, then claim atomically after validation.
        if (archiveSlotAvailable()) parseConversionJson(req, res, next);
        else sendArchiveBusy(res);
    },
    downloadHandler(async (req, res, signal) => {
        const parsed = ApiDownloadFilesRequestSchema.safeParse(req.body);
        if (!parsed.success)
            throw new ConversionTransitionError(
                'invalid_request',
                'Body must include { ids: string[] }',
            );
        const releaseArchive = acquireArchiveSlot();
        if (!releaseArchive) {
            sendArchiveBusy(res);
            return;
        }
        try {
            const { found, missing } = await resolveFilesByIds(
                conversionParam(req, 'sid'),
                parsed.data.ids,
                await committedReader(req, signal),
                signal,
            );
            signal.throwIfAborted();
            if (!found.length)
                throw new ConversionTransitionError(
                    'file_not_found',
                    'No requested outputs are completed',
                );
            if (missing.length)
                res.setHeader('X-Missing-Ids', missing.join(','));
            const headers = archiveDownloadHeaders(
                parsed.data.archiveName ?? 'images.zip',
            );
            res.setHeader('Content-Type', headers.contentType);
            res.setHeader('Content-Disposition', headers.contentDisposition);
            await writeZip(res, found, signal);
        } finally {
            releaseArchive();
        }
    }, ARCHIVE_TIMEOUT_MS),
);
export default router;
