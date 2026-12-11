import { readdir } from 'node:fs/promises';
import sharp from 'sharp';
import { test, expect } from '../support/application';
import {
    image,
    submit,
    download,
    verifyImage,
    verifyZip,
    imageButton,
} from '../support/conversion';

test('releases preview URLs after removal, reselection, and route exit', async ({
    page,
}) => {
    const events: { action: string; url: string }[] = [];
    await page.exposeBinding(
        'recordPreviewUrl',
        (_source, action: string, url: string) => {
            events.push({ action, url });
        },
    );
    await page.addInitScript(() => {
        const created = URL.createObjectURL.bind(URL);
        const revoked = URL.revokeObjectURL.bind(URL);
        const record = (action: string, url: string) => {
            void (
                window as typeof window & {
                    recordPreviewUrl: (
                        action: string,
                        url: string,
                    ) => Promise<void>;
                }
            ).recordPreviewUrl(action, url);
        };
        URL.createObjectURL = (object) => {
            const url = created(object);
            record('create', url);
            return url;
        };
        URL.revokeObjectURL = (url) => {
            record('revoke', url);
            revoked(url);
        };
    });
    await page.goto('/conversion');
    const choose = async (name: string) => {
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Choose images' }).click();
        await (await chooser).setFiles(await image(name));
        await expect(
            page.getByRole('button', { name: `Remove ${name}` }),
        ).toBeVisible();
    };
    await choose('first.png');
    await expect
        .poll(() => events.filter((event) => event.action === 'create').length)
        .toBe(1);
    const first = events.find((event) => event.action === 'create')?.url;
    expect(first).toBeDefined();
    await page.getByRole('button', { name: 'Remove first.png' }).click();
    await expect
        .poll(
            () =>
                events.filter(
                    (event) => event.url === first && event.action === 'revoke',
                ).length,
        )
        .toBe(1);
    await choose('second.png');
    await expect
        .poll(() => events.filter((event) => event.action === 'create').length)
        .toBe(2);
    const second = events.filter((event) => event.action === 'create')[1].url;
    expect(second).not.toBe(first);
    await page.getByRole('link', { name: 'Home' }).click();
    await expect(page).toHaveURL('/');
    await expect
        .poll(
            () =>
                events.filter(
                    (event) =>
                        event.url === second && event.action === 'revoke',
                ).length,
        )
        .toBe(1);
});

test.describe('touch viewport', () => {
    test.use({ hasTouch: true, viewport: { width: 375, height: 667 } });

    test('opens completed status help by tap and keeps it within the viewport', async ({
        page,
    }) => {
        await submit(page, [await image('touch.png')]);
        await expect(page.getByRole('status')).toContainText(
            'Operation: completed',
        );
        await page.getByRole('button', { name: 'Files (1)' }).tap();
        const help = page
            .getByRole('listitem', { name: 'touch.png' })
            .getByRole('button', { name: 'completed', exact: true });
        await help.tap();
        await expect(help).toHaveAttribute('aria-describedby', /.+/);
        const tooltip = page.getByRole('tooltip');
        await expect(tooltip).toBeVisible();
        const bounds = await tooltip.boundingBox();
        if (!bounds) throw new Error('Expected visible tooltip bounds');
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(375);
        expect(bounds.y).toBeGreaterThanOrEqual(0);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(667);
    });
});

test('automatically resumes the upload after a temporary slot refusal', async ({
    page,
}) => {
    const sends: number[] = [];
    await page.route('**/conversions/*/files/*', async (route) => {
        if (route.request().method() !== 'PUT') return route.continue();
        sends.push(Date.now());
        if (sends.length === 1) {
            await route.fulfill({
                status: 503,
                headers: {
                    'Content-Type': 'application/json',
                    'Retry-After': '1',
                },
                body: JSON.stringify({ type: 'upload_slots_full' }),
            });
        } else await route.continue();
    });
    await submit(page, [await image('waiting.png')]);
    await expect(page.getByRole('status')).toContainText(
        'Operation: completed',
    );
    expect(sends).toHaveLength(2);
    expect(sends[1] - sends[0]).toBeGreaterThanOrEqual(1000);
});

