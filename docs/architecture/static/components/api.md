# API Components

```mermaid
flowchart LR
    http["Express routes and controllers"]
    session["Session service and bearer authentication"]
    runtime["Conversion runtime"]
    state["Operation and file transitions"]
    store["Conversion storage"]
    encoder["Encoder child · Sharp and HEIC conversion"]
    files["File resolution and ZIP streaming"]
    disk[("Local filesystem")]

    http -->|Create or authenticate a session| session
    http -->|Admit work, read status, cancel, verify output| runtime
    http -->|Resolve and serve downloads| files
    runtime -->|Pass one open input descriptor at a time| encoder
    runtime -->|Apply lifecycle rules| state
    runtime -->|Accept, publish, verify, recover| store
    store -->|Validate transitions at commit| state
    session --> disk
    store --> disk
    encoder -->|Return bytes and metadata| runtime
    files -->|Read committed files| disk
```

The HTTP layer checks the session token, slot and upload capacity before staging multipart bytes. The runtime selects ready operations in FIFO order once all slots have been accepted or permanently rejected. It processes each batch in manifest order. HEIC preprocessing and Sharp encoding run in a short-lived child. The parent terminates it on timeout or expiry and holds the slot through child exit. [Runtime](../../../../apps/api/src/services/conversion-runtime.service.ts) · [Image service](../../../../apps/api/src/services/image.service.ts)

Download routes hold a session lease through response completion or disconnect. For each requested file, conversion storage verifies the committed output. Express sends individual images and the file service streams ZIPs. [File routes](../../../../apps/api/src/routes/conversion-files.routes.ts) · [Data and persistence](../data.md)
