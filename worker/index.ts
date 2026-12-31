import { z } from 'zod';
import {
  HEX_64_RE,
  PROVIDER_ID_RE,
  QR_MAX_LEN,
  REF_RE,
  sanitizeDisplayName,
  UUID_V4_RE,
} from '../src/shared/validation.ts';
import { labelToSeat } from '../src/shared/seat.ts';
import type { AdminSearchView, Gate, OfflineEventDto, SalesState } from '../src/shared/contract.ts';
import type { Env, IdentityAdapter, VerifiedIdentity } from './db.ts';
import { REHEARSAL_NAME, ViveraEvent } from './event.ts';
import { apiSecurityHeaders, HttpError, jsonErr, jsonOk, mapHttpError } from './headers.ts';
import {
  buildSessionCookie,
  clearSessionCookie,
  extractBearerToken,
  extractSessionCookie,
  FirebaseIdentityAdapter,
} from './identity.ts';
import {
  assertExactOrigin,
  assertViveraHeader,
  commandFingerprint,
  enforceRateLimit,
  MAX_SYNC_BODY,
  MAX_WEBHOOK_BODY,
  readBytesBounded,
  readJsonBounded,
  readOptionalEmptyJson,
  sha256Hex,
} from './limits.ts';
import { authorizeReview, REVIEW_NAME } from './review.ts';
import { authenticateAndParseWebhook } from './webhook.ts';

export { ViveraEvent };

const EVENT_OBJECT_NAME = 'vivera-v1';

const HoldSchema = z.object({ seat: z.string().min(3).max(4) }).strict();
const QueueSchema = z.object({ acceptAnySeat: z.literal(true) }).strict();
const OrderSchema = z.object({ claimId: z.string().regex(UUID_V4_RE) }).strict();
const VerifySchema = z
  .object({
    claimId: z.string().regex(UUID_V4_RE),
    razorpay_order_id: z.string().regex(PROVIDER_ID_RE),
    razorpay_payment_id: z.string().regex(PROVIDER_ID_RE),
    razorpay_signature: z.string().regex(HEX_64_RE),
  })
  .strict();
const RecoverSchema = z.object({ claimId: z.string().regex(UUID_V4_RE) }).strict();
const ProfileSchema = z.object({ name: z.string().min(1).max(60) }).strict();
const ReviewDoorsSchema = z
  .object({ ifRev: z.number().int().nonnegative(), doors: z.boolean() })
  .strict();
const ScanSchema = z
  .object({
    eid: z.string().regex(UUID_V4_RE),
    gate: z.union([z.literal(1), z.literal(2)]),
    qr: z.string().min(1).max(QR_MAX_LEN),
  })
  .strict();
const DeskSchema = z
  .object({
    eid: z.string().regex(UUID_V4_RE),
    ref: z.string().regex(REF_RE),
    gate: z.union([z.literal(1), z.literal(2)]),
    checked: z.literal(true),
    reason: z.string().trim().min(3).max(160),
  })
  .strict();
const AdminSearchSchema = z
  .object({
    view: z.enum(['transactions', 'attendees', 'audit', 'cases']),
    q: z.string().max(80).optional(),
    filter: z.string().max(40).optional(),
    after: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    detailId: z.string().max(128).optional(),
  })
  .strict();
const AdminExportSchema = z
  .object({
    view: z.enum(['attendees', 'transactions']),
  })
  .strict();
const AdminSettingsSchema = z
  .object({
    ifRev: z.number().int().min(1),
    sales: z.enum(['PREVIEW', 'OPEN', 'PAUSED', 'FINAL']).optional(),
    doors: z.boolean().optional(),
    domain: z.string().max(253).nullable().optional(),
  })
  .strict();
const AdminCloseQueueSchema = z.object({ reason: z.string().trim().min(3).max(120) }).strict();
const AdminStaffSchema = z
  .object({ gate: z.union([z.literal(1), z.literal(2), z.null()]) })
  .strict();
