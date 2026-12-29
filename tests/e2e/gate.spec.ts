import { expect, test } from '@playwright/test';

test.describe('gate scan admit and repeat blocking', () => {
  test.beforeEach(async ({ request }) => {
    await request.post('/__local/reset');
  });

  test('admits once at Gate 2 and flags repeat scan as ALREADY USED', async ({ browser }) => {
    // Student buys F04 (Gate 2)
    const buyerCtx = await browser.newContext();
    const bPage = await buyerCtx.newPage();
    await bPage.goto('/login?next=/seats');
    await bPage.getByRole('button', { name: /VIT Student A/i }).click();
    await bPage.waitForURL((u) => u.pathname === '/seats');
    await bPage.goto('/seats?seat=F04');
    await expect(bPage.getByRole('button', { name: /Hold F04 for 5 min/i })).toBeEnabled();
    await bPage.getByRole('button', { name: /Hold F04 for 5 min/i }).click();
    await bPage.waitForURL((u) => u.pathname === '/checkout');
    await bPage.getByRole('button', { name: /Pay ₹199/i }).click();
    await bPage.getByRole('button', { name: /Simulate captured ₹199/i }).click();
    await bPage.waitForURL((u) => u.pathname === '/ticket');
    const qr = await bPage.evaluate(async () => {
      const r = await fetch('/api/ticket');
      return (await r.json()).data.qr as string;
    });
    await buyerCtx.close();

    // Gate 2 volunteer scans twice
    const staffCtx = await browser.newContext();
    const sPage = await staffCtx.newPage();
    await sPage.goto('/login?next=/scan');
    await sPage.getByRole('button', { name: /Gate 2 Volunteer/i }).click();
    await sPage.waitForURL((u) => u.pathname === '/scan');
    await sPage.getByLabel(/Manual QR code/i).fill(qr);
    await sPage.getByRole('button', { name: 'Verify code' }).click();
    await expect(sPage.locator('.scan-verdict')).toContainText('ADMIT');

    await sPage.getByRole('button', { name: 'Next guest' }).click();
    await sPage.getByLabel(/Manual QR code/i).fill(qr);
    await sPage.getByRole('button', { name: 'Verify code' }).click();
    await expect(sPage.locator('.scan-verdict')).toContainText('ALREADY USED');
    await staffCtx.close();
  });
});
