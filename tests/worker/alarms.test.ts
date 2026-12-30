import { env } from 'cloudflare:workers';
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { holdSeatInTx } from '../../worker/inventory.ts';
import type { ViveraLocalEvent } from '../local/entry.ts';

function getStub() {
  return env.EVENT.get(
    env.EVENT.idFromName('alarms-test'),
  ) as unknown as DurableObjectStub<ViveraLocalEvent>;
}

describe('worker DO alarms and expiry repair', () => {
  it('drains expired commands in bounded passes and sleeps until the next real deadline', async () => {
    const stub = getStub();
    const next = Date.now() + 6 * 3_600_000;
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<205) INSERT INTO commands(uid,idem,fingerprint,result,expires_ms) SELECT 'u-admin',n,'f','{}',1 FROM numbers",
      );
      sql.exec(
        "INSERT INTO jobs(k,kind,target,run_ms,attempts) VALUES('RECHECK:test','RECHECK','test',?,0)",
        next,
      );
      await state.storage.setAlarm(Date.now() + 1000);
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (_, state) => {
      expect(state.storage.sql.exec('SELECT COUNT(*) as n FROM commands').one().n).toBe(5);
      expect(await state.storage.getAlarm()).toBeLessThan(next);
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (_, state) => {
      expect(state.storage.sql.exec('SELECT COUNT(*) as n FROM commands').one().n).toBe(0);
      expect(await state.storage.getAlarm()).toBe(next);
    });
  });
  beforeEach(async () => {
    await getStub().localReset();
  });

  it('expires lapsed holds via alarm handler without resetting deadlines on repeats', async () => {
    const stub = getStub();
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('a1','a1@vitstudent.ac.in','A1','ATTENDEE',NULL,?)",
        now,
      );
      const claim = holdSeatInTx(state.storage.sql, {
        claimId: crypto.randomUUID(),
        uid: 'a1',
        email: 'a1@vitstudent.ac.in',
        seat: 20,
        nowMs: now - 305_000,
      });
      await state.storage.setAlarm(now + 10);
      expect(claim.state).toBe('HELD');
    });

    await runDurableObjectAlarm(stub);

    await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ state: string }>('SELECT state FROM claims WHERE uid = ?', 'a1')
        .one();
      expect(row.state).toBe('EXPIRED');
    });
  });
});
