# Image Web Convert

Image Web Convert turns a batch of images into WebP, JPEG, PNG, or AVIF. Download each finished image or collect the results in a ZIP. A failed file leaves the other results available. The app is designed for trusted users on a private host.

## Try it locally

Use Node.js 24. The devcontainer pins Node.js 24.22.0 and npm 11.19.1. Run these commands from the repository root.

```sh
npm ci
npm run dev
```

Open <http://localhost:4200/conversion>, choose images and an output format, then select **Start conversion**. The API processes the batch while the browser displays upload and conversion progress. Keep the tab open and save the results before the displayed expiry time. Refreshing or closing the tab loses the session token.

![Desktop conversion screen with three images selected](docs/screenshots/selection-desktop.png)

The [screenshot gallery](docs/screenshots/README.md) also shows partial results, downloads and the mobile layout.

## How it works

React Router renders the page. One persistent Express API owns the session files, schedules ready batches and runs one encoder child at a time. It commits each output independently so finished images can be downloaded while later files are processing. On restart, the API recovers committed files and resumes eligible work from disk.

| For                                                 | Read                                        |
| --------------------------------------------------- | ------------------------------------------- |
| Installing, configuring or upgrading a private host | [Self-host guide](docs/self-host.md)        |
| Understanding components, storage and recovery      | [Architecture](docs/architecture/README.md) |
| Creating batches and retrieving results over HTTP   | [Conversion API](docs/api.md)               |
| Running tests and finding coverage for a behavior   | [Testing guide](docs/testing/README.md)     |

### API URL configuration

The browser uses `/api` by default. In development, Vite forwards that path to `http://localhost:4201`. Set `API_PROXY_TARGET` to change the development upstream. In production, route `/api` to Express on the page's origin. `VITE_API_URL` is a build-time setting and the production page's content security policy permits only same-origin connections.

## Development

Application code lives in `apps/web` and `apps/api`. Each has a corresponding end-to-end test project under `apps/`. Shared TypeScript and Zod contracts live in `libs/schemas`, browser components in `libs/ui`, and server utilities in `libs/node-shared` and `libs/observability`.

Run checks from the repository root. The CI workflow uses these commands after installing dependencies and Playwright's browsers and system libraries.

```sh
npm run check:use-cases
npm run format:check
npm run ci:hook
npm run coverage:api
```

For a single check, use `npm run lint`, `npm run typecheck`, `npm test` or `npm run build`. Use `node tools/nx.mjs` for direct Nx targets so plugin sockets stay in a private temporary directory. Browser setup and per-suite commands are in the [testing guide](docs/testing/README.md). The separate [dependency audit](.github/workflows/dependency-audit.yml) checks the full workspace, its production dependencies and the pruned API package.

## License and security

The project uses the [MIT License](LICENSE). For vulnerability reporting, see the [security policy](SECURITY.md).
