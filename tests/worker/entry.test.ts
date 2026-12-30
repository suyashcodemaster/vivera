import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { processDeskRedeem, processQrScan } from '../../worker/gate.ts';
import { holdSeatInTx } from '../../worker/inventory.ts';
import { buildQrString, computePassTag, issueTicketInTx } from '../../worker/tickets.ts';
import { checkSqlInvariants } from '../local/fixtures.ts';
import type { ViveraLocalEvent } from '../local/entry.ts';

function getStub() {
  return env.EVENT.get(
    env.EVENT.idFromName('entry-test'),
  ) as unknown as DurableObjectStub<ViveraLocalEvent>;
}

describe('worker DO atomic entry and QR tamper checks', () => {
  beforeEach(async () => {
    await getStub().localReset();
  });

  it('handles wrong gate, tamper, atomic admit, replay, already, and repeat-scan case', async () => {
    const stub = getStub();
    const passKey = 'bG9jYWwtcGFzcy1rZXktMzItYnl0ZXMtdmVyeS1zYWZlIQ';
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = {
        sql: state.storage.sql,
        transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
      };
      const now = 1_700_000_000_000;
      storage.sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('e1','e1@vitstudent.ac.in','E1','ATTENDEE',NULL,?)",
        now,
      );
      const claim = holdSeatInTx(storage.sql, {
        claimId: crypto.randomUUID(),
        uid: 'e1',
        email: 'e1@vitstudent.ac.in',
        seat: 54,
        nowMs: now,
      });
      storage.sql.exec(
        "INSERT INTO orders(claim,receipt,oid,state,amount,currency,created_ms,updated_ms) VALUES(?,?,'order_e1','READY',19900,'INR',?,?)",
        claim.id,
        `vv_${claim.id.replace(/-/g, '')}`,
        now,
        now,
      );
      storage.sql.exec(
        "INSERT INTO payments(pid,claim,status,amount,currency,created_s,proof_ms,proof_kind,seen_ms,captured_ms,refunded) VALUES('pay_e1',?,'captured',19900,'INR',?,?, 'checkout',?,?,0)",
        claim.id,
        Math.floor(now / 1000),
        now,
        now,
        now,
      );
      const { ticket } = issueTicketInTx(storage.sql, {
        claimId: claim.id,
        pid: 'pay_e1',
        ticketId: crypto.randomUUID(),
        nowMs: now,
      });

      const tag = await computePassTag(passKey, 2, ticket.id);
      const qr = buildQrString(2, ticket.id, tag);
      const tampered = buildQrString(1, ticket.id, tag);

      const g1Actor = {
        uid: 'u-gate1',
        email: 'gate1@vivera.test',
        name: 'G1',
        role: 'GATE' as const,
        gate: 1 as const,
      };
      const g2Actor = {
        uid: 'u-gate2',
        email: 'gate2@vivera.test',
        name: 'G2',
        role: 'GATE' as const,
        gate: 2 as const,
      };

      // Tampered gate prefix -> INVALID
      const tRes = await processQrScan(
        storage,
        passKey,
        g1Actor,
        { eid: crypto.randomUUID(), gate: 1, qr: tampered },
        now,
      );
      expect(tRes.data.result).toBe('INVALID');

      // Wrong gate -> WRONG_GATE, pass stays unused
      const wRes = await processQrScan(
        storage,
        passKey,
        g1Actor,
        { eid: crypto.randomUUID(), gate: 1, qr },
        now + 1000,
      );
      expect(wRes.data.result).toBe('WRONG_GATE');
      expect(wRes.data.gate).toBe(2);

      // Right gate -> ADMIT
      const admitEid = crypto.randomUUID();
      const okRes = await processQrScan(
        storage,
        passKey,
        g2Actor,
        { eid: admitEid, gate: 2, qr },
        now + 2000,
      );
      expect(okRes.data.result).toBe('ADMIT');

      // Same eid replay -> replay:true, never increments count
      const replayRes = await processQrScan(
        storage,
        passKey,
        g2Actor,
        { eid: admitEid, gate: 2, qr },
        now + 3000,
      );
      expect(replayRes.data.result).toBe('ADMIT');
      expect(replayRes.data.replay).toBe(true);

      // Desk redeem race on same ticket -> ALREADY
      const deskRes = processDeskRedeem(
        storage,
        'u-admin',
        { eid: crypto.randomUUID(), ref: ticket.ref, gate: 2, checked: true, reason: 'Checked ID' },
        now + 4000,
      );
      expect(deskRes.data.result).toBe('ALREADY');

      // 2 more repeat scans in 60s -> opens REPEAT_SCAN case!
      await processQrScan(
        storage,
        passKey,
        g2Actor,
        { eid: crypto.randomUUID(), gate: 2, qr },
        now + 5000,
      );
      await processQrScan(
        storage,
        passKey,
        g2Actor,
        { eid: crypto.randomUUID(), gate: 2, qr },
        now + 6000,
      );

      const repeatCase = storage.sql
        .exec<{ k: string }>("SELECT k FROM cases WHERE kind = 'REPEAT_SCAN'")
        .toArray();
      expect(repeatCase.length).toBe(1);

      expect(storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM admissions').one().c).toBe(
        1,
      );
      expect(checkSqlInvariants(storage.sql).ok).toBe(true);
    });
  });
});
