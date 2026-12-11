# Data and Persistence

The API holds an exclusive lock on `UPLOAD_DIR/.api-owner.sqlite` for its lifetime. Each session has a separate directory under `UPLOAD_DIR` (default `data/uploads`). Creating a conversion adds its operation record and directories for inputs, staging and receipts. [Ownership](../../../apps/api/src/services/storage-ownership.ts) · [Storage paths](../../../apps/api/src/services/storage.paths.ts) · [Record schemas](../../../apps/api/src/services/conversion-storage.schema.ts)

| Within the session directory         | Contents                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `session.info.json`                  | Fixed expiry and bearer-token hash.                                                                                             |
| `conversion.info.json`               | Manifest, limits, file states and accepted-input fingerprints. The API replaces the record atomically and validates it on read. |
| `.conversion-staging/`               | Private working files for accepting an upload or publishing an encoded image.                                                   |
| `inputs/{fileId}`                    | Accepted source bytes retained for processing.                                                                                  |
| `{fileId}.{ext}` and `{fileId}.json` | Encoded image and its metadata.                                                                                                 |
| `.conversion-commits/{fileId}.json`  | Receipt binding the file and operation to the output metadata, byte count and SHA-256 digest.                                   |

The receiver writes and hashes a single multipart file under `.conversion-staging/` on the durable volume. Storage checks its declared byte count, syncs and promotes it into `inputs/`, and persists the operation before acknowledging. Settled files can discard their input bytes while the operation retains the fingerprint. Startup also cleans abandoned request directories from older versions under `UPLOAD_TMP_DIR` (default `data/tmp`). [Upload receiver](../../../apps/api/src/controllers/conversion-upload.http.ts) · [Conversion storage](../../../apps/api/src/services/conversion-storage.service.ts)

Before serving metadata, an image or a ZIP member, the API verifies the completed slot against its receipt, metadata and image digest. Startup uses the same evidence to recover a publication interrupted before its final snapshot. The expiry sweep reclaims expired conversions and sessions without conversions, including sealed legacy sessions, after active leases settle. [Download routes](../../../apps/api/src/routes/conversion-files.routes.ts) · [Restart recovery](../dynamic/recover-conversion.md)
