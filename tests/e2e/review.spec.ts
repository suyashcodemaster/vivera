import { readFile } from 'node:fs/promises';
import { book, signIn, write } from './gate-tools.ts';
import { test, expect } from '@playwright/test';

test('private invitation, payment retry, download and public separation', async ({
  page,
  context,
  browser,
}) => {
  await page.request.post('/__local/reset?review=1');
  await page.request.post('/__local/reset');
  await page.setViewportSize({ width: 375, height: 812 });
  const requests: string[] = [];
  page.on('request', (r) => requests.push(new URL(r.url()).pathname));
  await page.goto('/review#' + 'z'.repeat(43));
  await expect(page.locator('#review-state')).toContainText('full private link');
  expect(new URL(page.url()).hash).toBe('');
  await page.goto('/review#' + 'a'.repeat(43));
  await expect(page).toHaveURL(/\/review\/login$/);
  await expect(page.getByText('Private review', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Student A/ }).click();
  await expect(page).toHaveURL(/\/review\/seats$/);
  await expect(page.getByText('Live', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Row E,/ }).click();
  await page.getByRole('button', { name: /E04, available/ }).click();
  await expect(page).toHaveURL(/\/review\/seats\?seat=E04/);
  await page.getByRole('button', { name: /Hold E04 for/ }).click();
  await expect(page).toHaveURL(/\/review\/checkout$/);
  await page.getByRole('button', { name: /Pay ₹199/ }).click();
  await page.getByRole('button', { name: /Simulate failure/ }).click();
  await expect(page.getByText(/Payment failed. Your seat is still held/)).toBeVisible();
  await page.getByRole('button', { name: /Pay ₹199/ }).click();
  await page.getByRole('button', { name: /Simulate captured/ }).click();
  await expect(page).toHaveURL(/\/review\/ticket$/);
  await expect(page.locator('.pass-seat')).toHaveText('E04');
  await expect(page.getByText(/Vivera · Test pass/i)).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByText('Save pass PNG').click();
  expect((await download).suggestedFilename()).toContain('vivera-test-pass-E04');
  const png = await readFile(await (await download).path());
  const scan = page.getByRole('button', { name: 'Scan my pass' });
  const verdict = page.locator('.scan-verdict');
  const next = page.getByRole('button', { name: 'Next guest' });
  await page.locator('nav').getByText('Scanner').click();
  await scan.click();
  await expect(verdict).toContainText('DOORS CLOSED');
  await page.locator('nav').getByText('Operations').click();
  await expect(page.getByText('E04 · You')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Test doors closed' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const csv = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export seats CSV' }).click();
  const text = await readFile(await (await csv).path(), 'utf8');
  expect(text).toContain('E04,1,19900,0,');
  expect(text).not.toMatch(/@|VV1\.|order_|pay_/);
  const open = page.getByRole('button', { name: 'Open test doors' });
  await open.hover();
  await expect(open).toHaveCSS('background-color', 'rgb(255, 253, 246)');
  await open.click();
  await expect(page.getByRole('heading', { name: 'Test doors open' })).toBeVisible();
  await page.getByRole('link', { name: 'Open gate scanner' }).click();
  await page.getByLabel('Active gate').selectOption('2');
  await scan.click();
  await expect(verdict).toContainText('WRONG GATE');
  await next.click();
  await page.getByLabel('Active gate').selectOption('1');
  await page
    .getByLabel('Saved test pass')
    .setInputFiles({ name: 'pass.png', mimeType: 'image/png', buffer: png });
  await expect(verdict).toContainText('ADMIT');
  await next.click();
  await scan.click();
  await expect(verdict).toContainText('ALREADY USED');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('nav').getByText('Operations').click();
  await expect(page.getByText(/Admitted ·/)).toBeVisible();
  await expect(page.getByText('ALREADY', { exact: true })).toBeVisible();
  const privateOps = (await (await page.request.get('/api/review/operations')).json()).data;
  expect(privateOps.overview.admitted).toBe(1);
  expect(privateOps.scans.map((s: { result: string }) => s.result)).toEqual([
    'ALREADY',
    'ADMIT',
    'WRONG_GATE',
    'CLOSED',
  ]);
  expect(JSON.stringify(privateOps)).not.toMatch(/@|VV1\.|order_|pay_|u-student/);
  // Two separate accounts with the same invitation, plus a public gate session.
  const privateTicket = (await (await page.request.get('/api/review/ticket')).json()).data;
  const second = await browser.newContext();
  try {
    const other = await second.newPage();
    await other.goto('/review#' + 'a'.repeat(43));
    await expect(other).toHaveURL(/\/review\/login$/);
    await other.getByRole('button', { name: /Student B/ }).click();
    await expect(other).toHaveURL(/\/review\/seats$/);
    const shared = (await (await other.request.get('/api/review/operations')).json()).data;
    expect(shared.bookings[0]).toMatchObject({ mine: false, seat: 'E04' });
    expect(JSON.stringify(shared)).not.toContain(privateTicket.ref);
    expect((await other.request.get('/api/review/ticket')).status()).toBe(404);
    const publicTicket = await book(other, 'E04');
    await signIn(other, 'u-gate1');
    const scanData = (qr: string) => ({ qr, gate: 1, eid: crypto.randomUUID() });
    expect((await write(other, '/api/review/scans', scanData(publicTicket.qr))).result).toBe(
      'INVALID',
    );
    expect((await write(other, '/api/scans', scanData(privateTicket.qr))).result).toBe('INVALID');
    expect((await write(other, '/api/review/scans', scanData(privateTicket.qr))).result).toBe(
      'ALREADY',
    );
    expect((await write(other, '/api/scans', scanData(publicTicket.qr))).result).toBe('ADMIT');
    expect((await other.request.get('/api/admin/overview')).status()).toBe(403);
  } finally {
    await second.close();
    await page.request.post('/__local/reset');
  }
  await page.getByRole('button', { name: 'Close test doors' }).click();
  await expect(page.getByRole('heading', { name: 'Test doors closed' })).toBeVisible();
  await page.locator('nav').getByText('My pass').click();
  await expect(page.locator('.pass-seat')).toHaveText('E04');
  expect(requests.filter((p) => p.startsWith('/api/') && !p.startsWith('/api/review/'))).toEqual(
    [],
  );
  const publicTab = await context.newPage();
  await publicTab.goto('/seats');
  await expect(publicTab.getByRole('button', { name: /E04, available/ })).toBeVisible();
  expect((await page.request.get('/api/me')).status()).toBe(401);
  expect((await page.request.get('/api/review/admin/overview')).status()).toBe(403);
  await page.reload();
  await expect(page.locator('.pass-seat')).toHaveText('E04');
  await page.getByText('Sign out', { exact: true }).click();
  await expect(page).toHaveURL(/\/review\/login$/);
  expect((await page.request.get('/api/review/ticket')).status()).toBe(401);
});
