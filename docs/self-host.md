# Private self-host setup

Run one Express API and one React Router server behind a same-origin proxy. The
API starts a short-lived encoder process for each file and owns its upload and
temporary directories on a persistent local filesystem. This setup is intended
for trusted users.

## Build and install

Use Node.js 24 and npm. CI uses Node 24.22.0 and the devcontainer pairs it with
npm 11.19.1. From the repository root, leave `VITE_API_URL` unset so the browser
uses `/api` on the proxy's origin.

```sh
npm ci
npm run build
node tools/nx.mjs run @image-web-convert/api:prune
```

For deployment, keep the root `package.json`, `package-lock.json` and workspace
package manifests in their original locations, along with these build outputs.

| Build output      | Required contents                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------- |
| `apps/web/build/` | SSR entry in `server/index.js` and assets in `client/`                                       |
| `apps/api/dist/`  | API entry `main.js`, encoder `image-worker.js`, generated manifests and `workspace_modules/` |

Install both sets of production dependencies on the deployment host. The root
installation provides the SSR server. The pruned API installation includes its
workspace libraries and the native codecs for that host.

```sh
npm ci --omit=dev
npm ci --omit=dev --prefix apps/api/dist
```

## Start the processes

Use an unprivileged service account with read access to the build and private
write access to storage and logs. From the deployment root, create the paths
once and set a restrictive umask in the API's service configuration.

```sh
umask 077
mkdir -p data/uploads data/tmp logs
chmod 700 data data/uploads data/tmp logs
```

In separate supervised shells, from the deployment root, start the API and web
server. Keep direct access to the API port restricted at the host firewall or
network boundary because the API listens on all interfaces.

```sh
NODE_ENV=production PORT=4201 UPLOAD_DIR="$PWD/data/uploads" UPLOAD_TMP_DIR="$PWD/data/tmp" OTEL_LOG_FILE="$PWD/logs/api.log" node apps/api/dist/main.js
```

```sh
NODE_ENV=production HOST=127.0.0.1 PORT=4200 ./node_modules/.bin/react-router-serve apps/web/build/server/index.js
```

The API takes an exclusive lock on `UPLOAD_DIR/.api-owner.sqlite` before
checking the worker, removing abandoned request directories from
`UPLOAD_TMP_DIR` and recovering operations. A second API pointed at the same
upload root exits at startup. Leave the lock file in place across restarts. The
operating system releases the lock when the owner exits.

```sh
curl --fail http://127.0.0.1:4201/readyz
curl --fail --output /dev/null http://127.0.0.1:4200/conversion
```

Expect `{"status":"ready"}` from the API after startup recovery. `/healthz`
reports liveness. On a fatal storage fault the API drops readiness and exits
after its shutdown grace period or once it drains. Check the service logs and
the upload volume if readiness fails repeatedly.

## Route the browser through one origin

This Caddyfile preserves the `/api` prefix and listens on loopback.

```caddyfile
http://localhost:8080 {
    bind 127.0.0.1
    handle /api/* {
        reverse_proxy 127.0.0.1:4201
    }
    handle {
        reverse_proxy 127.0.0.1:4200
    }
}
```

Run `caddy run --config Caddyfile` and open <http://localhost:8080/conversion>.
For non-loopback access, use TLS at the proxy and restrict access to trusted
users. Preserve the SSR security headers and the API's
`Cache-Control: private, no-store`. Keep bearer tokens, session-creation
responses and uploaded files out of proxy logs.

By default the API counts requests against the connecting peer, so browsers
behind this proxy share its rate limits. For per-client limits, set
`TRUSTED_PROXY_IPS` to the exact API-facing proxy IPs and configure the proxy
to replace or append the real client IP in `X-Forwarded-For`. Restrict which
peers can reach the API directly.

## Runtime settings

Set these environment variables on the API process. Path defaults are relative
to its working directory. [API configuration](../apps/api/src/env.ts) ·
[Storage paths](../apps/api/src/services/storage.paths.ts)

