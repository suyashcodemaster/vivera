import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { exportAdminCsvInTx, setStaffGateInTx, updateSettingsInTx } from '../../worker/admin.ts';
import { holdSeatInTx } from '../../worker/inventory.ts';
import type { ViveraLocalEvent } from '../local/entry.ts';

function getStub() {
  return env.EVENT.get(
    env.EVENT.idFromName('roles-test'),
  ) as unknown as DurableObjectStub<ViveraLocalEvent>;
}

describe('worker DO roles, policy freeze, and CSV safety', () => {
  beforeEach(async () => {
    await getStub().localReset();
  });

  it('freezes domain policy while OPEN or active claims exist and supports VIT-only preset', async () => {
    const stub = getStub();
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = 1_700_000_000_000;

      // OPEN blocks domain changes
      expect(() =>
        updateSettingsInTx(sql, 'u-admin', { ifRev: 1, domain: 'vitstudent.ac.in' }, now),
      ).toThrow(/pause sales/i);

      // Pause then apply VIT-only preset
      const paused = updateSettingsInTx(sql, 'u-admin', { ifRev: 1, sales: 'PAUSED' }, now);
      expect(paused.sales).toBe('PAUSED');

      // Stale policyRev rejected
      expect(() =>
        updateSettingsInTx(sql, 'u-admin', { ifRev: 1, domain: 'vitstudent.ac.in' }, now),
      ).toThrow(/updated elsewhere/i);

      const restricted = updateSettingsInTx(
        sql,
        'u-admin',
        { ifRev: 2, domain: 'vitstudent.ac.in' },
        now,
      );
      expect(restricted.domain).toBe('vitstudent.ac.in');

      updateSettingsInTx(sql, 'u-admin', { ifRev: 3, sales: 'OPEN' }, now);

      sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('ext','ext@evilvitstudent.ac.in','=Evil','ATTENDEE',NULL,?)",
        now,
      );
      sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('vit','ok@vitstudent.ac.in','Ok','ATTENDEE',NULL,?)",
        now,
      );

      expect(() =>
        holdSeatInTx(sql, {
          claimId: crypto.randomUUID(),
          uid: 'ext',
          email: 'ext@evilvitstudent.ac.in',
          seat: 1,
          nowMs: now,
        }),
      ).toThrow(/vitstudent\.ac\.in/i);

      holdSeatInTx(sql, {
        claimId: crypto.randomUUID(),
        uid: 'vit',
        email: 'ok@vitstudent.ac.in',
        seat: 1,
        nowMs: now,
      });

      // CSV export masks emails and neutralizes formula cells
      const csv = exportAdminCsvInTx(sql, 'u-admin', 'transactions', now);
      expect(csv).toContain('TEST_MODE');
      expect(csv).not.toContain('ok@vitstudent.ac.in');
    });
  });

  it('prevents self-promotion and allows admin gate grant assignment/removal', async () => {
    const stub = getStub();
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = 1_700_000_000_000;
      sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('vol','vol@example.com','Vol','ATTENDEE',NULL,?)",
        now,
      );

      const assigned = setStaffGateInTx(sql, 'u-admin', 'u-admin', 'vol', 2, now);
      expect(assigned).toEqual({ uid: 'vol', role: 'GATE', gate: 2 });

      const removed = setStaffGateInTx(sql, 'u-admin', 'u-admin', 'vol', null, now);
      expect(removed).toEqual({ uid: 'vol', role: 'ATTENDEE', gate: null });

      expect(() => setStaffGateInTx(sql, 'u-admin', 'u-admin', 'u-admin', 1, now)).toThrow(
        /administrator/i,
      );
    });
  });
});
