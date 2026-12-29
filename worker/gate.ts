import type { Gate, ScanResponseDto, ScanResult } from '../src/shared/contract.ts';
import { seatToGate, seatToLabel } from '../src/shared/seat.ts';
import { parseCanonicalQr, REF_RE } from '../src/shared/validation.ts';
import { openOrReopenCase, writeAudit } from './audit.ts';
import { bumpRev, getConfig, type ActorContext, type SqlExec, type SqlStorageValue } from './db.ts';
import { HttpError } from './headers.ts';
import { sha256Hex } from './limits.ts';
import { verifyPassTag } from './tickets.ts';

function recordScan(
  sql: SqlExec,
  params: {
    eid: string;
    ticket: string | null;
    uid: string;
    gate: Gate;
    source: 'QR' | 'DESK';
    decision: ScanResult;
    nowMs: number;
    evidence: Record<string, unknown>;
  },
): void {
  sql.exec(
    `INSERT INTO scans(eid, ticket, uid, gate, source, decision, observed_ms, received_ms, loan, seq, offset_ms, uptime_ms, evidence)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)`,
    params.eid,
    params.ticket,
    params.uid,
    params.gate,
    params.source,
    params.decision,
    params.nowMs,
    params.nowMs,
    JSON.stringify({ v: 1, ...params.evidence }),
  );
}

function checkRepeatScanPattern(sql: SqlExec, ticketId: string, nowMs: number): void {
  const row = sql
    .exec<{ c: number }>(
      `SELECT COUNT(DISTINCT eid) AS c FROM scans
       WHERE ticket = ? AND decision = 'ALREADY' AND received_ms >= ?`,
      ticketId,
      nowMs - 60_000,
    )
    .one();
  if (row.c >= 3) {
    openOrReopenCase(
      sql,
      `REPEAT_SCAN:${ticketId}`,
      'REPEAT_SCAN',
      ticketId,
      nowMs,
      `Three or more duplicate scan attempts observed within 60 seconds.`,
    );
  }
}

interface ScanTicketRow extends Record<string, SqlStorageValue> {
  id: string;
  ref: string;
  revoked_ms: number | null;
  seat: number;
  claim_state: string;
  refunded: number;
  amount: number;
}

