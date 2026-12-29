import { expect, test } from '@playwright/test';

test.describe('staff authorization boundaries and organizer ops', () => {
  test.beforeEach(async ({ request }) => {
    await request.post('/__local/reset');
  });

  test('blocks student and volunteer from /ops and CSV export; allows admin', async ({
    browser,
  }) => {
    const studentCtx = await browser.newContext();
    const sPage = await studentCtx.newPage();
    await sPage.goto('/login?next=/ops');
    await sPage.getByRole('button', { name: /VIT Student A/i }).click();
    await sPage.waitForURL((u) => u.pathname === '/ops');
    await expect(sPage.getByText(/Organizer administrator access is required/i)).toBeVisible();
    await studentCtx.close();

    const volCtx = await browser.newContext();
    const vPage = await volCtx.newPage();
    await vPage.goto('/login?next=/scan');
    await vPage.getByRole('button', { name: /Gate 2 Volunteer/i }).click();
    await vPage.waitForURL((u) => u.pathname === '/scan');
    const expStatus = await vPage.evaluate(async () => {
      const r = await fetch('/api/admin/export', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vivera': '1',
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({ view: 'transactions' }),
      });
      return r.status;
    });
    expect(expStatus).toBe(403);
    await volCtx.close();

    const adminCtx = await browser.newContext();
    const aPage = await adminCtx.newPage();
    await aPage.goto('/login?next=/ops');
    await aPage.getByRole('button', { name: /Organizer Admin/i }).click();
    await aPage.waitForURL((u) => u.pathname === '/ops');
    await expect(aPage.getByRole('heading', { name: /Ledger & Operations/i })).toBeVisible();
    await expect(aPage.getByRole('progressbar', { name: 'Checked in' })).toHaveAttribute(
      'value',
      '0',
    );
    await aPage.getByRole('button', { name: 'Pause updates' }).click();
    await expect(aPage.getByRole('button', { name: 'Resume updates' })).toBeVisible();
    await aPage.getByRole('tab', { name: 'Transactions' }).click();
    await expect(aPage.getByRole('button', { name: 'Export CSV' })).toBeVisible();
    await adminCtx.close();
  });
});