const AdminReconcileSchema = z.object({ claimId: z.string().regex(UUID_V4_RE) }).strict();
const AdminCaseCreateSchema = z
  .object({
    ref: z.string().regex(REF_RE),
    kind: z.literal('ENTRY_DISPUTE'),
    note: z.string().trim().min(3).max(240),
  })
  .strict();
const AdminCaseResolveSchema = z
  .object({
    key: z.string().min(3).max(160),
    note: z.string().trim().min(3).max(240),
  })
  .strict();
const LoanCreateSchema = z
  .object({
    gate: z.union([z.literal(1), z.literal(2)]),
    deviceKey: z.record(z.string(), z.unknown()),
  })
  .strict();
const LoanManifestSchema = z
  .object({
    nonce: z.string().regex(UUID_V4_RE),
    issuedMs: z.number().int(),
    signature: z.string().min(40).max(120),
  })
  .strict();
const OfflineEventSchema = z
  .object({
    eid: z.string().regex(UUID_V4_RE),
    loanId: z.string().regex(UUID_V4_RE),
    seq: z.number().int().min(1),
    ticketId: z.string().regex(UUID_V4_RE).nullable(),
    gate: z.union([z.literal(1), z.literal(2)]),
    decision: z.enum([
      'ADMIT',
      'WRONG_GATE',
      'ALREADY',
      'INVALID',
      'REVOKED',
      'REVIEW',
      'CLOSED',
      'GATE_LOCKED',
      'NO_CONNECTION',
    ]),
    wallMs: z.number().int(),
    offsetMs: z.number().int(),
    uptimeMs: z.number().int().min(0),
    bootId: z.string().min(1).max(64),
  })
  .strict();
const LoanSyncSchema = z
  .object({
    from: z.number().int().min(1),
    events: z.array(OfflineEventSchema).max(25),
    signature: z.string().min(40).max(120),
  })
  .strict();
const LoanReturnSchema = z
  .object({
    finalSeq: z.number().int().min(0),
    signature: z.string().min(40).max(120),
  })
  .strict();

function getStub(env: Env, name = EVENT_OBJECT_NAME): DurableObjectStub<ViveraEvent> {
  const id = env.EVENT.idFromName(name);
  return env.EVENT.get(id, { locationHint: 'apac' }) as DurableObjectStub<ViveraEvent>;
}

function parseOrThrow<T>(schema: z.ZodType<T>, raw: unknown): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const fields: Record<string, string> = {};
    for (const issue of res.error.issues.slice(0, 5)) {
      const k = issue.path.join('.') || 'body';
      fields[k] = issue.message;
    }
    throw new HttpError('UNPROCESSABLE', 'Invalid request payload.', 422, { fields });
  }
  return res.data;
}

function requireIdempotencyKey(request: Request): string {
  const raw = request.headers.get('Idempotency-Key')?.trim() ?? '';
  if (!UUID_V4_RE.test(raw)) {
    throw new HttpError('BAD_REQUEST', 'Valid UUIDv4 Idempotency-Key header is required.', 400);
  }
  return raw.toLowerCase();
}

export interface RouterDeps {
  createIdentity?: (env: Env) => IdentityAdapter | null;
  nowMs?: () => number;
  allowAvailabilityCache?: boolean;
}

function defaultIdentity(env: Env): IdentityAdapter | null {
  if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_API_KEY) return null;
  return new FirebaseIdentityAdapter(env.FIREBASE_PROJECT_ID, env.FIREBASE_API_KEY);
}

