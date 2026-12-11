# Private self-host setup

This recipe runs one persistent API process and one production React Router SSR
process behind a same-origin proxy. It targets a trusted operator on Linux ARM64
with Node.js **24.22.0** and npm **11.19.1**. Do not expose anonymous uploads to
untrusted internet clients; that deployment needs the separate [public-host
gate](plans/project-finalization.md#pf-20--public-host-readiness-decision-and-gate-public-deferred).

## Build from a clean checkout

Run these commands from the repository root. The lockfile pins the application
dependencies; no private agent container image is needed.

```sh
npm ci
NX_SKIP_NATIVE_FILE_CACHE=true NX_DAEMON=false npm run build
NX_SKIP_NATIVE_FILE_CACHE=true NX_DAEMON=false node tools/nx.mjs run @image-web-convert/api:prune
```

The resulting API entry is `apps/api/dist/main.js`; the SSR entry is
`apps/web/build/server/index.js`, with browser assets in
`apps/web/build/client`. The `api:prune` target prepares the API's production
package and lockfile. After building, install the two production closures:

```sh
npm ci --omit=dev
npm ci --omit=dev --prefix apps/api/dist
```

The root installation serves SSR; the **separate API artifact installation**
supplies the API's bundled workspace libraries and native dependencies. A root
production install alone does not supply those API libraries. If copying to
another host, copy the root package/lockfile and workspace package manifests,
the complete web build, and the entire `apps/api/dist` directory including its
`workspace_modules` and lockfile; run the two production install commands on
that host. Use the same Node major version and platform for native codecs, or
build/install on the target host. Keep the processes under a service supervisor
that restarts on failure.

## Start the processes

Create private, persistent paths outside the checkout's build outputs. These
example paths are local to the host. Allow space for incoming uploads,
accepted inputs, converted outputs and logs.

```sh
mkdir -p data/uploads data/tmp logs
chmod 700 data data/uploads data/tmp logs
umask 077
```

In separate supervised shells, from the repository root:

```sh
NODE_ENV=production PORT=4201 UPLOAD_DIR="$PWD/data/uploads" UPLOAD_TMP_DIR="$PWD/data/tmp" OTEL_LOG_FILE="$PWD/logs/api.log" node apps/api/dist/main.js
```

```sh
NODE_ENV=production HOST=127.0.0.1 PORT=4200 ./node_modules/.bin/react-router-serve apps/web/build/server/index.js
```

The API binds all interfaces; **block direct access to port 4201** with the
host firewall or an equivalent network boundary. The SSR process is bound to
loopback in this example. Each API process requires a private local storage root.
Node's built-in SQLite holds an exclusive lock on `.api-owner.sqlite` there
before cleanup or recovery. A second process targeting the same root exits at
startup. Leave the lock file in place across restarts. The operating system
releases the lock when its owner exits, including after a crash.
When upgrading from a version that predates the lock, stop the old API first.

Check `curl --fail http://127.0.0.1:4201/readyz` for `{ "status": "ready" }`
after startup and `curl --fail http://127.0.0.1:4200/conversion` for the SSR
page. `/healthz` reports liveness; `/readyz` stays unavailable during startup
recovery or a fatal storage fault. Send `SIGTERM` to the API for shutdown; it
stops new work and drains within `CONVERSION_SHUTDOWN_GRACE_MS` (10 seconds by
default). Restarting the same single process reconciles interrupted work from
disk. Keep `data/uploads` across restarts. Startup also cleans abandoned request
directories left in `data/tmp` by older versions.

## Route the browser through one origin

For a local private install, this Caddyfile sends `/api/*` to Express and all
other paths to the SSR server without removing the `/api` prefix:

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

With Caddy installed, save it as `Caddyfile` and run
`caddy run --config Caddyfile`. Open <http://localhost:8080/conversion>. Use TLS at the proxy for
any non-loopback browser connection and restrict access to trusted users; the
example deliberately listens only on localhost. Preserve the SSR security
headers and the API's `Cache-Control: private, no-store`. Do not put a shared
cache in front of authenticated `/api` responses. The API's `CORS_ORIGIN`
defaults to disabled because the browser uses the same origin.

Leave `TRUSTED_PROXY_IPS` empty for this trusted local setup unless accurate
client-IP rate limits through the proxy are needed. If enabled, list only the
exact API-facing proxy peer addresses and make that proxy replace or append the
real client address to `X-Forwarded-For`. Keep direct API access blocked. Leave
`VITE_API_URL` unset when building for this proxy. The SSR page permits API
connections to its own origin. See [API URL configuration](../README.md#api-url-configuration).

## Convert and operate

Open `/conversion`, choose files and an output format, then start the batch.
The UI shows network upload progress and the API's file states. Download each
completed image or a ZIP before the session expires. Partial successes remain
downloadable. There is no browser-session recovery after a refresh or closed
tab; keep the page open until downloads finish. The default session lifetime is
15 minutes from creation, including upload and queue time. Expired operation,
empty, and legacy session directories are removed by the background sweep once
active work and downloads release their leases.

The default limits are 20 files, 20 MB per file, 500 MB declared per manifest,
two uploads and one encoder. Uploads stream into the session's private staging
directory. Uploads and converted files share a free-space check that leaves a
64 MiB reserve by default. Allow additional space for retained results, other
writers and filesystem overhead. For the private profile, start with the existing 2 GiB RAM
recommendation and measure combined API and child usage on your host.

Ship the entire API build, including `image-worker.js`. The API passes each
child a read-only input descriptor and accepts up to 128 MiB of encoded output.
On Linux, the launcher uses `/bin/sh` resource limits for a 2 GiB virtual
address space, a CPU-time budget based on the remaining deadline, and disabled
core dumps. The child has a 256 MiB V8 old-space limit. The parent enforces
the wall deadline. Where available, Linux `setpriv` prevents privilege gains
and asks the kernel to kill the child on parent death. Otherwise a supervisor
inside the child monitors a pipe to the API while a separate thread decodes.
Other operating systems use that supervisor and lack the Linux native resource
limits. Run the service as an unprivileged account with read access
to the deployed artifacts. The encoder still shares host filesystem and network
access available to its account. See [runtime settings](../README.md#limits-deadlines-and-storage)
and [measurements](reviews/performance-and-security.md#fixture-measurements).

The API also accepts `APP_VERSION` (health output),
`PORT`, `CORS_ORIGIN`, `ENABLE_OTEL` (off by default), and `OTEL_LOG_FILE`
(default `logs/app.log` relative to the API working directory). When telemetry
is enabled, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_TRACES_SAMPLER`,
`OTEL_TRACES_SAMPLER_ARG`, `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER`,
`OTEL_ENVIRONMENT`, `OTEL_SERVICE_NAME`, `OTEL_ENABLE`, `LOG_LEVEL`, and
`LOG_PRETTY` control the optional OpenTelemetry SDK; leave it disabled unless a
collector is set up.

Keep the storage and log directories readable only by the service account.
Session bearer tokens are held in browser memory and sent with API calls;
do not capture their headers or response bodies in proxy logs or support
artifacts. Back up the persistent upload directory only under a private data
policy. Before upgrading, stop the API, preserve that directory, and deploy a
built revision plus its matching lockfile as one unit. The [release candidate
record](release-candidate.md#upgrade-and-rollback) gives the rollback procedure
and candidate versions.
