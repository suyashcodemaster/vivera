import type { Gate, ScanResponseDto, ScanResult } from '../src/shared/contract.ts';
import { seatToGate, seatToLabel } from '../src/shared/seat.ts';
import { parseCanonicalQr, REF_RE } from '../src/shared/validation.ts';
import { openOrReopenCase, writeAudit } from './audit.ts';
import { bumpRev, getConfig, type ActorContext, type SqlExec } from './db.ts';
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

    const cfg = getConfig(storage.sql);
    if (cfg.doors !== 1) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: null,
        uid: actor.uid,
        gate: input.gate,
        source: 'QR',
        decision: 'CLOSED',
        nowMs,
        evidence: { qrHash, reason: 'DOORS_CLOSED' },
      });
      return {
        changed: false,
        data: { eid: input.eid, result: 'CLOSED', message: 'Doors are currently closed.' },
      };
    }

    const activeLoan = storage.sql
      .exec<{ id: string }>(
        'SELECT id FROM loans WHERE gate = ? AND returned_ms IS NULL',
        input.gate,
      )
      .toArray()[0];
    if (activeLoan) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: null,
        uid: actor.uid,
        gate: input.gate,
        source: 'QR',
        decision: 'GATE_LOCKED',
        nowMs,
        evidence: { qrHash, loanId: activeLoan.id },
      });
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: 'GATE_LOCKED',
          message: `Gate ${input.gate} is currently controlled by a dedicated offline scanner.`,
        },
      };
    }

    if (!parsed || !tagValid) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: null,
        uid: actor.uid,
        gate: input.gate,
        source: 'QR',
        decision: 'INVALID',
        nowMs,
        evidence: { qrHash, reason: parsed ? 'BAD_TAG' : 'BAD_SYNTAX' },
      });
      return {
        changed: false,
        data: { eid: input.eid, result: 'INVALID', message: 'Not a valid Vivera pass.' },
      };
    }

    const row = storage.sql
      .exec<{
        id: string;
        ref: string;
        revoked_ms: number | null;
        seat: number;
        claim_state: string;
        refunded: number;
        amount: number;
      }>(
        `SELECT t.id, t.ref, t.revoked_ms, c.seat, c.state AS claim_state, p.refunded, p.amount
         FROM tickets t
         JOIN claims c ON c.id = t.claim
         JOIN payments p ON p.pid = t.pid
         WHERE t.id = ?`,
        parsed.ticketId,
      )
      .toArray()[0];

    if (!row) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: null,
        uid: actor.uid,
        gate: input.gate,
        source: 'QR',
        decision: 'INVALID',
        nowMs,
        evidence: { qrHash, reason: 'UNKNOWN_TICKET' },
      });
      return {
        changed: false,
        data: { eid: input.eid, result: 'INVALID', message: 'Ticket not found.' },
      };
    }

    const ticketGate = seatToGate(row.seat);
    const seatLabel = seatToLabel(row.seat);

    if (ticketGate !== parsed.gate) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: row.id,
        uid: actor.uid,
        gate: input.gate,
        source: 'QR',
        decision: 'INVALID',
        nowMs,
        evidence: { qrHash, reason: 'TAMPERED_GATE' },
      });
      return {
        changed: false,
        data: { eid: input.eid, result: 'INVALID', message: 'Pass gate mismatch.' },
      };
    }

    if (ticketGate !== input.gate) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: row.id,
        uid: actor.uid,
        gate: input.gate,
        source: 'QR',
        decision: 'WRONG_GATE',
        nowMs,
        evidence: { qrHash, expectedGate: ticketGate },
      });
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: 'WRONG_GATE',
          ref: row.ref,
          seat: seatLabel,
          gate: ticketGate,
          message: `Send guest to Gate ${ticketGate}. Pass not used.`,
        },
      };
    }

    if (row.revoked_ms !== null || row.claim_state === 'VOID') {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: row.id,
        uid: actor.uid,
        gate: input.gate,
        source: 'QR',
        decision: 'REVOKED',
        nowMs,
        evidence: { qrHash },
      });
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: 'REVOKED',
          ref: row.ref,
          seat: seatLabel,
          gate: ticketGate,
          message: 'Pass was revoked or refunded.',
        },
      };
    }

    if (row.refunded > 0 && row.refunded < row.amount) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: row.id,
        uid: actor.uid,
        gate: input.gate,
        source: 'QR',
        decision: 'REVIEW',
        nowMs,
        evidence: { qrHash, reason: 'PARTIAL_REFUND' },
      });
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: 'REVIEW',
          ref: row.ref,
          seat: seatLabel,
          gate: ticketGate,
          message: 'Partial refund detected. Send guest to help desk.',
        },
      };
    }

    // Atomic redemption check
    const existingAdm = storage.sql
      .exec<{ accepted_ms: number; gate: number }>(
        `SELECT a.accepted_ms, s.gate
         FROM admissions a JOIN scans s ON s.eid = a.eid
         WHERE a.ticket = ?`,
        row.id,
      )
      .toArray()[0];

    if (existingAdm) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: row.id,
        uid: actor.uid,
        gate: input.gate,
        source: 'QR',
        decision: 'ALREADY',
        nowMs,
        evidence: { qrHash, firstMs: existingAdm.accepted_ms },
      });
      checkRepeatScanPattern(storage.sql, row.id, nowMs);
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: 'ALREADY',
          ref: row.ref,
          seat: seatLabel,
          gate: existingAdm.gate as Gate,
          firstMs: existingAdm.accepted_ms,
          message: 'Pass was already admitted.',
        },
      };
    }

    recordScan(storage.sql, {
      eid: input.eid,
      ticket: row.id,
      uid: actor.uid,
      gate: input.gate,
      source: 'QR',
      decision: 'ADMIT',
      nowMs,
      evidence: { qrHash },
    });
    storage.sql.exec(
      'INSERT INTO admissions(ticket, eid, accepted_ms) VALUES(?, ?, ?)',
      row.id,
      input.eid,
      nowMs,
    );
    writeAudit(storage.sql, nowMs, actor.uid, 'ADMIT_QR', row.id, {
      gate: input.gate,
      seat: seatLabel,
      ref: row.ref,
    });
    bumpRev(storage.sql);
    return {
      changed: true,
      data: {
        eid: input.eid,
        result: 'ADMIT',
        ref: row.ref,
        seat: seatLabel,
        gate: ticketGate,
        firstMs: nowMs,
      },
    };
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

    const cfg = getConfig(storage.sql);
    if (cfg.doors !== 1) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: null,
        uid: adminUid,
        gate: input.gate,
        source: 'DESK',
        decision: 'CLOSED',
        nowMs,
        evidence: { ref, reason: input.reason.slice(0, 120) },
      });
      return {
        changed: false,
        data: { eid: input.eid, result: 'CLOSED', message: 'Doors are currently closed.' },
      };
    }

    const activeLoan = storage.sql
      .exec<{ id: string }>(
        'SELECT id FROM loans WHERE gate = ? AND returned_ms IS NULL',
        input.gate,
      )
      .toArray()[0];
    if (activeLoan) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: null,
        uid: adminUid,
        gate: input.gate,
        source: 'DESK',
        decision: 'GATE_LOCKED',
        nowMs,
        evidence: { ref, loanId: activeLoan.id },
      });
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: 'GATE_LOCKED',
          message: `Gate ${input.gate} is locked to a dedicated offline scanner.`,
        },
      };
    }

    const row = storage.sql
      .exec<{
        id: string;
        ref: string;
        revoked_ms: number | null;
        seat: number;
        claim_state: string;
        refunded: number;
        amount: number;
      }>(
        `SELECT t.id, t.ref, t.revoked_ms, c.seat, c.state AS claim_state, p.refunded, p.amount
         FROM tickets t
         JOIN claims c ON c.id = t.claim
         JOIN payments p ON p.pid = t.pid
         WHERE t.ref = ?`,
        ref,
      )
      .toArray()[0];

    if (!row) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: null,
        uid: adminUid,
        gate: input.gate,
        source: 'DESK',
        decision: 'INVALID',
        nowMs,
        evidence: { ref, reason: 'UNKNOWN_REF' },
      });
      return {
        changed: false,
        data: { eid: input.eid, result: 'INVALID', message: 'Reference not found.' },
      };
    }

    const ticketGate = seatToGate(row.seat);
    const seatLabel = seatToLabel(row.seat);

    if (ticketGate !== input.gate) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: row.id,
        uid: adminUid,
        gate: input.gate,
        source: 'DESK',
        decision: 'WRONG_GATE',
        nowMs,
        evidence: { ref, expectedGate: ticketGate },
      });
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: 'WRONG_GATE',
          ref: row.ref,
          seat: seatLabel,
          gate: ticketGate,
          message: `This ticket belongs to Gate ${ticketGate}.`,
        },
      };
    }

    if (row.revoked_ms !== null || row.claim_state === 'VOID') {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: row.id,
        uid: adminUid,
        gate: input.gate,
        source: 'DESK',
        decision: 'REVOKED',
        nowMs,
        evidence: { ref, reason: input.reason.slice(0, 120) },
      });
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: 'REVOKED',
          ref: row.ref,
          seat: seatLabel,
          gate: ticketGate,
        },
      };
    }

    if (row.refunded > 0 && row.refunded < row.amount) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: row.id,
        uid: adminUid,
        gate: input.gate,
        source: 'DESK',
        decision: 'REVIEW',
        nowMs,
        evidence: { ref, reason: 'PARTIAL_REFUND' },
      });
      return {
        changed: false,
        data: { eid: input.eid, result: 'REVIEW', ref: row.ref, seat: seatLabel, gate: ticketGate },
      };
    }

    const existingAdm = storage.sql
      .exec<{ accepted_ms: number; gate: number }>(
        `SELECT a.accepted_ms, s.gate
         FROM admissions a JOIN scans s ON s.eid = a.eid
         WHERE a.ticket = ?`,
        row.id,
      )
      .toArray()[0];

    if (existingAdm) {
      recordScan(storage.sql, {
        eid: input.eid,
        ticket: row.id,
        uid: adminUid,
        gate: input.gate,
        source: 'DESK',
        decision: 'ALREADY',
        nowMs,
        evidence: { ref, firstMs: existingAdm.accepted_ms },
      });
      checkRepeatScanPattern(storage.sql, row.id, nowMs);
      return {
        changed: false,
        data: {
          eid: input.eid,
          result: 'ALREADY',
          ref: row.ref,
          seat: seatLabel,
          gate: existingAdm.gate as Gate,
          firstMs: existingAdm.accepted_ms,
        },
      };
    }

    recordScan(storage.sql, {
      eid: input.eid,
      ticket: row.id,
      uid: adminUid,
      gate: input.gate,
      source: 'DESK',
      decision: 'ADMIT',
      nowMs,
      evidence: { ref, reason: input.reason.slice(0, 120) },
    });
    storage.sql.exec(
      'INSERT INTO admissions(ticket, eid, accepted_ms) VALUES(?, ?, ?)',
      row.id,
      input.eid,
      nowMs,
    );
    writeAudit(storage.sql, nowMs, adminUid, 'ADMIT_DESK', row.id, {
      gate: input.gate,
      seat: seatLabel,
      ref: row.ref,
      reason: input.reason.slice(0, 120),
    });
    bumpRev(storage.sql);
    return {
      changed: true,
      data: {
        eid: input.eid,
        result: 'ADMIT',
        ref: row.ref,
        seat: seatLabel,
        gate: ticketGate,
        firstMs: nowMs,
      },
    };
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
