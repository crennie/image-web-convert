# ADR-001: Use a process-owned filesystem runtime

Status: Accepted
Date: 2026-10-02

## Context

The private installation needs to resume queued work and serve completed images after an API restart. Scheduling, upload claims, disk reservations and download leases all depend on one view of active work.

## Decision

One persistent API process owns the conversion runtime. Before cleanup or recovery, it takes an exclusive SQLite lock on `UPLOAD_DIR/.api-owner.sqlite` and holds it through shutdown. A competing process fails startup. The OS releases the lock when the owner exits. Sessions, operations, image files and receipts live in the filesystem alongside the lock file. [Ownership implementation](../../../apps/api/src/services/storage-ownership.ts) · [Storage layout](../static/data.md)

## Consequences

The operator preserves a private local volume with working filesystem locks across restarts. Each encoder child receives an open input descriptor and returns metadata and bytes to the API. Only the API publishes files and manages the queue. Sharing work across API replicas would require cross-process coordination. [Deployment](../static/deployment.md) · [Restart recovery](../dynamic/recover-conversion.md)
