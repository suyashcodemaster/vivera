import { COMMAND_TTL_MS } from '../src/shared/clock.ts';
import type { SqlExec } from './db.ts';
import { HttpError } from './headers.ts';

export interface CommandPointer {
  kind: string;
  id: string;
  http: number;
  code?: string;
}

export function lookupCommand(
  sql: SqlExec,
  uid: string,
  idem: string,
  fingerprint: string,
  nowMs: number,
): CommandPointer | null {
  const row = sql
    .exec<{ fingerprint: string; result: string; expires_ms: number }>(
      'SELECT fingerprint, result, expires_ms FROM commands WHERE uid = ? AND idem = ?',
      uid,
      idem,
    )
    .toArray()[0];
  if (!row) return null;
  if (row.expires_ms <= nowMs) {
    // Expired cache entry; allow cleanup and fresh evaluation (permanent business keys still protect state).
    sql.exec('DELETE FROM commands WHERE uid = ? AND idem = ?', uid, idem);
    return null;
  }
  if (row.fingerprint !== fingerprint) {
    throw new HttpError(
      'KEY_REUSED',
      'Idempotency-Key was already used with a different request payload.',
      409,
    );
  }
  return JSON.parse(row.result) as CommandPointer;
}

export function saveCommand(
  sql: SqlExec,
  uid: string,
  idem: string,
  fingerprint: string,
  pointer: CommandPointer,
  nowMs: number,
): void {
  sql.exec(
    'INSERT INTO commands(uid, idem, fingerprint, result, expires_ms) VALUES(?, ?, ?, ?, ?)',
    uid,
    idem,
    fingerprint,
    JSON.stringify(pointer),
    nowMs + COMMAND_TTL_MS,
  );
}

export function pruneExpiredCommands(sql: SqlExec, nowMs: number, limit = 200): number {
  const res = sql.exec(
    `DELETE FROM commands WHERE rowid IN (
       SELECT rowid FROM commands WHERE expires_ms <= ? LIMIT ?
     )`,
    nowMs,
    limit,
  );
  return res.rowsWritten;
}