function admitOrRecordScanInTx(
  sql: SqlExec,
  params: {
    eid: string;
    uid: string;
    gate: Gate;
    source: 'QR' | 'DESK';
    nowMs: number;
    baseEvidence: Record<string, unknown>;
    deskReason?: string;
    resolveTicket: () =>
      | { ok: true; row: ScanTicketRow }
      | { ok: false; ticket: string | null; evidence: Record<string, unknown>; message: string };
  },
): { data: ScanResponseDto; changed: boolean } {
  const isQr = params.source === 'QR';
  const deskReasonEvidence = params.deskReason !== undefined ? { reason: params.deskReason } : {};

  const cfg = getConfig(sql);
  if (cfg.doors !== 1) {
    recordScan(sql, {
      eid: params.eid,
      ticket: null,
      uid: params.uid,
      gate: params.gate,
      source: params.source,
      decision: 'CLOSED',
      nowMs: params.nowMs,
      evidence: isQr
        ? { ...params.baseEvidence, reason: 'DOORS_CLOSED' }
        : { ...params.baseEvidence, ...deskReasonEvidence },
    });
    return {
      changed: false,
      data: { eid: params.eid, result: 'CLOSED', message: 'Doors are currently closed.' },
    };
  }

  const activeLoan = sql
    .exec<{ id: string }>(
      'SELECT id FROM loans WHERE gate = ? AND returned_ms IS NULL',
      params.gate,
    )
    .toArray()[0];
  if (activeLoan) {
    recordScan(sql, {
      eid: params.eid,
      ticket: null,
      uid: params.uid,
      gate: params.gate,
      source: params.source,
      decision: 'GATE_LOCKED',
      nowMs: params.nowMs,
      evidence: { ...params.baseEvidence, loanId: activeLoan.id },
    });
    return {
      changed: false,
      data: {
        eid: params.eid,
        result: 'GATE_LOCKED',
        message: isQr
          ? `Gate ${params.gate} is currently controlled by a dedicated offline scanner.`
          : `Gate ${params.gate} is locked to a dedicated offline scanner.`,
      },
    };
  }

  const resolved = params.resolveTicket();
  if (!resolved.ok) {
    recordScan(sql, {
      eid: params.eid,
      ticket: resolved.ticket,
      uid: params.uid,
      gate: params.gate,
      source: params.source,
      decision: 'INVALID',
      nowMs: params.nowMs,
      evidence: resolved.evidence,
    });
    return {
      changed: false,
      data: { eid: params.eid, result: 'INVALID', message: resolved.message },
    };
  }

  const row = resolved.row;
  const ticketGate = seatToGate(row.seat);
  const seatLabel = seatToLabel(row.seat);

  if (ticketGate !== params.gate) {
    recordScan(sql, {
      eid: params.eid,
      ticket: row.id,
      uid: params.uid,
      gate: params.gate,
      source: params.source,
      decision: 'WRONG_GATE',
      nowMs: params.nowMs,
      evidence: { ...params.baseEvidence, expectedGate: ticketGate },
    });
    return {
      changed: false,
      data: {
        eid: params.eid,
        result: 'WRONG_GATE',
        ref: row.ref,
        seat: seatLabel,
        gate: ticketGate,
        message: isQr
          ? `Send guest to Gate ${ticketGate}. Pass not used.`
          : `This ticket belongs to Gate ${ticketGate}.`,
      },
    };
  }

  if (row.revoked_ms !== null || row.claim_state === 'VOID') {
    recordScan(sql, {
      eid: params.eid,
      ticket: row.id,
      uid: params.uid,
      gate: params.gate,
      source: params.source,
      decision: 'REVOKED',
      nowMs: params.nowMs,
      evidence: isQr
        ? { ...params.baseEvidence }
        : { ...params.baseEvidence, ...deskReasonEvidence },
    });
    return {
      changed: false,
      data: {
        eid: params.eid,
        result: 'REVOKED',
        ref: row.ref,
        seat: seatLabel,
        gate: ticketGate,
        ...(isQr ? { message: 'Pass was revoked or refunded.' } : {}),
      },
    };
  }

  if (row.refunded > 0 && row.refunded < row.amount) {
    recordScan(sql, {
      eid: params.eid,
      ticket: row.id,
      uid: params.uid,
      gate: params.gate,
      source: params.source,
      decision: 'REVIEW',
      nowMs: params.nowMs,
      evidence: { ...params.baseEvidence, reason: 'PARTIAL_REFUND' },
    });
    return {
      changed: false,
      data: {
        eid: params.eid,
        result: 'REVIEW',
        ref: row.ref,
        seat: seatLabel,
        gate: ticketGate,
        ...(isQr ? { message: 'Partial refund detected. Send guest to help desk.' } : {}),
      },
    };
  }

  // Atomic redemption check
  const existingAdm = sql
    .exec<{ accepted_ms: number; gate: number }>(
      `SELECT a.accepted_ms, s.gate
       FROM admissions a JOIN scans s ON s.eid = a.eid
       WHERE a.ticket = ?`,
      row.id,
    )
    .toArray()[0];

  if (existingAdm) {
    recordScan(sql, {
      eid: params.eid,
      ticket: row.id,
      uid: params.uid,
      gate: params.gate,
      source: params.source,
      decision: 'ALREADY',
      nowMs: params.nowMs,
      evidence: { ...params.baseEvidence, firstMs: existingAdm.accepted_ms },
    });
    checkRepeatScanPattern(sql, row.id, params.nowMs);
    return {
      changed: false,
      data: {
        eid: params.eid,
        result: 'ALREADY',
        ref: row.ref,
        seat: seatLabel,
        gate: existingAdm.gate as Gate,
        firstMs: existingAdm.accepted_ms,
        ...(isQr ? { message: 'Pass was already admitted.' } : {}),
      },
    };
  }

  recordScan(sql, {
    eid: params.eid,
    ticket: row.id,
    uid: params.uid,
    gate: params.gate,
    source: params.source,
    decision: 'ADMIT',
    nowMs: params.nowMs,
    evidence: isQr ? { ...params.baseEvidence } : { ...params.baseEvidence, ...deskReasonEvidence },
  });
  sql.exec(
    'INSERT INTO admissions(ticket, eid, accepted_ms) VALUES(?, ?, ?)',
    row.id,
    params.eid,
    params.nowMs,
  );
  writeAudit(sql, params.nowMs, params.uid, isQr ? 'ADMIT_QR' : 'ADMIT_DESK', row.id, {
    gate: params.gate,
    seat: seatLabel,
    ref: row.ref,
    ...deskReasonEvidence,
  });
  bumpRev(sql);
  return {
    changed: true,
    data: {
      eid: params.eid,
      result: 'ADMIT',
      ref: row.ref,
      seat: seatLabel,
      gate: ticketGate,
      firstMs: params.nowMs,
    },
  };
}

