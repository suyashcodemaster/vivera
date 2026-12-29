import { COOLDOWN_WINDOW_MS, MAX_HOLDS_PER_WINDOW, VERIFY_WINDOW_MS } from '../src/shared/clock.ts';
import type {
  AvailabilityDto,
  ClaimDto,
  ClaimState,
  Gate,
  HistoryItemDto,
  MeDto,
  OrderState,
  PaymentStatus,
  RecoveryDto,
  RefundState,
  Role,
  SalesState,
  StoredRole,
} from '../src/shared/contract.ts';
import { seatToGate, seatToLabel } from '../src/shared/seat.ts';
import { idSuffix, isEmailEligible, normalizeEmail } from '../src/shared/validation.ts';
import type { RateLimitBinding } from './limits.ts';

export interface SqlCursor<
  T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>,
> {
  toArray(): T[];
  one(): T;
  rowsRead: number;
  rowsWritten: number;
}

export type SqlStorageValue = ArrayBuffer | string | number | null;

export interface SqlExec {
  exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): SqlCursor<T>;
}

export interface Env {
  ASSETS?: Fetcher;
  EVENT: DurableObjectNamespace;
  WRITE_LIMIT?: RateLimitBinding;
  READ_LIMIT?: RateLimitBinding;
  GATE_LIMIT?: RateLimitBinding;
  APP_ORIGIN: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_API_KEY?: string;
  ADMIN_UID?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  RAZORPAY_ACCOUNT_ID?: string;
  PASS_KEY?: string;
  OFFLINE_GATES?: string;
  BUILD_ID?: string;
}

export interface VerifiedIdentity {
  uid: string;
  email: string;
  name: string;
  emailVerified: boolean;
  provider: string;
  expiresMs: number;
  disabled?: boolean;
}

export interface IdentityAdapter {
  verifyToken(token: string, nowMs: number): Promise<VerifiedIdentity>;
  lookupAccount(uid: string, token: string, nowMs: number): Promise<VerifiedIdentity | null>;
}

export interface ProviderOrder {
  id: string;
  amount: number;
  amount_paid: number;
  amount_due: number;
  currency: string;
  receipt: string;
  status: string;
  created_at: number;
  notes?: Record<string, string>;
}

export interface ProviderPayment {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  captured: boolean;
  amount_refunded: number;
  refund_status: string | null;
  created_at: number;
  error_code?: string | null;
  error_description?: string | null;
}

export interface ProviderRefund {
  id: string;
  payment_id: string;
  amount: number;
  currency: string;
  receipt: string | null;
  status: string;
  created_at: number;
}

export interface PaymentGatewayAdapter {
  createOrder(params: {
    amount: 19900;
    currency: 'INR';
    receipt: string;
    eventSlug: string;
  }): Promise<ProviderOrder>;
  fetchOrdersByReceipt(receipt: string): Promise<ProviderOrder[]>;
  fetchOrder(orderId: string): Promise<ProviderOrder>;
  fetchOrderPayments(orderId: string): Promise<ProviderPayment[]>;
  fetchPayment(paymentId: string): Promise<ProviderPayment>;
  createRefund(params: {
    paymentId: string;
    amount: number;
    receipt: string;
    idempotencyKey: string;
  }): Promise<ProviderRefund>;
  fetchPaymentRefunds(paymentId: string): Promise<ProviderRefund[]>;
}

export interface ClockAdapter {
  now(): number;
}

export interface ConfigRow extends Record<string, SqlStorageValue> {
  id: number;
  sales: SalesState;
  doors: number;
  domain: string | null;
  policy_rev: number;
  rev: number;
}

export interface UserRow extends Record<string, SqlStorageValue> {
  uid: string;
  email: string;
  name: string;
  role: StoredRole;
  gate: number | null;
  created_ms: number;
}

export interface ClaimRow extends Record<string, SqlStorageValue> {
  seq: number;
  id: string;
  uid: string;
  seat: number | null;
  state: ClaimState;
  created_ms: number;
  held_ms: number | null;
  until_ms: number | null;
  policy_rev: number;
  reason: string | null;
  changed_ms: number;
}

export interface OrderRow extends Record<string, SqlStorageValue> {
  claim: string;
  receipt: string;
  oid: string | null;
  state: OrderState;
  amount: number;
  currency: string;
  created_ms: number;
  updated_ms: number;
}

