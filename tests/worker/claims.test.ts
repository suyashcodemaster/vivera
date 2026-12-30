import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { holdSeatInTx, processDueClaimsInTx } from '../../worker/inventory.ts';
import { joinQueueInTx, leaveQueueInTx } from '../../worker/queue.ts';
import { checkSqlInvariants } from '../local/fixtures.ts';
import type { ViveraLocalEvent } from '../local/entry.ts';

function getStub() {
  const id = env.EVENT.idFromName('claims-test');
  return env.EVENT.get(id) as unknown as DurableObjectStub<ViveraLocalEvent>;
}

describe('worker DO claims, queue fairness, and cooldown', () => {
  beforeEach(async () => {
    await getStub().localReset();
  });

  it('allows only one winner on F04 and prevents duplicate active claims per UID', async () => {
    const stub = getStub();
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = 1_700_000_000_000;
      sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('c1','c1@vitstudent.ac.in','C1','ATTENDEE',NULL,?)",
        now,
      );
      sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('c2','c2@vitstudent.ac.in','C2','ATTENDEE',NULL,?)",
        now,
      );

      const won = holdSeatInTx(sql, {
        claimId: crypto.randomUUID(),
        uid: 'c1',
        email: 'c1@vitstudent.ac.in',
        seat: 54,
        nowMs: now,
      });
      expect(won.seat).toBe(54);
      expect(won.until_ms).toBe(now + 300_000);

      expect(() =>
        holdSeatInTx(sql, {
          claimId: crypto.randomUUID(),
          uid: 'c2',
          email: 'c2@vitstudent.ac.in',
          seat: 54,
          nowMs: now,
        }),
      ).toThrow(/already held/i);

      expect(() =>
        holdSeatInTx(sql, {
          claimId: crypto.randomUUID(),
          uid: 'c1',
          email: 'c1@vitstudent.ac.in',
          seat: 55,
          nowMs: now,
        }),
      ).toThrow(/already have an active/i);

      expect(checkSqlInvariants(sql).ok).toBe(true);
    });
  });

  it('promotes oldest waiters in seq order ahead of direct requests when holds expire', async () => {
    const stub = getStub();
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = 1_700_000_000_000;

      // Fill all 100 seats with synthetic users
      for (let n = 1; n <= 100; n++) {
        const uid = `fill-${n}`;
        sql.exec(
          "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES(?,?,?,'ATTENDEE',NULL,?)",
          uid,
          `${uid}@vitstudent.ac.in`,
          uid,
          now,
        );
        holdSeatInTx(sql, {
          claimId: crypto.randomUUID(),
          uid,
          email: `${uid}@vitstudent.ac.in`,
          seat: n,
          nowMs: now,
        });
      }
      // Three waiters + one direct challenger
      for (const w of ['w1', 'w2', 'w3', 'challenger']) {
        sql.exec(
          "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES(?,?,?,'ATTENDEE',NULL,?)",
          w,
          `${w}@vitstudent.ac.in`,
          w,
          now,
        );
      }
      const q1 = joinQueueInTx(sql, {
        claimId: crypto.randomUUID(),
        uid: 'w1',
        email: 'w1@vitstudent.ac.in',
        nowMs: now + 10,
      });
      const q2 = joinQueueInTx(sql, {
        claimId: crypto.randomUUID(),
        uid: 'w2',
        email: 'w2@vitstudent.ac.in',
        nowMs: now + 20,
      });
      const q3 = joinQueueInTx(sql, {
        claimId: crypto.randomUUID(),
        uid: 'w3',
        email: 'w3@vitstudent.ac.in',
        nowMs: now + 30,
      });
      expect([q1.position, q2.position, q3.position]).toEqual([1, 2, 3]);

      // Expire 2 seats (A01 and E05)
      sql.exec(
        "UPDATE claims SET held_ms = ?, until_ms = ? WHERE uid IN ('fill-1','fill-45')",
        now - 301_000,
        now - 1_000,
      );
      const due = processDueClaimsInTx(sql, now + 100, 20);
      expect(due.released).toBe(2);
      expect(due.promoted).toBe(2);
      expect(due.promotedUids).toEqual(['w1', 'w2']);

      // Direct challenger tries to leave/steal w1's promoted claim or claim a seat
      expect(() =>
        leaveQueueInTx(sql, { uid: 'w1', claimId: q1.claim.id, nowMs: now + 200 }),
      ).toThrow(/allocated/i);

      expect(() =>
        holdSeatInTx(sql, {
          claimId: crypto.randomUUID(),
          uid: 'challenger',
          email: 'challenger@vitstudent.ac.in',
          seat: 1,
          nowMs: now + 200,
        }),
      ).toThrow(/waitlist/i);

      // w3 still waiting at position 1
      const pos3 = sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM claims WHERE state = 'WAITING'")
        .one().c;
      expect(pos3).toBe(1);

      expect(checkSqlInvariants(sql).ok).toBe(true);
    });
  });

  it('enforces rolling 15-minute cooldown of 2 holds per UID and uses SQLite due index', async () => {
    const stub = getStub();
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = 1_700_000_000_000;
      sql.exec(
        "INSERT OR IGNORE INTO users(uid,email,name,role,gate,created_ms) VALUES('cool1','cool1@vitstudent.ac.in','Cool','ATTENDEE',NULL,?)",
        now,
      );

      const h1 = holdSeatInTx(sql, {
        claimId: crypto.randomUUID(),
        uid: 'cool1',
        email: 'cool1@vitstudent.ac.in',
        seat: 10,
        nowMs: now,
      });
      sql.exec(
        "UPDATE claims SET state = 'EXPIRED', changed_ms = ? WHERE id = ?",
        now + 1000,
        h1.id,
      );
      const h2 = holdSeatInTx(sql, {
        claimId: crypto.randomUUID(),
        uid: 'cool1',
        email: 'cool1@vitstudent.ac.in',
        seat: 11,
        nowMs: now + 2000,
      });
      sql.exec(
        "UPDATE claims SET state = 'EXPIRED', changed_ms = ? WHERE id = ?",
        now + 3000,
        h2.id,
      );

      expect(() =>
        holdSeatInTx(sql, {
          claimId: crypto.randomUUID(),
          uid: 'cool1',
          email: 'cool1@vitstudent.ac.in',
          seat: 12,
          nowMs: now + 4000,
        }),
      ).toThrow(/two holds/i);

      // EXPLAIN QUERY PLAN check for due index
      const plan = sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT seq, id FROM claims WHERE state = 'HELD' AND until_ms <= ? ORDER BY until_ms ASC, seq ASC",
          now + 1000,
        )
        .toArray()
        .map((r) => r.detail)
        .join(' ');
      expect(plan).toMatch(/due/i);
    });
  });
});
