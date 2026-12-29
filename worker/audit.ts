import type { SqlExec } from './db.ts';
import { maskEmail } from '../src/shared/validation.ts';

const STRIP_KEYS = new Set([
  'qr',
  'token',
  'idtoken',
  'cookie',
  'authorization',
  'password',
  'secret',
  'raw',
  'card',
  'upi',
  'signature',
  'passkey',
]);

function sanitizeDetailValue(key: string, value: unknown): unknown {
  const lk = key.toLowerCase();
  if (STRIP_KEYS.has(lk)) return '[redacted]';
  if (lk === 'email' && typeof value === 'string') return maskEmail(value);
  if (typeof value === 'string') return value.slice(0, 160);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 10).map((v) => sanitizeDetailValue(key, v));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 16)) {
      out[k] = sanitizeDetailValue(k, v);
    }
    return out;
  }
  return String(value).slice(0, 64);
}

export function writeAudit(
  sql: SqlExec,
  atMs: number,
  actor: string,
  action: string,
  target: string,
  detail: Record<string, unknown>,
): void {
  const sanitized = sanitizeDetailValue('detail', { v: 1, ...detail });
  sql.exec(
    'INSERT INTO audit(at_ms, actor, action, target, detail) VALUES(?, ?, ?, ?, ?)',
    atMs,
    actor.slice(0, 128),
    action.slice(0, 64),
    target.slice(0, 128),
    JSON.stringify(sanitized),
  );
}

export function openOrReopenCase(
  sql: SqlExec,
  key: string,
  kind: string,
  target: string,
  nowMs: number,
  note: string,
): { key: string; created: boolean } {
  const existing = sql
    .exec<{ k: string; closed_ms: number | null; note: string | null }>(
      'SELECT k, closed_ms, note FROM cases WHERE k = ?',
      key,
    )
    .toArray()[0];

  const safeNote = note.slice(0, 280);
  if (!existing) {
    sql.exec(
      'INSERT INTO cases(k, kind, target, opened_ms, closed_ms, note) VALUES(?, ?, ?, ?, NULL, ?)',
      key,
      kind,
      target,
      nowMs,
      safeNote,
    );
    return { key, created: true };
  }
  if (existing.closed_ms !== null) {
    sql.exec(
      'UPDATE cases SET opened_ms = ?, closed_ms = NULL, note = ? WHERE k = ?',
      nowMs,
      safeNote,
      key,
    );
    return { key, created: false };
  }
  if (safeNote && safeNote !== existing.note) {
    sql.exec('UPDATE cases SET note = ? WHERE k = ?', safeNote, key);
  }
  return { key, created: false };
}

export function hasOpenCase(sql: SqlExec, key: string): boolean {
  const row = sql
    .exec<{ closed_ms: number | null }>('SELECT closed_ms FROM cases WHERE k = ?', key)
    .toArray()[0];
  return row !== undefined && row.closed_ms === null;
}

export function hasOpenCaseForTarget(sql: SqlExec, target: string): boolean {
  const row = sql
    .exec<{ c: number }>(
      'SELECT COUNT(*) AS c FROM cases WHERE target = ? AND closed_ms IS NULL',
      target,
    )
    .toArray()[0];
  return (row?.c ?? 0) > 0;
}