export interface PaymentRow extends Record<string, SqlStorageValue> {
  pid: string;
  claim: string;
  status: PaymentStatus;
  amount: number;
  currency: string;
  created_s: number;
  proof_ms: number | null;
  proof_kind: string | null;
  seen_ms: number;
  captured_ms: number | null;
  refunded: number;
}

export interface RefundRow extends Record<string, SqlStorageValue> {
  pid: string;
  idem: string;
  rid: string | null;
  reason: string;
  amount: number;
  state: RefundState;
  updated_ms: number;
}

export interface TicketRow extends Record<string, SqlStorageValue> {
  id: string;
  claim: string;
  pid: string;
  ref: string;
  issued_ms: number;
  revoked_ms: number | null;
}

export interface LoanRow extends Record<string, SqlStorageValue> {
  id: string;
  gate: number;
  uid: string;
  device_key: string;
  started_ms: number;
  end_ms: number;
  returned_ms: number | null;
  ack: number;
  snapshot: string;
}

export interface JobRow extends Record<string, SqlStorageValue> {
  k: string;
  kind: string;
  target: string;
  run_ms: number;
  attempts: number;
  lease: string | null;
  lease_until_ms: number | null;
}

export interface ActorContext {
  uid: string;
  email: string;
  name: string;
  role: Role;
  gate: Gate | null;
}

export function getConfig(sql: SqlExec): ConfigRow {
  return sql
    .exec<ConfigRow>('SELECT id, sales, doors, domain, policy_rev, rev FROM config WHERE id = 1')
    .one();
}

export function bumpRev(sql: SqlExec): number {
  return sql
    .exec<{ rev: number }>('UPDATE config SET rev = rev + 1 WHERE id = 1 RETURNING rev')
    .one().rev;
}

export function getUserByUid(sql: SqlExec, uid: string): UserRow | null {
  return (
    sql
      .exec<UserRow>(
        'SELECT uid, email, name, role, gate, created_ms FROM users WHERE uid = ?',
        uid,
      )
      .toArray()[0] ?? null
  );
}

export function resolveRole(
  user: UserRow | null,
  adminUid: string | undefined,
): { role: Role; gate: Gate | null } {
  if (adminUid && user && user.uid === adminUid) {
    return { role: 'ADMIN', gate: user.gate === 1 || user.gate === 2 ? user.gate : null };
  }
  if (user && user.role === 'GATE' && (user.gate === 1 || user.gate === 2)) {
    return { role: 'GATE', gate: user.gate };
  }
  return { role: 'ATTENDEE', gate: null };
}

export function upsertUserInTx(
  sql: SqlExec,
  identity: { uid: string; email: string; name: string },
  nowMs: number,
): { status: 'OK'; user: UserRow; emailChanged: boolean } | { status: 'EMAIL_CONFLICT' } {
  const normEmail = normalizeEmail(identity.email);
  if (!normEmail) return { status: 'EMAIL_CONFLICT' };
  const safeName = identity.name.trim().slice(0, 60) || normEmail.split('@')[0].slice(0, 60);

  const byUid = getUserByUid(sql, identity.uid);
  const byEmail = sql
    .exec<UserRow>(
      'SELECT uid, email, name, role, gate, created_ms FROM users WHERE email = ?',
      normEmail,
    )
    .toArray()[0];

  if (byEmail && byEmail.uid !== identity.uid) {
    return { status: 'EMAIL_CONFLICT' };
  }

  if (!byUid) {
    sql.exec(
      "INSERT INTO users(uid, email, name, role, gate, created_ms) VALUES(?, ?, ?, 'ATTENDEE', NULL, ?)",
      identity.uid,
      normEmail,
      safeName,
      nowMs,
    );
    return {
      status: 'OK',
      user: getUserByUid(sql, identity.uid)!,
      emailChanged: false,
    };
  }

  const emailChanged = byUid.email !== normEmail;
  if (emailChanged || (byUid.name === '' && safeName !== '')) {
    sql.exec(
      'UPDATE users SET email = ?, name = ? WHERE uid = ?',
      normEmail,
      byUid.name || safeName,
      identity.uid,
    );
  }
  return {
    status: 'OK',
    user: getUserByUid(sql, identity.uid)!,
    emailChanged,
  };
}

export function getActiveClaimForUid(sql: SqlExec, uid: string): ClaimRow | null {
  return (
    sql
      .exec<ClaimRow>(
        `SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms
         FROM claims
         WHERE uid = ? AND state IN ('WAITING','HELD','CHECKING','CONFIRMED')`,
        uid,
      )
      .toArray()[0] ?? null
  );
}