export async function handleApiRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  deps?: RouterDeps,
): Promise<Response> {
  const nowFn = deps?.nowMs ?? (() => Date.now());
  const nowMs = nowFn();
  const requestId = crypto.randomUUID();
  const url = new URL(request.url);
  const review = url.pathname.startsWith('/api/review/');
  const path = review ? '/api/' + url.pathname.slice('/api/review/'.length) : url.pathname;
  let reviewDeadline = 0;
  const method = request.method.toUpperCase();
  // The Pages service binding preserves the public URL. Never allow arbitrary
  // pages.dev previews or use the browser-supplied Origin as the allowlist.
  const origin =
    url.origin === env.PUBLIC_ORIGIN ? env.PUBLIC_ORIGIN : env.APP_ORIGIN || url.origin;
  const identityFactory = deps?.createIdentity ?? defaultIdentity;

  // The opt-in cookie is only a routing hint. It never grants access. Requests
  // marked for a closed rehearsal must not fall back to the public inventory.
  const rehearsal =
    !review &&
    path !== '/api/hooks/payments' &&
    request.headers
      .get('Cookie')
      ?.split(';')
      .some((part) => part.trim() === '__Host-vivera-rehearsal=1');
  const stub = getStub(env, review ? REVIEW_NAME : rehearsal ? REHEARSAL_NAME : EVENT_OBJECT_NAME);

  async function requireAuth(
    elevated = false,
  ): Promise<{ identity: VerifiedIdentity; token: string }> {
    const token = extractSessionCookie(request, review);
    if (!token) {
      throw new HttpError('UNAUTHORIZED', 'Please sign in to continue.', 401);
    }
    const idAdapter = identityFactory(env);
    if (!idAdapter) {
      throw new HttpError('SERVICE_UNAVAILABLE', 'Authentication is not configured.', 503);
    }
    const identity = await idAdapter.verifyToken(token, nowMs);
    if (elevated) {
      const fresh = await idAdapter.lookupAccount(identity.uid, token, nowMs);
      if (!fresh) {
        throw new HttpError(
          'UNAUTHORIZED',
          'Account is disabled or session is no longer valid.',
          401,
        );
      }
      if (fresh.email !== identity.email) {
        identity.email = fresh.email;
      }
    }
    return { identity, token };
  }

  try {
    if (review) {
      const access = await authorizeReview(request, env, path, origin, nowMs);
      if (access instanceof Response) return access;
      reviewDeadline = access;
      if (method === 'GET' && path === '/api/availability') {
        await requireAuth();
        const out = await stub.rpcGetAvailability();
        return jsonOk(out.data, out.nowMs, out.rev);
      }
    }
    if (rehearsal) {
      const deadline = Number(env.REHEARSAL_UNTIL_MS);
      const deny = () => new HttpError('FORBIDDEN', 'Private rehearsal unavailable.', 403);
      if (
        !env.REHEARSAL_UID_SHA256 ||
        !Number.isSafeInteger(deadline) ||
        deadline <= nowMs ||
        deadline - nowMs > 3_600_000 ||
        !env.RAZORPAY_KEY_ID?.startsWith('rzp_test_') ||
        path.startsWith('/api/admin/') ||
        path.startsWith('/api/scans')
      )
        throw deny();
      const token =
        path === '/api/session' && method === 'POST'
          ? extractBearerToken(request)
          : extractSessionCookie(request, review);
      const adapter = identityFactory(env);
      if (!token || !adapter) throw new HttpError('UNAUTHORIZED', 'Sign in to rehearse.', 401);
      const user = await adapter.verifyToken(token, nowMs);
      if (user.uid === env.ADMIN_UID || (await sha256Hex(user.uid)) !== env.REHEARSAL_UID_SHA256)
        throw deny();
      if (path === '/api/rehearsal/evidence' && method === 'GET') {
        return jsonOk(await stub.rpcRehearsalEvidence(user.uid), nowMs, 0);
      }
      if (path === '/api/availability' && method === 'GET') {
        const out = await stub.rpcGetAvailability();
        return jsonOk(out.data, out.nowMs, out.rev, 200, { 'Cache-Control': 'private, no-store' });
      }
    }

    // --- Public health ---
    if (method === 'GET' && path === '/api/health') {
      return jsonOk(
        { ok: true as const, build: env.BUILD_ID ?? 'vivera-v1', testMode: true as const },
        nowMs,
        0,
      );
    }

    // --- Public availability (2s Cache API per location, no cookies) ---
    if (method === 'GET' && path === '/api/availability') {
      const cacheAllowed = deps?.allowAvailabilityCache !== false && typeof caches !== 'undefined';
      const cacheKey = new Request(`${url.origin}/api/availability`, { method: 'GET' });
      if (cacheAllowed) {
        const cache = await caches.open('vivera-public');
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
        const out = await stub.rpcGetAvailability();
        const res = jsonOk(out.data, out.nowMs, out.rev, 200, {
          'Cache-Control': 'public, max-age=2',
        });
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
        return res;
      }
      const out = await stub.rpcGetAvailability();
      return jsonOk(out.data, out.nowMs, out.rev, 200, {
        'Cache-Control': 'public, max-age=2',
      });
    }

    // --- WebSocket upgrade ---
    if (method === 'GET' && path === '/api/live') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        throw new HttpError('BAD_REQUEST', 'Expected WebSocket upgrade.', 400);
      }
      assertExactOrigin(request, origin);
      const token = extractSessionCookie(request, review);
      const internalUrl = new URL('https://vivera.internal/internal/live');
      if (review) {
        const { identity } = await requireAuth();
        internalUrl.searchParams.set('uid', identity.uid);
        internalUrl.searchParams.set('exp', String(Math.min(identity.expiresMs, reviewDeadline)));
      } else if (token) {
        const idAdapter = identityFactory(env);
        if (idAdapter) {
          try {
            const identity = await idAdapter.verifyToken(token, nowMs);
            internalUrl.searchParams.set('uid', identity.uid);
            internalUrl.searchParams.set(
              'exp',
              String(
                rehearsal
                  ? Math.min(identity.expiresMs, Number(env.REHEARSAL_UNTIL_MS))
                  : identity.expiresMs,
              ),
            );
          } catch {
            // Fall back to anonymous public seat stream when cookie is expired
          }
        }
      }
      const internalReq = new Request(internalUrl.toString(), {
        headers: { Upgrade: 'websocket' },
      });
      return stub.fetch(internalReq);
    }

    // --- Session create / destroy ---
    if (method === 'POST' && path === '/api/session') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      await readOptionalEmptyJson(request);
      const token = extractBearerToken(request);
      if (!token) {
        await enforceRateLimit(env.WRITE_LIMIT, 'session:anon-invalid', 15_000);
        throw new HttpError('UNAUTHORIZED', 'Bearer ID token required.', 401);
      }
      const idAdapter = identityFactory(env);
      if (!idAdapter) {
        throw new HttpError('SERVICE_UNAVAILABLE', 'Authentication is not configured.', 503);
      }
      const verified = await idAdapter.verifyToken(token, nowMs);
      await enforceRateLimit(env.WRITE_LIMIT, `session:${verified.uid}`, 10_000);
      const lookedUp = await idAdapter.lookupAccount(verified.uid, token, nowMs);
      if (!lookedUp) {
        throw new HttpError('UNAUTHORIZED', 'Account is disabled or unavailable.', 401);
      }
      const res = await stub.rpcUpsertSession({
        uid: verified.uid,
        email: lookedUp.email,
        name: lookedUp.name || verified.name,
        expiresMs: verified.expiresMs,
      });
      return jsonOk(res.data, res.nowMs, res.rev, 200, {
        'Set-Cookie': buildSessionCookie(token, verified.expiresMs, res.nowMs, review),
      });
    }

    if (method === 'DELETE' && path === '/api/session') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      return new Response(null, {
        status: 204,
        headers: {
          'Set-Cookie': clearSessionCookie(review),
          'Cache-Control': 'private, no-store',
          ...apiSecurityHeaders(),
        },
      });
    }

    // --- Razorpay webhook (no cookies, no Origin, raw body HMAC) ---
    if (method === 'POST' && path === '/api/hooks/payments') {
      const rawBytes = await readBytesBounded(request, MAX_WEBHOOK_BODY);
      const sig = request.headers.get('X-Razorpay-Signature');
      const eid = request.headers.get('x-razorpay-event-id');
      const parsed = await authenticateAndParseWebhook(
        rawBytes,
        sig,
        eid,
        env.RAZORPAY_WEBHOOK_SECRET,
        env.RAZORPAY_ACCOUNT_ID,
      );
      // All inventories use the same merchant. Keep late refunds routable
      // after private access expires, and preserve normal orphan handling.
      if (!(await stub.rpcIngestWebhook(parsed, true))) {
        const privateEvent = getStub(env, REHEARSAL_NAME);
        if (
          !(await privateEvent.rpcIngestWebhook(parsed, true)) &&
          !(await getStub(env, REVIEW_NAME).rpcIngestWebhook(parsed, true))
        ) {
          await stub.rpcIngestWebhook(parsed);
        }
      }
      return new Response(null, {
        status: 204,
        headers: {
          'Cache-Control': 'private, no-store',
          ...apiSecurityHeaders(),
        },
      });
    }

    // --- Authenticated routes ---
    if (method === 'GET' && path === '/api/me') {
      const { identity } = await requireAuth(false);
      await enforceRateLimit(env.READ_LIMIT, `me:${identity.uid}`);
      const res = await stub.rpcGetMe(identity.uid);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (method === 'PATCH' && path === '/api/me') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(false);
      await enforceRateLimit(env.WRITE_LIMIT, `profile:${identity.uid}`);
      const body = parseOrThrow(ProfileSchema, await readJsonBounded(request));
      const cleanName = sanitizeDisplayName(body.name);
      if (!cleanName) {
        throw new HttpError(
          'UNPROCESSABLE',
          'Display name must be 1–60 printable characters.',
          422,
        );
      }
      const fp = await commandFingerprint(identity.uid, method, path, { name: cleanName });
      const res = await stub.rpcUpdateName(identity.uid, cleanName, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (method === 'POST' && path === '/api/holds') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `hold:${identity.uid}`);
      const body = parseOrThrow(HoldSchema, await readJsonBounded(request));
      const seatN = labelToSeat(body.seat);
      if (seatN === null) {
        throw new HttpError('UNPROCESSABLE', 'Invalid seat label. Use A01 through J10.', 422);
      }
      const fp = await commandFingerprint(identity.uid, method, path, {
        seat: body.seat.toUpperCase(),
      });
      const res = await stub.rpcHoldSeat(identity.uid, identity.email, seatN, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev, res.status);
    }

    if (method === 'POST' && path === '/api/queue') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `queue:${identity.uid}`);
      const body = parseOrThrow(QueueSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcJoinQueue(identity.uid, identity.email, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev, res.status);
    }

    const leaveMatch = /^\/api\/queue\/([^/]+)$/.exec(path);
    if (method === 'DELETE' && leaveMatch) {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const claimId = leaveMatch[1];
      if (!UUID_V4_RE.test(claimId)) {
        throw new HttpError('UNPROCESSABLE', 'Invalid queue claim ID.', 422);
      }
      const { identity } = await requireAuth(false);
      await enforceRateLimit(env.WRITE_LIMIT, `leave:${identity.uid}`);
      const fp = await commandFingerprint(identity.uid, method, path, { claimId });
      const res = await stub.rpcLeaveQueue(identity.uid, claimId, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (method === 'POST' && path === '/api/orders') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(false);
      await enforceRateLimit(env.WRITE_LIMIT, `order:${identity.uid}`);
      const body = parseOrThrow(OrderSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcCreateOrGetOrder(identity.uid, body.claimId, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev, res.status);
    }

    if (method === 'POST' && path === '/api/verify') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(false);
      await enforceRateLimit(env.WRITE_LIMIT, `verify:${identity.uid}`);
      const body = parseOrThrow(VerifySchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcVerifyCheckout(identity.uid, body, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev, res.status);
    }

    if (method === 'POST' && path === '/api/recover') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(false);
      await enforceRateLimit(env.WRITE_LIMIT, `recover:${identity.uid}`);
      const body = parseOrThrow(RecoverSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcRecoverClaim(identity.uid, body.claimId, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev, res.status);
    }

    if (method === 'GET' && path === '/api/ticket') {
      const { identity } = await requireAuth(false);
      await enforceRateLimit(env.READ_LIMIT, `ticket:${identity.uid}`);
      const res = await stub.rpcGetTicket(identity.uid);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (review && method === 'GET' && path === '/api/operations') {
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.READ_LIMIT, 'review-ops:' + identity.uid);
      const res = await stub.rpcReviewOperations(identity.uid);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (review && method === 'PATCH' && path === '/api/doors') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, 'review-doors:' + identity.uid);
      const body = parseOrThrow(ReviewDoorsSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcReviewDoors(identity.uid, body, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    // --- Gate scanning ---
    if (method === 'POST' && path === '/api/scans') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.GATE_LIMIT, `scan:${identity.uid}`, 5_000);
      const body = parseOrThrow(ScanSchema, await readJsonBounded(request));
      const res = await stub.rpcScanQr(identity.uid, body);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    // --- Admin routes ---
    if (method === 'POST' && path === '/api/admin/desk') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.GATE_LIMIT, `desk:${identity.uid}`, 5_000);
      const body = parseOrThrow(DeskSchema, await readJsonBounded(request));
      const res = await stub.rpcAdminDeskRedeem(identity.uid, body);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (method === 'GET' && path === '/api/admin/overview') {
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.READ_LIMIT, `admin:${identity.uid}`);
      const res = await stub.rpcAdminOverview(identity.uid);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (method === 'POST' && path === '/api/admin/search') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.READ_LIMIT, `admin-search:${identity.uid}`);
      const body = parseOrThrow(AdminSearchSchema, await readJsonBounded(request));
      const res = await stub.rpcAdminSearch(
        identity.uid,
        body as {
          view: AdminSearchView;
          q?: string;
          filter?: string;
          after?: string;
          limit?: number;
          detailId?: string;
        },
      );
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (method === 'POST' && path === '/api/admin/export') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `admin-export:${identity.uid}`);
      const body = parseOrThrow(AdminExportSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcAdminExportCsv(identity.uid, body.view, idem, fp);
      return new Response(res.csv, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="vivera-${body.view}-test.csv"`,
          'Cache-Control': 'private, no-store',
          ...apiSecurityHeaders(),
        },
      });
    }

    if (method === 'PATCH' && path === '/api/admin/settings') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `admin-settings:${identity.uid}`);
      const body = parseOrThrow(AdminSettingsSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcAdminUpdateSettings(
        identity.uid,
        body as { ifRev: number; sales?: SalesState; doors?: boolean; domain?: string | null },
        idem,
        fp,
      );
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (method === 'POST' && path === '/api/admin/queue/close') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `admin-closeq:${identity.uid}`);
      const body = parseOrThrow(AdminCloseQueueSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcAdminCloseQueue(identity.uid, body.reason, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev, 202);
    }

    const staffMatch = /^\/api\/admin\/staff\/([^/]+)$/.exec(path);
    if (method === 'PUT' && staffMatch) {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const targetUid = decodeURIComponent(staffMatch[1]);
      if (!targetUid || targetUid.length > 128) {
        throw new HttpError('UNPROCESSABLE', 'Invalid target UID.', 422);
      }
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `admin-staff:${identity.uid}`);
      const body = parseOrThrow(AdminStaffSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, {
        targetUid,
        gate: body.gate,
      });
      const res = await stub.rpcAdminSetStaffGate(
        identity.uid,
        targetUid,
        body.gate as Gate | null,
        idem,
        fp,
      );
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    if (method === 'POST' && path === '/api/admin/reconcile') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `admin-reconcile:${identity.uid}`);
      const body = parseOrThrow(AdminReconcileSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcAdminReconcile(identity.uid, body.claimId, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev, 202);
    }

    if (method === 'POST' && path === '/api/admin/cases') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `admin-case:${identity.uid}`);
      const body = parseOrThrow(AdminCaseCreateSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcAdminCreateCase(identity.uid, body, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev, 201);
    }

    if (method === 'POST' && path === '/api/admin/cases/resolve') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `admin-case-res:${identity.uid}`);
      const body = parseOrThrow(AdminCaseResolveSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcAdminResolveCase(identity.uid, body, idem, fp);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    // --- Offline custody routes ---
    if (method === 'POST' && path === '/api/admin/loans') {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const idem = requireIdempotencyKey(request);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `admin-loan:${identity.uid}`);
      const body = parseOrThrow(LoanCreateSchema, await readJsonBounded(request));
      const fp = await commandFingerprint(identity.uid, method, path, body);
      const res = await stub.rpcCreateLoan(
        identity.uid,
        { gate: body.gate as Gate, deviceKey: body.deviceKey as JsonWebKey },
        idem,
        fp,
      );
      return jsonOk(res.data, res.nowMs, res.rev, 201);
    }

    const loanManifestMatch = /^\/api\/admin\/loans\/([^/]+)\/manifest$/.exec(path);
    if (method === 'POST' && loanManifestMatch) {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const loanId = loanManifestMatch[1];
      if (!UUID_V4_RE.test(loanId)) throw new HttpError('UNPROCESSABLE', 'Invalid loan ID.', 422);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `loan-manifest:${identity.uid}`);
      const body = parseOrThrow(LoanManifestSchema, await readJsonBounded(request));
      const res = await stub.rpcGetLoanManifest(identity.uid, loanId, body);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    const loanSyncMatch = /^\/api\/admin\/loans\/([^/]+)\/sync$/.exec(path);
    if (method === 'POST' && loanSyncMatch) {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const loanId = loanSyncMatch[1];
      if (!UUID_V4_RE.test(loanId)) throw new HttpError('UNPROCESSABLE', 'Invalid loan ID.', 422);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.GATE_LIMIT, `loan-sync:${identity.uid}`, 5_000);
      const body = parseOrThrow(LoanSyncSchema, await readJsonBounded(request, MAX_SYNC_BODY));
      const res = await stub.rpcSyncLoan(identity.uid, loanId, {
        from: body.from,
        events: body.events as OfflineEventDto[],
        signature: body.signature,
      });
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    const loanReturnMatch = /^\/api\/admin\/loans\/([^/]+)\/return$/.exec(path);
    if (method === 'POST' && loanReturnMatch) {
      assertExactOrigin(request, origin);
      assertViveraHeader(request);
      const loanId = loanReturnMatch[1];
      if (!UUID_V4_RE.test(loanId)) throw new HttpError('UNPROCESSABLE', 'Invalid loan ID.', 422);
      const { identity } = await requireAuth(true);
      await enforceRateLimit(env.WRITE_LIMIT, `loan-return:${identity.uid}`);
      const body = parseOrThrow(LoanReturnSchema, await readJsonBounded(request));
      const res = await stub.rpcReturnLoan(identity.uid, loanId, body);
      return jsonOk(res.data, res.nowMs, res.rev);
    }

    return jsonErr('NOT_FOUND', 'API route not found.', nowMs, requestId, 404);
  } catch (err) {
    return mapHttpError(err, nowFn(), requestId);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleApiRequest(request, env, ctx);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  },
};
