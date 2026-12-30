import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { holdSeatInTx, processDueClaimsInTx } from '../../worker/inventory.ts';
import { applyProviderEvidenceInTx } from '../../worker/payments.ts';
import {
  beginOrderCreationInTx,
  runOrderCreationJob,
  runRefundJob,
  runVerifyOrRecheckJob,
} from '../../worker/reconcile.ts';
import { authenticateAndParseWebhook, ingestWebhookInTx } from '../../worker/webhook.ts';
import { checkSqlInvariants } from '../local/fixtures.ts';
import { LocalPaymentGateway, signHmacHex } from '../local/gateway.ts';
import type { ViveraLocalEvent } from '../local/entry.ts';

function getStub() {
  return env.EVENT.get(
    env.EVENT.idFromName('payments-test'),
  ) as unknown as DurableObjectStub<ViveraLocalEvent>;
}

describe('worker DO payments, ambiguous order creation, webhook proofs, and refunds', () => {
  beforeEach(async () => {
    await getStub().localReset();
  });

  it('recovers ambiguous order creation via receipt lookup without creating a second order', async () => {
    const stub = getStub();
    const gw = new LocalPaymentGateway();
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = {
        sql: state.storage.sql,
        transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
      };
      const now = 1_700_000_000_000;
      gw.nowFn = () => now;
      storage.sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('p1','p1@vitstudent.ac.in','P1','ATTENDEE',NULL,?)",
        now,
      );
      const claim = holdSeatInTx(storage.sql, {
        claimId: crypto.randomUUID(),
        uid: 'p1',
        email: 'p1@vitstudent.ac.in',
        seat: 54,
        nowMs: now,
      });
      beginOrderCreationInTx(storage.sql, claim.id, 'p1', now);

      gw.failNextCreateOrder = 'timeout-after-create';
      const first = await runOrderCreationJob(storage, gw, claim.id, now + 100);
      expect(first.done).toBe(false);
      expect(gw.orders.size).toBe(1);

      // Recovery looks up by receipt — MUST NOT issue a second POST /orders!
      const second = await runOrderCreationJob(storage, gw, claim.id, now + 5000);
      expect(second.done).toBe(true);
      expect(gw.orders.size).toBe(1);
      const orderRow = storage.sql
        .exec<{ oid: string; state: string }>(
          'SELECT oid, state FROM orders WHERE claim = ?',
          claim.id,
        )
        .one();
      expect(orderRow.state).toBe('READY');
      expect(orderRow.oid).toBe([...gw.orders.keys()][0]);
    });
  });

  it('honors timely signed proof verified at T+20s and refunds unproven late capture', async () => {
    const stub = getStub();
    const gw = new LocalPaymentGateway();
    const whSecret = 'local-webhook-secret-not-real';

    await runInDurableObject(stub, async (_instance, state) => {
      const storage = {
        sql: state.storage.sql,
        transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
      };
      const t0 = 1_700_000_000_000; // exact second
      const untilMs = t0 + 300_000;
      gw.nowFn = () => t0;
      storage.sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('p2','p2@vitstudent.ac.in','P2','ATTENDEE',NULL,?)",
        t0,
      );
      storage.sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('p3','p3@vitstudent.ac.in','P3','ATTENDEE',NULL,?)",
        t0,
      );

      // Timely buyer: webhook event_s = untilMs/1000 - 1 (satisfies (event_s+1)*1000 <= untilMs), verified at T+20s!
      const c1 = holdSeatInTx(storage.sql, {
        claimId: crypto.randomUUID(),
        uid: 'p2',
        email: 'p2@vitstudent.ac.in',
        seat: 54,
        nowMs: t0,
      });
      beginOrderCreationInTx(storage.sql, c1.id, 'p2', t0);
      await runOrderCreationJob(storage, gw, c1.id, t0 + 100);
      const oid1 = storage.sql
        .exec<{ oid: string }>('SELECT oid FROM orders WHERE claim = ?', c1.id)
        .one().oid;
      const pay1 = gw.recordPayment({ orderId: oid1, status: 'captured' });

      // Move past T -> claim becomes CHECKING (because order exists!)
      const due = processDueClaimsInTx(storage.sql, untilMs + 1000, 20);
      expect(due.checkingClaims.length).toBe(1);

      const whBody = new TextEncoder().encode(
        JSON.stringify({
          event: 'payment.captured',
          created_at: Math.floor(untilMs / 1000) - 1,
          payload: {
            payment: { entity: { id: pay1.id, order_id: oid1, amount: 19900, currency: 'INR' } },
          },
        }),
      );
      const whSig = await signHmacHex(whSecret, whBody);
      const parsed = await authenticateAndParseWebhook(
        whBody,
        whSig,
        'evt_timely_1',
        whSecret,
        undefined,
      );
      ingestWebhookInTx(storage.sql, parsed, untilMs + 20_000);

      // Duplicate webhook same eid+digest is harmless
      expect(ingestWebhookInTx(storage.sql, parsed, untilMs + 21_000).duplicate).toBe(true);

      await runVerifyOrRecheckJob(storage, gw, c1.id, () => untilMs + 20_000);
      const c1After = storage.sql
        .exec<{ state: string }>('SELECT state FROM claims WHERE id = ?', c1.id)
        .one();
      expect(c1After.state).toBe('CONFIRMED');

      // Separate event ID with colliding digest must be quarantined into REVIEW
      const colBody = new TextEncoder().encode(
        JSON.stringify({ event: 'payment.failed', created_at: Math.floor(untilMs / 1000) + 5 }),
      );
      const colParsed = await authenticateAndParseWebhook(
        colBody,
        await signHmacHex(whSecret, colBody),
        'evt_collision_1',
        whSecret,
        undefined,
      );
      expect(ingestWebhookInTx(storage.sql, colParsed, untilMs + 22_000).quarantined).toBe(false);
      expect(
        ingestWebhookInTx(
          storage.sql,
          { ...colParsed, digest: 'deadbeef'.repeat(8) },
          untilMs + 23_000,
        ).quarantined,
      ).toBe(true);

      // Late buyer: no proof before untilMs -> expires at T+90s, late capture queued for refund once!
      const c2 = holdSeatInTx(storage.sql, {
        claimId: crypto.randomUUID(),
        uid: 'p3',
        email: 'p3@vitstudent.ac.in',
        seat: 55,
        nowMs: t0,
      });
      beginOrderCreationInTx(storage.sql, c2.id, 'p3', t0);
      await runOrderCreationJob(storage, gw, c2.id, t0 + 100);
      const oid2 = storage.sql
        .exec<{ oid: string }>('SELECT oid FROM orders WHERE claim = ?', c2.id)
        .one().oid;
      processDueClaimsInTx(storage.sql, untilMs + 1000, 20);
      processDueClaimsInTx(storage.sql, untilMs + 90_000, 20);
      expect(
        storage.sql.exec<{ state: string }>('SELECT state FROM claims WHERE id = ?', c2.id).one()
          .state,
      ).toBe('EXPIRED');

      const pay2 = gw.recordPayment({ orderId: oid2, status: 'captured' });
      const res = applyProviderEvidenceInTx(storage.sql, {
        claimId: c2.id,
        order: await gw.fetchOrder(oid2),
        payments: [pay2],
        candidateTicketIds: { [pay2.id]: crypto.randomUUID() },
        candidateRefundIdems: { [pay2.id]: crypto.randomUUID() },
        nowMs: untilMs + 120_000,
      });
      expect(res.refundsQueued).toEqual([pay2.id]);
      expect(res.ticketIssued).toBe(false);

      // Refund timeout after dispatch recovers cleanly on retry without double refund!
      gw.failNextRefund = 'timeout-after-create';
      const r1 = await runRefundJob(storage, gw, pay2.id, untilMs + 121_000);
      expect(r1.done).toBe(false);
      const r2 = await runRefundJob(storage, gw, pay2.id, untilMs + 125_000);
      expect(r2.done).toBe(true);
      expect((gw.refunds.get(pay2.id) ?? []).length).toBe(1);
      expect(
        storage.sql
          .exec<{ state: string }>('SELECT state FROM refunds WHERE pid = ?', pay2.id)
          .one().state,
      ).toBe('PROCESSED');

      expect(checkSqlInvariants(storage.sql).ok).toBe(true);
    });
  });

  it('rejects forged webhook signatures and flags a different provider account', async () => {
    const body = new TextEncoder().encode(JSON.stringify({ event: 'payment.captured' }));
    await expect(
      authenticateAndParseWebhook(body, '00'.repeat(32), 'evt_bad', 'real-secret', undefined),
    ).rejects.toThrow(/signature/i);
    const raw = new TextEncoder().encode(
      JSON.stringify({ event: 'payment.captured', account_id: 'acc_other' }),
    );
    const parsed = await authenticateAndParseWebhook(
      raw,
      await signHmacHex('local', raw),
      'evt_foreign',
      'local',
      'acc_expected',
    );
    expect(parsed.kind).toBe('FOREIGN_ACCOUNT:payment.captured');
    const missing = await authenticateAndParseWebhook(
      body,
      await signHmacHex('local', body),
      'evt_missing',
      'local',
      'acc_expected',
    );
    expect(missing.kind).toBe('FOREIGN_ACCOUNT:payment.captured');
  });
});
