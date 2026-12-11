import type { Locator } from '@playwright/test';
import { firstImage } from '../fixtures/images';
import { test, expect } from '../support/application';

// The controls and panel surfaces used below have opaque sRGB colors.
function luminance(rgb: string) {
    const match = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(rgb);
    if (!match)
        throw new Error(`Expected an opaque RGB color, received ${rgb}`);
    const [r, g, b] = match.slice(1).map((value) => {
        const channel = Number(value) / 255;
        return channel <= 0.04045
            ? channel / 12.92
            : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

async function contrast(
    element: Locator,
    property: 'color' | 'borderTopColor' | 'outlineColor',
    surface = element,
) {
    const [ink, background] = await Promise.all([
        element.evaluate((el, key) => getComputedStyle(el)[key], property),
        surface.evaluate((el) => getComputedStyle(el).backgroundColor),
    ]);
    const a = luminance(ink);
    const b = luminance(background);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('built SSR keeps missing-page details private and makes no font request', async ({
    page,
}) => {
    const fontRequests: string[] = [];
    page.on('request', (request) => {
        if (
            request.resourceType() === 'font' ||
            /fonts\.googleapis\.com|fonts\.gstatic\.com/.test(request.url())
        )
            fontRequests.push(request.url());
    });
    await page.goto('/');
    await expect(
        page.getByRole('heading', { name: 'Image Web Convert' }),
    ).toBeVisible();
    const response = await page.goto('/missing-private-page');
    expect(response?.status()).toBe(404);
    await expect(page.getByRole('alert')).toContainText('Page not found');
    await expect(page.getByRole('alert')).not.toContainText(
        '/missing-private-page',
    );
    expect(fontRequests).toEqual([]);
});

for (const colorScheme of ['light', 'dark'] as const) {
    for (const width of [375, 1280]) {
        test(`${colorScheme} theme has filled controls and readable surfaces at ${width}px`, async ({
            page,
        }) => {
            await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
            await page.setViewportSize({ width, height: 900 });
            await page.goto('/');
            const body = page.locator('body');
            await expect(body).toHaveCSS('color-scheme', colorScheme);
            await expect(body).toHaveCSS('font-family', /system-ui/);
            await expect(body).toHaveCSS('background-image', /radial-gradient/);
            const background = await body.evaluate(
                (element) => getComputedStyle(element).backgroundColor,
            );
            const convert = page.getByRole('link', { name: 'Convert Files' });
            await expect(convert).toHaveCSS(
                'background-color',
                colorScheme === 'light'
                    ? 'rgb(8, 107, 100)'
                    : 'rgb(128, 222, 208)',
            );
            await page.keyboard.press('Tab');
            const skip = page.getByRole('link', {
                name: 'Skip to main content',
            });
            await expect(skip).toBeFocused();
            await expect(skip).toBeInViewport();
            await skip.press('Enter');
            const main = page.getByRole('main');
            await expect(main).toBeFocused();
            await expect(page).toHaveURL('/');
            await page.keyboard.press('Tab');
            await expect(convert).toBeFocused();
            await expect(convert).toHaveCSS('outline-style', 'solid');
            await expect(convert).toHaveCSS('outline-width', '3px');
            await convert.press('Enter');
            await expect(
                page.getByRole('heading', { name: 'Convert images' }),
            ).toBeVisible();
            await expect(main).toBeFocused();
            await expect(page).toHaveTitle(
                'Convert images | Image Web Converter',
            );
            await expect(body).toHaveCSS('background-color', background);
            await expect(body).toHaveCSS('background-image', /radial-gradient/);
            await expect(
                page.getByRole('combobox', { name: 'Output format' }),
            ).toHaveCount(0);
            await page.locator('input[type=file]').setInputFiles([
                firstImage,
                {
                    name: 'notes.txt',
                    mimeType: 'text/plain',
                    buffer: Buffer.from('example'),
                },
            ]);
            const select = page.getByRole('combobox', {
                name: 'Output format',
            });
            await expect(select).toHaveCSS(
                'background-color',
                colorScheme === 'light'
                    ? 'rgb(255, 255, 255)'
                    : 'rgb(25, 43, 56)',
            );
            await select.selectOption('image/png');
            await expect(select).toHaveValue('image/png');
            const choose = page.getByRole('button', {
                name: 'Choose images',
                exact: true,
            });
            const start = page.getByRole('button', {
                name: 'Start conversion',
            });
            const panel = page.getByRole('region', { name: 'Select images' });
            await expect(start).toBeEnabled();
            const errors = page.getByRole('list', { name: 'Selection errors' });
            await expect(errors).toContainText('notes.txt');
            expect(
                await contrast(errors, 'color', panel),
            ).toBeGreaterThanOrEqual(4.5);
            for (const element of [body, select, choose, start]) {
                expect(await contrast(element, 'color')).toBeGreaterThanOrEqual(
                    4.5,
                );
            }
            for (const element of [
                select,
                choose,
                page.getByTestId('selection-dropzone'),
            ]) {
                expect(
                    await contrast(element, 'borderTopColor', panel),
                ).toBeGreaterThanOrEqual(3);
            }
            await select.focus();
            await expect(select).toHaveCSS('outline-style', 'solid');
            expect(
                await contrast(select, 'outlineColor', panel),
            ).toBeGreaterThanOrEqual(3);
            expect(
                await page.evaluate(
                    () =>
                        document.documentElement.scrollWidth <=
                        window.innerWidth,
                ),
            ).toBe(true);
        });
    }
}
