# Hands-on verification for a private deployment

Use synthetic images for these checks. Record the revision, host, browser, device or assistive technology, and the observed outcome for each check. Keep access tokens, private images, and response bodies out of the record.

## Keyboard and screen reader

1. On `/conversion`, use the keyboard to select two images, choose an output format, and start a batch. Listen for the file names, controls, and changes in upload and conversion status.
2. Focus a status label to hear its description. Press Escape to close the help and continue using the keyboard.
3. Download an image and then a ZIP. Check that the download feedback is announced, another download cannot start while the first is pending, and the saved files open.
4. Focus a file control while a successful batch is finishing. When the file list collapses, focus should move to the Files toggle. Reopen the list and reach the individual downloads.
5. Follow the Home link from an active batch and from completed results. Check that the dialog identifies what leaving will do, keeps keyboard focus inside, and lets you stay or continue.

## Physical touch and mobile layout

1. Tap a status label, read the help and dismiss it. Check that the help fits within the viewport and dismissal leaves nearby controls untouched.
2. Select the maximum number of files allowed by the host. In portrait and landscape, scroll the selection and results, reopen the collapsed list, and reach the ZIP action without horizontal scrolling.
3. Open the leave warning on a scrolled page. Tap Stay and confirm that the batch remains usable.

## Intended host and proxy

1. Follow the [private self-host guide](../self-host.md). Check `/readyz` directly on the API and open `/conversion` through the browser-facing proxy.
2. Convert a synthetic image through the proxy. Check that the browser sends requests under `/api` on the page's origin, the proxy preserves the path, and the browser uses TLS for a non-loopback deployment. Verify that direct API access is blocked from outside the trusted network.
3. Inspect authenticated response headers for `Cache-Control: private, no-store`. Check the proxy's cache and log settings so that private responses and access tokens are neither cached nor logged.
4. Leave the results page open, restart the sole API process with the same storage root, and download the completed result before expiry. After expiry, confirm that access ends and the sweep reclaims the session directory after active requests finish.
