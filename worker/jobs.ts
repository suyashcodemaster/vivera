import {
  JOB_LATE_RETRY_MS,
  JOB_RETRY_DELAYS_MS,
  LEASE_MS,
  VERIFY_WINDOW_MS,
} from '../src/shared/clock.ts';
import { openOrReopenCase } from './audit.ts';
import type { JobRow, SqlExec } from './db.ts';

export function claimDueJobsInTx(
  sql: SqlExec,
  nowMs: number,
  leaseId: string,
  limit = 5,
): JobRow[] {
  const candidates = sql
    .exec<JobRow>(
      `SELECT k, kind, target, run_ms, attempts, lease, lease_until_ms
       FROM jobs
       WHERE run_ms <= ? AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
       ORDER BY run_ms ASC
       LIMIT ?`,
      nowMs,
      nowMs,
      limit,
    )
    .toArray();

  const claimed: JobRow[] = [];
  for (const job of candidates) {
    sql.exec(
      'UPDATE jobs SET lease = ?, lease_until_ms = ?, attempts = attempts + 1 WHERE k = ?',
      leaseId,
      nowMs + LEASE_MS,
      job.k,
    );
    claimed.push({
      ...job,
      lease: leaseId,
      lease_until_ms: nowMs + LEASE_MS,
      attempts: job.attempts + 1,
    });
  }
  return claimed;
}

export function completeJobInTx(sql: SqlExec, k: string, leaseId: string): void {
  sql.exec('DELETE FROM jobs WHERE k = ? AND lease = ?', k, leaseId);
}

export function retryJobInTx(
  sql: SqlExec,
  job: JobRow,
  leaseId: string,
  nowMs: number,
  reason: string,
): void {
  const idx = Math.max(0, job.attempts - 1);
  const baseDelay = idx < JOB_RETRY_DELAYS_MS.length ? JOB_RETRY_DELAYS_MS[idx] : JOB_LATE_RETRY_MS;
  const jitter = Math.floor(Math.random() * Math.min(2000, Math.floor(baseDelay * 0.25)));
  const nextRun = nowMs + baseDelay + jitter;
  sql.exec(
    'UPDATE jobs SET run_ms = ?, lease = NULL, lease_until_ms = NULL WHERE k = ? AND lease = ?',
    nextRun,
    job.k,
    leaseId,
  );
  if (idx >= JOB_RETRY_DELAYS_MS.length) {
    openOrReopenCase(
      sql,
      `JOB_STALLED:${job.k}`,
      'JOB_STALLED',
      job.target,
      nowMs,
      `Job ${job.kind} retrying slowly: ${reason.slice(0, 120)}`,
    );
  }
}

export function computeNextAlarmMs(sql: SqlExec, nowMs: number): number | null {
  const times: number[] = [];

  const nextJob = sql
    .exec<{ run_ms: number | null }>(
      `SELECT MIN(CASE WHEN lease_until_ms IS NOT NULL AND lease_until_ms > run_ms THEN lease_until_ms ELSE run_ms END) AS run_ms
       FROM jobs`,
    )
    .toArray()[0];
  if (nextJob && typeof nextJob.run_ms === 'number') {
    times.push(nextJob.run_ms);
  }

  const nextHeld = sql
    .exec<{ u: number | null }>(
      "SELECT MIN(until_ms) AS u FROM claims WHERE state = 'HELD' AND until_ms IS NOT NULL",
    )
    .toArray()[0];
  if (nextHeld && typeof nextHeld.u === 'number') {
    times.push(nextHeld.u);
  }

  const nextChecking = sql
    .exec<{ u: number | null }>(
      "SELECT MIN(until_ms) AS u FROM claims WHERE state = 'CHECKING' AND until_ms IS NOT NULL",
    )
    .toArray()[0];
  if (nextChecking && typeof nextChecking.u === 'number') {
    times.push(nextChecking.u + VERIFY_WINDOW_MS);
  }

  // Logical expiry is enforced on every command lookup. Batch physical
  // cleanup by hour using the expiry index, and drain overflows in later passes.
  const expiry = sql
    .exec<{ t: number | null }>('SELECT MIN(expires_ms) AS t FROM commands')
    .one().t;
  if (expiry !== null)
    times.push(expiry <= nowMs ? nowMs : Math.ceil(expiry / 3_600_000) * 3_600_000);

  if (times.length === 0) return null;
  const earliest = Math.min(...times);
  return Math.max(nowMs + 50, earliest);
}
