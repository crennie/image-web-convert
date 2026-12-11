# Restart recovery

The API acquires the volume lock before it touches request staging or session data. Recovery runs on startup and ends with an initial sweep for expired sessions and ready work. [Process entry point](../../../apps/api/src/main.ts) · [Runtime](../../../apps/api/src/services/conversion-runtime.service.ts)

```mermaid
sequenceDiagram
    participant Main as API entrypoint
    participant Runtime as Conversion runtime
    participant Store as Conversion storage
    participant Disk as Local filesystem

    Main->>Disk: Lock the storage root
    Main->>Main: Check encoder installation
    Main->>Disk: Remove abandoned legacy request staging
    Main->>Runtime: Start
    Runtime->>Store: Discover operation directories
    loop Each operation session
        Store->>Disk: Restrict directories and regular files to owner-only access
        Store->>Disk: Read operation, receipts, outputs and inputs
        Store->>Store: Reconcile file outcomes and apply expiry
        Store->>Disk: Persist reconciled state and remove incomplete artifacts
    end
    Runtime->>Runtime: Sweep expired sessions and wake ready work
    Main->>Main: Listen and mark ready
```

| Evidence on disk                                                                       | Recovery action                                                                                                                                                                             |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A processing slot has a valid receipt, matching metadata and image digest.             | Complete the slot using the receipt's original finish time.                                                                                                                                 |
| A processing slot has no receipt.                                                      | Settle the interrupted file and remove unpublished artifacts. For a live operation without a stop reason, the file error is `processing_interrupted`. Other eligible uploads can still run. |
| An uploaded slot in a live operation has missing bytes or a fingerprint mismatch.      | Fail that slot with `storage_error`.                                                                                                                                                        |
| A receipt is malformed, its artifacts disagree, or a completed slot lacks its receipt. | Report and block the affected session. Recovery continues for healthy sessions.                                                                                                             |
| An inspection, read, write or cleanup encounters a filesystem I/O fault.               | Halt recovery. Uncertain data stays available for the next startup to reconcile.                                                                                                            |

Storage restores mode `0700` on each operation directory and its input, staging and receipt directories, and `0600` on their regular files. It skips symlinks when restoring file modes. Once the API is serving requests, a fatal storage fault drops readiness and starts bounded shutdown with a nonzero exit. The periodic sweep also reclaims expired sessions after their active leases settle. [Storage recovery](../../../apps/api/src/services/conversion-storage.service.ts) · [Session retention](../../../apps/api/src/services/session-retention.service.ts)