export function getClaimById(sql: SqlExec, id: string): ClaimRow | null {
  return (
    sql
      .exec<ClaimRow>(
        `SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms
         FROM claims WHERE id = ?`,
        id,
      )
      .toArray()[0] ?? null
  );
}

export function getSeatMap(sql: SqlExec): {
  map: string;
  free: number;
  held: number;
  checking: number;
  confirmed: number;
} {
  const rows = sql
    .exec<{ n: number; state: ClaimState | null }>(
      `SELECT s.n AS n, c.state AS state
       FROM seats s
       LEFT JOIN claims c
         ON c.seat = s.n AND c.state IN ('HELD','CHECKING','CONFIRMED')
       ORDER BY s.n ASC`,
    )
    .toArray();
  let map = '';
  let free = 0;
  let held = 0;
  let checking = 0;
  let confirmed = 0;
  for (const r of rows) {
    if (r.state === null) {
      map += '.';
      free++;
    } else if (r.state === 'HELD') {
      map += 'h';
      held++;
    } else if (r.state === 'CHECKING') {
      map += 'h';
      checking++;
    } else {
      map += 'x';
      confirmed++;
    }
  }
  return { map, free, held, checking, confirmed };
}

export function getQueuePosition(sql: SqlExec, claim: ClaimRow): number | null {
  if (claim.state !== 'WAITING') return null;
  const row = sql
    .exec<{ c: number }>(
      "SELECT COUNT(*) AS c FROM claims WHERE state = 'WAITING' AND seq < ?",
      claim.seq,
    )
    .one();
  return row.c + 1;
}

export function countRecentHolds(sql: SqlExec, uid: string, nowMs: number): number {
  const since = nowMs - COOLDOWN_WINDOW_MS;
  const row = sql
    .exec<{ c: number }>(
      'SELECT COUNT(*) AS c FROM claims WHERE uid = ? AND held_ms IS NOT NULL AND held_ms >= ?',
      uid,
      since,
    )
    .one();
  return row.c;
}

export function isOnCooldown(sql: SqlExec, uid: string, nowMs: number): boolean {
  return countRecentHolds(sql, uid, nowMs) >= MAX_HOLDS_PER_WINDOW;
}

export function getAvailabilityDto(
  sql: SqlExec,
  nowMs: number,
): { data: AvailabilityDto; rev: number } {
  const cfg = getConfig(sql);
  const counts = getSeatMap(sql);
  const provisional = counts.held + counts.checking;
  const queueOpen = cfg.sales === 'OPEN' && counts.free === 0 && provisional > 0;
  return {
    rev: cfg.rev,
    data: {
      sales: cfg.sales,
      doors: cfg.doors === 1,
      domain: cfg.domain,
      free: counts.free,
      held: provisional,
      confirmed: counts.confirmed,
      map: counts.map,
      queueOpen,
      asOfMs: nowMs,
    },
  };
}

export function toClaimDto(claim: ClaimRow): ClaimDto {
  return {
    id: claim.id,
    state: claim.state,
    seat: claim.seat !== null ? seatToLabel(claim.seat) : null,
    heldMs: claim.held_ms,
    untilMs: claim.until_ms,
    reason: claim.reason,
  };
}

