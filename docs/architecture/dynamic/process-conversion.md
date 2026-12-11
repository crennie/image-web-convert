# Conversion lifecycle

When a user submits a batch, the browser creates a session and sends its ordered manifest and output format. The conversion and download paths below are relative to `/api/sessions/{sid}` and require the session's bearer token.

```mermaid
sequenceDiagram
    actor Person
    participant Web as Browser application
    participant API as Express API
    participant Store as Local filesystem
    participant Worker as API scheduler
    participant Encoder as Encoder child

    Person->>Web: Submit files and output format
    Web->>API: POST /api/sessions
    API->>Store: Persist session and token hash
    API-->>Web: Session token, expiry, effective limits
    Web->>API: POST /conversions with fixed manifest
    API->>Store: Persist operation and file slots
    API-->>Web: IDs and authoritative snapshot
    par Upload and process
        loop Up to two uploads at a time
            Web->>API: PUT /conversions/{id}/files/{fileId}
            API->>Store: Stage and durably accept input
            API-->>Web: Accepted snapshot
        end
        API->>Worker: Wake when all slots are accepted or permanently failed
        loop Ready operations in queue order, files in manifest order
            Worker->>Store: Persist processing state
            Worker->>Encoder: Pass input descriptor and options
            Encoder-->>Worker: Output metadata and encoded length
            Worker->>Worker: Reserve disk space for output and commit
            Encoder-->>Worker: Stream encoded bytes into parent-owned staging
            Worker->>Store: Verify staged bytes and commit output or failure
        end
    and Observe progress
        loop While operation is active
            Web->>API: GET /conversions/{id}
            API-->>Web: Current snapshot
        end
    end
    Person->>Web: Download completed files
    Web->>API: GET /files/{fileId} or POST /files/download
    API->>Store: Verify requested commits and read available images
    API-->>Web: Image or ZIP stream
```

**Upload and retry.** The API checks the slot, claims upload capacity and reserves disk space before consuming a multipart body. An interrupted transfer leaves the slot open. A fully received file with the wrong byte count fails that slot. If the API reports `upload_slots_full`, the browser backs off and resumes one upload at a time. After an ambiguous network failure, a user retry first reads the snapshot and resends only if the slot still awaits upload. [Upload controller](../../../apps/api/src/controllers/conversions.controller.ts) · [Browser upload queue](../../../apps/web/app/routes/conversion/api/conversionUploadTransport.ts)

**Processing and download.** Once every slot is uploaded or permanently failed, the scheduler can run the accepted files independently of browser polling. A mix of successes and failures yields `partially_completed`. The browser may request each committed file as soon as its snapshot shows completion. ZIPs include requested completed files in request order.

**Stopping a batch.** A user cancellation stops work on waiting files. The active encoder can still finish and publish its output. A file deadline or session expiry terminates the active encoder and stops further processing. Committed files remain available until session expiry. Leaving the page sends a best-effort cancellation for an active operation. [State transitions](../../../apps/api/src/services/conversions.service.ts) · [Restart recovery](recover-conversion.md)