export async function processQrScan(
  storage: { sql: SqlExec; transactionSync<T>(fn: () => T): T },
  passKey: string | undefined,
  actor: ActorContext,
  input: { eid: string; gate: Gate; qr: string },
  nowMs: number,
): Promise<{ data: ScanResponseDto; changed: boolean }> {
  if (actor.role === 'GATE' && actor.gate !== input.gate) {
    throw new HttpError('FORBIDDEN', 'You are not assigned to this gate.', 403);
  }
  if (actor.role !== 'GATE' && actor.role !== 'ADMIN') {
    throw new HttpError('FORBIDDEN', 'Gate staff access required.', 403);
  }

  const qrHash = await sha256Hex(input.qr);
  const parsed = parseCanonicalQr(input.qr);
  let tagValid = false;
  if (parsed && passKey) {
    tagValid = await verifyPassTag(passKey, parsed.gate, parsed.ticketId, parsed.tag);
  }

  return storage.transactionSync(() => {
    // Check eid idempotency FIRST
    const prevScan = storage.sql
      .exec<{
        eid: string;
        ticket: string | null;
        uid: string;
        gate: number;
        source: string;
        decision: ScanResult;
        evidence: string;
      }>(
        'SELECT eid, ticket, uid, gate, source, decision, evidence FROM scans WHERE eid = ?',
        input.eid,
      )
      .toArray()[0];

    if (prevScan) {
      const ev = JSON.parse(prevScan.evidence) as { qrHash?: string };
      if (
        prevScan.uid !== actor.uid ||
        prevScan.gate !== input.gate ||
        prevScan.source !== 'QR' ||
        ev.qrHash !== qrHash
      ) {
        throw new HttpError(
          'KEY_REUSED',
          'Scan event ID was already used with different details.',
          409,
        );
      }
      const meta = prevScan.ticket ? lookupTicketDisplay(storage.sql, prevScan.ticket) : null;
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: prevScan.decision,
          replay: true,
          ...(meta
            ? {
                ref: meta.ref,
                seat: meta.seat,
                gate: meta.gate,
                firstMs: meta.acceptedMs ?? undefined,
              }
            : {}),
        },
      };
    }

    return admitOrRecordScanInTx(storage.sql, {
      eid: input.eid,
      uid: actor.uid,
      gate: input.gate,
      source: 'QR',
      nowMs,
      baseEvidence: { qrHash },
      resolveTicket: () => {
        if (!parsed || !tagValid) {
          return {
            ok: false,
            ticket: null,
            evidence: { qrHash, reason: parsed ? 'BAD_TAG' : 'BAD_SYNTAX' },
            message: 'Not a valid Vivera pass.',
          };
        }
        const row = storage.sql
          .exec<ScanTicketRow>(
            `SELECT t.id, t.ref, t.revoked_ms, c.seat, c.state AS claim_state, p.refunded, p.amount
             FROM tickets t
             JOIN claims c ON c.id = t.claim
             JOIN payments p ON p.pid = t.pid
             WHERE t.id = ?`,
            parsed.ticketId,
          )
          .toArray()[0];
        if (!row) {
          return {
            ok: false,
            ticket: null,
            evidence: { qrHash, reason: 'UNKNOWN_TICKET' },
            message: 'Ticket not found.',
          };
        }
        if (seatToGate(row.seat) !== parsed.gate) {
          return {
            ok: false,
            ticket: row.id,
            evidence: { qrHash, reason: 'TAMPERED_GATE' },
            message: 'Pass gate mismatch.',
          };
        }
        return { ok: true, row };
      },
    });
  });
}

