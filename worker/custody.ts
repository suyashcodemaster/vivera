import { LOAN_SHIFT_MS, MAX_CLOCK_SKEW_MS } from '../src/shared/clock.ts';
import type {
  Gate,
  LoanCreatedDto,
  OfflineEventDto,
  OfflineManifestDto,
  OfflineManifestItem,
  OfflineSyncResponseDto,
} from '../src/shared/contract.ts';
import { seatToGate, seatToLabel } from '../src/shared/seat.ts';
import { openOrReopenCase, writeAudit } from './audit.ts';
import { bumpRev, getConfig, type LoanRow, type SqlExec } from './db.ts';
import { HttpError } from './headers.ts';
import { base64UrlToBytes, canonicalJson, sha256Base64Url, sha256Hex } from './limits.ts';
import { buildQrString, computePassTag } from './tickets.ts';

interface FrozenSnapshotItem {
  ticketId: string;
  seat: number;
}

interface FrozenSnapshot {
  v: 1;
  gate: Gate;
  items: FrozenSnapshotItem[];
}

export async function verifyDeviceSignature(
  deviceKeyJwkJson: string,
  canonicalPayloadTuple: unknown[],
  signatureBase64Url: string,
): Promise<boolean> {
  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(deviceKeyJwkJson) as JsonWebKey;
  } catch {
    return false;
  }
  if (
    jwk.kty !== 'EC' ||
    jwk.crv !== 'P-256' ||
    typeof jwk.x !== 'string' ||
    typeof jwk.y !== 'string'
  ) {
    return false;
  }
  const sigBytes = base64UrlToBytes(signatureBase64Url);
  if (!sigBytes || sigBytes.byteLength !== 64) {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const message = new TextEncoder().encode(canonicalJson(canonicalPayloadTuple));
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      sigBytes as BufferSource,
      message as BufferSource,
    );
  } catch {
    return false;
  }
}

export function validateDevicePublicJwk(raw: JsonWebKey): string {
  if (
    !raw ||
    typeof raw !== 'object' ||
    raw.kty !== 'EC' ||
    raw.crv !== 'P-256' ||
    typeof raw.x !== 'string' ||
    typeof raw.y !== 'string' ||
    raw.d !== undefined
  ) {
    throw new HttpError('UNPROCESSABLE', 'Device key must be a public ECDSA P-256 JWK.', 422);
  }
  return JSON.stringify({ kty: 'EC', crv: 'P-256', x: raw.x, y: raw.y });
}

