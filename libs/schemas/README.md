# Schemas library

The API and web app share Zod contracts for image formats, session responses, conversion requests and snapshots, downloads, and errors. The browser uses the default selection limits until it receives the API's effective limits for the session. [Public exports](src/index.ts)

The API extends these contracts when reading persisted conversion records and per-file receipts. [Conversion storage schema](../../apps/api/src/services/conversion-storage.schema.ts)

From the repository root, run `node tools/nx.mjs test @image-web-convert/schemas` or `node tools/nx.mjs build @image-web-convert/schemas`.
