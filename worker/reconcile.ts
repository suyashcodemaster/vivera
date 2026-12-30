import { EVENT_SLUG } from '../src/event.ts';
import { RECHECK_OFFSETS_MS, VERIFY_WINDOW_MS, FOLLOW_UP_MS } from '../src/shared/clock.ts';
import { openOrReopenCase, writeAudit } from './audit.ts';
import {
  bumpRev,
  getClaimById,
  type OrderRow,
  type PaymentGatewayAdapter,
  type PaymentRow,
  type ProviderOrder,
  type RefundRow,
  type SqlExec,
} from './db.ts';
import { enqueueJobInTx, processDueClaimsInTx } from './inventory.ts';
import {
  applyProviderEvidenceInTx,
  claimReceipt,
  isMatchingProviderOrder,
  refundReceipt,
  TICKET_AMOUNT_PAISE,
  TICKET_CURRENCY,
} from './payments.ts';
import { RazorpayHttpError } from './razorpay.ts';

export interface ReconcileStorage {
  sql: SqlExec;
  transactionSync<T>(fn: () => T): T;
}

export interface ReconcileResult {
  done: boolean;
  retryReason?: string;
  notifyUids: string[];
  changed: boolean;
}

export function scheduleCheckingMilestonesInTx(
  sql: SqlExec,
  claimId: string,
  untilMs: number,
  nowMs: number,
): void {
  for (const offset of RECHECK_OFFSETS_MS) {
    const t = untilMs + offset;
    if (t >= nowMs) {
      enqueueJobInTx(sql, 'RECHECK', claimId, t, true);
      break;
    }
  }
}

