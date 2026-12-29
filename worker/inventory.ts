import {
  COOLDOWN_WINDOW_MS,
  HOLD_MS,
  MAX_HOLDS_PER_WINDOW,
  VERIFY_WINDOW_MS,
} from '../src/shared/clock.ts';
import { CENTRE_FIRST_ORDER, seatToLabel, TOTAL_SEATS } from '../src/shared/seat.ts';
import { isEmailEligible } from '../src/shared/validation.ts';
import { openOrReopenCase, writeAudit } from './audit.ts';
import {
  bumpRev,
  getActiveClaimForUid,
  getConfig,
  getSeatMap,
  getUserByUid,
  type ClaimRow,
  type SqlExec,
} from './db.ts';
import { HttpError } from './headers.ts';

export interface DueWorkResult {
  changed: boolean;
  released: number;
  promoted: number;
  closedWaiters: number;
  remainingDue: boolean;
  promotedUids: string[];
  expiredUids: string[];
  checkingClaims: Array<{ claimId: string; untilMs: number }>;
  timedOutCheckingClaims: string[];
}

export function enqueueJobInTx(
  sql: SqlExec,
  kind: string,
  target: string,
  runMs: number,
  forceReschedule = false,
): void {
  const k = `${kind}:${target}`;
  const existing = sql
    .exec<{ run_ms: number }>('SELECT run_ms FROM jobs WHERE k = ?', k)
    .toArray()[0];
  if (!existing) {
    sql.exec(
      'INSERT INTO jobs(k, kind, target, run_ms, attempts, lease, lease_until_ms) VALUES(?, ?, ?, ?, 0, NULL, NULL)',
      k,
      kind,
      target,
      runMs,
    );
    return;
  }
  if (forceReschedule) {
    sql.exec(
      'UPDATE jobs SET run_ms = ?, lease = NULL, lease_until_ms = NULL WHERE k = ?',
      runMs,
      k,
    );
    return;
  }
  // Never push an earlier job back; pull forward only if new runMs is earlier.
  if (runMs < existing.run_ms) {
    sql.exec('UPDATE jobs SET run_ms = ? WHERE k = ?', runMs, k);
  }
}

