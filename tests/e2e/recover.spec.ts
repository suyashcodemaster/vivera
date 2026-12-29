import { expect, test } from '@playwright/test';

test.describe('payment failure, retry, and pass generation', () => {
  test.beforeEach(async ({ request }) => {
    await request.post('/__local/reset');
  });

  test('fails once, retries same order, issues ticket QR pass', async ({ page }) => {
    await page.goto('/login?next=/seats');
    await page.getByRole('button', { name: /VIT Student A/i }).click();
    await page.waitForURL((u) => u.pathname === '/seats');
    await page.goto('/seats?seat=F04');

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