export async function runOrderCreationJob(
  storage: ReconcileStorage,
  gateway: PaymentGatewayAdapter,
  claimId: string,
  nowMs: number,
): Promise<ReconcileResult> {
  const orderRow = storage.sql
    .exec<OrderRow>(
      'SELECT claim, receipt, oid, state, amount, currency, created_ms, updated_ms FROM orders WHERE claim = ?',
      claimId,
    )
    .toArray()[0];

  if (!orderRow) return { done: true, notifyUids: [], changed: false };
  if (orderRow.state === 'READY' && orderRow.oid)
    return { done: true, notifyUids: [], changed: false };
  if (orderRow.state === 'REVIEW') return { done: true, notifyUids: [], changed: false };

  // Check if order is already UNKNOWN (ambiguous creation) -> lookup by receipt first!
  if (orderRow.state === 'UNKNOWN') {
    return reconcileUnknownOrder(storage, gateway, orderRow, nowMs);
  }

  const claim = getClaimById(storage.sql, claimId);
  if (!claim || claim.state !== 'HELD' || claim.until_ms === null || nowMs >= claim.until_ms) {
    // Hold already elapsed before creating order; treat as ambiguous lookup just in case
    storage.transactionSync(() => {
      storage.sql.exec(
        "UPDATE orders SET state = 'UNKNOWN', updated_ms = ? WHERE claim = ?",
        nowMs,
        claimId,
      );
    });
    return reconcileUnknownOrder(storage, gateway, { ...orderRow, state: 'UNKNOWN' }, nowMs);
  }

  // Claim the sole dispatch in durable storage BEFORE external I/O. A restart or
  // overlapping alarm can only look up this receipt. Never send a second POST
  // just because the first caller hasn't received an order ID.
  const dispatch = storage.transactionSync(
    () =>
      storage.sql
        .exec(
          "UPDATE orders SET state='UNKNOWN', updated_ms=? WHERE claim=? AND state='CREATING' AND oid IS NULL RETURNING claim",
          nowMs,
          claimId,
        )
        .toArray().length === 1,
  );
  if (!dispatch)
    return { done: false, retryReason: 'ORDER_IN_FLIGHT', notifyUids: [], changed: false };

  let created: ProviderOrder;
  try {
    created = await gateway.createOrder({
      amount: TICKET_AMOUNT_PAISE,
      currency: TICKET_CURRENCY,
      receipt: orderRow.receipt,
      eventSlug: EVENT_SLUG,
    });
  } catch (err) {
    // Only a definite throttle rejection is safe to dispatch again. A 4xx
    // may also mean the receipt already exists. Recover it by exact lookup.
    const ambiguous = !(err instanceof RazorpayHttpError && err.status === 429 && !err.ambiguous);
    if (!stillUnbound(storage.sql, claimId)) return { done: true, notifyUids: [], changed: false };
    storage.transactionSync(() => {
      storage.sql.exec(
        'UPDATE orders SET state = ?, updated_ms = ? WHERE claim = ?',
        ambiguous ? 'UNKNOWN' : 'CREATING',
        nowMs,
        claimId,
      );
      writeAudit(
        storage.sql,
        nowMs,
        'system',
        ambiguous ? 'ORDER_AMBIGUOUS' : 'ORDER_CREATE_RETRY',
        claimId,
        {
          receipt: orderRow.receipt,
          status: err instanceof RazorpayHttpError ? err.status : 0,
        },
      );
    });
    return {
      done: false,
      retryReason: err instanceof Error ? err.message : 'ORDER_CREATE_FAILED',
      notifyUids: [claim.uid],
      changed: true,
    };
  }

  if (!stillUnbound(storage.sql, claimId)) return { done: true, notifyUids: [], changed: false };
  if (!isMatchingProviderOrder(created, orderRow.receipt)) {
    storage.transactionSync(() => {
      storage.sql.exec(
        "UPDATE orders SET state = 'REVIEW', updated_ms = ? WHERE claim = ?",
        nowMs,
        claimId,
      );
      openOrReopenCase(
        storage.sql,
        `ORDER_MISMATCH:${claimId}`,
        'ORDER_MISMATCH',
        claimId,
        nowMs,
        'Created provider order failed receipt/amount/currency/event validation.',
      );
      bumpRev(storage.sql);
    });
    return { done: true, notifyUids: [claim.uid], changed: true };
  }

  storage.transactionSync(() => {
    storage.sql.exec(
      "UPDATE orders SET oid = ?, state = 'READY', updated_ms = ? WHERE claim = ?",
      created.id,
      nowMs,
      claimId,
    );
    writeAudit(storage.sql, nowMs, 'system', 'ORDER_READY', claimId, {
      oid: created.id,
      receipt: orderRow.receipt,
    });
    bumpRev(storage.sql);
  });
  return { done: true, notifyUids: [claim.uid], changed: true };
}

function stillUnbound(sql: SqlExec, id: string): boolean {
  return (
    sql.exec("SELECT 1 FROM orders WHERE claim=? AND state='UNKNOWN' AND oid IS NULL", id).toArray()
      .length === 1
  );
}

