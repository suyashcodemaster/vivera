import { env } from 'cloudflare:workers';
import { createExecutionContext, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { Env } from '../../worker/db.ts';
import { handleApiRequest } from '../../worker/index.ts';
import { REHEARSAL_NAME } from '../../worker/event.ts';
import { sha256Hex } from '../../worker/limits.ts';
import { LocalIdentityAdapter, makeLocalToken } from '../local/identity.ts';
import { signHmacHex } from '../local/gateway.ts';
import type { ViveraLocalEvent } from '../local/entry.ts';

const uid = 'u-student-1';
const origin = 'http://127.0.0.1:8787';
const now = Date.now();
const config: Env = {
  ...env,
  EVENT: env.EVENT,
  APP_ORIGIN: origin,
  ADMIN_UID: 'u-admin',
  RAZORPAY_KEY_ID: 'rzp_test_fixture',
  RAZORPAY_WEBHOOK_SECRET: 'only-for-unit-tests',
  REHEARSAL_UNTIL_MS: String(now + 60000),
};
const stub = (name: string) =>
  env.EVENT.get(env.EVENT.idFromName(name)) as unknown as DurableObjectStub<ViveraLocalEvent>;
async function request(
  path: string,
  opts: {
    id?: string;
    public?: boolean;
    method?: string;
    body?: string;
    headers?: Record<string, string>;
    cfg?: Partial<Env>;
  } = {},
) {
  const token = makeLocalToken(opts.id ?? uid);
  const req = new Request(origin + path, {
    headers: {
      Origin: origin,
      'X-Vivera': '1',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token,
      Cookie: '__Host-vivera=' + token + (opts.public ? '' : '; __Host-vivera-rehearsal=1'),
      ...opts.headers,
    },
    body: opts.body,
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
  });
  return handleApiRequest(
    req,
    { ...config, REHEARSAL_UID_SHA256: await sha256Hex(uid), ...opts.cfg },
    createExecutionContext(),
    {
      createIdentity: () => new LocalIdentityAdapter(),
      nowMs: () => now,
      allowAvailabilityCache: false,
    },
  );
}
it('requires a verified, explicitly selected attendee in a short Test Mode window and fails closed', async () => {
  for (const cfg of [
    { REHEARSAL_UID_SHA256: undefined },
    { REHEARSAL_UNTIL_MS: String(now) },
    { REHEARSAL_UNTIL_MS: String(now + 3600001) },
    { REHEARSAL_UNTIL_MS: 'NaN' },
    { RAZORPAY_KEY_ID: 'rzp_live_rejected' },
    { ADMIN_UID: uid },
  ]) {
    expect((await request('/api/availability', { cfg })).status).toBe(403);
  }
  expect((await request('/api/session', { body: '{}', id: 'u-student-2' })).status).toBe(403);
  expect((await request('/api/live', { id: 'u-student-2' })).status).toBe(403);
  expect((await request('/api/admin/overview')).status).toBe(403);
  expect(
    (await request('/api/availability', { headers: { Cookie: '__Host-vivera-rehearsal=1' } }))
      .status,
  ).toBe(401);
  expect((await request('/api/rehearsal/evidence', { public: true })).status).toBe(404);
});
it('keeps holds, signing keys and signed events separate even after the rehearsal shuts', async () => {
  const main = stub('vivera-v1'),
    rehearsal = stub(REHEARSAL_NAME);
  await main.localSetSales('PREVIEW', false);
  const pub = async () =>
    (
      await (
        await request('/api/availability', { public: true })
      ).json<{ data: { sales: string } }>()
    ).data;
  const before = await pub();
  expect(before.sales).toBe('PREVIEW');
  expect((await request('/api/session', { body: '{}' })).status).toBe(200);
  const available = await request('/api/availability');
  expect(available.headers.get('cache-control')).toContain('no-store');
  expect((await available.json<{ data: { sales: string } }>()).data.sales).toBe('OPEN');
  const hold = await request('/api/holds', { body: JSON.stringify({ seat: 'F04' }) });
  expect(hold.ok).toBe(true);
  const order = 'order_123TestRehearsal';
  await runInDurableObject(rehearsal, async (_, state) => {
    expect(await state.storage.get('rehearsal-pass-key')).toHaveLength(43);
    state.storage.sql.exec(
      "INSERT INTO orders SELECT id, 'localreceipt', ?, 'READY', 19900, 'INR', ?, ? FROM claims WHERE uid=?",
      order,
      now,
      now,
      uid,
    );
  });
  const body = JSON.stringify({
    event: 'payment.failed',
    payload: { payment: { entity: { order_id: order, id: 'pay_123TestRehearsal' } } },
  });
  const headers = {
    'X-Razorpay-Event-Id': 'event-one',
    'X-Razorpay-Signature': await signHmacHex(config.RAZORPAY_WEBHOOK_SECRET!, body),
  };
  const delivery = { headers, body, cfg: { REHEARSAL_UNTIL_MS: undefined } };
  expect((await request('/api/hooks/payments', { ...delivery, body: body + ' ' })).status).toBe(
    401,
  );
  for (let i = 0; i < 2; i++)
    expect((await request('/api/hooks/payments', delivery)).status).toBe(204);
  expect((await (await request('/api/rehearsal/evidence')).json<{ data: unknown }>()).data).toEqual(
    [{ kind: 'payment.failed', count: 1 }],
  );
  await runInDurableObject(main, async (_, state) => {
    expect(await state.storage.get('rehearsal-pass-key')).toBeUndefined();
    expect(state.storage.sql.exec('SELECT * FROM inbox').toArray()).toEqual([]);
    expect(state.storage.sql.exec('SELECT * FROM claims').toArray()).toEqual([]);
  });
  expect(await pub()).toEqual({ ...before, asOfMs: expect.any(Number) });
});

it('requires both an invitation and a review session and rejects expired or revoked grants', async () => {
  const token = 'L'.repeat(43);
  const digest = await sha256Hex(token);
  const cfg = { REVIEW_ACCESS: String(now + 86400000) + ':' + digest };
  const url = '/api/review/access';
  const body = JSON.stringify({ token });
  const ok = await request(url, { cfg, body });
  expect(ok.status).toBe(200);
  expect(ok.headers.get('set-cookie')).toContain('HttpOnly');
  expect(ok.headers.get('set-cookie')).toContain('Secure');
  const grant = ok.headers.get('set-cookie')!.split(';')[0];
  const headers = { Cookie: grant + '; __Host-vivera=local-tok.u-admin' };
  expect(
    (await request(url, { cfg, body, headers: { Origin: 'https://outside.invalid' } })).status,
  ).toBe(403);
  expect(
    (await request(url, { cfg, body: JSON.stringify({ token: 'X'.repeat(43) }) })).status,
  ).toBe(403);
  expect((await request('/api/review/session', { cfg, body: '{}' })).status).toBe(403);
  expect((await request('/api/review/me', { headers, cfg })).status).toBe(401);
  expect(
    (await request('/api/review/live', { headers: { ...headers, Upgrade: 'websocket' }, cfg }))
      .status,
  ).toBe(401);
  const login = await request('/api/review/session', { cfg, body: '{}', headers });
  expect(login.status).toBe(200);
  const session = login.headers.get('set-cookie')!.split(';')[0];
  const auth = { Cookie: grant + '; ' + session };
  for (const config of [
    {},
    { REVIEW_ACCESS: now + ':' + digest },
    { REVIEW_ACCESS: cfg.REVIEW_ACCESS + '0' },
    { ...cfg, RAZORPAY_KEY_ID: 'rzp_live_rejected' },
  ]) {
    expect((await request('/api/review/me', { cfg: config, headers: auth })).status).toBe(403);
  }
  for (const endpoint of [
    'admin/overview',
    'admin/settings',
    'admin/loans',
    'hooks/payments',
    'rehearsal/evidence',
  ]) {
    expect((await request('/api/review/' + endpoint, { cfg, headers: auth })).status).toBe(403);
  }
  const op = '/api/review/operations';
  expect((await request(op, { cfg, headers })).status).toBe(401);
  expect((await request(op, { cfg: {}, headers: auth })).status).toBe(403);
  const room = await request(op, { cfg, headers: auth });
  expect(room.status).toBe(200);
  const { data } = (await room.json()) as {
    data: { overview: { doors: boolean; policyRev: number } };
  };
  expect(JSON.stringify(data)).not.toContain(uid);
  const doors = (extra = {}) =>
    request('/api/review/doors', {
      cfg,
      headers: auth,
      method: 'PATCH',
      body: JSON.stringify({
        ifRev: data.overview.policyRev,
        doors: !data.overview.doors,
        ...extra,
      }),
    });
  expect((await doors({ sales: 'FINAL' })).status).toBe(422);
  expect((await doors({ domain: 'example.com' })).status).toBe(422);
  expect((await doors()).status).toBe(200);
  expect((await doors()).status).toBe(409);
  expect((await request('/api/operations', { public: true, headers: auth })).ok).toBe(false);
  expect((await request('/api/review/scans', { cfg, headers, body: '{}' })).status).toBe(401);
  const me = await request('/api/review/me', { cfg, headers: auth });
  expect(await me.json()).toMatchObject({ data: { role: 'ATTENDEE', uid, sales: 'OPEN' } });
  expect((await request('/api/me', { cfg, headers: auth })).status).toBe(401);
  const snapshot = await request('/api/review/availability', { cfg, headers: auth });
  expect(snapshot.headers.get('cache-control')).toContain('no-store');
  expect(
    (
      await request('/api/review/holds', {
        headers: auth,
        cfg,
        body: JSON.stringify({ seat: 'C08' }),
      })
    ).status,
  ).toBe(201);
  expect(await (await request('/api/availability', { public: true })).json()).toMatchObject({
    data: { free: 100 },
  });
});
