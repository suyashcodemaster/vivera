import { PROVIDER_ID_RE } from '../src/shared/validation.ts';
import { openOrReopenCase, writeAudit } from './audit.ts';
import type { SqlExec } from './db.ts';
import { HttpError } from './headers.ts';
import { enqueueJobInTx } from './inventory.ts';
import { sha256Hex } from './limits.ts';
import { verifyWebhookSignature } from './razorpay.ts';

const ALLOWED_WEBHOOK_EVENTS = new Set([
  'payment.authorized',
  'payment.captured',
  'payment.failed',
  'order.paid',
  'refund.created',
  'refund.processed',
  'refund.failed',
]);

export interface ParsedWebhook {
  eid: string;
  missingEventId: boolean;
  kind: string;
  digest: string;
  accountId: string | null;
  oid: string | null;
  pid: string | null;
  rid: string | null;
  eventS: number | null;
  amount: number | null;
  currency: string | null;
}

export async function authenticateAndParseWebhook(
  rawBody: Uint8Array,
  signature: string | null,
  eventIdHeader: string | null,
  webhookSecret: string | undefined,
  expectedAccountId: string | undefined,
): Promise<ParsedWebhook> {
  if (!webhookSecret) {
    throw new HttpError('SERVICE_UNAVAILABLE', 'Webhook secret not configured.', 503);
  }
  if (!signature || !(await verifyWebhookSignature(webhookSecret, rawBody, signature.trim()))) {
    throw new HttpError('UNAUTHORIZED', 'Invalid webhook signature.', 401);
  }

  const digest = await sha256Hex(rawBody);
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody)) as Record<
      string,
      unknown
    >;
  } catch {
    throw new HttpError('BAD_REQUEST', 'Invalid webhook JSON.', 400);
  }

  const kind = typeof json.event === 'string' ? json.event : 'unknown';
  const accountId = typeof json.account_id === 'string' ? json.account_id : null;
  const eventS =
    typeof json.created_at === 'number' && Number.isInteger(json.created_at)
      ? json.created_at
      : null;

  const payload = (json.payload ?? {}) as Record<string, { entity?: Record<string, unknown> }>;
  const payEntity = payload.payment?.entity;
  const ordEntity = payload.order?.entity;
  const refEntity = payload.refund?.entity;

  const rawOid =
    (typeof payEntity?.order_id === 'string' ? payEntity.order_id : null) ??
    (typeof ordEntity?.id === 'string' ? ordEntity.id : null);
  const rawPid =
    (typeof payEntity?.id === 'string' ? payEntity.id : null) ??
    (typeof refEntity?.payment_id === 'string' ? refEntity.payment_id : null);
  const rawRid = typeof refEntity?.id === 'string' ? refEntity.id : null;

  const oid = rawOid && PROVIDER_ID_RE.test(rawOid) ? rawOid : null;
  const pid = rawPid && PROVIDER_ID_RE.test(rawPid) ? rawPid : null;
  const rid = rawRid && PROVIDER_ID_RE.test(rawRid) ? rawRid : null;

  const amount =
    typeof payEntity?.amount === 'number'
      ? payEntity.amount
      : typeof refEntity?.amount === 'number'
        ? refEntity.amount
        : typeof ordEntity?.amount === 'number'
          ? ordEntity.amount
          : null;
  const currency =
    typeof payEntity?.currency === 'string'
      ? payEntity.currency
      : typeof ordEntity?.currency === 'string'
        ? ordEntity.currency
        : null;

  const cleanEid = eventIdHeader?.trim() ?? '';
  const missingEventId = cleanEid.length === 0 || cleanEid.length > 120;
  const eid = missingEventId ? `nodigest:${digest}` : cleanEid;

  // Note: account mismatch is handled during durable persistence (quarantined without mutating/refunding another project)
  if (expectedAccountId && accountId && accountId !== expectedAccountId) {
    return {
      eid,
      missingEventId,
      kind: `FOREIGN_ACCOUNT:${kind}`,
      digest,
      accountId,
      oid,
      pid,
      rid,
      eventS,
      amount,
      currency,
    };
  }

  return {
    eid,
    missingEventId,
    kind,
    digest,
    accountId,
    oid,
    pid,
    rid,
    eventS,
    amount,
    currency,
  };
}