async function reconcileUnknownOrder(
  storage: ReconcileStorage,
  gateway: PaymentGatewayAdapter,
  orderRow: OrderRow,
  nowMs: number,
): Promise<ReconcileResult> {
  const claim = getClaimById(storage.sql, orderRow.claim);
  let items: ProviderOrder[];
  try {
    items = await gateway.fetchOrdersByReceipt(orderRow.receipt);
  } catch (err) {
    return {
      done: false,
      retryReason: err instanceof Error ? err.message : 'RECEIPT_LOOKUP_FAILED',
      notifyUids: [],
      changed: false,
    };
  }

  if (!stillUnbound(storage.sql, orderRow.claim))
    return { done: true, notifyUids: [], changed: false };
  const matches = items.filter((item) => isMatchingProviderOrder(item, orderRow.receipt));
  if (matches.length === 1) {
    const matched = matches[0];
    storage.transactionSync(() => {
      storage.sql.exec(
        "UPDATE orders SET oid = ?, state = 'READY', updated_ms = ? WHERE claim = ?",
        matched.id,
        nowMs,
        orderRow.claim,
      );
      writeAudit(storage.sql, nowMs, 'system', 'ORDER_RECOVERED_BY_RECEIPT', orderRow.claim, {
        oid: matched.id,
        receipt: orderRow.receipt,
      });
      enqueueJobInTx(storage.sql, 'VERIFY', orderRow.claim, nowMs);
      bumpRev(storage.sql);
    });
    return { done: true, notifyUids: claim ? [claim.uid] : [], changed: true };
  }

  if (matches.length > 1) {
    storage.transactionSync(() => {
      storage.sql.exec(
        "UPDATE orders SET state = 'REVIEW', updated_ms = ? WHERE claim = ?",
        nowMs,
        orderRow.claim,
      );
      openOrReopenCase(
        storage.sql,
        `ORDER_DUP_RECEIPT:${orderRow.claim}`,
        'ORDER_MISMATCH',
        orderRow.claim,
        nowMs,
        `Multiple provider orders (${matches.length}) matched receipt ${orderRow.receipt}.`,
      );
      bumpRev(storage.sql);
    });
    return { done: true, notifyUids: claim ? [claim.uid] : [], changed: true };
  }

  // Zero matches: check job attempts; escalate to REVIEW after 3 lookups!
  const job = storage.sql
    .exec<{ attempts: number }>('SELECT attempts FROM jobs WHERE k = ?', `ORDER:${orderRow.claim}`)
    .toArray()[0];
  if ((job?.attempts ?? 0) >= 3) {
    storage.transactionSync(() => {
      storage.sql.exec(
        "UPDATE orders SET state = 'REVIEW', updated_ms = ? WHERE claim = ?",
        nowMs,
        orderRow.claim,
      );
      openOrReopenCase(
        storage.sql,
        `ORDER_UNRESOLVED:${orderRow.claim}`,
        'ORDER_UNRESOLVED',
        orderRow.claim,
        nowMs,
        `No provider order found for ambiguous receipt ${orderRow.receipt} after 3 lookups.`,
      );
      bumpRev(storage.sql);
    });
    return { done: true, notifyUids: claim ? [claim.uid] : [], changed: true };
  }

  return {
    done: false,
    retryReason: 'RECEIPT_NOT_FOUND_YET',
    notifyUids: [],
    changed: false,
  };
}

