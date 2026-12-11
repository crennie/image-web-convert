import { test, expect } from '../support/application';

test('background moves, pauses, and respects a live reduced-motion preference', async ({
    page,
}) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/');
    const canvas = page.locator('canvas.particle-background');
    await expect(canvas).toBeVisible();
    const snapshot = () =>
        canvas.evaluate((element: HTMLCanvasElement) => element.toDataURL());
    const initial = await snapshot();
    await expect.poll(snapshot).not.toBe(initial);
    // Compare across multiple browser paint cycles, without a fixed timeout.
    const isStill = () =>
        canvas.evaluate(async (element: HTMLCanvasElement) => {
            const before = element.toDataURL();
            for (let index = 0; index < 5; index++) {
                await new Promise(requestAnimationFrame);
            }
            return before === element.toDataURL();
        });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(
        page.getByRole('button', { name: 'Pause background' }),
    ).toHaveCount(0);
    expect(await isStill()).toBe(true);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(
        page.getByRole('button', { name: 'Pause background' }),
    ).toHaveCount(0);
    const restarted = await snapshot();
    await expect.poll(snapshot).not.toBe(restarted);
    // Decorative motion settles on its own even when motion is permitted.
    await expect.poll(isStill, { timeout: 7_000 }).toBe(true);
});

test('brand assets load at header and favicon sizes', async ({ page }) => {
    await page.goto('/');
    const logo = page
        .getByRole('link', { name: 'Image Web Converter home' })
        .locator('img');
    await expect(logo).toHaveAttribute('src', '/logo.svg');
    await expect(logo).toHaveCSS('width', '40px');
    await expect(logo).toHaveCSS('height', '40px');
    expect(
        await logo.evaluate(
            (element: HTMLImageElement) =>
                element.complete && element.naturalWidth > 0,
        ),
    ).toBe(true);
    for (const href of ['/favicon.svg', '/favicon.ico']) {
        await expect(
            page.locator(`link[rel="icon"][href="${href}"]`),
        ).toHaveCount(1);
        expect((await page.request.get(href)).ok()).toBe(true);
    }
});