export function buildRecoveryForClaim(
  sql: SqlExec,
  claim: ClaimRow,
  nowMs: number,
): RecoveryDto | null {
  const order =
    sql
      .exec<OrderRow>(
        'SELECT claim, receipt, oid, state, amount, currency, created_ms, updated_ms FROM orders WHERE claim = ?',
        claim.id,
      )
      .toArray()[0] ?? null;

  const payments = sql
    .exec<PaymentRow>(
      `SELECT pid, claim, status, amount, currency, created_s, proof_ms, proof_kind, seen_ms, captured_ms, refunded
       FROM payments WHERE claim = ? ORDER BY seen_ms DESC`,
      claim.id,
    )
    .toArray();

  const refunds = sql
    .exec<RefundRow>(
      `SELECT r.pid, r.idem, r.rid, r.reason, r.amount, r.state, r.updated_ms
       FROM refunds r JOIN payments p ON p.pid = r.pid
       WHERE p.claim = ? ORDER BY r.updated_ms DESC`,
      claim.id,
    )
    .toArray();

  const ticket =
    sql
      .exec<TicketRow>(
        'SELECT id, claim, pid, ref, issued_ms, revoked_ms FROM tickets WHERE claim = ?',
        claim.id,
      )
      .toArray()[0] ?? null;

  const latestPay = payments[0] ?? null;
  const latestRefund = refunds[0] ?? null;
  const anyReviewRefund = refunds.find((r) => r.state === 'REVIEW');
  const anyCaptured = payments.find((p) => p.status === 'captured' || p.status === 'refunded');
  const anyAuthorized = payments.find((p) => p.status === 'authorized');

  const base = {
    claimId: claim.id,
    amount: 19900,
    updatedMs: Math.max(
      claim.changed_ms,
      order?.updated_ms ?? 0,
      latestPay?.seen_ms ?? 0,
      latestRefund?.updated_ms ?? 0,
    ),
    oidSuffix: idSuffix(order?.oid ?? null),
    pidSuffix: idSuffix(latestPay?.pid ?? null),
    orderReady: order?.state === 'READY' && order.oid !== null,
  };

  if (claim.state === 'CONFIRMED' && ticket && ticket.revoked_ms === null) {
    const winPay = payments.find((p) => p.pid === ticket.pid);
    if (winPay && winPay.refunded > 0 && winPay.refunded < winPay.amount) {
      return {
        ...base,
        state: 'REVIEW',
        action: 'CONTACT_DESK',
        message: 'We need to check this payment. Bring your reference to the help desk.',
        canRetry: false,
      };
    }
    const gate = claim.seat !== null ? seatToGate(claim.seat) : 1;
    const seat = claim.seat !== null ? seatToLabel(claim.seat) : '';
    return {
      ...base,
      state: 'CONFIRMED',
      action: 'VIEW_PASS',
      message: `You’re in. Gate ${gate} · ${seat}`,
      canRetry: false,
    };
  }

  if (anyReviewRefund || order?.state === 'REVIEW') {
    return {
      ...base,
      state: 'REVIEW',
      action: 'CONTACT_DESK',
      message: 'We need to check this payment. Keep your reference and contact the organizer desk.',
      canRetry: false,
    };
  }

  if (latestRefund) {
    if (latestRefund.state === 'PROCESSED') {
      return {
        ...base,
        state: 'REFUNDED',
        action: 'REFUNDED',
        message: 'Payment refunded. No ticket is valid for this attempt.',
        canRetry: false,
      };
    }
    return {
      ...base,
      state: 'LATE_REFUND',
      action: 'REFUND_PENDING',
      message: 'Payment received after release. Refund pending.',
      canRetry: false,
    };
  }

  if (claim.state === 'VOID') {
    return {
      ...base,
      state: 'REFUNDED',
      action: 'REFUNDED',
      message: 'Your ticket was refunded and revoked.',
      canRetry: false,
    };
  }

  if (claim.state === 'CHECKING') {
    return {
      ...base,
      state: 'CHECKING',
      action: 'WAIT',
      message: 'Checking your payment. Please don’t pay again.',
      canRetry: false,
    };
  }

  if (claim.state === 'HELD') {
    if (order?.state === 'CREATING' || order?.state === 'UNKNOWN' || anyAuthorized) {
      return {
        ...base,
        state: anyAuthorized ? 'authorized' : (order?.state ?? 'UNKNOWN'),
        action: 'WAIT',
        message: 'Checking your payment. Please don’t pay again.',
        canRetry: false,
      };
    }
    if (anyCaptured) {
      return {
        ...base,
        state: 'captured',
        action: 'WAIT',
        message: 'Checking your payment. Please don’t pay again.',
        canRetry: false,
      };
    }
    const stillValid = claim.until_ms !== null && nowMs < claim.until_ms;
    if (!stillValid) {
      return {
        ...base,
        state: 'CHECKING',
        action: 'WAIT',
        message: 'Checking your payment. Please don’t pay again.',
        canRetry: false,
      };
    }
    const seat = claim.seat !== null ? seatToLabel(claim.seat) : '';
    const hasFailed = latestPay?.status === 'failed';
    const remSec = Math.max(0, Math.ceil(((claim.until_ms ?? nowMs) - nowMs) / 1000));
    const mm = String(Math.floor(remSec / 60)).padStart(2, '0');
    const ss = String(remSec % 60).padStart(2, '0');
    return {
      ...base,
      state: hasFailed ? 'failed' : 'HELD',
      action: 'PAY',
      message: hasFailed
        ? 'Payment failed. Your seat is still held.'
        : `${seat} is yours for ${mm}:${ss}`,
      canRetry: true,
    };
  }

  if (claim.state === 'EXPIRED') {
    if (anyAuthorized) {
      return {
        ...base,
        state: 'REVIEW',
        action: 'CONTACT_DESK',
        message: 'We need to check this payment. Please don’t pay again until reviewed.',
        canRetry: false,
      };
    }
    return {
      ...base,
      state: 'EXPIRED',
      action: 'CONTACT_DESK',
      message: 'Your hold expired.',
      canRetry: false,
    };
  }

  return null;
}