| Variable                                  | Default        | Effect                                                                                     |
| ----------------------------------------- | -------------- | ------------------------------------------------------------------------------------------ |
| `UPLOAD_DIR`                              | `data/uploads` | Persistent session records, private staging, inputs and results                            |
| `UPLOAD_TMP_DIR`                          | `data/tmp`     | Location checked at startup for abandoned request directories from older versions          |
| `SESSION_TTL_MINUTES`                     | 15             | Session lifetime from creation, including upload and queue time                            |
| `SESSION_MAX_FILES`                       | 20             | Maximum files per manifest                                                                 |
| `SESSION_PER_FILE_BYTES`                  | 20000000       | Maximum bytes per input file                                                               |
| `SESSION_MAX_TOTAL_BYTES`                 | 500000000      | Maximum declared bytes across a manifest                                                   |
| `CONVERSION_MAX_OPERATIONS`               | 3              | Concurrent nonterminal operations                                                          |
| `CONVERSION_MAX_UPLOADS`                  | 2              | Concurrent uploads across the process                                                      |
| `CONVERSION_MIN_FREE_BYTES`               | 67108864       | Free space to leave on the upload volume after reservations for uploads and encoded output |
| `CONVERSION_UPLOAD_IDLE_MS`               | 60000          | Maximum time an upload may remain idle                                                     |
| `CONVERSION_UPLOAD_TOTAL_MS`              | 300000         | Maximum total time for one upload                                                          |
| `CONVERSION_FILE_TIMEOUT_MS`              | 120000         | Wall-clock deadline per encoder, also bounded by session expiry                            |
| `CONVERSION_SWEEP_INTERVAL_MS`            | 1000           | Background discovery and expiry sweep interval                                             |
| `CONVERSION_SHUTDOWN_GRACE_MS`            | 10000          | Maximum time to drain during shutdown                                                      |
| `CONVERSION_MAX_INPUT_PIXELS`             | 20000000       | Maximum input pixel count, including HEIC preflight                                        |
| `CONVERSION_MAX_DIMENSION`                | 8192           | Maximum output edge length in pixels                                                       |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` | 100 / 60000    | General requests per IP per window                                                         |
| `TRUSTED_PROXY_IPS`                       | empty          | Comma-separated IP addresses of trusted, immediate proxy peers                             |
| `BODY_LIMIT_JSON`                         | `2mb`          | Maximum JSON body for manifest creation and ZIP requests                                   |
| `PORT` / `APP_VERSION`                    | 4201 / `0.0.0` | API listening port and version returned by `/healthz`                                      |
| `CORS_ORIGIN`                             | `false`        | Cross-origin response policy. Leave disabled with the same-origin proxy.                   |

Session creation also has a limit of three requests per minute per IP. Status
polling has its own limit of 240 requests per minute per IP. Health and
readiness probes are exempt. Clients receive HTTP 429 and `Retry-After` on rate
limits. All counters belong to the API process.

`ENABLE_OTEL=true` enables request logging and OpenTelemetry initialization.
Set `OTEL_LOG_FILE` for the request log (default `logs/app.log`) and
`OTEL_EXPORTER_OTLP_ENDPOINT` for the collector (default
`http://localhost:4318`). Telemetry is off by default. [Logging and telemetry settings](../libs/observability/src/lib/config.ts)

## Convert and operate

Open `/conversion`, choose files and an output format, and start a batch.
Download completed files individually or together as a ZIP before the displayed
session expiry. The browser keeps the session token in memory, so keep the tab
open through download. Completed siblings remain available after a per-file
failure.

Allow disk space for incoming uploads, accepted inputs, retained results and
logs. New uploads can receive HTTP 503 if reserved space would consume the
configured free-space margin. An output reservation failure affects that file.
The background sweep removes expired session directories once active work and
downloads release them. It retains malformed session records for operator
inspection and reports the session ID.

Start with 2 GiB of RAM for the API and its single active encoder, then measure
the combined usage with representative files and concurrent uploads on your
host. The child has a 256 MiB V8 old-space limit and can return up to 128 MiB of
encoded output. Linux also requires `/bin/sh` to enforce a 2 GiB _virtual
address space_ limit and a CPU-time budget for the child. The API enforces the
wall-clock deadline. The encoder retains the filesystem and network access
available to its account. [Encoder launcher](../apps/api/src/services/image-worker.service.ts)

To measure codec cost, run this command in a development checkout after the
build, with dev dependencies installed. It converts a 12 MP HEIC photo and a
solid 20 MP PNG to WebP at a 1,024-pixel output edge. Each fixture runs in a
fresh process and reports elapsed time and peak RSS, including fixture setup.
A reference run on Linux x86-64 with Node 24.22.0 and Sharp 0.35.6 peaked at
346 MiB for HEIC and 162 MiB for PNG. The production API and simultaneous
uploads require additional memory.

```sh
node tools/measure-image-budget.mjs
```

## Upgrade and rollback

1. Pause incoming conversion requests, send `SIGTERM` to the API and wait for
   the process to exit. Make a private, consistent backup of both storage paths
   and retain the matching source revision, build and lockfiles.
2. Install the new build with both production dependency sets. Start one API
   against the persistent storage paths. Wait for `/readyz`, start the matching
   web build and verify an upload, conversion and download through the proxy.
3. To roll back, stop the new API and preserve its current storage separately.
   Restore the pre-upgrade snapshot with the previous build and matching
   dependencies. Check readiness and repeat the conversion check. Restoring
   the snapshot discards operations accepted since the backup.
