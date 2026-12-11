import { z } from 'zod';

function apiErrorSchema<T extends string>(type: T) {
    return z.object({
        type: z.literal(type),
        message: z.string().optional(),
    });
}

export const ApiErrorTokenSchema = apiErrorSchema('invalid_token');
export type ApiErrorToken = z.infer<typeof ApiErrorTokenSchema>;

export const ApiErrorSessionNotFoundSchema =
    apiErrorSchema('session_not_found');
export type ApiErrorSessionNotFound = z.infer<
    typeof ApiErrorSessionNotFoundSchema
>;

export const ApiErrorSessionExpiredSchema = apiErrorSchema('session_expired');
export type ApiErrorSessionExpired = z.infer<
    typeof ApiErrorSessionExpiredSchema
>;

export const ApiErrorUploadInProgressSchema =
    apiErrorSchema('upload_in_progress');
export const ApiErrorUploadSlotsFullSchema =
    apiErrorSchema('upload_slots_full');
export type ApiErrorUploadInProgress = z.infer<
    typeof ApiErrorUploadInProgressSchema
>;

export const ApiErrorUploadFilesSchema = apiErrorSchema('upload_error');
export type ApiErrorUploadFiles = z.infer<typeof ApiErrorUploadFilesSchema>;

export const ApiErrorInvalidRequestSchema = apiErrorSchema('invalid_request');
export type ApiErrorInvalidRequest = z.infer<
    typeof ApiErrorInvalidRequestSchema
>;

export const ApiErrorFileNotFoundSchema = apiErrorSchema('file_not_found');
export type ApiErrorFileNotFound = z.infer<typeof ApiErrorFileNotFoundSchema>;

export const ApiErrorUploadLimitExceededSchema = apiErrorSchema(
    'upload_limit_exceeded',
);
export type ApiErrorUploadLimitExceeded = z.infer<
    typeof ApiErrorUploadLimitExceededSchema
>;

export const ApiErrorOperationNotFoundSchema = apiErrorSchema(
    'operation_not_found',
);
export const ApiErrorConversionConflictSchema = apiErrorSchema(
    'conversion_conflict',
);
export const ApiErrorConversionCapacitySchema = apiErrorSchema(
    'conversion_capacity_exceeded',
);
export const ApiErrorStaleFileUploadSchema =
    apiErrorSchema('stale_file_upload');
export const ApiErrorUploadSizeMismatchSchema = apiErrorSchema(
    'upload_size_mismatch',
);
export const ApiErrorStorageSchema = apiErrorSchema('storage_error');

export const ApiErrorSchema = z.discriminatedUnion('type', [
    ApiErrorOperationNotFoundSchema,
    ApiErrorConversionConflictSchema,
    ApiErrorConversionCapacitySchema,
    ApiErrorStaleFileUploadSchema,
    ApiErrorUploadSizeMismatchSchema,
    ApiErrorStorageSchema,
    ApiErrorTokenSchema,
    ApiErrorSessionNotFoundSchema,
    ApiErrorSessionExpiredSchema,
    ApiErrorUploadInProgressSchema,
    ApiErrorUploadSlotsFullSchema,
    ApiErrorUploadFilesSchema,
    ApiErrorInvalidRequestSchema,
    ApiErrorFileNotFoundSchema,
    ApiErrorUploadLimitExceededSchema,
]);
export type ApiError = z.infer<typeof ApiErrorSchema>;
