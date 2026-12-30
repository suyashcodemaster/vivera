import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { holdSeatInTx, processDueClaimsInTx } from '../../worker/inventory.ts';
import {
  beginOrderCreationInTx,
  runOrderCreationJob,
  runVerifyOrRecheckJob,
  type ReconcileStorage,
} from '../../worker/reconcile.ts';
import { LocalPaymentGateway } from '../local/gateway.ts';
import type { ViveraLocalEvent } from '../local/entry.ts';

const start = 1_800_000_000_000;
const expiry = start + 300_000;
const cutoff = expiry + 90_000;
async function scenario(
  run: (
    storage: ReconcileStorage,
    gw: LocalPaymentGateway,
    id: string,
    clock: { ms: number },
  ) => Promise<void>,
) {
  const stub = env.EVENT.get(
    env.EVENT.idFromName('payment-race'),
  ) as unknown as DurableObjectStub<ViveraLocalEvent>;
  await stub.localReset();
  await runInDurableObject(stub, async (_instance, state) => {
    const clock = { ms: start };
    const gw = new LocalPaymentGateway();
    gw.nowFn = () => clock.ms;
    const sql = state.storage.sql;
    const storage = {
      sql,
      transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
      nowMs: () => clock.ms,
    };
    sql.exec(
      "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('race','race@example.org','Tester','ATTENDEE',NULL,?)",
      start,
    );
    const id = crypto.randomUUID();
    holdSeatInTx(sql, {
      claimId: id,
      uid: 'race',
      email: 'race@example.org',
      seat: 54,
      nowMs: start,
    });
    beginOrderCreationInTx(sql, id, 'race', start);
    await run(storage, gw, id, clock);
  });
}
describe('payment concurrency and deadline recovery', () => {
  it('quarantines captured payments for another amount or currency without issuing a pass', () =>
    scenario(async (storage, gw, id, clock) => {
      await runOrderCreationJob(storage, gw, id, start);
      const orderId = [...gw.orders.keys()][0];
      gw.recordPayment({ orderId, status: 'captured', amount: 19899 });
      gw.recordPayment({ orderId, status: 'captured', currency: 'USD' });
      await runVerifyOrRecheckJob(storage, gw, id, () => clock.ms);
      expect(
        storage.sql.exec("SELECT COUNT(*) AS n FROM cases WHERE kind='PAYMENT_MISMATCH'").one().n,
      ).toBe(2);
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM tickets').one().n).toBe(0);
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM refunds').one().n).toBe(0);
    }));
  it('retries a rejected 429 but never blindly repeats an ambiguous server failure', () =>
    scenario(async (storage, gw, id) => {
      gw.failNextCreateOrder = '429';
      expect((await runOrderCreationJob(storage, gw, id, start)).done).toBe(false);
      expect(storage.sql.exec('SELECT state FROM orders').one().state).toBe('CREATING');
      gw.failNextCreateOrder = '500';
      await runOrderCreationJob(storage, gw, id, start + 1000);
      expect(storage.sql.exec('SELECT state FROM orders').one().state).toBe('UNKNOWN');
      await runOrderCreationJob(storage, gw, id, start + 2000);
      expect(gw.orders.size).toBe(0);
    }));
  it('quarantines an order response for a different receipt', () =>
    scenario(async (storage, gw, id) => {
      const real = gw.createOrder.bind(gw);
      gw.createOrder = async (params) => ({ ...(await real(params)), receipt: 'other_receipt' });
      await runOrderCreationJob(storage, gw, id, start);
      expect(storage.sql.exec('SELECT state,oid FROM orders').one()).toMatchObject({
        state: 'REVIEW',
        oid: null,
      });
      await runOrderCreationJob(storage, gw, id, start + 1);
      expect(gw.orders.size).toBe(1);
    }));
  it('overlapping order dispatches create only one provider order', () =>
    scenario(async (storage, gw, id) => {
      await Promise.all([
        runOrderCreationJob(storage, gw, id, start),
        runOrderCreationJob(storage, gw, id, start + 1),
      ]);
      expect(gw.orders.size).toBe(1);
      expect(storage.sql.exec('SELECT oid FROM orders').one().oid).toBe([...gw.orders.keys()][0]);
    }));
  it('persists uncertainty before the provider receives an order, even without a reply', () =>
    scenario(async (storage, gw, id) => {
      const first = runOrderCreationJob(storage, gw, id, start);
      const marker = storage.sql.exec('SELECT state FROM orders').one().state;
      await first;
      expect(marker).toBe('UNKNOWN');
    }));
  it('never stamps a late capture with the time a provider request started', () =>
    scenario(async (storage, gw, id, clock) => {
      await runOrderCreationJob(storage, gw, id, start);
      const orderId = [...gw.orders.keys()][0];
      const fetchOrder = gw.fetchOrder.bind(gw);
      const fetchPayments = gw.fetchOrderPayments.bind(gw);
      const arrival = () => {
        clock.ms = expiry + 1800;
        processDueClaimsInTx(storage.sql, clock.ms);
        gw.recordPayment({ orderId, status: 'captured' });
      };
      gw.fetchOrder = async (oid) => {
        await Promise.resolve();
        arrival();
        return fetchOrder(oid);
      };
      gw.fetchOrderPayments = async (oid) => {
        await Promise.resolve();
        return fetchPayments(oid);
      };
      clock.ms = expiry - 100;
      await runVerifyOrRecheckJob(storage, gw, id, () => clock.ms);
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM tickets').one().n).toBe(0);
      expect(storage.sql.exec('SELECT proof_ms FROM payments').one().proof_ms).toBeNull();
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM refunds').one().n).toBe(0);
      gw.fetchOrder = fetchOrder;
      clock.ms = cutoff;
      processDueClaimsInTx(storage.sql, clock.ms);
      await runVerifyOrRecheckJob(storage, gw, id, () => clock.ms);
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM refunds').one().n).toBe(1);
    }));
  it('does not grant a ticket if verification crosses the 90-second cutoff', () =>
    scenario(async (storage, gw, id, clock) => {
      await runOrderCreationJob(storage, gw, id, start);
      const oid = [...gw.orders.keys()][0];
      const pay = gw.recordPayment({ orderId: oid, status: 'captured' });
      storage.sql.exec(
        "INSERT INTO inbox(eid,oid,pid,kind,digest,received_ms,state) VALUES(?,?,?,'checkout','test',?,'NEW')",
        'checkout:' + pay.id,
        oid,
        pay.id,
        expiry - 1000,
      );
      clock.ms = cutoff - 1;
      processDueClaimsInTx(storage.sql, clock.ms);
      const fetch = gw.fetchOrder.bind(gw);
      gw.fetchOrder = async (order) => {
        clock.ms = cutoff;
        return fetch(order);
      };
      await runVerifyOrRecheckJob(storage, gw, id, () => clock.ms);
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM tickets').one().n).toBe(0);
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM refunds').one().n).toBe(1);
    }));

  it('keeps the 15m, 6h, 24h and 72h checks even when the gateway has no payment yet', () =>
    scenario(async (storage, gw, id, clock) => {
      await runOrderCreationJob(storage, gw, id, start);
      for (const offset of [0, 900000, 21600000, 86400000, 259200000]) {
        if (offset > 0)
          expect(
            storage.sql.exec("SELECT run_ms FROM jobs WHERE kind='RECHECK' AND target=?", id).one()
              .run_ms,
          ).toBe(cutoff + offset);
        clock.ms = cutoff + offset;
        storage.sql.exec("DELETE FROM jobs WHERE kind='RECHECK' AND target=?", id);
        await runVerifyOrRecheckJob(storage, gw, id, () => clock.ms);
      }
      expect(
        storage.sql
          .exec("SELECT COUNT(*) AS n FROM jobs WHERE kind='RECHECK' AND target=?", id)
          .one().n,
      ).toBe(0);
    }));
  it('lets a delayed signed event settle a capture before dispatching any refund', () =>
    scenario(async (storage, gw, id, clock) => {
      await runOrderCreationJob(storage, gw, id, start);
      const oid = [...gw.orders.keys()][0];
      const pay = gw.recordPayment({ orderId: oid, status: 'captured' });
      clock.ms = expiry + 50;
      await runVerifyOrRecheckJob(storage, gw, id, () => clock.ms);
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM refunds').one().n).toBe(0);
      storage.sql.exec(
        "INSERT INTO inbox(eid,oid,pid,kind,digest,event_s,received_ms,state) VALUES(?,?,?,'payment.captured','test',?,?,'NEW')",
        'event-delayed',
        oid,
        pay.id,
        expiry / 1000 - 1,
        clock.ms + 100,
      );
      clock.ms = expiry + 500;
      await runVerifyOrRecheckJob(storage, gw, id, () => clock.ms);
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM tickets').one().n).toBe(1);
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM refunds').one().n).toBe(0);
    }));
});
