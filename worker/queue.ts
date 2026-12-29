import { TOTAL_SEATS } from '../src/shared/seat.ts';
import { isEmailEligible } from '../src/shared/validation.ts';
import { writeAudit } from './audit.ts';
import {
  bumpRev,
  getActiveClaimForUid,
  getClaimById,
  getConfig,
  getQueuePosition,
  getSeatMap,
  type ClaimRow,
  type SqlExec,
} from './db.ts';
import { HttpError } from './headers.ts';
import { cooldownRetryAfterMs } from './inventory.ts';

export function joinQueueInTx(
  sql: SqlExec,
  params: { claimId: string; uid: string; email: string; nowMs: number },
): { claim: ClaimRow; position: number } {
  const cfg = getConfig(sql);
  if (cfg.sales === 'PAUSED') {
    throw new HttpError('SALES_PAUSED', 'Queue joins are paused right now.', 409);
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
      'Limit of two holds per 15 minutes reached. Please wait before joining the queue.',
      429,
      { retryAfterMs: retryMs },
    );
  }

  const counts = getSeatMap(sql);
  if (counts.confirmed >= TOTAL_SEATS) {
    throw new HttpError('SOLD_OUT', 'All 100 seats are confirmed. The waitlist is closed.', 409);
  }

  const waitingCount = sql
    .exec<{ c: number }>("SELECT COUNT(*) AS c FROM claims WHERE state = 'WAITING'")
    .one().c;

  if (counts.free > 0 && waitingCount === 0) {
    throw new HttpError(
      'PICK_AVAILABLE',
      'Seats are still available. Pick a numbered seat directly.',
      409,
    );
  }

  try {
    sql.exec(
      `INSERT INTO claims(id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms)
       VALUES(?, ?, NULL, 'WAITING', ?, NULL, NULL, ?, 'CONSENTED_QUEUE', ?)`,
      params.claimId,
      params.uid,
      params.nowMs,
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
    throw err;
  }

  const claim = getClaimById(sql, params.claimId)!;
  const position = getQueuePosition(sql, claim) ?? 1;

  writeAudit(sql, params.nowMs, params.uid, 'QUEUE_JOINED', params.claimId, { position });
  bumpRev(sql);
  return { claim, position };
}

export function leaveQueueInTx(
  sql: SqlExec,
  params: { uid: string; claimId: string; nowMs: number },
): ClaimRow {
  const claim = getClaimById(sql, params.claimId);
  if (!claim || claim.uid !== params.uid) {
    throw new HttpError('NOT_FOUND', 'Queue entry not found.', 404);
  }
  if (claim.state === 'HELD' || claim.state === 'CHECKING' || claim.state === 'CONFIRMED') {
    throw new HttpError(
      'PROMOTED',
      'A seat was just allocated to you before leave completed.',
      409,
    );
  }
  if (claim.state !== 'WAITING') {
    return claim;
  }
  sql.exec(
    "UPDATE claims SET state = 'LEFT', reason = 'USER_LEFT', changed_ms = ? WHERE id = ? AND state = 'WAITING'",
    params.nowMs,
    claim.id,
  );
  writeAudit(sql, params.nowMs, params.uid, 'QUEUE_LEFT', claim.id, {});
  bumpRev(sql);
  return getClaimById(sql, claim.id)!;
}

export function closeQueueBatchInTx(
  sql: SqlExec,
  actorUid: string,
  reason: string,
  nowMs: number,
  batchSize = 50,
): { closed: number; remaining: number; affectedUids: string[] } {
  const cfg = getConfig(sql);
  if (cfg.sales !== 'PAUSED') {
    throw new HttpError('SALES_CLOSED', 'Pause sales before closing the waitlist.', 409);
  }
  const waiters = sql
    .exec<{ id: string; uid: string }>(
      "SELECT id, uid FROM claims WHERE state = 'WAITING' ORDER BY seq ASC LIMIT ?",
      batchSize,
    )
    .toArray();
  const affectedUids: string[] = [];
  for (const w of waiters) {
    sql.exec(
      "UPDATE claims SET state = 'LEFT', reason = ?, changed_ms = ? WHERE id = ? AND state = 'WAITING'",
      reason.slice(0, 120),
      nowMs,
      w.id,
    );
    affectedUids.push(w.uid);
  }
  if (waiters.length > 0) {
    writeAudit(sql, nowMs, actorUid, 'QUEUE_CLOSED_BATCH', 'waitlist', {
      closed: waiters.length,
      reason: reason.slice(0, 120),
    });
    bumpRev(sql);
  }
  const remaining = sql
    .exec<{ c: number }>("SELECT COUNT(*) AS c FROM claims WHERE state = 'WAITING'")
    .one().c;
  return { closed: waiters.length, remaining, affectedUids };
}
