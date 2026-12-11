# ADR-003: Backend-owned asynchronous conversions

Status: Accepted
Date: 2026-09-30

## Context

Conversion can outlive an upload request or a browser tab. A client that loses an upload response needs to discover whether the API accepted the file before retransmitting it.

## Decision

The API owns one operation per session. Its manifest and options are fixed at creation. Each upload, cancellation or processing transition updates the operation on disk. The scheduler picks ready operations in queue order, processes files in manifest order and can advance work after the browser disconnects. [Runtime](../../../apps/api/src/services/conversion-runtime.service.ts) · [Conversion lifecycle](../dynamic/process-conversion.md)

## Consequences

An upload acknowledgement confirms durable input acceptance. The browser shows transfer progress locally and learns file outcomes from revisioned snapshots. After an uncertain transfer, it reads the snapshot before retrying the slot. The API accounts for capacity and expiry even while a batch is waiting for uploads. [Browser controller](../../../apps/web/app/routes/conversion/conversionController.ts) · [Operating constraints](../quality/constraints.md)