export function processDueClaimsInTx(sql: SqlExec, nowMs: number, batchLimit = 20): DueWorkResult {
  const cfg = getConfig(sql);
  const result: DueWorkResult = {
    changed: false,
    released: 0,
    promoted: 0,
    closedWaiters: 0,
    remainingDue: false,
    promotedUids: [],
    expiredUids: [],
    checkingClaims: [],
    timedOutCheckingClaims: [],
  };

  let processed = 0;

  // 1. Due HELD claims (uses idx `due(state, until_ms)`)
  const dueHeld = sql
    .exec<ClaimRow>(
      `SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms
       FROM claims
       WHERE state = 'HELD' AND until_ms <= ?
       ORDER BY until_ms ASC, seq ASC
       LIMIT ?`,
      nowMs,
      batchLimit + 1,
    )
    .toArray();

  if (dueHeld.length > batchLimit) {
    result.remainingDue = true;
  }

  for (const claim of dueHeld.slice(0, batchLimit)) {
    processed++;
    const order = sql
      .exec<{ state: string; oid: string | null }>(
        'SELECT state, oid FROM orders WHERE claim = ?',
        claim.id,
      )
      .toArray()[0];

    if (order) {
      // Exposed or possibly created order -> CHECKING (keeps seat reserved up to until_ms + 90s)
      if (claim.until_ms !== null && nowMs >= claim.until_ms + VERIFY_WINDOW_MS) {
        sql.exec(
          "UPDATE claims SET state = 'EXPIRED', reason = 'VERIFY_TIMEOUT', changed_ms = ? WHERE id = ? AND state = 'HELD'",
          nowMs,
          claim.id,
        );
        result.released++;
        result.changed = true;
        result.expiredUids.push(claim.uid);
        result.timedOutCheckingClaims.push(claim.id);
        openOrReopenCase(
          sql,
          `PAY_UNRESOLVED:${claim.id}`,
          'UNRESOLVED_PAYMENT',
          claim.id,
          nowMs,
          'Hold and 90s verification window elapsed with an existing order.',
        );
        enqueueJobInTx(sql, 'RECHECK', claim.id, nowMs);
        writeAudit(sql, nowMs, 'system', 'CLAIM_EXPIRED_UNRESOLVED', claim.id, {
          seat: claim.seat,
          orderState: order.state,
        });
      } else {
        sql.exec(
          "UPDATE claims SET state = 'CHECKING', reason = 'AWAITING_PAYMENT_CHECK', changed_ms = ? WHERE id = ? AND state = 'HELD'",
          nowMs,
          claim.id,
        );
        result.changed = true;
        result.checkingClaims.push({ claimId: claim.id, untilMs: claim.until_ms ?? nowMs });
        enqueueJobInTx(sql, 'RECHECK', claim.id, nowMs);
        writeAudit(sql, nowMs, 'system', 'CLAIM_CHECKING', claim.id, {
          seat: claim.seat,
          orderState: order.state,
        });
      }
    } else {
      sql.exec(
        "UPDATE claims SET state = 'EXPIRED', reason = 'HOLD_TIMEOUT', changed_ms = ? WHERE id = ? AND state = 'HELD'",
        nowMs,
        claim.id,
      );
      result.released++;
      result.changed = true;
      result.expiredUids.push(claim.uid);
      writeAudit(sql, nowMs, 'system', 'CLAIM_EXPIRED', claim.id, { seat: claim.seat });
    }
  }

  // 2. Due CHECKING claims (uses idx `due(state, until_ms)`)
  const remainingBudget = Math.max(0, batchLimit - processed);
  const checkingCutoff = nowMs - VERIFY_WINDOW_MS;
  const dueChecking = sql
    .exec<ClaimRow>(
      `SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms
       FROM claims
       WHERE state = 'CHECKING' AND until_ms <= ?
       ORDER BY until_ms ASC, seq ASC
       LIMIT ?`,
      checkingCutoff,
      Math.max(1, remainingBudget + 1),
    )
    .toArray();

  if (dueChecking.length > remainingBudget) {
    result.remainingDue = true;
  }

  for (const claim of dueChecking.slice(0, remainingBudget)) {
    sql.exec(
      "UPDATE claims SET state = 'EXPIRED', reason = 'VERIFY_TIMEOUT', changed_ms = ? WHERE id = ? AND state = 'CHECKING'",
      nowMs,
      claim.id,
    );
    result.released++;
    result.changed = true;
    result.expiredUids.push(claim.uid);
    result.timedOutCheckingClaims.push(claim.id);

    const hasUncertainPay = sql
      .exec<{ c: number }>(
        "SELECT COUNT(*) AS c FROM payments WHERE claim = ? AND status IN ('created','authorized','captured')",
        claim.id,
      )
      .one().c;
    const order = sql
      .exec<{ state: string; oid: string | null }>(
        'SELECT state, oid FROM orders WHERE claim = ?',
        claim.id,
      )
      .toArray()[0];

    if (hasUncertainPay > 0 || (order && order.state !== 'READY')) {
      openOrReopenCase(
        sql,
        `PAY_UNRESOLVED:${claim.id}`,
        'UNRESOLVED_PAYMENT',
        claim.id,
        nowMs,
        'Verification cutoff reached before payment evidence resolved.',
      );
    }
    if (order) {
      // Schedule long-tail reconciliation starting at +15m
      enqueueJobInTx(sql, 'RECHECK', claim.id, nowMs + 15 * 60_000);
    }
    writeAudit(sql, nowMs, 'system', 'CLAIM_VERIFY_TIMEOUT', claim.id, {
      seat: claim.seat,
      orderState: order?.state ?? null,
    });
  }

  // 3. Recompute inventory after releases
  const counts = getSeatMap(sql);

  // If all 100 seats confirmed, close residual waiters in bounded batch
  if (counts.confirmed >= TOTAL_SEATS) {
    const waiters = sql
      .exec<ClaimRow>(
        `SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms
         FROM claims WHERE state = 'WAITING' ORDER BY seq ASC LIMIT ?`,
        batchLimit + 1,
      )
      .toArray();
    if (waiters.length > batchLimit) result.remainingDue = true;
    for (const w of waiters.slice(0, batchLimit)) {
      sql.exec(
        "UPDATE claims SET state = 'LEFT', reason = 'SOLD_OUT', changed_ms = ? WHERE id = ? AND state = 'WAITING'",
        nowMs,
        w.id,
      );
      result.closedWaiters++;
      result.changed = true;
      result.expiredUids.push(w.uid);
      writeAudit(sql, nowMs, 'system', 'QUEUE_SOLD_OUT', w.id, { uid: w.uid });
    }
  } else if (cfg.sales === 'OPEN' && counts.free > 0) {
    // 4. Promote waiting users into free seats in seq order using centre-first seat ordering
    const freeSeats = CENTRE_FIRST_ORDER.filter((n) => counts.map[n - 1] === '.');
    let seatCursor = 0;
    let promotedOps = 0;
    while (seatCursor < freeSeats.length && promotedOps < batchLimit) {
      const waiter = sql
        .exec<ClaimRow>(
          `SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms
           FROM claims WHERE state = 'WAITING' ORDER BY seq ASC LIMIT 1`,
        )
        .toArray()[0];
      if (!waiter) break;
      promotedOps++;

      const user = getUserByUid(sql, waiter.uid);
      if (!user || !isEmailEligible(user.email, cfg.domain)) {
        sql.exec(
          "UPDATE claims SET state = 'LEFT', reason = 'DOMAIN_BLOCKED', changed_ms = ? WHERE id = ? AND state = 'WAITING'",
          nowMs,
          waiter.id,
        );
        result.closedWaiters++;
        result.changed = true;
        result.expiredUids.push(waiter.uid);
        writeAudit(sql, nowMs, 'system', 'QUEUE_REMOVED_INELIGIBLE', waiter.id, {
          uid: waiter.uid,
          domain: cfg.domain,
        });
        continue;
      }

      if (cooldownRetryAfterMs(sql, waiter.uid, nowMs) !== null) {
        sql.exec(
          "UPDATE claims SET state = 'LEFT', reason = 'COOLDOWN', changed_ms = ? WHERE id = ? AND state = 'WAITING'",
          nowMs,
          waiter.id,
        );
        result.closedWaiters++;
        result.changed = true;
        result.expiredUids.push(waiter.uid);
        writeAudit(sql, nowMs, 'system', 'QUEUE_REMOVED_COOLDOWN', waiter.id, {
          uid: waiter.uid,
        });
        continue;
      }

      const seat = freeSeats[seatCursor++];
      const untilMs = nowMs + HOLD_MS;
      const update = sql.exec(
        `UPDATE claims
         SET seat = ?, state = 'HELD', held_ms = ?, until_ms = ?, reason = 'PROMOTED_FROM_QUEUE', changed_ms = ?
         WHERE id = ? AND state = 'WAITING'`,
        seat,
        nowMs,
        untilMs,
        nowMs,
        waiter.id,
      );
      if (update.rowsWritten > 0) {
        result.promoted++;
        result.changed = true;
        result.promotedUids.push(waiter.uid);
        writeAudit(sql, nowMs, 'system', 'QUEUE_PROMOTED', waiter.id, {
          uid: waiter.uid,
          seat,
          label: seatToLabel(seat),
          untilMs,
        });
      }
    }

    // Check if more waiters and more free seats remain beyond this batch
    if (seatCursor < freeSeats.length && promotedOps >= batchLimit) {
      const moreWaiters = sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM claims WHERE state = 'WAITING'")
        .one().c;
      if (moreWaiters > 0) result.remainingDue = true;
    }
  }

  if (result.changed) {
    bumpRev(sql);
  }
  return result;
}

