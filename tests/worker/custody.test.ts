import canonicalize from 'canonicalize';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { updateSettingsInTx } from '../../worker/admin.ts';
import {
  createLoanInTx,
  getManifestForLoan,
  returnLoan,
  syncLoanEvents,
} from '../../worker/custody.ts';
import { processQrScan } from '../../worker/gate.ts';
import { holdSeatInTx } from '../../worker/inventory.ts';
import { bytesToBase64Url } from '../../worker/limits.ts';
import { buildQrString, computePassTag, issueTicketInTx } from '../../worker/tickets.ts';
import { checkSqlInvariants } from '../local/fixtures.ts';
import type { ViveraLocalEvent } from '../local/entry.ts';

function getStub() {
  return env.EVENT.get(
    env.EVENT.idFromName('custody-test'),
  ) as unknown as DurableObjectStub<ViveraLocalEvent>;
}

async function signTuple(privateKey: CryptoKey, tuple: unknown[]): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalize(tuple)!);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, bytes),
  );
  return bytesToBase64Url(sig);
}

describe('worker DO dedicated offline scanner custody mode', () => {
  beforeEach(async () => {
    await getStub().localReset();
  });

  it('enforces exclusive gate lock, signed manifest, contiguous sync, gap rejection, and sealed return', async () => {
    const stub = getStub();
    const passKey = 'bG9jYWwtcGFzcy1rZXktMzItYnl0ZXMtdmVyeS1zYWZlIQ';
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const pubJson = JSON.stringify({ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, y: pubJwk.y });

    await runInDurableObject(stub, async (_instance, state) => {
      const storage = {
        sql: state.storage.sql,
        transactionSync: <T>(fn: () => T) => state.storage.transactionSync(fn),
      };
      const now = Date.now();
      storage.sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('o1','o1@vitstudent.ac.in','O1','ATTENDEE',NULL,?)",
        now,
      );
      const c = holdSeatInTx(storage.sql, {
        claimId: crypto.randomUUID(),
        uid: 'o1',
        email: 'o1@vitstudent.ac.in',
        seat: 54,
        nowMs: now,
      });
      storage.sql.exec(
        "INSERT INTO orders(claim,receipt,oid,state,amount,currency,created_ms,updated_ms) VALUES(?,?,'order_o1','READY',19900,'INR',?,?)",
        c.id,
        `vv_${c.id.replace(/-/g, '')}`,
        now,
        now,
      );
      storage.sql.exec(
        "INSERT INTO payments(pid,claim,status,amount,currency,created_s,proof_ms,proof_kind,seen_ms,captured_ms,refunded) VALUES('pay_o1',?,'captured',19900,'INR',?,?, 'checkout',?,?,0)",
        c.id,
        Math.floor(now / 1000),
        now,
        now,
        now,
      );
      const { ticket } = issueTicketInTx(storage.sql, {
        claimId: c.id,
        pid: 'pay_o1',
        ticketId: crypto.randomUUID(),
        nowMs: now,
      });

      // Must be FINAL before loan checkout
      expect(() =>
        createLoanInTx(storage.sql, {
          offlineEnabled: true,
          loanId: crypto.randomUUID(),
          adminUid: 'u-admin',
          gate: 2,
          deviceKeyJson: pubJson,
          nowMs: now,
        }),
      ).toThrow(/finalized/i);

      updateSettingsInTx(storage.sql, 'u-admin', { ifRev: 1, sales: 'PAUSED' }, now);
      updateSettingsInTx(storage.sql, 'u-admin', { ifRev: 2, sales: 'FINAL' }, now);

      const loan = createLoanInTx(storage.sql, {
        offlineEnabled: true,
        loanId: crypto.randomUUID(),
        adminUid: 'u-admin',
        gate: 2,
        deviceKeyJson: pubJson,
        nowMs: now,
      });

      // Double loan on same gate refused
      expect(() =>
        createLoanInTx(storage.sql, {
          offlineEnabled: true,
          loanId: crypto.randomUUID(),
          adminUid: 'u-admin',
          gate: 2,
          deviceKeyJson: pubJson,
          nowMs: now,
        }),
      ).toThrow(/already has an active/i);

      // Server-side online scan on locked Gate 2 returns GATE_LOCKED
      const tag = await computePassTag(passKey, 2, ticket.id);
      const qr = buildQrString(2, ticket.id, tag);
      const lockScan = await processQrScan(
        storage,
        passKey,
        { uid: 'u-gate2', email: 'gate2@vivera.test', name: 'G2', role: 'GATE', gate: 2 },
        { eid: crypto.randomUUID(), gate: 2, qr },
        now + 1000,
      );
      expect(lockScan.data.result).toBe('GATE_LOCKED');

      // Signed manifest succeeds
      const nonce = crypto.randomUUID();
      const manSig = await signTuple(pair.privateKey, [1, 'manifest', loan.loanId, nonce, now]);
      const man = await getManifestForLoan(
        storage.sql,
        passKey,
        loan.loanId,
        'u-admin',
        { nonce, issuedMs: now, signature: manSig },
        now,
      );
      await expect(
        getManifestForLoan(
          storage.sql,
          passKey,
          loan.loanId,
          'other-admin',
          { nonce, issuedMs: now, signature: manSig },
          now,
        ),
      ).rejects.toThrow(/organizer/i);
      expect(man.items.length).toBe(1);
      expect(man.items[0].ticketId).toBe(ticket.id);

      for (const skew of [-90_000, 90_000]) {
        await expect(
          getManifestForLoan(
            storage.sql,
            passKey,
            loan.loanId,
            'u-admin',
            { nonce, issuedMs: now, signature: manSig },
            now + skew,
          ),
        ).rejects.toThrow(/skew/i);
      }

      // A separately assigned gate must never get a copy of this pass.
      const second = createLoanInTx(storage.sql, {
        offlineEnabled: true,
        loanId: crypto.randomUUID(),
        adminUid: 'u-admin',
        gate: 1,
        deviceKeyJson: pubJson,
        nowMs: now,
      });
      const otherSig = await signTuple(pair.privateKey, [1, 'manifest', second.loanId, nonce, now]);
      const other = await getManifestForLoan(
        storage.sql,
        passKey,
        second.loanId,
        'u-admin',
        { nonce, issuedMs: now, signature: otherSig },
        now,
      );
      expect(other.items).toHaveLength(0);
      const empty = await signTuple(pair.privateKey, [1, 'return', second.loanId, 0]);
      await returnLoan(
        storage,
        second.loanId,
        'u-admin',
        { finalSeq: 0, signature: empty },
        now + 1,
      );

      // Gap event (seq 2 before seq 1) stops at ack=0 and opens conflict case
      const gapEvent = {
        eid: crypto.randomUUID(),
        loanId: loan.loanId,
        seq: 2,
        ticketId: ticket.id,
        gate: 2 as const,
        decision: 'ADMIT' as const,
        wallMs: now + 5000,
        offsetMs: 0,
        uptimeMs: 1000,
        bootId: 'boot1',
      };
      const gapSig = await signTuple(pair.privateKey, [1, 'sync', loan.loanId, 2, [gapEvent]]);
      const gapRes = await syncLoanEvents(
        storage,
        loan.loanId,
        'u-admin',
        { from: 2, events: [gapEvent], signature: gapSig },
        now + 5000,
      );
      expect(gapRes.data.ack).toBe(0);
      expect(gapRes.data.conflicts).toBe(1);

      // Contiguous event (seq 1) succeeds and is idempotent on replay
      const ev1 = { ...gapEvent, seq: 1 };
      const syncSig = await signTuple(pair.privateKey, [1, 'sync', loan.loanId, 1, [ev1]]);
      await expect(
        syncLoanEvents(
          storage,
          loan.loanId,
          'other-admin',
          { from: 1, events: [ev1], signature: syncSig },
          now + 6000,
        ),
      ).rejects.toThrow(/organizer/i);
      await expect(
        syncLoanEvents(
          storage,
          loan.loanId,
          'u-admin',
          { from: 1, events: [{ ...ev1, wallMs: now + 9 }], signature: syncSig },
          now + 6000,
        ),
      ).rejects.toThrow(/signature/i);
      // Partial refund after freeze must preserve the physical passage and open a case.
      storage.sql.exec("UPDATE payments SET refunded=100 WHERE pid='pay_o1'");
      const syncRes = await syncLoanEvents(
        storage,
        loan.loanId,
        'u-admin',
        { from: 1, events: [ev1], signature: syncSig },
        now + 6000,
      );
      expect(syncRes.data).toMatchObject({ ack: 1, conflicts: 1 });
      expect(storage.sql.exec('SELECT count(*) AS n FROM admissions').one().n).toBe(1);
      const replayRes = await syncLoanEvents(
        storage,
        loan.loanId,
        'u-admin',
        { from: 1, events: [ev1], signature: syncSig },
        now + 7000,
      );
      expect(replayRes.data.ack).toBe(1);

      // Return fails on mismatched finalSeq, succeeds on exact finalSeq=1
      const badRetSig = await signTuple(pair.privateKey, [1, 'return', loan.loanId, 2]);
      await expect(
        returnLoan(
          storage,
          loan.loanId,
          'u-admin',
          { finalSeq: 2, signature: badRetSig },
          now + 8000,
        ),
      ).rejects.toThrow(/Sync all/i);

      const retSig = await signTuple(pair.privateKey, [1, 'return', loan.loanId, 1]);
      const ret = await returnLoan(
        storage,
        loan.loanId,
        'u-admin',
        { finalSeq: 1, signature: retSig },
        now + 9000,
      );
      expect(ret.ack).toBe(1);
      expect(
        await returnLoan(
          storage,
          loan.loanId,
          'u-admin',
          { finalSeq: 1, signature: retSig },
          now + 11000,
        ),
      ).toEqual(ret);
      await expect(
        syncLoanEvents(
          storage,
          loan.loanId,
          'u-admin',
          { from: 1, events: [ev1], signature: syncSig },
          now + 12000,
        ),
      ).rejects.toThrow(/returned/i);

      expect(checkSqlInvariants(storage.sql).ok).toBe(true);
    });
  });
});
