import { expect, test } from '@playwright/test';

test.describe('public pages & responsive poster', () => {
  test('renders / without JavaScript and keeps zero horizontal scroll across viewports', async ({
    browser,
  }) => {
    const jsOff = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 320, height: 640 },
    });
    const page = await jsOff.newPage();
    const res = await page.goto('/');
    expect(res?.status()).toBe(200);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      'href',
      'https://vivera.pages.dev/',
    );
    await expect(page.locator('.desktop-nav a[href="/"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: 'VIVERA' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Choose your seat/i }).first()).toBeVisible();
    await expect(page.getByText(/Sat, 20 Feb 2027/)).toBeVisible();
    await expect(page.getByText(/Main Auditorium, VIT Vellore/)).toBeVisible();
    await expect(page.locator('.show-tile')).toHaveCount(4);
    await expect(page.locator('body')).not.toContainText(/demo event|student project|300 seconds/i);
    await expect(page.locator('.site-footer')).toContainText('Razorpay Test Mode');
    await jsOff.close();

    for (const width of [320, 390, 412, 768, 1440]) {
      const ctx = await browser.newContext({
        viewport: { width, height: 800 },
        deviceScaleFactor: width === 412 ? 1.75 : 1,
      });
      const p = await ctx.newPage();
      const apiCalls: string[] = [];
      const posters: string[] = [];
      p.on('request', (req) => {
        if (req.url().includes('/api/')) apiCalls.push(req.url());
        if (req.url().includes('vocalist-')) posters.push(req.url());
      });
      await p.goto('/');
      if (width <= 412) expect(posters).toEqual([expect.stringContaining('vocalist-640')]);
      await expect(p.locator('.show-stamp')).toHaveAccessibleName(/100 seats.*open seat map/i);
      await expect(p.locator('.print-ticket')).toHaveAccessibleName(/vivera.*seat map/i);
      expect(apiCalls).toEqual([]); // No account/inventory requests on home
      const overflow = await p.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflow, `Horizontal overflow at ${width}px`).toBe(false);
      await ctx.close();
    }
  });

  test('navigates /night, /entry, /help, mobile menu dialog, and JSON 404 on unknown API', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.getByRole('button', { name: 'Menu' }).click();
    const dialog = page.getByRole('dialog', { name: 'Site navigation' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await page.goto('/night');
    await expect(page.getByRole('heading', { name: 'The night' })).toBeVisible();
    await expect(page.getByText('17:30', { exact: true })).toBeVisible();

    await page.goto('/entry');
    await expect(page.getByText('GATE 1', { exact: true })).toBeVisible();
    await expect(page.getByText('GATE 2', { exact: true })).toBeVisible();

    await page.goto('/help');
    await expect(page.locator('#refund')).toBeVisible();

    const nf = await request.get('/api/unknown-endpoint');
    expect(nf.status()).toBe(404);
    expect(nf.headers()['content-type']).toContain('application/json');
  });
});
