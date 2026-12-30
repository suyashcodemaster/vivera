import { expect, test, type WebSocketRoute } from '@playwright/test';

test.describe('payment failure, retry, and pass generation', () => {
  test.beforeEach(async ({ request }) => {
    await request.post('/__local/reset');
  });

  test('a live confirmation followed by a late payment reply opens the pass once', async ({
    page,
  }) => {
    await page.goto('/login?next=/seats');
    await page.getByRole('button', { name: /VIT Student A/ }).click();
    await page.getByRole('button', { name: /Suggest best/ }).click();
    const checkoutSocket = Promise.withResolvers<WebSocketRoute>();
    await page.routeWebSocket('**/api/live', (socket) => checkoutSocket.resolve(socket));
    await page.getByRole('button', { name: /Hold E05 for 5 min/ }).click();
    await page.getByRole('button', { name: /Pay ₹199/ }).click();

    // Delay the first pass document so both paths run in the checkout document.
    const answered = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let navigations = 0;
    await page.route(
      (url) => url.pathname === '/ticket',
      async (route) => {
        navigations++;
        requested.resolve();
        await release.promise;
        await route.continue();
      },
    );
    await page.route('**/api/verify', async (route) => {
      const response = await route.fetch();
      // Deliver the server notification before releasing its HTTP reply. No
      // browser evaluation is needed while the new document is in flight.
      const { rev, nowMs } = await response.json();
      (await checkoutSocket.promise).send(JSON.stringify({ type: 'refreshMe', rev, nowMs }));
      await requested.promise;
      await route.fulfill({ response });
      // Firefox can discard the fetch event once navigation has started.
      answered.resolve();
    });
    await page.getByRole('button', { name: /Simulate captured/ }).click();
    await answered.promise;
    release.resolve();
    await expect(page.locator('.pass-seat')).toHaveText('E05');
    expect(navigations).toBe(1);
  });

  test('fails once, retries same order, issues ticket QR pass', async ({ page }) => {
    await page.goto('/login?next=/seats');
    await page.getByRole('button', { name: /VIT Student A/i }).click();
    await page.waitForURL((u) => u.pathname === '/seats');
    await page.getByRole('button', { name: 'F04, available, Gate 2' }).click();

    await expect(page.getByRole('button', { name: /Hold F04 for 5 min/i })).toBeEnabled();
    await page.getByRole('button', { name: /Hold F04 for 5 min/i }).click();
    await page.waitForURL((u) => u.pathname === '/checkout');
    await expect(page.getByRole('button', { name: /Pay ₹199/i })).toBeEnabled();

    // First attempt fails -> seat stays held
    await page.getByRole('button', { name: /Pay ₹199/i }).click();
    await page.getByRole('button', { name: /Simulate failure/i }).click();
    await expect(page.getByText(/Payment failed\. Your seat is still held/i)).toBeVisible();

    // Retry succeeds -> redirects to /ticket with QR canvas
    await page.getByRole('button', { name: /Pay ₹199/i }).click();
    await page.getByRole('button', { name: /Simulate captured ₹199/i }).click();
    await page.waitForURL((u) => u.pathname === '/ticket');
    await expect(page.locator('.pass-seat')).toHaveText('F04');
    await expect(page.getByText('Gate 2', { exact: true })).toBeVisible();
    await expect(page.locator('canvas[aria-label="Entry QR code"]')).toBeVisible();
  });
});
