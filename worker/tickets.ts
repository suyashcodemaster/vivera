import { EVENT_SLUG } from '../src/event.ts';
import type { Gate, TicketDto } from '../src/shared/contract.ts';
import { seatToGate, seatToLabel } from '../src/shared/seat.ts';
import { BASE32_CROCKFORD, idSuffix } from '../src/shared/validation.ts';
import { writeAudit } from './audit.ts';
import { bumpRev, type ClaimRow, type PaymentRow, type SqlExec, type TicketRow } from './db.ts';
import { base64UrlToBytes, bytesToBase64Url, sha256Base64Url } from './limits.ts';

async function importPassHmacKey(passKeyBase64Url: string): Promise<CryptoKey> {
  const raw = base64UrlToBytes(passKeyBase64Url);
  if (!raw || raw.byteLength < 32) {
    throw new Error('INVALID_PASS_KEY');
  }
  return crypto.subtle.importKey(
    'raw',
    raw as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

function passPayload(gate: Gate, ticketId: string): Uint8Array {
  return new TextEncoder().encode(`${EVENT_SLUG}|VV1|${gate}|${ticketId.toLowerCase()}`);
}

export async function computePassTag(
  passKey: string,
  gate: Gate,
  ticketId: string,
): Promise<string> {
  const key = await importPassHmacKey(passKey);
  const sig = await crypto.subtle.sign('HMAC', key, passPayload(gate, ticketId) as BufferSource);
  return bytesToBase64Url(new Uint8Array(sig));
}

export async function verifyPassTag(
  passKey: string,
  gate: Gate,
  ticketId: string,
  tag: string,
): Promise<boolean> {
  const sigBytes = base64UrlToBytes(tag);
  if (!sigBytes || sigBytes.byteLength !== 32) return false;
  const key = await importPassHmacKey(passKey);
  return crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as BufferSource,
    passPayload(gate, ticketId) as BufferSource,
  );
}

export function buildQrString(gate: Gate, ticketId: string, tag: string): string {
  return `VV1.${gate}.${ticketId.toLowerCase()}.${tag}`;
}

export async function computeQrDigest(qr: string): Promise<string> {
  return sha256Base64Url(new TextEncoder().encode(qr));
}

export function allocateUniqueRef(sql: SqlExec): string {
  for (let attempt = 0; attempt < 24; attempt++) {
    const buf = new Uint8Array(10);
    crypto.getRandomValues(buf);
    let ref = '';
    for (let i = 0; i < 10; i++) {
      ref += BASE32_CROCKFORD[buf[i] & 31];
    }
    const exists = sql
      .exec<{ id: string }>('SELECT id FROM tickets WHERE ref = ?', ref)
      .toArray()[0];
    if (!exists) return ref;
  }
  throw new Error('REF_COLLISION_EXHAUSTED');
}

export function issueTicketInTx(
  sql: SqlExec,
  params: {
    claimId: string;
    pid: string;
    ticketId: string;
    nowMs: number;
  },
): { ticket: TicketRow; claim: ClaimRow } {
  const existingTicket = sql
    .exec<TicketRow>(
      'SELECT id, claim, pid, ref, issued_ms, revoked_ms FROM tickets WHERE claim = ?',
      params.claimId,
    )
    .toArray()[0];
  if (existingTicket) {
    const claim = sql
      .exec<ClaimRow>(
        'SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms FROM claims WHERE id = ?',
        params.claimId,
      )
      .one();
    return { ticket: existingTicket, claim };
  }

  const upd = sql.exec(
    `UPDATE claims
     SET state = 'CONFIRMED', reason = 'PAYMENT_VERIFIED', changed_ms = ?
     WHERE id = ? AND state IN ('HELD','CHECKING')`,
    params.nowMs,
    params.claimId,
  );
  if (upd.rowsWritten < 1) {
    // Double-check state directly since rowsWritten in DO SQLite includes index writes or can be 0 if not changed
    const current = sql
      .exec<ClaimRow>(
        'SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms FROM claims WHERE id = ?',
        params.claimId,
      )
      .toArray()[0];
    if (!current || current.state !== 'CONFIRMED') {
      throw new Error('CLAIM_TRANSITION_FAILED');
    }
  }
  // Ensure exactly one claim is confirmed for this ID
  const confirmed = sql
    .exec<ClaimRow>(
      `SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms
       FROM claims WHERE id = ? AND state = 'CONFIRMED'`,
      params.claimId,
    )
    .one();

  const ref = allocateUniqueRef(sql);
  sql.exec(
    'INSERT INTO tickets(id, claim, pid, ref, issued_ms, revoked_ms) VALUES(?, ?, ?, ?, ?, NULL)',
    params.ticketId.toLowerCase(),
    params.claimId,
    params.pid,
    ref,
    params.nowMs,
  );

  // Complete any pending VERIFY/RECHECK jobs for this claim
  sql.exec("DELETE FROM jobs WHERE target = ? AND kind IN ('VERIFY','RECHECK')", params.claimId);

  writeAudit(sql, params.nowMs, 'system', 'TICKET_ISSUED', params.ticketId.toLowerCase(), {
    claimId: params.claimId,
    seat: confirmed.seat,
    ref,
    pidSuffix: idSuffix(params.pid),
  });
  bumpRev(sql);

  const ticket = sql
    .exec<TicketRow>(
      'SELECT id, claim, pid, ref, issued_ms, revoked_ms FROM tickets WHERE id = ?',
      params.ticketId.toLowerCase(),
    )
    .one();
  return { ticket, claim: confirmed };
}

export async function getOwnerTicketDto(
  sql: SqlExec,
  uid: string,
  passKey: string | undefined,
): Promise<TicketDto | null> {
  const row = sql
    .exec<{
      id: string;
      claim: string;
      pid: string;
      ref: string;
      issued_ms: number;
      revoked_ms: number | null;
      seat: number;
      claim_state: string;
    }>(
      `SELECT t.id, t.claim, t.pid, t.ref, t.issued_ms, t.revoked_ms, c.seat, c.state AS claim_state
       FROM tickets t
       JOIN claims c ON c.id = t.claim
       WHERE c.uid = ?
       ORDER BY t.issued_ms DESC
       LIMIT 1`,
      uid,
    )
    .toArray()[0];

  if (!row) return null;
  const gate = seatToGate(row.seat);
  const adm = sql
    .exec<{ accepted_ms: number }>('SELECT accepted_ms FROM admissions WHERE ticket = ?', row.id)
    .toArray()[0];
  const pay = sql
    .exec<PaymentRow>(
      'SELECT pid, claim, status, amount, currency, created_s, proof_ms, proof_kind, seen_ms, captured_ms, refunded FROM payments WHERE pid = ?',
      row.pid,
    )
    .toArray()[0];
  const order = sql
    .exec<{ oid: string | null }>('SELECT oid FROM orders WHERE claim = ?', row.claim)
    .toArray()[0];

  const partialRefund = pay !== undefined && pay.refunded > 0 && pay.refunded < pay.amount;
  const revoked = row.revoked_ms !== null || row.claim_state === 'VOID';
  const usable = !revoked && !partialRefund && passKey !== undefined && passKey.length > 0;

  let qr: string | null = null;
  if (usable && passKey) {
    const tag = await computePassTag(passKey, gate, row.id);
    qr = buildQrString(gate, row.id, tag);
  }

  return {
    ref: row.ref,
    seat: seatToLabel(row.seat),
    seatNumber: row.seat,
    gate,
    issuedMs: row.issued_ms,
    qr,
    usedMs: adm?.accepted_ms ?? null,
    revoked,
    review: partialRefund,
    orderStatus: pay?.status ?? 'captured',
    amount: pay?.amount ?? 19900,
    oidSuffix: idSuffix(order?.oid ?? null),
    pidSuffix: idSuffix(row.pid),
  };
}
