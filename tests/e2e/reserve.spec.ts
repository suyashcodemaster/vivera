import { expect, test } from '@playwright/test';

test.describe('two-context F04 race and checkout hold', () => {
  test.beforeEach(async ({ request }) => {
    await request.post('/__local/reset');
  });

  test('two signed-in contexts race F04: one holds, one sees live update and 409 SEAT_TAKEN', async ({
    browser,
  }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    await pageA.goto('/login?next=/seats');
    await pageA.getByRole('button', { name: /VIT Student A/i }).click();
    await pageA.waitForURL((u) => u.pathname === '/seats');
    await pageA.getByRole('button', { name: 'F04, available, Gate 2' }).click();

    await pageB.goto('/login?next=/seats');
    await pageB.getByRole('button', { name: /VIT Student B/i }).click();
    await pageB.waitForURL((u) => u.pathname === '/seats');
    await pageB.getByRole('button', { name: 'F04, available, Gate 2' }).click();

    await expect(pageA.getByRole('button', { name: /Hold F04 for 5 min/i })).toBeEnabled();
    await expect(pageB.getByRole('button', { name: /Hold F04 for 5 min/i })).toBeEnabled();

    // User A holds F04
    await pageA.getByRole('button', { name: /Hold F04 for 5 min/i }).click();
    await pageA.waitForURL((u) => u.pathname === '/checkout');
    await expect(pageA.getByText(/F04 · Gate 2/i)).toBeVisible();
    await expect(pageA.getByText(/Test Mode/i).first()).toBeVisible();

    // User B receives live WebSocket update marking F04 held AND server rejects direct hold with 409 SEAT_TAKEN
    await expect(pageB.getByRole('button', { name: 'F04, held, Gate 2' }).first()).toBeDisabled();
    await expect(pageB.getByText('99 of 100 free')).toBeVisible();

    await expect(pageB.getByText(/F04 is no longer available/)).toBeVisible();
    await expect(pageB.getByRole('button', { name: /Select nearby/ })).toBeEnabled();
    await expect(pageB).toHaveURL(/seat=F04/);
    const raceRes = await pageB.evaluate(async () => {
      const r = await fetch('/api/holds', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vivera': '1',
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({ seat: 'F04' }),
      });
      return { status: r.status, body: await r.json() };
    });
    expect(raceRes.status).toBe(409);
    expect(raceRes.body).toMatchObject({ error: { code: 'SEAT_TAKEN' } });

    await ctxA.close();
    await ctxB.close();
  });
});
