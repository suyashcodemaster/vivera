import type { Env, PaymentGatewayAdapter } from '../../worker/db.ts';
import { REVIEW_NAME } from '../../worker/review.ts';
import { sha256Hex } from '../../worker/limits.ts';
import { ViveraEvent } from '../../worker/event.ts';
import { apiSecurityHeaders, jsonOk } from '../../worker/headers.ts';
import { buildSessionCookie } from '../../worker/identity.ts';
import { handleApiRequest } from '../../worker/index.ts';
import { checkSqlInvariants } from './fixtures.ts';
import { LocalPaymentGateway, signHmacHex } from './gateway.ts';
import { DEFAULT_LOCAL_USERS, LocalIdentityAdapter, makeLocalToken } from './identity.ts';

const sharedGateway = new LocalPaymentGateway();
const sharedIdentity = new LocalIdentityAdapter();

export class ViveraLocalEvent extends ViveraEvent {
  private clockOffsetMs = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    sharedGateway.nowFn = () => this.nowMs();
    // Pre-seed default staff and student accounts in local harness only
    ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      for (const u of DEFAULT_LOCAL_USERS) {
        if (u.emailVerified === false) continue;
        const role = u.uid === 'u-gate1' || u.uid === 'u-gate2' ? 'GATE' : 'ATTENDEE';
        const gate = u.uid === 'u-gate1' ? 1 : u.uid === 'u-gate2' ? 2 : null;
        ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO users(uid, email, name, role, gate, created_ms)
           VALUES(?, ?, ?, ?, ?, ?)`,
          u.uid,
          u.email.toLowerCase(),
          u.name,
          role,
          gate,
          now,
        );
      }
      // Ensure local harness starts in OPEN with doors open unless reset
      ctx.storage.sql.exec(
        "UPDATE config SET sales = 'OPEN', doors = 1 WHERE id = 1 AND sales = 'PREVIEW'",
      );
    });
  }

  protected override nowMs(): number {
    return Date.now() + this.clockOffsetMs;
  }

  protected override getGateway(): PaymentGatewayAdapter | null {
    return sharedGateway;
  }

  async localAdvanceClock(deltaMs: number): Promise<number> {
    this.clockOffsetMs += deltaMs;
    return this.nowMs();
  }

  async localSetSales(sales: 'PREVIEW' | 'OPEN' | 'PAUSED' | 'FINAL', doors: boolean) {
    this.ctx.storage.sql.exec(
      'UPDATE config SET sales = ?, doors = ?, rev = rev + 1 WHERE id = 1',
      sales,
      doors ? 1 : 0,
    );
    return { sales, doors };
  }

  async localReset(): Promise<void> {
    this.clockOffsetMs = 0;
    sharedGateway.reset();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM admissions');
      this.ctx.storage.sql.exec('DELETE FROM scans');
      this.ctx.storage.sql.exec('DELETE FROM loans');
      this.ctx.storage.sql.exec('DELETE FROM tickets');
      this.ctx.storage.sql.exec('DELETE FROM refunds');
      this.ctx.storage.sql.exec('DELETE FROM payments');
      this.ctx.storage.sql.exec('DELETE FROM orders');
      this.ctx.storage.sql.exec('DELETE FROM claims');
      this.ctx.storage.sql.exec('DELETE FROM inbox');
      this.ctx.storage.sql.exec('DELETE FROM jobs');
      this.ctx.storage.sql.exec('DELETE FROM commands');
      this.ctx.storage.sql.exec('DELETE FROM cases');
      this.ctx.storage.sql.exec('DELETE FROM audit');
      this.ctx.storage.sql.exec(
        "UPDATE config SET sales = 'OPEN', doors = ?, domain = NULL, policy_rev = 1, rev = 1 WHERE id = 1",
        this.ctx.id.name === REVIEW_NAME ? 0 : 1,
      );
    });
  }

  async localGetInvariants() {
    return checkSqlInvariants(this.ctx.storage.sql);
  }

  async localRunAlarm() {
    await this.alarm();
  }

  async localForceExpireHold(claimId: string) {
    const row = this.ctx.storage.sql
      .exec<{ held_ms: number | null }>('SELECT held_ms FROM claims WHERE id = ?', claimId)
      .toArray()[0];
    if (!row) return false;
    const past = this.nowMs() - 301_000;
    this.ctx.storage.sql.exec(
      'UPDATE claims SET held_ms = ?, until_ms = ? WHERE id = ?',
      past,
      past + 300_000,
      claimId,
    );
    return true;
  }

  async localGetQrForUser(uid: string) {
    const res = await this.rpcGetTicket(uid);
    return res.data.qr;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Strict loopback guard for local harness endpoints
    if (url.pathname.startsWith('/__local/')) {
      const host = url.hostname;
      if (host !== '127.0.0.1' && host !== 'localhost') {
        return new Response('Forbidden', { status: 403 });
      }
      const stub = env.EVENT.get(
        env.EVENT.idFromName(url.searchParams.get('review') === '1' ? REVIEW_NAME : 'vivera-v1'),
      ) as unknown as DurableObjectStub<ViveraLocalEvent>;

      if (request.method === 'POST' && url.pathname === '/__local/login') {
        const uid = url.searchParams.get('uid') ?? 'u-student-1';
        const token = makeLocalToken(uid);
        const nowMs = Date.now();
        const verified = await sharedIdentity.verifyToken(token, nowMs);
        const res = await stub.rpcUpsertSession({
          uid: verified.uid,
          email: verified.email,
          name: verified.name,
          expiresMs: verified.expiresMs,
        });
        return jsonOk(res.data, res.nowMs, res.rev, 200, {
          'Set-Cookie': buildSessionCookie(
            token,
            verified.expiresMs,
            res.nowMs,
            url.searchParams.get('review') === '1',
          ),
        });
      }

      if (request.method === 'POST' && url.pathname === '/__local/pay') {
        const body = (await request.json()) as { orderId: string; outcome: 'success' | 'fail' };
        if (body.outcome === 'success') {
          const pay = sharedGateway.recordPayment({ orderId: body.orderId, status: 'captured' });
          const sig = await signHmacHex(
            env.RAZORPAY_KEY_SECRET ?? 'local-razorpay-secret-not-real',
            `${body.orderId}|${pay.id}`,
          );
          return new Response(
            JSON.stringify({
              razorpay_order_id: body.orderId,
              razorpay_payment_id: pay.id,
              razorpay_signature: sig,
            }),
            { headers: { 'Content-Type': 'application/json', ...apiSecurityHeaders() } },
          );
        }
        const pay = sharedGateway.recordPayment({ orderId: body.orderId, status: 'failed' });
        return new Response(JSON.stringify({ failed: true, paymentId: pay.id }), {
          headers: { 'Content-Type': 'application/json', ...apiSecurityHeaders() },
        });
      }

      if (request.method === 'POST' && url.pathname === '/__local/capture-order') {
        const body = (await request.json()) as { orderId: string };
        const pay = sharedGateway.recordPayment({ orderId: body.orderId, status: 'captured' });
        return new Response(JSON.stringify({ paymentId: pay.id }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (request.method === 'POST' && url.pathname === '/__local/refund') {
        const { paymentId, amount } = await request.json<{ paymentId: string; amount: number }>();
        const refund = await sharedGateway.createRefund({
          paymentId,
          amount,
          receipt: 'local-refund',
          idempotencyKey: crypto.randomUUID(),
        });
        return Response.json({ id: refund.id });
      }

      if (request.method === 'POST' && url.pathname === '/__local/reset') {
        await stub.localReset();
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (request.method === 'GET' && url.pathname === '/__local/invariants') {
        const report = await stub.localGetInvariants();
        return new Response(JSON.stringify(report), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (request.method === 'POST' && url.pathname === '/__local/clock') {
        const body = (await request.json()) as { deltaMs: number };
        const nowMs = await stub.localAdvanceClock(body.deltaMs);
        return new Response(JSON.stringify({ nowMs }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (request.method === 'POST' && url.pathname === '/__local/alarm') {
        await stub.localRunAlarm();
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (request.method === 'POST' && url.pathname === '/__local/expire') {
        const body = (await request.json()) as { claimId: string };
        await stub.localForceExpireHold(body.claimId);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('Not found', { status: 404 });
    }

    if (url.pathname.startsWith('/api/')) {
      const config = url.pathname.startsWith('/api/review/')
        ? {
            ...env,
            REVIEW_ACCESS: String(Date.now() + 3600000) + ':' + (await sha256Hex('a'.repeat(43))),
          }
        : env;
      return handleApiRequest(request, config, ctx, {
        createIdentity: () => sharedIdentity,
        allowAvailabilityCache: false,
      });
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  },
};