test('converts the complete batch and downloads decoded images and ZIP contents', async ({
    page,
}, info) => {
    await submit(page, [await image('first.png'), await image('second.png')]);
    await expect(page.getByRole('status')).toContainText(
        'Operation: completed',
    );
    await expect(page.getByRole('status')).toContainText('2 completed.');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await verifyImage(
        await download(
            page,
            imageButton(page, 'first.png'),
            info,
            'first.webp',
        ),
    );
    await verifyImage(
        await download(
            page,
            imageButton(page, 'second.png'),
            info,
            'second.webp',
        ),
    );
    await verifyZip(
        await download(
            page,
            page.getByRole('button', {
                name: 'Download completed images as ZIP',
            }),
            info,
            'images.zip',
        ),
        ['first.webp', 'second.webp'],
    );
});

test('keeps download feedback visible through held image and ZIP responses', async ({
    page,
}) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await submit(page, [await image('feedback.png')]);
    await expect(page.getByRole('status')).toContainText(
        'Operation: completed',
    );
    await page.getByRole('button', { name: 'Files (1)' }).click();
    const imageDownload = imageButton(page, 'feedback.png');
    const zipDownload = page.getByRole('button', {
        name: 'Download completed images as ZIP',
    });
    let releaseImage!: () => void;
    const imageHeld = new Promise<void>((resolve) => (releaseImage = resolve));
    await page.route('**/api/sessions/*/files/*', async (route) => {
        await imageHeld;
        await route.fulfill({ status: 503, body: 'Temporarily unavailable' });
    });
    await imageDownload.click();
    await expect(imageDownload).toHaveAttribute('aria-busy', 'true');
    await expect(imageDownload).toBeDisabled();
    await expect(zipDownload).toBeDisabled();
    await expect(
        page
            .getByRole('status')
            .filter({ hasText: 'Preparing image download' }),
    ).toBeVisible();
    await expect
        .poll(() =>
            imageDownload
                .locator('svg')
                .evaluate((icon) => getComputedStyle(icon).animationName),
        )
        .toBe('none');
    releaseImage();
    await expect(page.getByRole('alert')).toContainText('Download failed');
    await expect(imageDownload).toBeEnabled();
    await expect(zipDownload).toBeEnabled();

    let releaseZip!: () => void;
    const zipHeld = new Promise<void>((resolve) => (releaseZip = resolve));
    await page.route('**/api/sessions/*/files/download', async (route) => {
        await zipHeld;
        await route.continue();
    });
    await zipDownload.click();
    await expect(zipDownload).toHaveAttribute('aria-busy', 'true');
    await expect(zipDownload).toBeDisabled();
    await expect(imageDownload).toBeDisabled();
    await expect(
        page.getByRole('status').filter({ hasText: 'Preparing ZIP download' }),
    ).toBeVisible();
    const saved = page.waitForEvent('download');
    releaseZip();
    expect((await saved).suggestedFilename()).toBe('images.zip');
    await expect(zipDownload).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveCount(0);
});

test('uses the selected JPEG format for the manifest and downloaded image', async ({
    page,
}, info) => {
    const operation = await submit(
        page,
        [await image('selected-format.png')],
        'image/jpeg',
    );
    expect(operation.options.outputMime).toBe('image/jpeg');
    await expect(page.getByRole('status')).toContainText(
        'Operation: completed',
    );
    const bytes = await download(
        page,
        imageButton(page, 'selected-format.png'),
        info,
        'selected-format.jpg',
    );
    expect(await sharp(bytes).metadata()).toMatchObject({
        format: 'jpeg',
        width: 32,
        height: 24,
    });
    expect(await sharp(bytes).removeAlpha().raw().toBuffer()).toHaveLength(
        32 * 24 * 3,
    );
});

