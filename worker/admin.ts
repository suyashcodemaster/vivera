import type {
  AdminAttendeeRow,
  AdminAuditRow,
  AdminCaseRow,
  AdminDetailDto,
  AdminDetailTimelineItem,
  AdminOverviewDto,
  ReviewOperationsDto,
  ScanResult,
  AdminSearchResponse,
  AdminSearchView,
  AdminTxRow,
  Gate,
  LoanSummaryDto,
  SalesState,
  SettingsUpdateResponse,
} from '../src/shared/contract.ts';
import { seatToGate, seatToLabel } from '../src/shared/seat.ts';
import {
  csvCell,
  idSuffix,
  maskEmail,
  normalizeDomain,
  normalizeEmail,
} from '../src/shared/validation.ts';
import { openOrReopenCase, writeAudit } from './audit.ts';
import { bumpRev, getConfig, getSeatMap, getUserByUid, type SqlExec } from './db.ts';
import { HttpError } from './headers.ts';
import { enqueueJobInTx } from './inventory.ts';
import { base64UrlToBytes, bytesToBase64Url } from './limits.ts';

function encodeCursor(parts: Array<string | number>): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(parts)));
}

function decodeCursor(raw: string | undefined): Array<string | number> | null {
  if (!raw) return null;
  const bytes = base64UrlToBytes(raw);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return Array.isArray(parsed) ? (parsed as Array<string | number>) : null;
  } catch {
    return null;
  }
}

// The shared review room exposes seat activity only. Keep personal details,
// QR values, desk references and merchant identifiers out of this projection.
export function reviewOperations(sql: SqlExec, uid: string, now: number): ReviewOperationsDto {
  const overview = getAdminOverviewInTx(sql, now);
  const bookings = sql
    .exec<{
      seat: number;
      mine: number;
      issued: number;
      amount: number;
      refunded: number;
      used: number | null;
    }>(
      `SELECT c.seat, c.uid = ? AS mine, t.issued_ms AS issued,
       p.amount, p.refunded, a.accepted_ms AS used
     FROM claims c JOIN tickets t ON c.id=t.claim
     JOIN payments p ON t.pid=p.pid LEFT JOIN admissions a ON t.id=a.ticket
     WHERE c.state='CONFIRMED' AND t.revoked_ms IS NULL ORDER BY t.issued_ms DESC`,
      uid,
    )
    .toArray()
    .map((row) => ({
      ...row,
      seat: seatToLabel(row.seat),
      gate: seatToGate(row.seat),
      mine: !!row.mine,
    }));
  const scans = sql
    .exec<{ seat: number | null; gate: Gate; result: ScanResult; time: number }>(
      `SELECT c.seat, s.gate, s.decision AS result, s.received_ms AS time
     FROM scans s LEFT JOIN tickets t ON s.ticket=t.id LEFT JOIN claims c ON t.claim=c.id
     ORDER BY s.rowid DESC LIMIT 25`,
    )
    .toArray()
    .map((row) => ({ ...row, seat: row.seat === null ? null : seatToLabel(row.seat) }));
  return {
    overview: { ...overview, domain: null, loans: [], offlineEnabled: false },
    bookings,
    scans,
  };
}