export function createLoanInTx(
  sql: SqlExec,
  params: {
    offlineEnabled: boolean;
    loanId: string;
    adminUid: string;
    gate: Gate;
    deviceKeyJson: string;
    nowMs: number;
  },
): LoanCreatedDto {
  if (!params.offlineEnabled) {
    throw new HttpError(
      'OFFLINE_DISABLED',
      'Offline scanner mode is disabled on this deployment.',
      409,
    );
  }

  const cfg = getConfig(sql);
  if (cfg.sales !== 'FINAL') {
    throw new HttpError(
      'FINAL_BLOCKED',
      'Sales must be finalized before checking out a gate list.',
      409,
    );
  }
  if (cfg.doors !== 1) {
    throw new HttpError('SALES_CLOSED', 'Open doors before checking out a gate list.', 409);
  }

  const existingLoan = sql
    .exec<{ id: string }>(
      'SELECT id FROM loans WHERE gate = ? AND returned_ms IS NULL',
      params.gate,
    )
    .toArray()[0];
  if (existingLoan) {
    throw new HttpError(
      'LOAN_CONFLICT',
      `Gate ${params.gate} already has an active offline loan.`,
      409,
    );
  }

  // Require no unresolved seat/payment conflicts for tickets in this gate
  const gateMin = params.gate === 1 ? 1 : 51;
  const gateMax = params.gate === 1 ? 50 : 100;
  const unresolvedForGate = sql
    .exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM cases cs
       LEFT JOIN tickets t ON t.id = cs.target OR t.claim = cs.target
       LEFT JOIN claims c ON c.id = COALESCE(t.claim, cs.target)
       WHERE cs.closed_ms IS NULL
         AND cs.kind IN ('UNRESOLVED_PAYMENT','ORDER_UNRESOLVED','PAYMENT_MISMATCH','PARTIAL_REFUND','DUPLICATE_CAPTURE')
         AND (c.seat BETWEEN ? AND ?)`,
      gateMin,
      gateMax,
    )
    .one().c;
  if (unresolvedForGate > 0) {
    throw new HttpError(
      'CONFLICT',
      `Resolve open payment/seat conflicts for Gate ${params.gate} before offline checkout.`,
      409,
    );
  }

  // Freeze snapshot of unrevoked, confirmed, unused tickets for this gate
  const tickets = sql
    .exec<{ id: string; seat: number }>(
      `SELECT t.id, c.seat
       FROM tickets t
       JOIN claims c ON c.id = t.claim
       JOIN payments p ON p.pid = t.pid AND p.refunded = 0
       LEFT JOIN admissions a ON a.ticket = t.id
       WHERE t.revoked_ms IS NULL
         AND c.state = 'CONFIRMED'
         AND c.seat BETWEEN ? AND ?
         AND a.ticket IS NULL
       ORDER BY c.seat ASC`,
      gateMin,
      gateMax,
    )
    .toArray();

  const snapshot: FrozenSnapshot = {
    v: 1,
    gate: params.gate,
    items: tickets.map((t) => ({ ticketId: t.id, seat: t.seat })),
  };
  const endMs = params.nowMs + LOAN_SHIFT_MS;

  try {
    sql.exec(
      `INSERT INTO loans(id, gate, uid, device_key, started_ms, end_ms, returned_ms, ack, snapshot)
       VALUES(?, ?, ?, ?, ?, ?, NULL, 0, ?)`,
      params.loanId,
      params.gate,
      params.adminUid,
      params.deviceKeyJson,
      params.nowMs,
      endMs,
      JSON.stringify(snapshot),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('gate_lock')) {
      throw new HttpError('LOAN_CONFLICT', `Gate ${params.gate} is already locked.`, 409);
    }
    throw err;
  }

  writeAudit(sql, params.nowMs, params.adminUid, 'LOAN_CREATED', params.loanId, {
    gate: params.gate,
    ticketCount: tickets.length,
    endMs,
  });
  bumpRev(sql);

  return {
    loanId: params.loanId,
    gate: params.gate,
    startedMs: params.nowMs,
    endMs,
  };
}

export async function getManifestForLoan(
  sql: SqlExec,
  passKey: string | undefined,
  loanId: string,
  adminUid: string,
  input: { nonce: string; issuedMs: number; signature: string },
  nowMs: number,
): Promise<OfflineManifestDto> {
  if (!passKey) {
    throw new HttpError('SERVICE_UNAVAILABLE', 'Pass signing key not configured.', 503);
  }
  const loan = sql
    .exec<LoanRow>(
      'SELECT id, gate, uid, device_key, started_ms, end_ms, returned_ms, ack, snapshot FROM loans WHERE id = ?',
      loanId,
    )
    .toArray()[0];
  if (!loan) {
    throw new HttpError('NOT_FOUND', 'Loan not found.', 404);
  }
  if (loan.returned_ms !== null) {
    throw new HttpError('LOAN_CONFLICT', 'This loan has already been returned.', 409);
  }
  if (loan.uid !== adminUid)
    throw new HttpError('FORBIDDEN', 'Sign in as the organizer who enrolled this device.', 403);
  if (Math.abs(nowMs - input.issuedMs) > MAX_CLOCK_SKEW_MS) {
    throw new HttpError('FORBIDDEN', 'Device clock skew exceeds 60 seconds.', 403);
  }

  const ok = await verifyDeviceSignature(
    loan.device_key,
    [1, 'manifest', loanId, input.nonce, input.issuedMs],
    input.signature,
  );
  if (!ok) {
    throw new HttpError('FORBIDDEN', 'Invalid device manifest signature.', 403);
  }

  const snapshot = JSON.parse(loan.snapshot) as FrozenSnapshot;
  const items: OfflineManifestItem[] = [];
  for (const item of snapshot.items) {
    const gate = seatToGate(item.seat);
    const tag = await computePassTag(passKey, gate, item.ticketId);
    const qr = buildQrString(gate, item.ticketId, tag);
    const digest = await sha256Base64Url(qr);
    items.push({
      ticketId: item.ticketId,
      seat: seatToLabel(item.seat),
      digest,
    });
  }

  // Signing the list yields to other requests. A completed return must win.
  const current = sql
    .exec<{ returned_ms: number | null }>('SELECT returned_ms FROM loans WHERE id=?', loanId)
    .toArray()[0];
  if (current?.returned_ms !== null)
    throw new HttpError('LOAN_CONFLICT', 'This loan has already been returned.', 409);
  return {
    loanId: loan.id,
    gate: loan.gate === 1 ? 1 : 2,
    issuedMs: loan.started_ms,
    endMs: loan.end_ms,
    serverMs: nowMs,
    items,
  };
}

export async function syncLoanEvents(
  storage: { sql: SqlExec; transactionSync<T>(fn: () => T): T },
  loanId: string,
  adminUid: string,
  input: { from: number; events: OfflineEventDto[]; signature: string },
  nowMs: number,
): Promise<{ data: OfflineSyncResponseDto; changed: boolean }> {
  if (input.events.length > 25) {
    throw new HttpError('UNPROCESSABLE', 'Sync batch limited to 25 events.', 422);
  }
  const loan = storage.sql
    .exec<LoanRow>(
      'SELECT id, gate, uid, device_key, started_ms, end_ms, returned_ms, ack, snapshot FROM loans WHERE id = ?',
      loanId,
    )
    .toArray()[0];
  if (!loan) {
    throw new HttpError('NOT_FOUND', 'Loan not found.', 404);
  }
  if (loan.uid !== adminUid)
    throw new HttpError('FORBIDDEN', 'Sign in as the organizer who enrolled this device.', 403);
  if (loan.returned_ms !== null) {
    throw new HttpError('LOAN_CONFLICT', 'Loan is already closed and returned.', 409);
  }

  const ok = await verifyDeviceSignature(
    loan.device_key,
    [1, 'sync', loanId, input.from, input.events],
    input.signature,
  );
  if (!ok) {
    throw new HttpError('FORBIDDEN', 'Invalid device sync signature.', 403);
  }

  const eventHashes: string[] = [];
  for (const ev of input.events) {
    eventHashes.push(await sha256Hex(canonicalJson(ev)));
  }

  return storage.transactionSync(() => {
    const freshLoan = storage.sql
      .exec<LoanRow>(
        'SELECT id, gate, uid, device_key, started_ms, end_ms, returned_ms, ack, snapshot FROM loans WHERE id = ?',
        loanId,
      )
      .one();
    if (freshLoan.returned_ms !== null)
      throw new HttpError('LOAN_CONFLICT', 'Gate already returned.', 409);
    const snapshot = JSON.parse(freshLoan.snapshot) as FrozenSnapshot;
    const memberSet = new Set(snapshot.items.map((i) => i.ticketId));

    let ack = freshLoan.ack;
    let conflicts = 0;
    let changed = false;

    for (let idx = 0; idx < input.events.length; idx++) {
      const ev = input.events[idx];
      const digest = eventHashes[idx];

      if (ev.seq !== input.from + idx || ev.loanId !== loanId || ev.gate !== freshLoan.gate) {
        openOrReopenCase(
          storage.sql,
          `OFFLINE_GATE_MISMATCH:${loanId}:${ev.seq}`,
          'OFFLINE_CONFLICT',
          loanId,
          nowMs,
          `Offline event seq ${ev.seq} had mismatched loanId or gate.`,
        );
        conflicts++;
        break;
      }

      // Check existing event by eid (safe replay of acknowledged range)
      const prev = storage.sql
        .exec<{ eid: string; loan: string | null; seq: number | null; evidence: string }>(
          'SELECT eid, loan, seq, evidence FROM scans WHERE eid = ?',
          ev.eid,
        )
        .toArray()[0];
      if (prev) {
        const prevEv = JSON.parse(prev.evidence) as { digest?: string };
        if (prev.loan === loanId && prev.seq === ev.seq && prevEv.digest === digest) {
          if (ev.seq > ack && ev.seq === ack + 1) ack = ev.seq;
          continue;
        }
        openOrReopenCase(
          storage.sql,
          `OFFLINE_EID_CONFLICT:${ev.eid}`,
          'OFFLINE_CONFLICT',
          loanId,
          nowMs,
          `Replayed offline eid ${ev.eid} had different payload bytes.`,
        );
        conflicts++;
        break;
      }

      // Gap or reused sequence check
      if (ev.seq !== ack + 1) {
        if (ev.seq <= ack) {
          openOrReopenCase(
            storage.sql,
            `OFFLINE_SEQ_REUSE:${loanId}:${ev.seq}`,
            'OFFLINE_CONFLICT',
            loanId,
            nowMs,
            `Sequence ${ev.seq} reused with new eid below ack ${ack}.`,
          );
          conflicts++;
          break;
        }
        // Sequence gap -> stop at last good ACK!
        openOrReopenCase(
          storage.sql,
          `OFFLINE_SEQ_GAP:${loanId}:${ack}`,
          'OFFLINE_CONFLICT',
          loanId,
          nowMs,
          `Sequence gap detected: expected ${ack + 1}, got ${ev.seq}.`,
        );
        conflicts++;
        break;
      }

      // Membership validation for claimed admissions
      if (ev.decision === 'ADMIT' && (!ev.ticketId || !memberSet.has(ev.ticketId))) {
        openOrReopenCase(
          storage.sql,
          `OFFLINE_NON_MEMBER:${ev.eid}`,
          'OFFLINE_CONFLICT',
          loanId,
          nowMs,
          `Offline event claimed ADMIT for ticket not in frozen snapshot.`,
        );
        conflicts++;
        break;
      }

      const estimatedServerMs = ev.wallMs + ev.offsetMs;
      if (ev.ticketId && !memberSet.has(ev.ticketId)) {
        openOrReopenCase(
          storage.sql,
          'OFFLINE_UNKNOWN:' + ev.eid,
          'OFFLINE_CONFLICT',
          loanId,
          nowMs,
          'Unknown pass in gate evidence.',
        );
        conflicts++;
        break;
      }
      if (
        ev.decision === 'ADMIT' &&
        (estimatedServerMs < freshLoan.started_ms - MAX_CLOCK_SKEW_MS ||
          estimatedServerMs >= freshLoan.end_ms ||
          estimatedServerMs > nowMs + MAX_CLOCK_SKEW_MS)
      ) {
        // Preserve physical acceptance evidence even for a suspect device clock.
        openOrReopenCase(
          storage.sql,
          'OFFLINE_TIME:' + ev.eid,
          'OFFLINE_CONFLICT',
          loanId,
          nowMs,
          'Passage recorded outside the authorized shift. Verify in person.',
        );
        conflicts++;
      }
      storage.sql.exec(
        `INSERT INTO scans(eid, ticket, uid, gate, source, decision, observed_ms, received_ms, loan, seq, offset_ms, uptime_ms, evidence)
         VALUES(?, ?, ?, ?, 'OFFLINE', ?, ?, ?, ?, ?, ?, ?, ?)`,
        ev.eid,
        ev.ticketId,
        adminUid,
        freshLoan.gate,
        ev.decision,
        estimatedServerMs,
        nowMs,
        loanId,
        ev.seq,
        ev.offsetMs,
        ev.uptimeMs,
        JSON.stringify({ v: 1, digest, bootId: ev.bootId, wallMs: ev.wallMs }),
      );

      if (ev.decision === 'ADMIT' && ev.ticketId) {
        // Check if ticket was revoked after snapshot freeze
        const t = storage.sql
          .exec<{ revoked_ms: number | null; refunded: number }>(
            'SELECT t.revoked_ms, p.refunded FROM tickets t JOIN payments p ON p.pid = t.pid WHERE t.id = ?',
            ev.ticketId,
          )
          .toArray()[0];
        if (!t || t.revoked_ms !== null || t.refunded > 0) {
          openOrReopenCase(
            storage.sql,
            `OFFLINE_POST_FREEZE_REFUND:${ev.ticketId}`,
            'OFFLINE_CONFLICT',
            ev.ticketId,
            nowMs,
            'Offline admission reconciled for a ticket refunded after manifest freeze.',
          );
          conflicts++;
        }

        const existingAdm = storage.sql
          .exec<{ eid: string }>('SELECT eid FROM admissions WHERE ticket = ?', ev.ticketId)
          .toArray()[0];
        if (!existingAdm) {
          storage.sql.exec(
            'INSERT INTO admissions(ticket, eid, accepted_ms) VALUES(?, ?, ?)',
            ev.ticketId,
            ev.eid,
            nowMs,
          );
          changed = true;
        } else {
          openOrReopenCase(
            storage.sql,
            `OFFLINE_DUP_ADMIT:${ev.ticketId}`,
            'OFFLINE_CONFLICT',
            ev.ticketId,
            nowMs,
            'Multiple accepted entries detected during offline reconciliation.',
          );
          conflicts++;
        }
      }

      ack = ev.seq;
      changed = true;
    }

    if (ack !== freshLoan.ack) {
      storage.sql.exec('UPDATE loans SET ack = ? WHERE id = ?', ack, loanId);
      writeAudit(storage.sql, nowMs, adminUid, 'LOAN_SYNC', loanId, {
        ack,
        conflicts,
        batchSize: input.events.length,
      });
    }
    if (changed) bumpRev(storage.sql);
    return { data: { ack, conflicts }, changed };
  });
}

export async function returnLoan(
  storage: { sql: SqlExec; transactionSync<T>(fn: () => T): T },
  loanId: string,
  adminUid: string,
  input: { finalSeq: number; signature: string },
  nowMs: number,
): Promise<{ loanId: string; returnedMs: number; ack: number }> {
  const loan = storage.sql
    .exec<LoanRow>(
      'SELECT id, gate, uid, device_key, started_ms, end_ms, returned_ms, ack, snapshot FROM loans WHERE id = ?',
      loanId,
    )
    .toArray()[0];
  if (!loan) {
    throw new HttpError('NOT_FOUND', 'Loan not found.', 404);
  }
  if (loan.uid !== adminUid)
    throw new HttpError('FORBIDDEN', 'Sign in as the organizer who enrolled this device.', 403);
  const ok = await verifyDeviceSignature(
    loan.device_key,
    [1, 'return', loanId, input.finalSeq],
    input.signature,
  );
  if (!ok) {
    throw new HttpError('FORBIDDEN', 'Invalid device return signature.', 403);
  }

  return storage.transactionSync(() => {
    const fresh = storage.sql
      .exec<LoanRow>(
        'SELECT id, gate, uid, device_key, started_ms, end_ms, returned_ms, ack, snapshot FROM loans WHERE id = ?',
        loanId,
      )
      .one();
    if (fresh.returned_ms !== null) {
      if (fresh.ack === input.finalSeq) {
        return { loanId: fresh.id, returnedMs: fresh.returned_ms, ack: fresh.ack };
      }
      throw new HttpError(
        'LOAN_CONFLICT',
        'Loan already returned with a different final sequence.',
        409,
      );
    }
    if (fresh.ack !== input.finalSeq) {
      throw new HttpError(
        'LOAN_CONFLICT',
        `Sync all events through ${input.finalSeq} before returning (server ack is ${fresh.ack}).`,
        409,
      );
    }
    storage.sql.exec('UPDATE loans SET returned_ms = ? WHERE id = ?', nowMs, loanId);
    writeAudit(storage.sql, nowMs, adminUid, 'LOAN_RETURNED', loanId, {
      gate: fresh.gate,
      finalSeq: input.finalSeq,
    });
    bumpRev(storage.sql);
    return { loanId: fresh.id, returnedMs: nowMs, ack: fresh.ack };
  });
}