export function cooldownRetryAfterMs(sql: SqlExec, uid: string, nowMs: number): number | null {
  const rows = sql
    .exec<{ held_ms: number }>(
      `SELECT held_ms FROM claims
       WHERE uid = ? AND held_ms IS NOT NULL AND held_ms >= ?
       ORDER BY held_ms ASC`,
      uid,
      nowMs - COOLDOWN_WINDOW_MS,
    )
    .toArray();
  if (rows.length < MAX_HOLDS_PER_WINDOW) return null;
  const oldest = rows[0].held_ms;
  return Math.max(1000, oldest + COOLDOWN_WINDOW_MS - nowMs);
}

export function holdSeatInTx(
  sql: SqlExec,
  params: { claimId: string; uid: string; email: string; seat: number; nowMs: number },
): ClaimRow {
  const cfg = getConfig(sql);
  if (cfg.sales === 'PAUSED') {
    throw new HttpError('SALES_PAUSED', 'New seat holds are paused right now.', 409);
  }
  if (cfg.sales !== 'OPEN') {
    throw new HttpError('SALES_CLOSED', 'Sales are not open yet or have closed.', 409);
  }
  if (!isEmailEligible(params.email, cfg.domain)) {
    throw new HttpError(
      'DOMAIN_BLOCKED',
      `This event currently requires a verified @${cfg.domain} email address.`,
      403,
    );
  }

  const existing = getActiveClaimForUid(sql, params.uid);
  if (existing) {
    throw new HttpError(
      'ACTIVE_CLAIM',
      'You already have an active hold, queue place, or ticket.',
      409,
    );
  }

  const retryMs = cooldownRetryAfterMs(sql, params.uid, params.nowMs);
  if (retryMs !== null) {
    throw new HttpError(
      'COOLDOWN',
      'Limit of two holds per 15 minutes reached. Please wait before trying again.',
      429,
      { retryAfterMs: retryMs },
    );
  }

  const waitingAhead = sql
    .exec<{ c: number }>("SELECT COUNT(*) AS c FROM claims WHERE state = 'WAITING'")
    .one().c;
  if (waitingAhead > 0) {
    throw new HttpError(
      'QUEUE_FIRST',
      'Released seats go to the waitlist first. Join the waitlist for the next available seat.',
      409,
    );
  }

  const counts = getSeatMap(sql);
  if (counts.confirmed >= TOTAL_SEATS) {
    throw new HttpError('SOLD_OUT', 'All 100 seats are confirmed.', 409);
  }

  if (counts.map[params.seat - 1] !== '.') {
    throw new HttpError(
      'SEAT_TAKEN',
      `Seat ${seatToLabel(params.seat)} is already held or booked.`,
      409,
    );
  }

  const untilMs = params.nowMs + HOLD_MS;
  try {
    sql.exec(
      `INSERT INTO claims(id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms)
       VALUES(?, ?, ?, 'HELD', ?, ?, ?, ?, NULL, ?)`,
      params.claimId,
      params.uid,
      params.seat,
      params.nowMs,
      params.nowMs,
      untilMs,
      cfg.policy_rev,
      params.nowMs,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('one_person')) {
      throw new HttpError(
        'ACTIVE_CLAIM',
        'You already have an active hold, queue place, or ticket.',
        409,
      );
    }
    if (msg.includes('one_seat')) {
      throw new HttpError(
        'SEAT_TAKEN',
        `Seat ${seatToLabel(params.seat)} is already held or booked.`,
        409,
      );
    }
    throw err;
  }

  writeAudit(sql, params.nowMs, params.uid, 'HOLD_CREATED', params.claimId, {
    seat: params.seat,
    label: seatToLabel(params.seat),
    untilMs,
  });
  bumpRev(sql);

  return sql
    .exec<ClaimRow>(
      `SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms
       FROM claims WHERE id = ?`,
      params.claimId,
    )
    .one();
}
