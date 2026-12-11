# System Context

A person selects images and an output format in their browser, follows each file's progress, and downloads completed results before the session expires. The supported installation serves trusted users behind a private access boundary.

```mermaid
flowchart LR
    person["Person converting images"] -->|Selects files and requests conversion| system["Image Web Convert"]
    system -->|Returns file outcomes and downloads| person
    system -. Optional telemetry .-> collector["Operator's telemetry collector"]
```

Conversion uses local storage and runs without an external service. The operator can enable OpenTelemetry export. See the [runtime containers](containers.md) and [private self-host guide](../../self-host.md).
