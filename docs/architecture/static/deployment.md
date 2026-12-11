# Deployment

The private self-host deployment serves the browser from one origin.

```mermaid
flowchart LR
    browser["Browser"] -->|Pages, assets and API requests| proxy["Reverse proxy"]
    proxy -->|Pages and assets| ssr["React Router SSR process"]
    proxy -->|/api/*| api["One persistent Express API process"]
    api -->|Session and conversion data| disk[("Exclusive persistent UPLOAD_DIR")]
    api -->|Legacy request cleanup| temp[("Private UPLOAD_TMP_DIR")]
    api -->|One child per file| codec["Encoder process"]
```

Vite proxies `/api` during development. In production the reverse proxy preserves that prefix and routes everything else to SSR. The shipped SSR Content Security Policy sets `connect-src 'self'`, so browser API requests must use the document origin. Independently, when another browser client uses an allowed `CORS_ORIGIN`, the API exposes `X-Missing-Ids` on partial ZIPs and `Retry-After` on rate-limited responses. [SSR policy](../../../apps/web/app/entry.server.tsx) · [API middleware](../../../apps/api/src/app.ts)

The API binds all interfaces. Keep direct API access restricted and configure proxy trust only for exact API-facing peers that set or append the real client address. The API clears abandoned request staging and recovers operations before listening. It marks `/readyz` ready after startup and gives active work a grace period to finish on shutdown. Each API process needs exclusive storage and staging paths. [API lifecycle](../../../apps/api/src/main.ts) · [Private self-host setup](../../self-host.md)