export async function runVerifyOrRecheckJob(
  storage: ReconcileStorage,
  gateway: PaymentGatewayAdapter,
  target: string,
  now: () => number,
): Promise<ReconcileResult> {
  const startedMs = now();
  // Handle orphaned webhook recheck (`orphan:<eid>`)
  if (target.startsWith('orphan:')) {
    const eid = target.slice('orphan:'.length);
    const inbox = storage.sql
      .exec<{ oid: string | null; pid: string | null; state: string }>(
        'SELECT oid, pid, state FROM inbox WHERE eid = ?',
        eid,
      )
      .toArray()[0];
    if (!inbox || inbox.state !== 'NEW') {
      return { done: true, notifyUids: [], changed: false };
    }
    let claimId: string | null = null;
    if (inbox.oid) {
      claimId =
        storage.sql
          .exec<{ claim: string }>('SELECT claim FROM orders WHERE oid = ?', inbox.oid)
          .toArray()[0]?.claim ?? null;
    }
    if (!claimId && inbox.pid) {
      claimId =
        storage.sql
          .exec<{ claim: string }>('SELECT claim FROM payments WHERE pid = ?', inbox.pid)
          .toArray()[0]?.claim ?? null;
    }
    if (!claimId && inbox.pid) {
      try {
        const pay = await gateway.fetchPayment(inbox.pid);
        if (pay.order_id) {
          claimId =
            storage.sql
              .exec<{ claim: string }>('SELECT claim FROM orders WHERE oid = ?', pay.order_id)
              .toArray()[0]?.claim ?? null;
        }
      } catch (err) {
        return {
          done: false,
          retryReason: err instanceof Error ? err.message : 'ORPHAN_FETCH_FAILED',
          notifyUids: [],
          changed: false,
        };
      }
    }
    if (!claimId) {
      return { done: false, retryReason: 'ORDER_NOT_BOUND_YET', notifyUids: [], changed: false };
    }
    storage.transactionSync(() => {
      enqueueJobInTx(storage.sql, 'VERIFY', claimId!, now());
    });
    return { done: true, notifyUids: [], changed: false };
  }

  const orderRow = storage.sql
    .exec<OrderRow>(
      'SELECT claim, receipt, oid, state, amount, currency, created_ms, updated_ms FROM orders WHERE claim = ?',
      target,
    )
    .toArray()[0];

  if (!orderRow) return { done: true, notifyUids: [], changed: false };
  if (!orderRow.oid) {
    if (orderRow.state === 'UNKNOWN') {
      return reconcileUnknownOrder(storage, gateway, orderRow, startedMs);
    }
    return { done: true, notifyUids: [], changed: false };
  }

  let observedMs: number | undefined;
  // Timestamp the authenticated payment response independently of the order response.
  let order: ProviderOrder;
  let payments: Awaited<ReturnType<PaymentGatewayAdapter['fetchOrderPayments']>>;
  try {
    [order, payments] = await Promise.all([
      gateway.fetchOrder(orderRow.oid),
      gateway.fetchOrderPayments(orderRow.oid).then((rows) => {
        observedMs = now();
        return rows;
      }),
    ]);
  } catch (err) {
    return {
      done: false,
      retryReason: err instanceof Error ? err.message : 'PROVIDER_FETCH_FAILED',
      notifyUids: [],
      changed: false,
    };
  }

  // Pre-generate UUIDs before synchronous transaction
  const candidateTicketIds: Record<string, string> = {};
  const candidateRefundIdems: Record<string, string> = {};
  for (const p of payments) {
    candidateTicketIds[p.id] = crypto.randomUUID();
    candidateRefundIdems[p.id] = crypto.randomUUID();
  }

  return storage.transactionSync(() => {
    const nowMs = now();
    const due = processDueClaimsInTx(storage.sql, nowMs);
    const outcome = applyProviderEvidenceInTx(storage.sql, {
      claimId: target,
      order,
      payments,
      candidateTicketIds,
      candidateRefundIdems,
      nowMs,
      observedMs,
    });
    const claim = getClaimById(storage.sql, target);
    if (claim?.until_ms != null) {
      if (claim.state === 'CHECKING') {
        scheduleCheckingMilestonesInTx(storage.sql, target, claim.until_ms, nowMs + 1);
      } else if (claim.state === 'EXPIRED') {
        const cutoff = claim.until_ms + VERIFY_WINDOW_MS;
        const next = FOLLOW_UP_MS.find((offset) => cutoff + offset > nowMs);
        if (next !== undefined && !outcome.needsRetry) {
          enqueueJobInTx(storage.sql, 'RECHECK', target, cutoff + next, true);
        }
      }
    }
    return {
      done: !outcome.needsRetry,
      retryReason: outcome.needsRetry ? 'PAYMENT_STILL_AUTHORIZED' : undefined,
      notifyUids: [...outcome.notifyUids, ...due.expiredUids, ...due.promotedUids],
      changed: outcome.changed || due.changed,
    };
  });
}

