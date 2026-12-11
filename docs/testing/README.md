# Testing the conversion workflow

Run commands from the repository root with Node.js 24 and dependencies installed by `npm ci`. The test harness starts its own servers on temporary ports and uses isolated storage. Leave `VITE_API_URL` unset so the browser reaches the fixture at `/api`.

## Choose a suite

| Question                                                                | Suite                                                                                                                                                                                      | Run                                                                    |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Do the controller, components, and transport handle a particular state? | Web Vitest tests render components with jsdom and exercise the controller with deterministic responses.                                                                                    | `node tools/nx.mjs run @image-web-convert/web:test`                    |
| What does a user see as snapshots change or requests stall?             | Playwright browser integration runs the built SSR app with intercepted API requests. It checks keyboard and pointer input, focus, routing, upload progress, counts, and download feedback. | `node tools/nx.mjs run @image-web-convert/web-e2e:browser-integration` |
| Do actual images and ZIPs reach the user?                               | Browser end-to-end tests route the built SSR app and API through a same-origin proxy. They decode downloads and exercise partial success, interrupted uploads, retries, and page exit.     | `node tools/nx.mjs run @image-web-convert/web-e2e:e2e`                 |
| What survives process exit, an interrupted upload, or a storage fault?  | API process tests send HTTP requests to a built API and inspect the resulting files. Lifecycle fixtures can pause the encoder to make interruption reproducible.                           | `node tools/nx.mjs run @image-web-convert/api-e2e:test`                |

Nx builds the artifacts each suite needs. `npm test` includes the API process suite. `npm run ci:hook` also runs both Playwright suites, lint, type checks and builds. [Use-case inventory](use-case-inventory.md) · [CI workflow](../../.github/workflows/ci.yml)

When testing conversion counts, use snapshots that pass the shared schema. The API's uploaded count includes files that have advanced to processing or finished. The queue count includes only files whose current status is `uploaded`. Assert byte progress against the upload transport and completed outputs against server snapshots. [Browser count scenarios](../../apps/web-e2e/src/integration/counts.spec.ts)

## Run Playwright

The devcontainer image installs the locked Playwright browsers and their system libraries. On a supported host outside that container, install them after `npm ci` with `npx playwright install --with-deps`. If using a custom `PLAYWRIGHT_BROWSERS_PATH`, set the same path for installation and execution. Both suites run Chromium, Firefox, and WebKit with one worker and no retries. To run browser integration in Chromium alone, pass its project name through Nx.

```sh
node tools/nx.mjs run @image-web-convert/web-e2e:browser-integration -- --project=chromium
```

Browser HTML reports, failure screenshots and process logs appear under `apps/web-e2e/test-output/{e2e,integration}`. API process logs appear under `apps/api-e2e/test-output/lifecycle`. CI retains these diagnostics on failure for seven days. Traces and videos are disabled to keep session tokens and private responses out of artifacts.

## Check a host or device

- Run `npm run build` followed by `npm run soak:api` on Linux to measure API memory, descriptors, readiness latency and disk usage across repeated conversion and expiry cycles. Set `SOAK_ROUNDS` to an integer from 3 to 30 to change the default of six cycles.
- Use the [hands-on checks](hands-on-release-verification.md) for physical touch, screen-reader announcements, and proxy and storage behavior on the intended host.
- Use the [screenshot capture instructions](../screenshots/README.md) to regenerate the gallery from a running conversion.