export function processDeskRedeem(
  storage: { sql: SqlExec; transactionSync<T>(fn: () => T): T },
  adminUid: string,
  input: { eid: string; ref: string; gate: Gate; checked: true; reason: string },
  nowMs: number,
): { data: ScanResponseDto; changed: boolean } {
  const ref = input.ref.trim().toUpperCase();
  if (!REF_RE.test(ref)) {
    throw new HttpError('UNPROCESSABLE', 'Invalid ticket reference.', 422);
  }
  const deskReason = input.reason.slice(0, 120);
  return storage.transactionSync(() => {
    const prevScan = storage.sql
      .exec<{
        eid: string;
        ticket: string | null;
        uid: string;
        gate: number;
        source: string;
        decision: ScanResult;
        evidence: string;
      }>(
        'SELECT eid, ticket, uid, gate, source, decision, evidence FROM scans WHERE eid = ?',
        input.eid,
      )
      .toArray()[0];

    if (prevScan) {
      const ev = JSON.parse(prevScan.evidence) as { ref?: string };
      if (
        prevScan.uid !== adminUid ||
        prevScan.gate !== input.gate ||
        prevScan.source !== 'DESK' ||
        ev.ref !== ref
      ) {
        throw new HttpError('KEY_REUSED', 'Desk scan event ID reused with different details.', 409);
      }
      const meta = prevScan.ticket ? lookupTicketDisplay(storage.sql, prevScan.ticket) : null;
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: prevScan.decision,
          replay: true,
          ...(meta
            ? {
                ref: meta.ref,
                seat: meta.seat,
                gate: meta.gate,
                firstMs: meta.acceptedMs ?? undefined,
              }
            : {}),
        },
      };
    }

    return admitOrRecordScanInTx(storage.sql, {
      eid: input.eid,
      uid: adminUid,
      gate: input.gate,
      source: 'DESK',
      nowMs,
      baseEvidence: { ref },
      deskReason,
      resolveTicket: () => {
        const row = storage.sql
          .exec<ScanTicketRow>(
            `SELECT t.id, t.ref, t.revoked_ms, c.seat, c.state AS claim_state, p.refunded, p.amount
             FROM tickets t
             JOIN claims c ON c.id = t.claim
             JOIN payments p ON p.pid = t.pid
             WHERE t.ref = ?`,
            ref,
          )
          .toArray()[0];
        if (!row) {
          return {
            ok: false,
            ticket: null,
            evidence: { ref, reason: 'UNKNOWN_REF' },
            message: 'Reference not found.',
          };
        }
        return { ok: true, row };
      },
    });
  });
}

function lookupTicketDisplay(
  sql: SqlExec,
  ticketId: string,
): { ref: string; seat: string; gate: Gate; acceptedMs: number | null } | null {
  const row = sql
    .exec<{ ref: string; seat: number; accepted_ms: number | null }>(
      `SELECT t.ref, c.seat, a.accepted_ms
       FROM tickets t
       JOIN claims c ON c.id = t.claim
       LEFT JOIN admissions a ON a.ticket = t.id
       WHERE t.id = ?`,
      ticketId,
    )
    .toArray()[0];
  if (!row) return null;
  return {
    ref: row.ref,
    seat: seatToLabel(row.seat),
    gate: seatToGate(row.seat),
    acceptedMs: row.accepted_ms,
  };
}
