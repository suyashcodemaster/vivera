import { expect, type Page } from '@playwright/test';

export async function signIn(page: Page, uid: string) {
  const r = await page.request.post('/__local/login?uid=' + uid);
  expect(r.ok()).toBeTruthy();
}
export async function write(page: Page, path: string, data: unknown, method = 'POST') {
  const r = await page.request.fetch(path, {
    method,
    data,
    headers: {
      Origin: new URL(page.url()).origin,
      'X-Vivera': '1',
      'Idempotency-Key': crypto.randomUUID(),
    },
  });
  const body = await r.json();
  expect(r.ok(), body.error?.message).toBeTruthy();
  return body.data;
}
export async function book(page: Page, seat = 'F04') {
  await page.goto('/');
  await signIn(page, 'u-student-1');
  const { id: claimId } = await write(page, '/api/holds', { seat });
  const { orderId } = await write(page, '/api/orders', { claimId });
  const reply = await page.request.post('/__local/pay', { data: { orderId, outcome: 'success' } });
  await write(page, '/api/verify', { claimId, ...(await reply.json()) });
  const pass = await page.request.get('/api/ticket');
  expect(pass.ok()).toBeTruthy();
  return (await pass.json()).data as { qr: string; ref: string };
}
export async function present(page: Page, qr: string, verdict: string) {
  await page.getByLabel(/Manual QR code/).fill(qr);
  await page.getByRole('button', { name: 'Verify code' }).click();
  await expect(page.locator('.scan-verdict')).toContainText(verdict);
}