export function ingestWebhookInTx(
  sql: SqlExec,
  parsed: ParsedWebhook,
  nowMs: number,
): { duplicate: boolean; quarantined: boolean; claimId: string | null } {
  const existing = sql
    .exec<{ eid: string; digest: string; state: string }>(
      'SELECT eid, digest, state FROM inbox WHERE eid = ?',
      parsed.eid,
    )
    .toArray()[0];

  if (existing) {
    if (existing.digest === parsed.digest) {
      return { duplicate: true, quarantined: existing.state === 'REVIEW', claimId: null };
    }
    // Same event ID with DIFFERENT digest -> quarantine collision!
    sql.exec("UPDATE inbox SET state = 'REVIEW' WHERE eid = ?", parsed.eid);
    openOrReopenCase(
      sql,
      `WEBHOOK_COLLISION:${parsed.eid}`,
      'WEBHOOK_COLLISION',
      parsed.eid,
      nowMs,
      'Duplicate x-razorpay-event-id arrived with a different body digest.',
    );
    writeAudit(sql, nowMs, 'razorpay', 'WEBHOOK_COLLISION', parsed.eid, { kind: parsed.kind });
    return { duplicate: false, quarantined: true, claimId: null };
  }

  // Foreign account or missing event ID or unknown event type -> quarantine safely, return 204
  if (parsed.kind.startsWith('FOREIGN_ACCOUNT:')) {
    sql.exec(
      `INSERT INTO inbox(eid, kind, digest, oid, pid, rid, event_s, received_ms, state)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'REVIEW')`,
      parsed.eid,
      parsed.kind.slice(0, 64),
      parsed.digest,
      parsed.oid,
      parsed.pid,
      parsed.rid,
      parsed.eventS,
      nowMs,
    );
    writeAudit(sql, nowMs, 'razorpay', 'WEBHOOK_FOREIGN_ACCOUNT', parsed.eid, {
      kind: parsed.kind,
    });
    return { duplicate: false, quarantined: true, claimId: null };
  }

  if (parsed.missingEventId) {
    sql.exec(
      `INSERT INTO inbox(eid, kind, digest, oid, pid, rid, event_s, received_ms, state)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'REVIEW')`,
      parsed.eid,
      parsed.kind.slice(0, 64),
      parsed.digest,
      parsed.oid,
      parsed.pid,
      parsed.rid,
      parsed.eventS,
      nowMs,
    );
    openOrReopenCase(
      sql,
      `WEBHOOK_NO_ID:${parsed.digest.slice(0, 16)}`,
      'WEBHOOK_QUARANTINE',
      parsed.eid,
      nowMs,
      'Signed webhook arrived without a usable x-razorpay-event-id header.',
    );
    return { duplicate: false, quarantined: true, claimId: null };
  }

  if (!ALLOWED_WEBHOOK_EVENTS.has(parsed.kind)) {
    sql.exec(
      `INSERT INTO inbox(eid, kind, digest, oid, pid, rid, event_s, received_ms, state)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'DONE')`,
      parsed.eid,
      parsed.kind.slice(0, 64),
      parsed.digest,
      parsed.oid,
      parsed.pid,
      parsed.rid,
      parsed.eventS,
      nowMs,
    );
    return { duplicate: false, quarantined: false, claimId: null };
  }

  sql.exec(
    `INSERT INTO inbox(eid, kind, digest, oid, pid, rid, event_s, received_ms, state)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'NEW')`,
    parsed.eid,
    parsed.kind,
    parsed.digest,
    parsed.oid,
    parsed.pid,
    parsed.rid,
    parsed.eventS,
    nowMs,
  );

  // Resolve target claim from order ID or payment ID
  let claimId: string | null = null;
  if (parsed.oid) {
    const o = sql
      .exec<{ claim: string }>('SELECT claim FROM orders WHERE oid = ?', parsed.oid)
      .toArray()[0];
    claimId = o?.claim ?? null;
  }
  if (!claimId && parsed.pid) {
    const p = sql
      .exec<{ claim: string }>('SELECT claim FROM payments WHERE pid = ?', parsed.pid)
      .toArray()[0];
    claimId = p?.claim ?? null;
  }

  if (claimId) {
    enqueueJobInTx(sql, 'VERIFY', claimId, nowMs);
  } else if (parsed.oid || parsed.pid) {
    // Order may still be in CREATING/UNKNOWN; enqueue recheck by oid/pid
    enqueueJobInTx(sql, 'RECHECK', `orphan:${parsed.eid}`, nowMs + 2_000);
  }

  writeAudit(sql, nowMs, 'razorpay', 'WEBHOOK_ACCEPTED', parsed.eid, {
    kind: parsed.kind,
    oid: parsed.oid,
    pid: parsed.pid,
    claimId,
  });

  return { duplicate: false, quarantined: false, claimId };
}