export async function runRefundJob(
  storage: ReconcileStorage,
  gateway: PaymentGatewayAdapter,
  pid: string,
  nowMs: number,
): Promise<ReconcileResult> {
  const refundRow = storage.sql
    .exec<RefundRow>(
      'SELECT pid, idem, rid, reason, amount, state, updated_ms FROM refunds WHERE pid = ?',
      pid,
    )
    .toArray()[0];

  if (!refundRow) return { done: true, notifyUids: [], changed: false };
  if (refundRow.state === 'PROCESSED' || refundRow.state === 'REVIEW') {
    return { done: true, notifyUids: [], changed: false };
  }

  const payRow = storage.sql
    .exec<PaymentRow>(
      'SELECT pid, claim, status, amount, currency, created_s, proof_ms, proof_kind, seen_ms, captured_ms, refunded FROM payments WHERE pid = ?',
      pid,
    )
    .toArray()[0];
  if (!payRow) return { done: true, notifyUids: [], changed: false };

  const claim = getClaimById(storage.sql, payRow.claim);
  const receipt = refundReceipt(refundRow.idem);

  // Step 1: Always inspect provider payment and existing refunds first!
  let payment;
  let existingRefunds;
  try {
    [payment, existingRefunds] = await Promise.all([
      gateway.fetchPayment(pid),
      gateway.fetchPaymentRefunds(pid),
    ]);
  } catch (err) {
    return {
      done: false,
      retryReason: err instanceof Error ? err.message : 'REFUND_PRECHECK_FAILED',
      notifyUids: [],
      changed: false,
    };
  }

  const matchingRefund = existingRefunds.find((r) => r.receipt === receipt);
  if (matchingRefund) {
    storage.transactionSync(() => {
      if (matchingRefund.status === 'processed') {
        storage.sql.exec(
          "UPDATE refunds SET rid = ?, state = 'PROCESSED', updated_ms = ? WHERE pid = ?",
          matchingRefund.id,
          nowMs,
          pid,
        );
        storage.sql.exec(
          "UPDATE payments SET refunded = ?, status = 'refunded', seen_ms = ? WHERE pid = ?",
          Math.max(payRow.refunded, matchingRefund.amount),
          nowMs,
          pid,
        );
      } else if (matchingRefund.status === 'failed') {
        storage.sql.exec(
          "UPDATE refunds SET rid = ?, state = 'REVIEW', updated_ms = ? WHERE pid = ?",
          matchingRefund.id,
          nowMs,
          pid,
        );
        openOrReopenCase(
          storage.sql,
          `REFUND_FAILED:${pid}`,
          'REFUND_REVIEW',
          pid,
          nowMs,
          'Provider reported refund failed; manual review required.',
        );
      } else {
        storage.sql.exec(
          "UPDATE refunds SET rid = ?, state = 'SENT', updated_ms = ? WHERE pid = ?",
          matchingRefund.id,
          nowMs,
          pid,
        );
      }
      bumpRev(storage.sql);
    });
    return {
      done: matchingRefund.status === 'processed' || matchingRefund.status === 'failed',
      retryReason: matchingRefund.status === 'processed' ? undefined : 'REFUND_PENDING_PROCESSING',
      notifyUids: claim ? [claim.uid] : [],
      changed: true,
    };
  }

  // If payment already has unexpected refund amount or is not captured -> REVIEW, never send blind second refund!
  if (
    !payment.captured ||
    payment.amount !== TICKET_AMOUNT_PAISE ||
    payment.currency !== TICKET_CURRENCY ||
    payment.amount_refunded > 0 ||
    existingRefunds.length > 0
  ) {
    storage.transactionSync(() => {
      storage.sql.exec(
        "UPDATE refunds SET state = 'REVIEW', updated_ms = ? WHERE pid = ?",
        nowMs,
        pid,
      );
      openOrReopenCase(
        storage.sql,
        `REFUND_ANOMALY:${pid}`,
        'REFUND_REVIEW',
        pid,
        nowMs,
        'Unexpected payment or existing refund state blocked automatic refund dispatch.',
      );
      bumpRev(storage.sql);
    });
    return { done: true, notifyUids: claim ? [claim.uid] : [], changed: true };
  }

  // Guard: never refund a payment that actually issued an unrevoked ticket!
  const winningTicket = storage.sql
    .exec<{ id: string; revoked_ms: number | null }>(
      'SELECT id, revoked_ms FROM tickets WHERE pid = ?',
      pid,
    )
    .toArray()[0];
  if (winningTicket && winningTicket.revoked_ms === null) {
    storage.transactionSync(() => {
      storage.sql.exec(
        "UPDATE refunds SET state = 'REVIEW', updated_ms = ? WHERE pid = ?",
        nowMs,
        pid,
      );
      openOrReopenCase(
        storage.sql,
        `REFUND_WINNING_GUARD:${pid}`,
        'REFUND_REVIEW',
        pid,
        nowMs,
        'Blocked automatic refund because this payment owns an active ticket.',
      );
    });
    return { done: true, notifyUids: [], changed: false };
  }

  // Step 2: Issue idempotent refund with persisted UUID key and identical body
  let created;
  try {
    created = await gateway.createRefund({
      paymentId: pid,
      amount: TICKET_AMOUNT_PAISE,
      receipt,
      idempotencyKey: refundRow.idem,
    });
  } catch (err) {
    storage.transactionSync(() => {
      writeAudit(storage.sql, nowMs, 'system', 'REFUND_DISPATCH_RETRY', pid, {
        status: err instanceof RazorpayHttpError ? err.status : 0,
      });
    });
    return {
      done: false,
      retryReason: err instanceof Error ? err.message : 'REFUND_DISPATCH_FAILED',
      notifyUids: [],
      changed: false,
    };
  }

  storage.transactionSync(() => {
    const state =
      created.status === 'processed'
        ? 'PROCESSED'
        : created.status === 'failed'
          ? 'REVIEW'
          : 'SENT';
    storage.sql.exec(
      'UPDATE refunds SET rid = ?, state = ?, updated_ms = ? WHERE pid = ?',
      created.id,
      state,
      nowMs,
      pid,
    );
    if (created.status === 'processed') {
      storage.sql.exec(
        "UPDATE payments SET refunded = ?, status = 'refunded', seen_ms = ? WHERE pid = ?",
        Math.max(payRow.refunded, created.amount),
        nowMs,
        pid,
      );
    } else if (created.status === 'failed') {
      openOrReopenCase(
        storage.sql,
        `REFUND_FAILED:${pid}`,
        'REFUND_REVIEW',
        pid,
        nowMs,
        'Refund creation returned failed status.',
      );
    }
    writeAudit(storage.sql, nowMs, 'system', `REFUND_${state}`, pid, {
      rid: created.id,
      receipt,
    });
    bumpRev(storage.sql);
  });

  return {
    done: created.status === 'processed' || created.status === 'failed',
    retryReason: created.status === 'processed' ? undefined : 'REFUND_AWAITING_PROCESSED',
    notifyUids: claim ? [claim.uid] : [],
    changed: true,
  };
}

export function beginOrderCreationInTx(
  sql: SqlExec,
  claimId: string,
  uid: string,
  nowMs: number,
): OrderRow {
  const existing = sql
    .exec<OrderRow>(
      'SELECT claim, receipt, oid, state, amount, currency, created_ms, updated_ms FROM orders WHERE claim = ?',
      claimId,
    )
    .toArray()[0];
  if (existing) return existing;

  const receipt = claimReceipt(claimId);
  sql.exec(
    `INSERT INTO orders(claim, receipt, oid, state, amount, currency, created_ms, updated_ms)
     VALUES(?, ?, NULL, 'CREATING', ?, ?, ?, ?)`,
    claimId,
    receipt,
    TICKET_AMOUNT_PAISE,
    TICKET_CURRENCY,
    nowMs,
    nowMs,
  );
  enqueueJobInTx(sql, 'ORDER', claimId, nowMs);
  writeAudit(sql, nowMs, uid, 'ORDER_CREATED_OUTBOX', claimId, { receipt });
  return sql
    .exec<OrderRow>(
      'SELECT claim, receipt, oid, state, amount, currency, created_ms, updated_ms FROM orders WHERE claim = ?',
      claimId,
    )
    .one();
}
