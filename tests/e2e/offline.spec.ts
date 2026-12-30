import { expect, test } from '@playwright/test';
import { book, signIn, write, present } from './gate-tools.ts';

test.beforeEach(async ({ request }) => {
  await request.post('/__local/reset');
});
test('lost online response uses original scan after reload without caching the pass', async ({
  page,
}) => {
  const pass = await book(page);
  await signIn(page, 'u-gate2');
  const ids: string[] = [];
  await page.route('**/api/scans', async (route) => {
    ids.push(route.request().postDataJSON().eid);
    if (ids.length === 1) {
      await route.fetch();
      await route.abort();
    } else await route.continue();
  });
  await page.goto('/scan');
  await present(page, pass.qr, 'NO CONNECTION');
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(pass.qr);
  await page.reload();
  await expect(page.getByText(/Previous scan unresolved/)).toBeVisible();
  await present(page, pass.qr, 'REPLAY');
  expect(ids).toHaveLength(2);
  expect(ids[0]).toEqual(ids[1]);
  await expect(page.locator('.scan-result-panel')).toHaveAttribute('data-result', 'REVIEW');
});

test('offline shift survives reload and a second tab, rejects re-entry, syncs and returns', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'Dedicated device service worker test uses Chromium offline emulation',
  );
  test.setTimeout(90000);
  await context.addInitScript(() => {
    // Only the OS persistence grant and camera hardware are simulated.
    Object.defineProperty(navigator.storage, 'persist', { value: async () => true });
    Object.defineProperty(navigator.storage, 'persisted', {
      value: async () => true,
      configurable: true,
    });
    navigator.mediaDevices.getUserMedia = async () =>
      document.createElement('canvas').captureStream();
  });
  const pass = await book(page);
  await signIn(page, 'u-admin');
  await write(page, '/api/admin/settings', { sales: 'PAUSED', ifRev: 1 }, 'PATCH');
  await write(page, '/api/admin/settings', { sales: 'FINAL', ifRev: 2 }, 'PATCH');
  await page.goto('/scan');
  await page.getByLabel('Active gate').selectOption('2');
  await page.getByText('Prepare Gate 2 for offline entry').click();
  await page.locator('#new-pin').fill('741852');
  await page.locator('#confirm-pin').fill('741852');
  await page.getByRole('checkbox').check();
  const setupKeys: string[] = [];
  await page.route('**/api/admin/loans', async (route) => {
    setupKeys.push(route.request().headers()['idempotency-key']);
    if (setupKeys.length === 1) {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    } else await route.continue();
  });
  await page.getByText('Download gate list and sign out').click();
  await expect(page.getByText(/Setup interrupted/)).toBeVisible({ timeout: 25000 });
  await page.reload();
  await page.getByText('Resume setup').click();
  await expect(page.getByText(/Organizer signed out/)).toBeVisible({ timeout: 25000 });
  expect(setupKeys[0]).toBeTruthy();
  expect(setupKeys).toEqual([setupKeys[0], setupKeys[0]]);
  expect((await page.request.get('/api/me')).status()).toBe(401);
  const second = await context.newPage();
  await second.goto('/scan');
  await expect(second.getByText(/Another scanner tab/)).toBeVisible();
  await second.close();
  await context.setOffline(true);
  await page.reload();
  async function unlock() {
    await page.locator('#unlock-pin').fill('741852');
    await page.getByRole('button', { name: 'Unlock scanner' }).click();
    await expect(page.getByText(/OFFLINE CUSTODY/)).toBeVisible();
  }
  await page.locator('#unlock-pin').fill('000000');
  await page.getByRole('button', { name: 'Unlock scanner' }).click();
  await expect(page.getByText(/Incorrect PIN/)).toBeVisible();
  await page.locator('#unlock-pin').fill('741852');
  await page.getByRole('button', { name: 'Unlock scanner' }).click();
  await expect(page.getByText(/Try again in/)).toBeVisible();
  await page.waitForTimeout(1100);
  await unlock();
  await present(page, pass.qr, 'ADMIT');
  await page.reload();
  await unlock();
  await present(page, pass.qr, 'ALREADY USED');
  await page.getByText('Lock scanner').click();
  await expect(page.getByText('2 awaiting sync')).toBeVisible();
  await unlock();
  await page.evaluate(() =>
    Object.defineProperty(navigator.storage, 'persisted', { value: async () => false }),
  );
  await page.getByLabel(/Manual QR code/).fill(pass.qr);
  await page.getByRole('button', { name: 'Verify code' }).click();
  await expect(page.getByText(/Persistent storage lost/)).toBeVisible();
  await expect(page.locator('.scan-verdict')).toHaveCount(0);
  await page.reload();
  await page.locator('#unlock-pin').fill('741852');
  await page.evaluate(() => {
    const now = Date.now();
    Date.now = () => now + 4 * 3_600_000;
  });
  await page.getByRole('button', { name: 'Unlock scanner' }).click();
  await expect(page.getByText(/Shift expired/).first()).toBeVisible();
  await expect(page.locator('#manual-qr')).toHaveCount(0);

  await context.setOffline(false);
  await signIn(page, 'u-admin');
  await page.reload();
  await expect(page.getByText('Server confirmed 2 scan records.')).toBeVisible();
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText('Sign out for gate staff')).toBeVisible();
  await expect(page.locator('#unlock-pin')).toHaveCount(0);
  await context.setOffline(false);
  await page.reload();
  await page.route(
    '**/api/admin/loans/*/return',
    async (route) => {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByText('Seal and return gate').click();
  await page.getByText('Confirm signed return').click();
  await expect(page.getByText(/gate list is sealed/)).toBeVisible();
  await page.reload();
  await page.getByText('Retry gate return').click();
  await page.getByText('Confirm signed return').click();
  await expect(page.getByText(/Gate returned/)).toBeVisible();
  const res = await page.request.get('/api/admin/overview');
  const { data } = await res.json();
  expect(data.admitted).toBe(1);
  expect(data.reportedPassages).toBe(1);
  expect(data.loans.filter((l: { returnedMs: number | null }) => !l.returnedMs)).toHaveLength(0);
  await signIn(page, 'u-gate2');
  await page.reload();
  await present(page, pass.qr, 'ALREADY USED');
});
