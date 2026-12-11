# ADR-002: Commit converted files independently

Status: Accepted
Date: 2026-10-02

## Context

A batch may contain an image the encoder cannot decode. Users still need the successful files, including when they cancel the remaining work or the API restarts mid-batch.

## Decision

Commit each converted output separately. Storage verifies the staged image, publishes the image and metadata, writes a receipt with the output fingerprint, then replaces the operation snapshot. The receipt lets recovery establish that publication finished if the API crashed before it updated the snapshot. [Storage implementation](../../../apps/api/src/services/conversion-storage.service.ts) · [Restart recovery](../dynamic/recover-conversion.md)

## Consequences

Users can download a committed file while siblings are processing, failed or cancelled. Each read verifies the committed metadata and image against the receipt, adding disk I/O. A ZIP can include the available requested files and list missing IDs in `X-Missing-Ids`. [Download routes](../../../apps/api/src/routes/conversion-files.routes.ts)
