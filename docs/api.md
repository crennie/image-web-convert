# Conversion API

A batch uses one session and one conversion operation. `POST /api/sessions` returns HTTP 201 with `sid`, `token`, `expiresAt` and the effective limits in `imageConfig`. Send `Authorization: Bearer <token>` with every subsequent request, including downloads. The expiry time is fixed when the session is created.

All paths below are relative to `/api/sessions/:sid`.

| Method | Path                                      | Request or result                                      |
| ------ | ----------------------------------------- | ------------------------------------------------------ |
| POST   | `/conversions`                            | Create the operation from a JSON manifest              |
| PUT    | `/conversions/:operationId/files/:fileId` | Upload one file as multipart form data                 |
| GET    | `/conversions/:operationId`               | Read the current operation and per-file states         |
| POST   | `/conversions/:operationId/cancel`        | Request cancellation and receive the updated operation |
| GET    | `/files/:fileId`                          | Download a completed image                             |
| GET    | `/files/:fileId/meta`                     | Read its source and output metadata                    |
| POST   | `/files/download`                         | Download a ZIP of the requested completed images       |

## Create and upload

Send the manifest as `application/json`. Give each file its own `clientId` and declare its exact size in bytes. This manifest requests WebP output for one PNG file.

```json
{
    "requestId": "batch-1",
    "options": { "outputMime": "image/webp" },
    "files": [{ "clientId": "photo-1", "name": "photo.png", "sizeBytes": 12345 }]
}
```

The API returns HTTP 201 with the operation `id` and a `files` array. Match each `clientId` to its assigned file `id` and PUT the image to that slot. Use one file part (the browser calls it `file`) and no other fields. The acknowledgement contains a snapshot of the operation after the API has accepted the bytes. Once every slot has an accepted upload or a permanent failure, the API schedules the batch automatically.

If the creation response is lost, resend the same request ID, options and ordered manifest. Different intent in the same session returns HTTP 409 `conversion_conflict`. If an upload acknowledgement is lost, read the operation first. Retry an `awaiting_upload` slot with its original file. An accepted slot cannot be overwritten.

| Response                           | Client action                                                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 409 `upload_in_progress`           | Wait for the other upload to settle and check the slot again                                          |
| 503 `upload_slots_full`            | Pause for `Retry-After` before retrying. The API has not consumed the upload                          |
| 503 `conversion_capacity_exceeded` | Wait for operation capacity or free disk space before submitting again                                |
| 413 `upload_limit_exceeded`        | Check file count and bytes against `imageConfig`. Each upload also allows 64 KiB of multipart framing |
| 429                                | Wait for `Retry-After` before issuing another request                                                 |

Manifest and archive requests require `Content-Type: application/json`. Malformed JSON returns 400, oversized JSON returns 413, and unsupported media types or encodings return 415. JSON parser errors use `{ "error": { "code", "message" } }`. Conversion validation errors use `{ "type", "message" }`.

## Read results and cancel

Creation, upload, status and cancellation return the same snapshot shape. Use `revision` to distinguish newer snapshots when responses arrive out of order. Use `files[].status` to track each file and `counts` for the batch totals. Polling only reads state. A successful status request returns 200 even for a failed or partially completed operation.

A completed file includes `output.url` and `output.metaUrl`, relative to the API base. Results are available immediately until session expiry. Cancellation skips work that has yet to start. The active encoder may finish and its result is available alongside previously committed images. When the browser leaves the page, it sends a best-effort cancellation request. If delivery fails, processing can continue without the browser.

The encoder accepts JPEG, PNG, WebP, GIF, AVIF, HEIC/HEIF and TIFF inputs and writes WebP, JPEG, PNG or AVIF. Conversion uses the first frame, applies EXIF orientation, normalizes color to sRGB and strips source metadata. JPEG output flattens transparency onto white. See the [image formats](../libs/schemas/src/lib/image.ts) and [operation schemas](../libs/schemas/src/lib/api/conversions.ts).

## Download a ZIP

Send `{ "ids": ["file-1", "file-2"], "archiveName": "images.zip" }` as JSON, using the server-assigned file IDs. Supply 1–32 distinct IDs. Each ID accepts 1–128 ASCII letters, digits, underscores or hyphens. The optional archive name accepts 1–128 characters.

The archive contains completed files in the requested order, with unique entry names. It stores JPEG and WebP entries without recompression and deflates PNG and AVIF entries. When only some files are available, the `X-Missing-Ids` response header lists the omitted IDs. If none are available, the API returns 404. The API allows two archives at once and returns 503 `archive_busy` when both slots are in use. A 30-second deadline covers lookup, digest verification and streaming. If the stream fails after headers have been sent, the API closes the response.

For deployment limits and expiry settings, see the [self-host guide](self-host.md#runtime-settings). For the on-disk guarantees behind a completed download, see the [architecture guide](architecture/README.md).
