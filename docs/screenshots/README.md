# Conversion screenshots

These examples show the built conversion page using synthetic images and a real API. The broken sample contains invalid bytes so the API returns a partial result. The mobile images use a 375 × 812 browser viewport. The gallery was captured on 2026-12-11 with Chromium and the locked Playwright version.

| Stage           | Desktop                                                                                              | Mobile (375 × 812)                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Selection       | ![Three synthetic files selected for conversion, including an invalid sample](selection-desktop.png) | ![Two synthetic images selected on a narrow screen](selection-mobile.png)                 |
| Upload          | ![Two files uploading while a third waits for an upload slot](upload-desktop.png)                    | —                                                                                         |
| Partial results | ![Two completed images remain downloadable after a third fails](partial-desktop.png)                 | ![Partial results and ZIP download control on a narrow screen](partial-mobile.png)        |
| Completed       | —                                                                                                    | ![Two completed converted images with individual and ZIP downloads](completed-mobile.png) |

The capture test briefly holds the upload requests to show the pending state, then releases them to the API. The expiry time shown belongs to that session. [Capture script](../../apps/web-e2e/src/screenshots/capture.spec.ts)

## Regenerate the gallery

From the repository root, use Node.js 24, run `npm ci`, and ensure Playwright Chromium and its system dependencies are installed. The devcontainer includes them. Leave `VITE_API_URL` unset so the test proxy can route the browser's requests to its local API.

```sh
npm run build
./node_modules/.bin/playwright test --config apps/web-e2e/screenshot.config.ts
```

This command starts the built web and API servers and replaces the six PNGs in this directory. Review the images before publishing them.
