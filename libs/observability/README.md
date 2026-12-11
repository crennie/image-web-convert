# Observability library

The API uses this library's Express error translator. With `ENABLE_OTEL=true`, the API also enables request logging and request IDs and initializes the optional OpenTelemetry SDK. The library handles log redaction and trace correlation. The API owns SDK startup and shutdown. [Public exports](src/index.ts) · [Runtime settings](../../docs/self-host.md#runtime-settings)

From the repository root, run `node tools/nx.mjs test @image-web-convert/observability` or `node tools/nx.mjs build @image-web-convert/observability`.