export function getAdminOverviewInTx(sql: SqlExec, nowMs: number): AdminOverviewDto {
  const cfg = getConfig(sql);
  const counts = getSeatMap(sql);

  const waiting = sql
    .exec<{ c: number }>("SELECT COUNT(*) AS c FROM claims WHERE state = 'WAITING'")
    .one().c;

  const validTickets = sql
    .exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM tickets t
       JOIN claims c ON c.id = t.claim
       WHERE t.revoked_ms IS NULL AND c.state = 'CONFIRMED'`,
    )
    .one().c;

  const blockedResale = sql
    .exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM tickets t
       JOIN claims c ON c.id = t.claim
       WHERE t.revoked_ms IS NOT NULL AND c.state = 'CONFIRMED'`,
    )
    .one().c;

  const admitted = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM admissions').one().c;

  const money = sql
    .exec<{ gross: number | null; refunded: number | null }>(
      `SELECT
         SUM(CASE WHEN captured_ms IS NOT NULL THEN amount ELSE 0 END) AS gross,
         SUM(CASE WHEN captured_ms IS NOT NULL THEN refunded ELSE 0 END) AS refunded
       FROM payments`,
    )
    .one();
  const gross = money.gross ?? 0;
  const refunded = money.refunded ?? 0;

  const pendingRefunds = sql
    .exec<{ c: number }>("SELECT COUNT(*) AS c FROM refunds WHERE state IN ('PENDING','SENT')")
    .one().c;

  const unallocatedCaptures = sql
    .exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM payments p
       LEFT JOIN tickets t ON t.pid = p.pid
       WHERE p.captured_ms IS NOT NULL AND t.id IS NULL AND p.refunded < p.amount`,
    )
    .one().c;

  const partialRefunds = sql
    .exec<{ c: number }>(
      'SELECT COUNT(*) AS c FROM payments WHERE refunded > 0 AND refunded < amount',
    )
    .one().c;

  const openCases = sql
    .exec<{ c: number }>('SELECT COUNT(*) AS c FROM cases WHERE closed_ms IS NULL')
    .one().c;

  const loans = sql
    .exec<{
      id: string;
      gate: number;
      uid: string;
      started_ms: number;
      end_ms: number;
      returned_ms: number | null;
      ack: number;
    }>(
      'SELECT id, gate, uid, started_ms, end_ms, returned_ms, ack FROM loans ORDER BY started_ms DESC LIMIT 10',
    )
    .toArray()
    .map((l): LoanSummaryDto => ({
      id: l.id,
      gate: l.gate === 1 ? 1 : 2,
      uid: l.uid,
      startedMs: l.started_ms,
      endMs: l.end_ms,
      returnedMs: l.returned_ms,
      ack: l.ack,
    }));

  const lastOffline = sql
    .exec<{ m: number | null }>("SELECT MAX(received_ms) AS m FROM scans WHERE source = 'OFFLINE'")
    .one().m;

  return {
    sales: cfg.sales,
    doors: cfg.doors === 1,
    domain: cfg.domain,
    policyRev: cfg.policy_rev,
    free: counts.free,
    held: counts.held,
    checking: counts.checking,
    waiting,
    confirmed: validTickets,
    blockedResale,
    admitted,
    reportedPassages: sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM scans WHERE decision='ADMIT'")
      .one().n,
    gross,
    refunded,
    net: gross - refunded,
    pendingRefunds,
    unallocatedCaptures,
    partialRefunds,
    openCases,
    loans,
    lastSyncMs: lastOffline ?? nowMs,
  };
}

export function searchAdminInTx(
  sql: SqlExec,
  actorUid: string,
  input: {
    view: AdminSearchView;
    q?: string;
    filter?: string;
    after?: string;
    limit?: number;
    detailId?: string;
  },
  nowMs: number,
): AdminSearchResponse {
  const limit = Math.min(50, Math.max(1, input.limit ?? 25));
  const q = (input.q ?? '').trim().slice(0, 80);
  const filter = (input.filter ?? '').trim();
  const cursor = decodeCursor(input.after);

  if (input.view === 'transactions') {
    const conds: string[] = [];
    const args: unknown[] = [];
    if (filter && filter !== 'ALL') {
      if (filter === 'REFUND_PENDING') {
        conds.push("r.state IN ('PENDING','SENT')");
      } else if (filter === 'REVIEW') {
        conds.push("(o.state = 'REVIEW' OR r.state = 'REVIEW')");
      } else {
        conds.push('c.state = ?');
        args.push(filter);
      }
    }
    if (q) {
      const qLower = q.toLowerCase();
      const qUpper = q.toUpperCase();
      conds.push('(u.email = ? OR t.ref = ? OR o.oid = ? OR p.pid = ? OR c.id = ?)');
      args.push(qLower, qUpper, q, q, q);
    }
    if (cursor && cursor.length === 2) {
      conds.push("(c.seq < ? OR (c.seq = ? AND COALESCE(p.pid, '') < ?))");
      args.push(Number(cursor[0]), Number(cursor[0]), String(cursor[1]));
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const rawRows = sql
      .exec<{
        seq: number;
        claim_id: string;
        ref: string | null;
        email: string;
        seat: number | null;
        state: string;
        oid: string | null;
        pid: string | null;
        refund_state: string | null;
        changed_ms: number;
        order_updated_ms: number | null;
        pay_seen_ms: number | null;
      }>(
        `SELECT c.seq, c.id AS claim_id, t.ref, u.email, c.seat, c.state,
                o.oid, p.pid, r.state AS refund_state, c.changed_ms,
                o.updated_ms AS order_updated_ms, p.seen_ms AS pay_seen_ms
         FROM claims c
         JOIN users u ON u.uid = c.uid
         LEFT JOIN orders o ON o.claim = c.id
         LEFT JOIN payments p ON p.claim = c.id
         LEFT JOIN refunds r ON r.pid = p.pid
         LEFT JOIN tickets t ON t.claim = c.id
         ${where}
         ORDER BY c.seq DESC, COALESCE(p.pid, '') DESC
         LIMIT ?`,
        ...args,
        limit + 1,
      )
      .toArray();

    const hasMore = rawRows.length > limit;
    const page = rawRows.slice(0, limit);
    const rows: AdminTxRow[] = page.map((r) => ({
      claimId: r.claim_id,
      ref: r.ref,
      maskedEmail: maskEmail(r.email),
      seat: r.seat !== null ? seatToLabel(r.seat) : null,
      state: r.state,
      amount: 19900,
      oidSuffix: idSuffix(r.oid),
      pidSuffix: idSuffix(r.pid),
      refund: r.refund_state,
      changedMs: Math.max(r.changed_ms, r.order_updated_ms ?? 0, r.pay_seen_ms ?? 0),
    }));
    const last = page[page.length - 1];
    const next = hasMore && last ? encodeCursor([last.seq, last.pid ?? '']) : null;
    const detail = input.detailId
      ? loadClaimDetail(sql, actorUid, input.detailId, nowMs)
      : undefined;
    return { rows, next, ...(detail ? { detail } : {}) };
  }

  if (input.view === 'attendees') {
    if (filter === 'STAFF_LOOKUP') {
      const email = normalizeEmail(q);
      if (!email) return { rows: [], next: null };
      const u = sql
        .exec<{
          uid: string;
          name: string;
          email: string;
          role: 'ATTENDEE' | 'GATE';
          gate: number | null;
        }>('SELECT uid, name, email, role, gate FROM users WHERE email = ?', email)
        .toArray()[0];
      if (!u) return { rows: [], next: null };
      const rows: AdminAttendeeRow[] = [
        {
          uid: u.uid,
          ref: null,
          name: u.name,
          maskedEmail: maskEmail(u.email),
          role: u.role,
          staffGate: u.gate === 1 || u.gate === 2 ? u.gate : null,
          seat: null,
          gate: null,
          acceptedMs: null,
        },
      ];
      const detail = input.detailId
        ? loadUserDetail(sql, actorUid, input.detailId, nowMs)
        : undefined;
      return { rows, next: null, ...(detail ? { detail } : {}) };
    }

    const conds: string[] = [];
    const args: unknown[] = [];
    if (filter === 'ADMITTED') conds.push('a.accepted_ms IS NOT NULL');
    if (filter === 'UNADMITTED') conds.push('a.accepted_ms IS NULL AND t.revoked_ms IS NULL');
    if (filter === 'GATE_1') conds.push('c.seat <= 50');
    if (filter === 'GATE_2') conds.push('c.seat > 50');
    if (q) {
      conds.push('(u.email = ? OR t.ref = ? OR u.uid = ?)');
      args.push(q.toLowerCase(), q.toUpperCase(), q);
    }
    if (cursor && cursor.length === 2) {
      conds.push('(t.issued_ms < ? OR (t.issued_ms = ? AND t.id < ?))');
      args.push(Number(cursor[0]), Number(cursor[0]), String(cursor[1]));
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const rawRows = sql
      .exec<{
        tid: string;
        issued_ms: number;
        uid: string;
        ref: string;
        name: string;
        email: string;
        role: 'ATTENDEE' | 'GATE';
        staff_gate: number | null;
        seat: number;
        accepted_ms: number | null;
      }>(
        `SELECT t.id AS tid, t.issued_ms, u.uid, t.ref, u.name, u.email,
                u.role, u.gate AS staff_gate, c.seat, a.accepted_ms
         FROM tickets t
         JOIN claims c ON c.id = t.claim
         JOIN users u ON u.uid = c.uid
         LEFT JOIN admissions a ON a.ticket = t.id
         ${where}
         ORDER BY t.issued_ms DESC, t.id DESC
         LIMIT ?`,
        ...args,
        limit + 1,
      )
      .toArray();

    const hasMore = rawRows.length > limit;
    const page = rawRows.slice(0, limit);
    const rows: AdminAttendeeRow[] = page.map((r) => ({
      uid: r.uid,
      ref: r.ref,
      name: r.name,
      maskedEmail: maskEmail(r.email),
      role: r.role,
      staffGate: r.staff_gate === 1 || r.staff_gate === 2 ? r.staff_gate : null,
      seat: seatToLabel(r.seat),
      gate: seatToGate(r.seat),
      acceptedMs: r.accepted_ms,
    }));
    const last = page[page.length - 1];
    const next = hasMore && last ? encodeCursor([last.issued_ms, last.tid]) : null;
    const detail = input.detailId
      ? loadUserDetail(sql, actorUid, input.detailId, nowMs)
      : undefined;
    return { rows, next, ...(detail ? { detail } : {}) };
  }

  if (input.view === 'cases') {
    const conds: string[] = [];
    const args: unknown[] = [];
    if (filter === 'OPEN') conds.push('closed_ms IS NULL');
    else if (filter === 'CLOSED') conds.push('closed_ms IS NOT NULL');
    else if (filter && filter !== 'ALL') {
      conds.push('kind = ?');
      args.push(filter);
    }
    if (q) {
      conds.push('(target = ? OR k = ?)');
      args.push(q, q);
    }
    if (cursor && cursor.length === 2) {
      conds.push('(opened_ms < ? OR (opened_ms = ? AND k < ?))');
      args.push(Number(cursor[0]), Number(cursor[0]), String(cursor[1]));
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const rawRows = sql
      .exec<{
        k: string;
        kind: string;
        target: string;
        opened_ms: number;
        closed_ms: number | null;
        note: string | null;
      }>(
        `SELECT k, kind, target, opened_ms, closed_ms, note
         FROM cases ${where}
         ORDER BY opened_ms DESC, k DESC
         LIMIT ?`,
        ...args,
        limit + 1,
      )
      .toArray();

    const hasMore = rawRows.length > limit;
    const page = rawRows.slice(0, limit);
    const rows: AdminCaseRow[] = page.map((r) => ({
      key: r.k,
      kind: r.kind,
      target: r.target,
      openedMs: r.opened_ms,
      closedMs: r.closed_ms,
      note: r.note,
    }));
    const last = page[page.length - 1];
    const next = hasMore && last ? encodeCursor([last.opened_ms, last.k]) : null;
    return { rows, next };
  }

  // audit view
  const conds: string[] = [];
  const args: unknown[] = [];
  if (filter && filter !== 'ALL') {
    conds.push('action = ?');
    args.push(filter);
  }
  if (q) {
    conds.push('(target = ? OR actor = ? OR action = ?)');
    args.push(q, q, q.toUpperCase());
  }
  if (cursor && cursor.length === 1) {
    conds.push('seq < ?');
    args.push(Number(cursor[0]));
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rawRows = sql
    .exec<{
      seq: number;
      at_ms: number;
      actor: string;
      action: string;
      target: string;
      detail: string;
    }>(
      `SELECT seq, at_ms, actor, action, target, detail
       FROM audit ${where}
       ORDER BY seq DESC
       LIMIT ?`,
      ...args,
      limit + 1,
    )
    .toArray();

  const hasMore = rawRows.length > limit;
  const page = rawRows.slice(0, limit);
  const rows: AdminAuditRow[] = page.map((r) => ({
    seq: r.seq,
    atMs: r.at_ms,
    actor: r.actor,
    action: r.action,
    target: r.target,
    detail: r.detail,
  }));
  const last = page[page.length - 1];
  const next = hasMore && last ? encodeCursor([last.seq]) : null;
  return { rows, next };
}

function loadClaimDetail(
  sql: SqlExec,
  actorUid: string,
  claimId: string,
  nowMs: number,
): AdminDetailDto | undefined {
  const row = sql
    .exec<{
      id: string;
      email: string;
      created_ms: number;
      seat: number | null;
    }>(
      `SELECT c.id, u.email, c.created_ms, c.seat
       FROM claims c JOIN users u ON u.uid = c.uid WHERE c.id = ?`,
      claimId,
    )
    .toArray()[0];
  if (!row) return undefined;

  writeAudit(sql, nowMs, actorUid, 'ADMIN_REVEAL_DETAIL', claimId, { view: 'transactions' });

  const timeline: AdminDetailTimelineItem[] = [
    {
      atMs: row.created_ms,
      kind: 'CLAIM',
      summary: `Claim created${row.seat ? ` for ${seatToLabel(row.seat)}` : ''}`,
    },
  ];
  const order = sql
    .exec<{
      oid: string | null;
      state: string;
      updated_ms: number;
    }>('SELECT oid, state, updated_ms FROM orders WHERE claim = ?', claimId)
    .toArray()[0];
  if (order) {
    timeline.push({
      atMs: order.updated_ms,
      kind: 'ORDER',
      summary: `Order ${order.state}${order.oid ? ` (${idSuffix(order.oid)})` : ''}`,
    });
  }
  const pays = sql
    .exec<{
      pid: string;
      status: string;
      amount: number;
      refunded: number;
      seen_ms: number;
      proof_kind: string | null;
    }>(
      'SELECT pid, status, amount, refunded, seen_ms, proof_kind FROM payments WHERE claim = ?',
      claimId,
    )
    .toArray();
  for (const p of pays) {
    timeline.push({
      atMs: p.seen_ms,
      kind: 'PAYMENT',
      summary: `Payment ${idSuffix(p.pid)} ${p.status} (${p.amount}p, refunded ${p.refunded}p${p.proof_kind ? `, proof: ${p.proof_kind}` : ''})`,
    });
    const ref = sql
      .exec<{ state: string; rid: string | null; updated_ms: number; reason: string }>(
        'SELECT state, rid, updated_ms, reason FROM refunds WHERE pid = ?',
        p.pid,
      )
      .toArray()[0];
    if (ref) {
      timeline.push({
        atMs: ref.updated_ms,
        kind: 'REFUND',
        summary: `Refund ${ref.state} (${ref.reason}${ref.rid ? `, ${idSuffix(ref.rid)}` : ''})`,
      });
    }
  }
  timeline.sort((a, b) => a.atMs - b.atMs);
  return { id: row.id, email: row.email, timeline };
}

function loadUserDetail(
  sql: SqlExec,
  actorUid: string,
  uid: string,
  nowMs: number,
): AdminDetailDto | undefined {
  const u = getUserByUid(sql, uid);
  if (!u) return undefined;
  writeAudit(sql, nowMs, actorUid, 'ADMIN_REVEAL_DETAIL', uid, { view: 'attendees' });
  const scans = sql
    .exec<{ received_ms: number; decision: string; gate: number; source: string }>(
      `SELECT s.received_ms, s.decision, s.gate, s.source
       FROM scans s
       JOIN tickets t ON t.id = s.ticket
       JOIN claims c ON c.id = t.claim
       WHERE c.uid = ?
       ORDER BY s.received_ms ASC
       LIMIT 30`,
      uid,
    )
    .toArray();
  const timeline: AdminDetailTimelineItem[] = [
    {
      atMs: u.created_ms,
      kind: 'USER',
      summary: `Account created (${u.role}${u.gate ? ` Gate ${u.gate}` : ''})`,
    },
    ...scans.map((s) => ({
      atMs: s.received_ms,
      kind: 'SCAN',
      summary: `${s.source} Gate ${s.gate}: ${s.decision}`,
    })),
  ];
  return { id: u.uid, email: u.email, timeline };
}

export function exportAdminCsvInTx(
  sql: SqlExec,
  actorUid: string,
  view: 'attendees' | 'transactions',
  nowMs: number,
): string {
  writeAudit(sql, nowMs, actorUid, 'ADMIN_EXPORT_CSV', view, { testMode: true });
  const lines: string[] = [];

  if (view === 'attendees') {
    lines.push(
      ['mode', 'ref', 'name', 'masked_email', 'seat', 'gate', 'admitted_at_ms', 'revoked'].join(
        ',',
      ),
    );
    const rows = sql
      .exec<{
        ref: string;
        name: string;
        email: string;
        seat: number;
        accepted_ms: number | null;
        revoked_ms: number | null;
      }>(
        `SELECT t.ref, u.name, u.email, c.seat, a.accepted_ms, t.revoked_ms
         FROM tickets t
         JOIN claims c ON c.id = t.claim
         JOIN users u ON u.uid = c.uid
         LEFT JOIN admissions a ON a.ticket = t.id
         ORDER BY c.seat ASC`,
      )
      .toArray();
    for (const r of rows) {
      lines.push(
        [
          csvCell('TEST_MODE'),
          csvCell(r.ref),
          csvCell(r.name),
          csvCell(maskEmail(r.email)),
          csvCell(seatToLabel(r.seat)),
          csvCell(seatToGate(r.seat)),
          csvCell(r.accepted_ms ?? ''),
          csvCell(r.revoked_ms ? 'yes' : 'no'),
        ].join(','),
      );
    }
  } else {
    lines.push(
      [
        'mode',
        'claim_id',
        'ref',
        'masked_email',
        'seat',
        'state',
        'amount_paise',
        'oid_suffix',
        'pid_suffix',
        'refund_state',
        'refunded_paise',
        'changed_ms',
      ].join(','),
    );
    const rows = sql
      .exec<{
        claim_id: string;
        ref: string | null;
        email: string;
        seat: number | null;
        state: string;
        oid: string | null;
        pid: string | null;
        refund_state: string | null;
        refunded: number | null;
        changed_ms: number;
      }>(
        `SELECT c.id AS claim_id, t.ref, u.email, c.seat, c.state,
                o.oid, p.pid, r.state AS refund_state, p.refunded, c.changed_ms
         FROM claims c
         JOIN users u ON u.uid = c.uid
         LEFT JOIN orders o ON o.claim = c.id
         LEFT JOIN payments p ON p.claim = c.id
         LEFT JOIN refunds r ON r.pid = p.pid
         LEFT JOIN tickets t ON t.claim = c.id
         ORDER BY c.seq DESC`,
      )
      .toArray();
    for (const r of rows) {
      lines.push(
        [
          csvCell('TEST_MODE'),
          csvCell(r.claim_id),
          csvCell(r.ref ?? ''),
          csvCell(maskEmail(r.email)),
          csvCell(r.seat !== null ? seatToLabel(r.seat) : ''),
          csvCell(r.state),
          csvCell(19900),
          csvCell(idSuffix(r.oid) ?? ''),
          csvCell(idSuffix(r.pid) ?? ''),
          csvCell(r.refund_state ?? ''),
          csvCell(r.refunded ?? 0),
          csvCell(r.changed_ms),
        ].join(','),
      );
    }
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export function updateSettingsInTx(
  sql: SqlExec,
  actorUid: string,
  input: {
    ifRev: number;
    sales?: SalesState;
    doors?: boolean;
    domain?: string | null;
  },
  nowMs: number,
): SettingsUpdateResponse {
  const cfg = getConfig(sql);
  if (input.ifRev !== cfg.policy_rev) {
    throw new HttpError(
      'STALE_CONFIG',
      'Settings were updated elsewhere. Refresh and try again.',
      409,
    );
  }

  const nextSales = input.sales ?? cfg.sales;
  const nextDoors = input.doors === undefined ? cfg.doors : input.doors ? 1 : 0;
  let nextDomain = cfg.domain;

  if (input.domain !== undefined) {
    try {
      nextDomain = normalizeDomain(input.domain);
    } catch {
      throw new HttpError('UNPROCESSABLE', 'Invalid email domain format.', 422);
    }
  }

  // FINAL is terminal
  if (cfg.sales === 'FINAL' && nextSales !== 'FINAL') {
    throw new HttpError('FINAL_BLOCKED', 'Sales are permanently finalized for this event.', 409);
  }

  // Domain changes frozen while OPEN or while active WAITING/HELD/CHECKING exist
  if (nextDomain !== cfg.domain) {
    const activeProvisional = sql
      .exec<{ c: number }>(
        "SELECT COUNT(*) AS c FROM claims WHERE state IN ('WAITING','HELD','CHECKING')",
      )
      .one().c;
    if (cfg.sales === 'OPEN' || nextSales === 'OPEN' || activeProvisional > 0) {
      throw new HttpError(
        'POLICY_FROZEN',
        'Pause sales and clear active waiting, held, or checking claims before changing the email domain policy.',
        409,
      );
    }
  }

  // Doors cannot be toggled while any gate loan is outstanding
  if (nextDoors !== cfg.doors) {
    const activeLoans = sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM loans WHERE returned_ms IS NULL')
      .one().c;
    if (activeLoans > 0) {
      throw new HttpError(
        'GATE_LOCKED',
        'Doors toggle is locked while an offline scanner gate list is checked out.',
        409,
      );
    }
  }

  // FINAL requires PAUSED, zero WAITING/HELD/CHECKING claims, and zero CREATING/UNKNOWN orders
  if (nextSales === 'FINAL' && cfg.sales !== 'FINAL') {
    if (cfg.sales !== 'PAUSED') {
      throw new HttpError('FINAL_BLOCKED', 'Pause sales before finalizing.', 409);
    }
    const activeProvisional = sql
      .exec<{ c: number }>(
        "SELECT COUNT(*) AS c FROM claims WHERE state IN ('WAITING','HELD','CHECKING')",
      )
      .one().c;
    const unresolvedOrders = sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM orders WHERE state IN ('CREATING','UNKNOWN')")
      .one().c;
    if (activeProvisional > 0 || unresolvedOrders > 0) {
      throw new HttpError(
        'FINAL_BLOCKED',
        'Cannot finalize while waiting, held, checking claims, or unresolved order creations remain.',
        409,
      );
    }
  }

  const nextPolicyRev = cfg.policy_rev + 1;
  sql.exec(
    'UPDATE config SET sales = ?, doors = ?, domain = ?, policy_rev = ?, rev = rev + 1 WHERE id = 1',
    nextSales,
    nextDoors,
    nextDomain,
    nextPolicyRev,
  );
  writeAudit(sql, nowMs, actorUid, 'SETTINGS_UPDATED', 'config', {
    sales: nextSales,
    doors: nextDoors === 1,
    domain: nextDomain,
    policyRev: nextPolicyRev,
  });

  return {
    sales: nextSales,
    doors: nextDoors === 1,
    domain: nextDomain,
    policyRev: nextPolicyRev,
  };
}

export function setStaffGateInTx(
  sql: SqlExec,
  actorUid: string,
  adminUid: string | undefined,
  targetUid: string,
  gate: Gate | null,
  nowMs: number,
): { uid: string; role: 'ATTENDEE' | 'GATE'; gate: Gate | null } {
  if (adminUid && targetUid === adminUid) {
    throw new HttpError('FORBIDDEN', 'Cannot modify the configured administrator account.', 403);
  }
  const user = getUserByUid(sql, targetUid);
  if (!user) {
    throw new HttpError(
      'NOT_FOUND',
      'Verified user not found. Ask them to sign in once first.',
      404,
    );
  }
  const role = gate === null ? 'ATTENDEE' : 'GATE';
  sql.exec('UPDATE users SET role = ?, gate = ? WHERE uid = ?', role, gate, targetUid);
  writeAudit(sql, nowMs, actorUid, 'STAFF_GATE_SET', targetUid, { role, gate });
  bumpRev(sql);
  return { uid: targetUid, role, gate };
}

export function enqueueAdminReconcileInTx(
  sql: SqlExec,
  actorUid: string,
  claimId: string,
  nowMs: number,
): void {
  const claim = sql
    .exec<{ id: string }>('SELECT id FROM claims WHERE id = ?', claimId)
    .toArray()[0];
  if (!claim) {
    throw new HttpError('NOT_FOUND', 'Claim not found.', 404);
  }
  enqueueJobInTx(sql, 'VERIFY', claimId, nowMs);
  writeAudit(sql, nowMs, actorUid, 'ADMIN_RECONCILE_REQUESTED', claimId, {});
}

export function createAdminCaseInTx(
  sql: SqlExec,
  actorUid: string,
  refRaw: string,
  kind: 'ENTRY_DISPUTE',
  note: string,
  nowMs: number,
): { key: string; created: boolean } {
  const ref = refRaw.trim().toUpperCase();
  const ticket = sql.exec<{ id: string }>('SELECT id FROM tickets WHERE ref = ?', ref).toArray()[0];
  if (!ticket) {
    throw new HttpError('NOT_FOUND', 'Ticket reference not found.', 404);
  }
  const key = `${kind}:${ticket.id}`;
  const res = openOrReopenCase(sql, key, kind, ticket.id, nowMs, note);
  writeAudit(sql, nowMs, actorUid, 'CASE_OPENED', key, { ref, kind });
  return res;
}

export function resolveAdminCaseInTx(
  sql: SqlExec,
  actorUid: string,
  key: string,
  note: string,
  nowMs: number,
): { key: string; closedMs: number } {
  const row = sql
    .exec<{ k: string; kind: string; target: string; closed_ms: number | null }>(
      'SELECT k, kind, target, closed_ms FROM cases WHERE k = ?',
      key,
    )
    .toArray()[0];
  if (!row) {
    throw new HttpError('NOT_FOUND', 'Case not found.', 404);
  }

  // Enforce evidence rules: a note alone cannot clear unresolved payments, gate locks, or partial refunds!
  if (
    row.kind === 'UNRESOLVED_PAYMENT' ||
    row.kind === 'ORDER_UNRESOLVED' ||
    row.kind === 'PAYMENT_MISMATCH'
  ) {
    const unresolvedOrder = sql
      .exec<{ state: string }>('SELECT state FROM orders WHERE claim = ?', row.target)
      .toArray()[0];
    if (unresolvedOrder && unresolvedOrder.state !== 'READY') {
      throw new HttpError(
        'CONFLICT',
        'Cannot close this case while the order remains unresolved.',
        409,
      );
    }
    const openRefund = sql
      .exec<{ c: number }>(
        `SELECT COUNT(*) AS c FROM refunds r JOIN payments p ON p.pid = r.pid
         WHERE p.claim = ? AND r.state IN ('PENDING','SENT','REVIEW')`,
        row.target,
      )
      .one().c;
    if (openRefund > 0) {
      throw new HttpError(
        'CONFLICT',
        'Cannot close this case while a refund is pending or under review.',
        409,
      );
    }
  }
  if (row.kind === 'REFUND_DURING_LOAN') {
    const activeLoans = sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM loans WHERE returned_ms IS NULL')
      .one().c;
    if (activeLoans > 0) {
      throw new HttpError(
        'GATE_LOCKED',
        'Cannot close this case while a gate list is still checked out.',
        409,
      );
    }
  }
  if (row.kind === 'DUPLICATE_CAPTURE' || row.kind === 'REFUND_REVIEW') {
    const pending = sql
      .exec<{ state: string }>('SELECT state FROM refunds WHERE pid = ?', row.target)
      .toArray()[0];
    if (pending && pending.state !== 'PROCESSED') {
      throw new HttpError(
        'CONFLICT',
        'Cannot close until the provider confirms the refund is processed.',
        409,
      );
    }
  }

  sql.exec('UPDATE cases SET closed_ms = ?, note = ? WHERE k = ?', nowMs, note.slice(0, 280), key);
  writeAudit(sql, nowMs, actorUid, 'CASE_RESOLVED', key, { note: note.slice(0, 120) });
  return { key, closedMs: nowMs };
}
