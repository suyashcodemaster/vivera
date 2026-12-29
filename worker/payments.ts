import { EVENT_SLUG } from '../src/event.ts';
import { evaluateEventSecond, VERIFY_WINDOW_MS } from '../src/shared/clock.ts';
import { idSuffix } from '../src/shared/validation.ts';
import { openOrReopenCase, writeAudit } from './audit.ts';
import {
  bumpRev,
  getClaimById,
  type OrderRow,
  type PaymentRow,
  type ProviderOrder,
  type ProviderPayment,
  type RefundRow,
  type SqlExec,
} from './db.ts';
import { enqueueJobInTx } from './inventory.ts';
import { issueTicketInTx } from './tickets.ts';

export const TICKET_AMOUNT_PAISE = 19900;
export const TICKET_CURRENCY = 'INR';

export function claimReceipt(claimId: string): string {
  return `vv_${claimId.replace(/-/g, '')}`;
}

export function refundReceipt(idemUuid: string): string {
  return `vr_${idemUuid.replace(/-/g, '')}`;
}

export function isMatchingProviderOrder(order: ProviderOrder, expectedReceipt: string): boolean {
  return (
    order.receipt === expectedReceipt &&
    order.amount === TICKET_AMOUNT_PAISE &&
    order.currency === TICKET_CURRENCY &&
    order.notes?.event === EVENT_SLUG
  );
}

export function isValidPaymentForOrder(
  payment: ProviderPayment,
  expectedOrderId: string,
): { ok: true } | { ok: false; reason: string } {
  if (payment.order_id !== expectedOrderId) {
    return { ok: false, reason: 'ORDER_ID_MISMATCH' };
  }
  if (payment.amount !== TICKET_AMOUNT_PAISE) {
    return { ok: false, reason: 'AMOUNT_MISMATCH' };
  }
  if (payment.currency !== TICKET_CURRENCY) {
    return { ok: false, reason: 'CURRENCY_MISMATCH' };
  }
  return { ok: true };
}

export interface ProofEvidence {
  proofMs: number;
  proofKind: 'checkout' | 'fetch' | 'webhook';
}

/**
 * Compute the earliest qualifying timely submission proof for a payment ID.
 * `payment.created_at` is NEVER used to prove timely completion.
 */
export function evaluatePaymentProof(
  sql: SqlExec,
  order: OrderRow,
  payment: ProviderPayment,
  untilMs: number,
  serverNowMs: number,
  existing: PaymentRow | undefined,
): { timely: boolean; proof: ProofEvidence | null; anomaly: string | null } {
  const candidates: ProofEvidence[] = [];
  let anomaly: string | null = null;

  if (existing?.proof_ms !== null && existing?.proof_ms !== undefined && existing.proof_kind) {
    if (existing.proof_ms < untilMs) {
      candidates.push({
        proofMs: existing.proof_ms,
        proofKind: existing.proof_kind as ProofEvidence['proofKind'],
      });
    }
  }

  // 1. Checkout signed callback received by authority while now < untilMs
  const checkoutInbox = sql
    .exec<{ received_ms: number }>(
      'SELECT received_ms FROM inbox WHERE eid = ? AND oid = ? AND pid = ?',
      `checkout:${payment.id}`,
      order.oid,
      payment.id,
    )
    .toArray()[0];
  if (checkoutInbox && checkoutInbox.received_ms < untilMs) {
    candidates.push({ proofMs: checkoutInbox.received_ms, proofKind: 'checkout' });
  }

  // 2. Signed webhook qualifying event_s: (event_s + 1) * 1000 <= untilMs
  const webhookRows = sql
    .exec<{
      eid: string;
      kind: string;
      event_s: number | null;
      received_ms: number;
      state: string;
    }>(
      `SELECT eid, kind, event_s, received_ms, state FROM inbox
       WHERE pid = ? AND (oid = ? OR oid IS NULL)
         AND kind IN ('payment.authorized','payment.captured','order.paid')
         AND state != 'REVIEW'`,
      payment.id,
      order.oid,
    )
    .toArray();

  for (const wh of webhookRows) {
    if (wh.received_ms < untilMs) {
      candidates.push({ proofMs: wh.received_ms, proofKind: 'webhook' });
    }
    if (wh.event_s !== null) {
      const verdict = evaluateEventSecond(wh.event_s, order.created_ms, untilMs, serverNowMs);
      if (verdict.status === 'ANOMALY') {
        anomaly = verdict.reason;
      } else if (verdict.status === 'TIMELY') {
        const proofMs = Math.min(wh.received_ms, wh.event_s * 1000);
        candidates.push({ proofMs: Math.min(proofMs, untilMs - 1), proofKind: 'webhook' });
      }
    }
  }

  // 3. Authenticated provider fetch already showing authorized or captured while now < untilMs
  if ((payment.status === 'authorized' || payment.status === 'captured') && serverNowMs < untilMs) {
    candidates.push({ proofMs: serverNowMs, proofKind: 'fetch' });
  }

  if (candidates.length === 0) {
    return { timely: false, proof: null, anomaly };
  }
  candidates.sort((a, b) => a.proofMs - b.proofMs);
  return { timely: true, proof: candidates[0], anomaly };
}

