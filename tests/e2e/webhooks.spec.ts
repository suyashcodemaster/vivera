import { createHmac } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { signIn, write } from './gate-tools.ts';

test('a signed webhook recovers a closed checkout and refunds disable the pass', async ({
  page,
  request,
  context,
}) => {
  await request.post('/__local/reset');
  await page.goto('/');
  await signIn(page, 'u-student-1');
  const { id: claimId } = await write(page, '/api/holds', { seat: 'F04' });
  const { orderId } = await write(page, '/api/orders', { claimId });
  // No browser callback or session survives the checkout.
  await context.clearCookies();
  expect((await page.request.get('/api/ticket')).status()).toBe(401);
  const hook = async (event: string, payload: unknown, replay = false) => {
    const body = JSON.stringify({ event, created_at: Math.floor(Date.now() / 1000), payload });
    const headers = {
      'content-type': 'application/json',
      'x-razorpay-event-id': crypto.randomUUID(),
      'x-razorpay-signature': createHmac('sha256', 'local-webhook-secret-not-real')
        .update(body)
        .digest('hex'),
    };
    const send = (data: string) => request.post('/api/hooks/payments', { headers, data });
    expect((await send(body + ' ')).status()).toBe(401);
    expect((await send(body)).status()).toBe(204);
    if (replay) expect((await send(body)).status()).toBe(204);
    expect((await request.post('/__local/alarm')).ok()).toBeTruthy();
  };
  const payment = (id: string) => ({
    payment: { entity: { id, order_id: orderId, amount: 19900, currency: 'INR' } },
  });
  const failure = await request.post('/__local/pay', { data: { orderId, outcome: 'failed' } });
  const first = payment((await failure.json()).paymentId);
  await hook('payment.failed', first);
  await signIn(page, 'u-student-1');
  expect((await page.request.get('/api/ticket')).status()).toBe(404);
  const capture = await request.post('/__local/capture-order', { data: { orderId } });
  const { paymentId } = await capture.json();
  await hook('payment.captured', payment(paymentId), true);
  await hook('payment.failed', first);
  const ticket = async () => (await (await page.request.get('/api/ticket')).json()).data;
  await expect.poll(async () => (await ticket())?.seat).toBe('F04');
  const original = await ticket();
  expect(original.qr).toBeTruthy();
  await signIn(page, 'u-student-2');
  expect((await page.request.get('/api/ticket')).status()).toBe(404);
  await signIn(page, 'u-student-1');
  const refund = async (amount: number) => {
    const result = await request.post('/__local/refund', { data: { paymentId, amount } });
    const { id } = await result.json();
    await hook(
      'refund.processed',
      { refund: { entity: { id, payment_id: paymentId, amount } } },
      true,
    );
  };
  await refund(100);
  await expect.poll(ticket).toMatchObject({ review: true, qr: null, ref: original.ref });
  await refund(19800);
  await hook('payment.captured', payment(paymentId));
  await expect.poll(ticket).toMatchObject({ revoked: true, qr: null, ref: original.ref });
  await signIn(page, 'u-gate2');
  const scan = await write(page, '/api/scans', {
    eid: crypto.randomUUID(),
    gate: 2,
    qr: original.qr,
  });
  expect(scan.result).toBe('REVOKED');
  expect(await (await request.get('/__local/invariants')).json()).toMatchObject({ ok: true });
});
