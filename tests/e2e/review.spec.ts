import { test, expect } from '@playwright/test';

test('private invitation, payment retry, download and public separation', async ({
  page,
  context,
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