function normalizeProviderStatus(payment: ProviderPayment): PaymentRow['status'] {
  if (payment.amount_refunded >= payment.amount && payment.amount > 0) return 'refunded';
  if (payment.captured && payment.status === 'captured') return 'captured';
  if (payment.status === 'refunded') return 'refunded';
  if (payment.status === 'authorized') return 'authorized';
  if (payment.status === 'failed') return 'failed';
  return 'created';
}

function statusRank(status: PaymentRow['status']): number {
  switch (status) {
    case 'created':
      return 1;
    case 'failed':
      return 1;
    case 'authorized':
      return 2;
    case 'captured':
      return 3;
    case 'refunded':
      return 4;
  }
}

export interface ReductionOutcome {
  confirmedClaim: boolean;
  ticketIssued: boolean;
  refundsQueued: string[];
  revokedTicket: boolean;
  notifyUids: string[];
  changed: boolean;
  needsRetry: boolean;
}

/**
 * Pure synchronous state reducer applied inside `transactionSync` AFTER fresh provider fetch.
 * Guarantees unique fulfillment, timely-proof enforcement, refund queuing, and truthful accounting.
 */
export function applyProviderEvidenceInTx(
  sql: SqlExec,
  params: {
    claimId: string;
    order: ProviderOrder | null;
    payments: ProviderPayment[];
    candidateTicketIds: Record<string, string>;
    candidateRefundIdems: Record<string, string>;
    nowMs: number;
  },
): ReductionOutcome {
  const outcome: ReductionOutcome = {
    confirmedClaim: false,
    ticketIssued: false,
    refundsQueued: [],
    revokedTicket: false,
    notifyUids: [],
    changed: false,
    needsRetry: false,
  };

  const claim = getClaimById(sql, params.claimId);
  const orderRow = sql
    .exec<OrderRow>(
      'SELECT claim, receipt, oid, state, amount, currency, created_ms, updated_ms FROM orders WHERE claim = ?',
      params.claimId,
    )
    .toArray()[0];
  if (!claim || !orderRow || !orderRow.oid) {
    return outcome;
  }

  // Validate provider order consistency if fetched
  let orderFullPaid = false;
  if (params.order) {
    if (
      params.order.id !== orderRow.oid ||
      params.order.receipt !== orderRow.receipt ||
      params.order.amount !== TICKET_AMOUNT_PAISE ||
      params.order.currency !== TICKET_CURRENCY
    ) {
      openOrReopenCase(
        sql,
        `ORDER_MISMATCH:${claim.id}`,
        'ORDER_MISMATCH',
        claim.id,
        params.nowMs,
        'Provider order did not match stored order ID, receipt, amount, or currency.',
      );
      sql.exec(
        "UPDATE orders SET state = 'REVIEW', updated_ms = ? WHERE claim = ?",
        params.nowMs,
        claim.id,
      );
      outcome.changed = true;
      outcome.notifyUids.push(claim.uid);
      return outcome;
    }
    orderFullPaid = params.order.amount_paid === TICKET_AMOUNT_PAISE;
  }

  const untilMs = claim.until_ms ?? claim.created_ms;
  const existingTicket = sql
    .exec<{ id: string; pid: string; revoked_ms: number | null }>(
      'SELECT id, pid, revoked_ms FROM tickets WHERE claim = ?',
      claim.id,
    )
    .toArray()[0];

  const sortedPayments = [...params.payments].sort(
    (a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id),
  );

  for (const p of sortedPayments) {
    const check = isValidPaymentForOrder(p, orderRow.oid);
    if (!check.ok) {
      openOrReopenCase(
        sql,
        `PAY_MISMATCH:${p.id}`,
        'PAYMENT_MISMATCH',
        claim.id,
        params.nowMs,
        `Payment ${idSuffix(p.id)} rejected: ${check.reason}`,
      );
      continue;
    }

    const existingPay = sql
      .exec<PaymentRow>(
        `SELECT pid, claim, status, amount, currency, created_s, proof_ms, proof_kind, seen_ms, captured_ms, refunded
         FROM payments WHERE pid = ?`,
        p.id,
      )
      .toArray()[0];

    // Cross-claim guard
    if (existingPay && existingPay.claim !== claim.id) {
      openOrReopenCase(
        sql,
        `PAY_CROSS_CLAIM:${p.id}`,
        'PAYMENT_MISMATCH',
        p.id,
        params.nowMs,
        'Payment ID already linked to a different claim.',
      );
      continue;
    }

    const observedStatus = normalizeProviderStatus(p);
    const mergedStatus: PaymentRow['status'] =
      existingPay && statusRank(existingPay.status) > statusRank(observedStatus)
        ? existingPay.status
        : observedStatus;
    const mergedRefunded = Math.max(existingPay?.refunded ?? 0, p.amount_refunded ?? 0);
    const isCapturedOrRefunded =
      (p.captured && (p.status === 'captured' || p.status === 'refunded')) ||
      (existingPay?.captured_ms !== null && existingPay?.captured_ms !== undefined);
    const capturedMs =
      existingPay?.captured_ms ??
      (p.captured && (p.status === 'captured' || p.status === 'refunded') ? params.nowMs : null);

    const proofEval = evaluatePaymentProof(sql, orderRow, p, untilMs, params.nowMs, existingPay);
    if (proofEval.anomaly) {
      openOrReopenCase(
        sql,
        `EVENT_TIME_ANOMALY:${p.id}`,
        'TIMING_ANOMALY',
        claim.id,
        params.nowMs,
        `Webhook timestamp anomaly (${proofEval.anomaly}) for payment ${idSuffix(p.id)}.`,
      );
    }

    if (!existingPay) {
      sql.exec(
        `INSERT INTO payments(pid, claim, status, amount, currency, created_s, proof_ms, proof_kind, seen_ms, captured_ms, refunded)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        p.id,
        claim.id,
        mergedStatus,
        p.amount,
        p.currency,
        p.created_at,
        proofEval.proof?.proofMs ?? null,
        proofEval.proof?.proofKind ?? null,
        params.nowMs,
        capturedMs,
        mergedRefunded,
      );
      outcome.changed = true;
    } else if (
      existingPay.status !== mergedStatus ||
      existingPay.refunded !== mergedRefunded ||
      (existingPay.captured_ms === null && capturedMs !== null) ||
      (existingPay.proof_ms === null && proofEval.proof !== null)
    ) {
      sql.exec(
        `UPDATE payments
         SET status = ?, refunded = ?, captured_ms = COALESCE(captured_ms, ?),
             proof_ms = COALESCE(proof_ms, ?), proof_kind = COALESCE(proof_kind, ?), seen_ms = ?
         WHERE pid = ?`,
        mergedStatus,
        mergedRefunded,
        capturedMs,
        proofEval.proof?.proofMs ?? null,
        proofEval.proof?.proofKind ?? null,
        params.nowMs,
        p.id,
      );
      outcome.changed = true;
    }

    // Winning ticket already exists for THIS payment ID
    if (existingTicket && existingTicket.pid === p.id) {
      if (mergedRefunded >= p.amount) {
        // Verified full refund of winning payment!
        if (existingTicket.revoked_ms === null) {
          sql.exec(
            'UPDATE tickets SET revoked_ms = ? WHERE id = ?',
            params.nowMs,
            existingTicket.id,
          );
          outcome.revokedTicket = true;
          outcome.changed = true;
          outcome.notifyUids.push(claim.uid);
        }
        const admitted = sql
          .exec<{ ticket: string }>(
            'SELECT ticket FROM admissions WHERE ticket = ?',
            existingTicket.id,
          )
          .toArray()[0];
        const gate = claim.seat !== null && claim.seat <= 50 ? 1 : 2;
        const activeLoan = sql
          .exec<{ id: string }>('SELECT id FROM loans WHERE gate = ? AND returned_ms IS NULL', gate)
          .toArray()[0];

        if (!admitted && !activeLoan && claim.state === 'CONFIRMED') {
          sql.exec(
            "UPDATE claims SET state = 'VOID', reason = 'REFUNDED_FULL', changed_ms = ? WHERE id = ?",
            params.nowMs,
            claim.id,
          );
          bumpRev(sql);
          writeAudit(sql, params.nowMs, 'system', 'TICKET_VOIDED_REFUND', existingTicket.id, {
            claimId: claim.id,
            pidSuffix: idSuffix(p.id),
          });
        } else if (admitted || activeLoan) {
          // Keep CONFIRMED blocking resale of occupied/loaned seat!
          openOrReopenCase(
            sql,
            `REFUND_OCCUPIED:${existingTicket.id}`,
            activeLoan ? 'REFUND_DURING_LOAN' : 'REFUND_AFTER_ENTRY',
            existingTicket.id,
            params.nowMs,
            activeLoan
              ? 'Winning payment fully refunded while gate list is checked out offline. Supervise gate.'
              : 'Winning payment fully refunded after ticket was admitted. Resale blocked.',
          );
          bumpRev(sql);
        }
        // Mark any refund row as PROCESSED
        sql.exec(
          "UPDATE refunds SET state = 'PROCESSED', updated_ms = ? WHERE pid = ?",
          params.nowMs,
          p.id,
        );
      } else if (mergedRefunded > 0 && mergedRefunded < p.amount) {
        // Unexpected partial refund on issued pass -> block entry with REVIEW, keep seat!
        openOrReopenCase(
          sql,
          `PARTIAL_REFUND:${existingTicket.id}`,
          'PARTIAL_REFUND',
          existingTicket.id,
          params.nowMs,
          `Partial refund (${mergedRefunded} paise) detected on issued ticket. Entry blocked pending review.`,
        );
        outcome.changed = true;
        outcome.notifyUids.push(claim.uid);
      }
      continue;
    }

    // Extra captured payment when a DIFFERENT winning ticket already exists -> compensate losing pid!
    if (existingTicket && existingTicket.pid !== p.id) {
      if (isCapturedOrRefunded && mergedRefunded === 0) {
        ensurePendingRefundInTx(
          sql,
          p.id,
          params.candidateRefundIdems[p.id] ?? crypto.randomUUID(),
          'DUPLICATE_CAPTURE',
          params.nowMs,
        );
        openOrReopenCase(
          sql,
          `DUP_CAPTURE:${p.id}`,
          'DUPLICATE_CAPTURE',
          claim.id,
          params.nowMs,
          `Additional capture ${idSuffix(p.id)} detected for an already fulfilled claim.`,
        );
        outcome.refundsQueued.push(p.id);
        outcome.changed = true;
      } else if (mergedStatus === 'authorized') {
        outcome.needsRetry = true;
      }
      continue;
    }

    // No ticket yet for this claim
    if (p.captured && p.status === 'captured' && mergedRefunded === 0) {
      const canFulfill =
        (claim.state === 'HELD' || claim.state === 'CHECKING') &&
        params.nowMs < untilMs + VERIFY_WINDOW_MS &&
        proofEval.timely &&
        (params.order === null || orderFullPaid);

      if (canFulfill && !proofEval.anomaly) {
        const ticketId = params.candidateTicketIds[p.id] ?? crypto.randomUUID();
        issueTicketInTx(sql, { claimId: claim.id, pid: p.id, ticketId, nowMs: params.nowMs });
        outcome.confirmedClaim = true;
        outcome.ticketIssued = true;
        outcome.changed = true;
        outcome.notifyUids.push(claim.uid);
        // Mark newly issued ticket so subsequent payments in this loop treat themselves as duplicate captures
        return applyRemainingDuplicates(
          sql,
          claim.id,
          p.id,
          sortedPayments,
          params.candidateRefundIdems,
          params.nowMs,
          outcome,
        );
      }

      if (
        params.order !== null &&
        !orderFullPaid &&
        (claim.state === 'HELD' || claim.state === 'CHECKING')
      ) {
        // Provider inconsistency between order.amount_paid and captured payment -> case + retry
        openOrReopenCase(
          sql,
          `ORDER_PAY_INCONSISTENT:${claim.id}`,
          'PAYMENT_MISMATCH',
          claim.id,
          params.nowMs,
          'Payment captured but order amount_paid is not full yet; re-checking.',
        );
        outcome.needsRetry = true;
        continue;
      }

      // Unmatched capture (claim expired, untimely proof, or proof anomaly)
      if (proofEval.anomaly) {
        openOrReopenCase(
          sql,
          `TIMING_ANOMALY:${claim.id}`,
          'TIMING_ANOMALY',
          claim.id,
          params.nowMs,
          `Capture ${idSuffix(p.id)} held for manual review due to timestamp anomaly.`,
        );
        outcome.notifyUids.push(claim.uid);
        continue;
      }

      // Safely queue refund once for verified unmatched full capture
      ensurePendingRefundInTx(
        sql,
        p.id,
        params.candidateRefundIdems[p.id] ?? crypto.randomUUID(),
        claim.state === 'EXPIRED' ? 'LATE_AFTER_EXPIRY' : 'UNTIMELY_CAPTURE',
        params.nowMs,
      );
      outcome.refundsQueued.push(p.id);
      outcome.changed = true;
      outcome.notifyUids.push(claim.uid);
    } else if (mergedStatus === 'authorized') {
      // Do NOT refund merely authorized payments; keep monitoring until captured or reversed.
      outcome.needsRetry = true;
    } else if (mergedStatus === 'refunded') {
      sql.exec(
        "UPDATE refunds SET state = 'PROCESSED', updated_ms = ? WHERE pid = ?",
        params.nowMs,
        p.id,
      );
    } else if (mergedStatus === 'failed') {
      outcome.notifyUids.push(claim.uid);
    }
  }

  // Mark matching inbox records as DONE once processed
  if (orderRow.oid) {
    sql.exec("UPDATE inbox SET state = 'DONE' WHERE oid = ? AND state = 'NEW'", orderRow.oid);
  }

  if (outcome.changed) {
    bumpRev(sql);
  }
  return outcome;
}

function applyRemainingDuplicates(
  sql: SqlExec,
  claimId: string,
  winningPid: string,
  payments: ProviderPayment[],
  candidateRefundIdems: Record<string, string>,
  nowMs: number,
  outcome: ReductionOutcome,
): ReductionOutcome {
  for (const p of payments) {
    if (p.id === winningPid) continue;
    if (p.captured && p.status === 'captured' && p.amount_refunded === 0) {
      ensurePendingRefundInTx(
        sql,
        p.id,
        candidateRefundIdems[p.id] ?? crypto.randomUUID(),
        'DUPLICATE_CAPTURE',
        nowMs,
      );
      openOrReopenCase(
        sql,
        `DUP_CAPTURE:${p.id}`,
        'DUPLICATE_CAPTURE',
        claimId,
        nowMs,
        `Additional capture ${idSuffix(p.id)} detected alongside winning capture.`,
      );
      outcome.refundsQueued.push(p.id);
    }
  }
  sql.exec(
    "UPDATE inbox SET state = 'DONE' WHERE oid = (SELECT oid FROM orders WHERE claim = ?) AND state = 'NEW'",
    claimId,
  );
  return outcome;
}

export function ensurePendingRefundInTx(
  sql: SqlExec,
  pid: string,
  idemUuid: string,
  reason: string,
  nowMs: number,
): RefundRow {
  const existing = sql
    .exec<RefundRow>(
      'SELECT pid, idem, rid, reason, amount, state, updated_ms FROM refunds WHERE pid = ?',
      pid,
    )
    .toArray()[0];
  if (existing) return existing;

  sql.exec(
    `INSERT INTO refunds(pid, idem, rid, reason, amount, state, updated_ms)
     VALUES(?, ?, NULL, ?, ?, 'PENDING', ?)`,
    pid,
    idemUuid,
    reason,
    TICKET_AMOUNT_PAISE,
    nowMs,
  );
  enqueueJobInTx(sql, 'REFUND', pid, nowMs);
  writeAudit(sql, nowMs, 'system', 'REFUND_QUEUED', pid, { reason, amount: TICKET_AMOUNT_PAISE });
  return sql
    .exec<RefundRow>(
      'SELECT pid, idem, rid, reason, amount, state, updated_ms FROM refunds WHERE pid = ?',
      pid,
    )
    .one();
}