export function buildMeDto(
  sql: SqlExec,
  actor: ActorContext,
  nowMs: number,
): { data: MeDto; rev: number } {
  const cfg = getConfig(sql);
  const claim = getActiveClaimForUid(sql, actor.uid);
  const position = claim ? getQueuePosition(sql, claim) : null;

  let ticketRef: string | null = null;
  if (claim && claim.state === 'CONFIRMED') {
    const t = sql
      .exec<{ ref: string; revoked_ms: number | null }>(
        'SELECT ref, revoked_ms FROM tickets WHERE claim = ?',
        claim.id,
      )
      .toArray()[0];
    if (t) ticketRef = t.ref;
  }

  const historyRows = sql
    .exec<ClaimRow>(
      `SELECT seq, id, uid, seat, state, created_ms, held_ms, until_ms, policy_rev, reason, changed_ms
       FROM claims WHERE uid = ? ORDER BY seq DESC LIMIT 10`,
      actor.uid,
    )
    .toArray();

  let recovery: RecoveryDto | null = null;
  if (
    claim &&
    (claim.state === 'HELD' || claim.state === 'CHECKING' || claim.state === 'CONFIRMED')
  ) {
    recovery = buildRecoveryForClaim(sql, claim, nowMs);
  } else {
    // Check most recent non-waiting claim with an order, refund, or expiry
    const recent = historyRows.find((r) => r.state !== 'WAITING' && r.state !== 'LEFT');
    if (recent) {
      const rec = buildRecoveryForClaim(sql, recent, nowMs);
      if (rec) recovery = rec;
    }
  }

  const history: HistoryItemDto[] = historyRows.map((c) => {
    const order = sql
      .exec<{ oid: string | null; updated_ms: number }>(
        'SELECT oid, updated_ms FROM orders WHERE claim = ?',
        c.id,
      )
      .toArray()[0];
    const pay = sql
      .exec<{ pid: string; status: PaymentStatus; seen_ms: number }>(
        'SELECT pid, status, seen_ms FROM payments WHERE claim = ? ORDER BY seen_ms DESC LIMIT 1',
        c.id,
      )
      .toArray()[0];
    const ref = pay
      ? sql
          .exec<{ state: RefundState; updated_ms: number }>(
            'SELECT state, updated_ms FROM refunds WHERE pid = ?',
            pay.pid,
          )
          .toArray()[0]
      : undefined;
    return {
      claimId: c.id,
      seat: c.seat !== null ? seatToLabel(c.seat) : null,
      state: c.state,
      amount: 19900,
      oidSuffix: idSuffix(order?.oid ?? null),
      pidSuffix: idSuffix(pay?.pid ?? null),
      paymentStatus: pay?.status ?? null,
      refundState: ref?.state ?? null,
      reason: c.reason,
      updatedMs: Math.max(
        c.changed_ms,
        order?.updated_ms ?? 0,
        pay?.seen_ms ?? 0,
        ref?.updated_ms ?? 0,
      ),
    };
  });

  return {
    rev: cfg.rev,
    data: {
      uid: actor.uid,
      name: actor.name,
      email: actor.email,
      role: actor.role,
      gate: actor.gate,
      eligible: isEmailEligible(actor.email, cfg.domain),
      domain: cfg.domain,
      sales: cfg.sales,
      doors: cfg.doors === 1,
      claim: claim ? toClaimDto(claim) : null,
      position,
      ticketRef,
      recovery,
      history,
    },
  };
}

export function isClaimExpiredChecking(claim: ClaimRow, nowMs: number): boolean {
  return (
    claim.state === 'CHECKING' &&
    claim.until_ms !== null &&
    nowMs >= claim.until_ms + VERIFY_WINDOW_MS
  );
}