test('uses the selected PNG format for the manifest and downloaded image', async ({
    page,
}, info) => {
    const source = await image('selected-png.jpg');
    const operation = await submit(
        page,
        [
            {
                ...source,
                mimeType: 'image/jpeg',
                buffer: await sharp(source.buffer).jpeg().toBuffer(),
            },
        ],
        'image/png',
    );
    expect(operation.options.outputMime).toBe('image/png');
    await expect(page.getByRole('status')).toContainText(
        'Operation: completed',
    );
    const bytes = await download(
        page,
        imageButton(page, 'selected-png.jpg'),
        info,
        'selected-png.png',
    );
    expect(await sharp(bytes).metadata()).toMatchObject({
        format: 'png',
        width: 32,
        height: 24,
    });
    expect(await sharp(bytes).removeAlpha().raw().toBuffer()).toHaveLength(
        32 * 24 * 3,
    );
});

test('uses the selected AVIF format for the manifest and downloaded image', async ({
    page,
}, info) => {
    const operation = await submit(
        page,
        [await image('selected-avif.png')],
        'image/avif',
    );
    expect(operation.options.outputMime).toBe('image/avif');
    await expect(page.getByRole('status')).toContainText(
        'Operation: completed',
    );
    const bytes = await download(
        page,
        imageButton(page, 'selected-avif.png'),
        info,
        'selected-avif.avif',
    );
    expect(await sharp(bytes).metadata()).toMatchObject({
        format: 'heif',
        compression: 'av1',
        width: 32,
        height: 24,
    });
    expect(await sharp(bytes).removeAlpha().raw().toBuffer()).toHaveLength(
        32 * 24 * 3,
    );
});

test('keeps successful downloads when an actual image fails to decode', async ({
    page,
}, info) => {
    await submit(page, [
        await image('good.png'),
        {
            name: 'broken.png',
            mimeType: 'image/png',
            buffer: Buffer.from('not an image'),
        },
    ]);
    await expect(page.getByRole('status')).toContainText(
        'Operation: partially completed',
    );
    await expect(page.getByRole('status')).toContainText(
        '1 completed, 1 failed',
    );
    await expect(
        page.getByRole('listitem', { name: 'broken.png', exact: true }),
    ).toContainText('File conversion failed');
    await verifyImage(
        await download(page, imageButton(page, 'good.png'), info, 'good.webp'),
    );
    await verifyZip(
        await download(
            page,
            page.getByRole('button', {
                name: 'Download completed images as ZIP',
            }),
            info,
            'partial.zip',
        ),
        ['good.webp'],
    );
});

test('reconciles and retries an interrupted upload against the real API', async ({
    page,
    application,
}, info) => {
    // The test proxy forwards partial bytes, waits for API staging, then
    // disconnects. The retry uses the same real API and encoder.
    application.interruptUploads();
    const operation = await submit(page, [await image('retry.png')]);
    const retry = page.getByRole('button', { name: 'Retry upload retry.png' });
    await expect(retry).toBeEnabled();
    expect(application.uploadInterrupted).toBe(true);
    expect(
        (await application.api.readOperation(operation.sessionId)).files[0]
            .status,
    ).toBe('awaiting_upload');
    // Browsers may automatically resend idempotent PUTs after a reset. Keep
    // fault injection armed until the transport has reported failure.
    application.resumeUploads();
    await expect
        .poll(async () => (await readdir(application.api.incoming)).length)
        .toBe(0);
    await retry.click();
    await expect(page.getByRole('status')).toContainText(
        'Operation: completed',
    );
    expect(
        (await application.api.readOperation(operation.sessionId)).files[0].id,
    ).toBe(operation.files[0].id);
    await verifyImage(
        await download(
            page,
            imageButton(page, 'retry.png'),
            info,
            'retry.webp',
        ),
    );
});
