# UI library

The web app uses this library for navigation, page layout, in-memory session credentials, and file selection. In the conversion screen, `useDropzone` accepts input and `useFileItems` manages the selection and preview URLs. The route controller submits the manifest, coordinates uploads, polls for results and starts downloads. [Public exports](src/index.ts) · [Conversion controller](../../apps/web/app/routes/conversion/conversionController.ts)

From the repository root, run `node tools/nx.mjs test @image-web-convert/ui` or `node tools/nx.mjs build @image-web-convert/ui`.
