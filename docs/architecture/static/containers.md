# Runtime Containers

```mermaid
flowchart LR
    web["React Router SSR server"] -->|Delivers HTML and client assets| browser["Hydrated browser application"]
    browser -->|Session creation and authenticated conversion requests| api["Express API and scheduler"]
    api -->|Returns snapshots and streams downloads| browser
    api -->|Passes input and receives result| child["Short-lived encoder child"]
    api -->|Reads and writes session records and files| disk[("Local filesystem")]
```

The SSR server renders the document and sets its security headers. After hydration, the browser keeps the bearer token and references to selected files in memory, tracks upload progress, polls the API, and saves downloads. Refreshing the page loses access to the batch. [SSR entry](../../../apps/web/app/entry.server.tsx) · [Session provider](../../../libs/ui/src/lib/session/SessionContext.tsx) · [Conversion controller](../../../apps/web/app/routes/conversion/conversionController.ts)

One API process owns admission, authorization, conversion scheduling, file publication, and expiry. Both applications use the contracts in `libs/schemas`. The API's [components](components/api.md), [data model](data.md), and [deployment](deployment.md) describe the boundaries in detail.
