# Domain Model

```mermaid
classDiagram
    direction LR
    Session "1" --> "0..1" ConversionOperation : owns
    ConversionOperation "1" --> "1..*" FileSlot : defines in manifest order
    FileSlot "1" --> "0..1" AcceptedInput : accepts
    FileSlot "1" --> "0..1" CompletedOutput : commits
```

A session grants bearer access until a fixed expiry. Session creation returns the effective upload limits. A conversion records its limits and fixes the output format and ordered manifest. Retrying creation with the same request ID, options and manifest returns the existing operation. Changing that intent produces a conflict. [Session service](../../../apps/api/src/services/sessions.service.ts) · [Conversion runtime](../../../apps/api/src/services/conversion-runtime.service.ts)

Each slot maps a client ID to a server-assigned file ID and declared size. Acceptance fixes the input bytes for that slot. The slot can finish as completed, failed or cancelled. Each committed output is available until expiry, including while siblings are processing or after cancellation. [Conversion lifecycle](../dynamic/process-conversion.md) · [Persisted records](data.md)
