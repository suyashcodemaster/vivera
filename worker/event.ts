import { DurableObject } from 'cloudflare:workers';
import { bytesToBase64Url } from './limits.ts';
import { REVIEW_NAME } from './review.ts';
import { COMMAND_TTL_MS, RECOVER_THROTTLE_MS } from '../src/shared/clock.ts';
import type { AdminSearchView, Gate, OfflineEventDto, SalesState } from '../src/shared/contract.ts';
import { seatToGate, seatToLabel } from '../src/shared/seat.ts';
import { isEmailEligible } from '../src/shared/validation.ts';
import {
  createAdminCaseInTx,
  enqueueAdminReconcileInTx,
  exportAdminCsvInTx,
  getAdminOverviewInTx,
  reviewOperations,
  resolveAdminCaseInTx,
  searchAdminInTx,
  setStaffGateInTx,
  updateSettingsInTx,
} from './admin.ts';
import { writeAudit } from './audit.ts';
import {
  createLoanInTx,
  getManifestForLoan,
  returnLoan,
  syncLoanEvents,
  validateDevicePublicJwk,
} from './custody.ts';
import {
  buildMeDto,
  getAvailabilityDto,
  getClaimById,
  getConfig,
  getQueuePosition,
  getUserByUid,
  resolveRole,
  toClaimDto,
  upsertUserInTx,
  type ActorContext,
  type Env,
  type OrderRow,
  type PaymentGatewayAdapter,
  type SqlExec,
} from './db.ts';
import { processDeskRedeem, processQrScan } from './gate.ts';
import { encodeRpcError, HttpError } from './headers.ts';
import { enqueueJobInTx, holdSeatInTx, processDueClaimsInTx } from './inventory.ts';
import { claimDueJobsInTx, completeJobInTx, computeNextAlarmMs, retryJobInTx } from './jobs.ts';
import { closeQueueBatchInTx, joinQueueInTx, leaveQueueInTx } from './queue.ts';
import { RazorpayGateway, verifyCheckoutSignature } from './razorpay.ts';
import {
  beginOrderCreationInTx,
  runOrderCreationJob,
  runRefundJob,
  runVerifyOrRecheckJob,
} from './reconcile.ts';
import { SCHEMA_001_SQL } from './schema.generated.ts';
import { StreamHub, type SocketAttachment } from './stream.ts';
import { getOwnerTicketDto } from './tickets.ts';
import { ingestWebhookInTx, type ParsedWebhook } from './webhook.ts';

interface CommandPointer {
  kind: string;
  id: string;
  http: number;
  code?: string;
}

function lookupCommand(
  sql: SqlExec,
  uid: string,
  idem: string,
  fingerprint: string,
  nowMs: number,
): CommandPointer | null {
  const row = sql
    .exec<{ fingerprint: string; result: string; expires_ms: number }>(
      'SELECT fingerprint, result, expires_ms FROM commands WHERE uid = ? AND idem = ?',
      uid,
      idem,
    )
    .toArray()[0];
  if (!row) return null;
  if (row.expires_ms <= nowMs) {
    // Expired cache entry; allow cleanup and fresh evaluation (permanent business keys still protect state).
    sql.exec('DELETE FROM commands WHERE uid = ? AND idem = ?', uid, idem);
    return null;
  }
  if (row.fingerprint !== fingerprint) {
    throw new HttpError(
      'KEY_REUSED',
      'Idempotency-Key was already used with a different request payload.',
      409,
    );
  }
  return JSON.parse(row.result) as CommandPointer;
}

function saveCommand(
  sql: SqlExec,
  uid: string,
  idem: string,
  fingerprint: string,
  pointer: CommandPointer,
  nowMs: number,
): void {
  sql.exec(
    'INSERT INTO commands(uid, idem, fingerprint, result, expires_ms) VALUES(?, ?, ?, ?, ?)',
    uid,
    idem,
    fingerprint,
    JSON.stringify(pointer),
    nowMs + COMMAND_TTL_MS,
  );
}

function pruneExpiredCommands(sql: SqlExec, nowMs: number, limit = 200): number {
  const res = sql.exec(
    `DELETE FROM commands WHERE rowid IN (
       SELECT rowid FROM commands WHERE expires_ms <= ? LIMIT ?
     )`,
    nowMs,
    limit,
  );
  return res.rowsWritten;
}

function splitSqlStatements(sqlText: string): string[] {
  const out: string[] = [];
  let current = '';
  let inSingle = false;
  let inComment = false;
  for (let i = 0; i < sqlText.length; i++) {
    const ch = sqlText[i];
    const next = sqlText[i + 1];
    if (inComment) {
      if (ch === '\n') inComment = false;
      continue;
    }
    if (!inSingle && ch === '-' && next === '-') {
      inComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      current += ch;
      if (inSingle && next === "'") {
        current += next;
        i++;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (!inSingle && ch === ';') {
      const stmt = current.trim();
      if (stmt.length > 0) out.push(stmt);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

function runMigrations(storage: { sql: SqlExec; transactionSync<T>(fn: () => T): T }): void {
  storage.sql.exec('PRAGMA foreign_keys = ON');
  storage.sql.exec('CREATE TABLE IF NOT EXISTS schema_version(v INTEGER PRIMARY KEY)');
  const applied = storage.sql
    .exec<{ v: number }>('SELECT v FROM schema_version WHERE v = 1')
    .toArray();
  if (applied.length > 0) {
    return;
  }
  const statements = splitSqlStatements(SCHEMA_001_SQL);
  storage.transactionSync(() => {
    for (const stmt of statements) {
      // Skip duplicate schema_version table creation or handle cleanly via IF NOT EXISTS
      storage.sql.exec(stmt);
    }
  });
}

export const REHEARSAL_NAME = 'vivera-provider-rehearsal-v1';

export class ViveraEvent extends DurableObject<Env> {
  protected readonly stream: StreamHub;
  private alarmScheduleChain: Promise<void> = Promise.resolve();
  private lastAlarmTarget: number | null = null;
  private lastRecoverAtByClaim = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    const rehearsal = ctx.id.name === REHEARSAL_NAME || ctx.id.name === REVIEW_NAME;
    super(
      ctx,
      rehearsal
        ? { ...env, ADMIN_UID: undefined, OFFLINE_GATES: 'false', PASS_KEY: undefined }
        : env,
    );
    this.stream = new StreamHub(ctx);
    ctx.blockConcurrencyWhile(async () => {
      runMigrations(ctx.storage);
      if (rehearsal) {
        // Never inherit the event signing key, staff privileges or admission state.
        let key = await ctx.storage.get<string>('rehearsal-pass-key');
        if (!key) {
          key = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
          await ctx.storage.put('rehearsal-pass-key', key);
        }
        this.env.PASS_KEY = key;
        ctx.storage.sql.exec(
          "UPDATE config SET sales = 'OPEN', doors = 0 WHERE id = 1 AND sales = 'PREVIEW'",
        );
      }
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    });
  }

  protected nowMs(): number {
    return Date.now();
  }

  protected getGateway(): PaymentGatewayAdapter | null {
    if (!this.env.RAZORPAY_KEY_ID || !this.env.RAZORPAY_KEY_SECRET) {
      return null;
    }
    return new RazorpayGateway(this.env.RAZORPAY_KEY_ID, this.env.RAZORPAY_KEY_SECRET);
  }

  private async rpc<T>(fn: () => T | Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      encodeRpcError(err);
    }
  }

  private getStorageAdapter() {
    return {
      sql: this.ctx.storage.sql,
      transactionSync: <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn),
    };
  }

  private async ensureAlarm(
    nowMs: number,
    forceEarlierMs?: number,
    rescueMs?: number,
  ): Promise<void> {
    this.alarmScheduleChain = this.alarmScheduleChain
      .catch(() => {})
      .then(async () => {
        let target = computeNextAlarmMs(this.ctx.storage.sql, nowMs);
        if (this.stream.needsDeferredBroadcast()) {
          const deferredTarget = nowMs + 250;
          target = target === null ? deferredTarget : Math.min(target, deferredTarget);
        }
        if (forceEarlierMs !== undefined) {
          target = target === null ? forceEarlierMs : Math.min(target, forceEarlierMs);
        }
        if (target === null) {
          this.lastAlarmTarget = null;
          return;
        }
        const clamped = Math.max(nowMs + 50, target);
        const current = await this.ctx.storage.getAlarm();
        if (
          current === null ||
          current === rescueMs ||
          clamped < current ||
          (this.lastAlarmTarget !== null && current !== this.lastAlarmTarget)
        ) {
          await this.ctx.storage.setAlarm(clamped);
          this.lastAlarmTarget = clamped;
        }
      });
    await this.alarmScheduleChain;
  }

  private runDueAndNotify(nowMs: number): { remainingDue: boolean; changed: boolean } {
    const due = this.ctx.storage.transactionSync(() =>
      processDueClaimsInTx(this.ctx.storage.sql, nowMs, 20),
    );
    if (due.changed) {
      const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      this.stream.broadcastSnapshot(snap.data, snap.rev, nowMs);
      this.stream.notifyUsers([...due.promotedUids, ...due.expiredUids], snap.rev, nowMs);
    }
    return { remainingDue: due.remainingDue, changed: due.changed };
  }

  private afterMutationNotify(nowMs: number, uids?: Iterable<string>): void {
    const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
    this.stream.broadcastSnapshot(snap.data, snap.rev, nowMs);
    if (uids) {
      this.stream.notifyUsers(uids, snap.rev, nowMs);
    }
  }

  private buildActor(uid: string): ActorContext {
    const user = getUserByUid(this.ctx.storage.sql, uid);
    if (!user) {
      throw new HttpError('UNAUTHORIZED', 'Account session not registered.', 401);
    }
    const { role, gate } = resolveRole(user, this.env.ADMIN_UID);
    return {
      uid: user.uid,
      email: user.email,
      name: user.name,
      role,
      gate,
    };
  }

  private syncVerifiedEmailInTx(
    uid: string,
    currentEmail: string,
    verifiedEmail: string | null,
  ): void {
    if (verifiedEmail && verifiedEmail !== currentEmail) {
      const conflict = this.ctx.storage.sql
        .exec<{ uid: string }>(
          'SELECT uid FROM users WHERE email = ? AND uid != ?',
          verifiedEmail,
          uid,
        )
        .toArray()[0];
      if (conflict) {
        throw new HttpError('CONFLICT', 'Email address is linked to another account.', 409);
      }
      this.ctx.storage.sql.exec('UPDATE users SET email = ? WHERE uid = ?', verifiedEmail, uid);
    }
  }

  private requireAdmin(uid: string): ActorContext {
    const actor = this.buildActor(uid);
    if (actor.role !== 'ADMIN') {
      throw new HttpError('FORBIDDEN', 'Organizer access required.', 403);
    }
    return actor;
  }

  // --- Durable Object HTTP handler used solely for WebSocket upgrades ---
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (
      url.pathname === '/internal/live' &&
      request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
    ) {
      const nowMs = this.nowMs();
      this.runDueAndNotify(nowMs);
      const uid = url.searchParams.get('uid');
      const expRaw = url.searchParams.get('exp');
      let attachment: SocketAttachment = { uid: null, expiresMs: null, role: null };
      if (uid && expRaw) {
        const expMs = Number(expRaw);
        const user = getUserByUid(this.ctx.storage.sql, uid);
        if (user && Number.isFinite(expMs) && expMs > nowMs) {
          const { role } = resolveRole(user, this.env.ADMIN_UID);
          attachment = { uid: user.uid, expiresMs: expMs, role };
        }
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      this.stream.accept(server, attachment, snap.data, snap.rev, nowMs);
      await this.ensureAlarm(nowMs);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('Not found', { status: 404 });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Reject client application messages; ping/pong is handled by auto-response.
    if (typeof message === 'string' && message === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // ignore
      }
      return;
    }
    try {
      ws.close(1008, 'Client messages not accepted');
    } catch {
      // ignore
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }

  // --- Alarm handler: processes due expiries, promotions, deferred broadcasts, and leased jobs ---
  override async alarm(): Promise<void> {
    const nowMs = this.nowMs();
    this.lastAlarmTarget = null;
    // Rescue wake so a crash mid-alarm never stalls progress
    await this.ctx.storage.setAlarm(nowMs + 30_000);
    this.lastAlarmTarget = nowMs + 30_000;

    try {
      const due = this.runDueAndNotify(nowMs);
      this.stream.pruneExpired(nowMs);

      // Periodic command cache pruning
      pruneExpiredCommands(this.ctx.storage.sql, nowMs, 200);

      // Claim up to 5 due jobs with 30s leases
      const gateway = this.getGateway();
      if (gateway) {
        const leaseId = crypto.randomUUID();
        const jobs = this.ctx.storage.transactionSync(() =>
          claimDueJobsInTx(this.ctx.storage.sql, nowMs, leaseId, 5),
        );
        for (const job of jobs) {
          const tickNow = this.nowMs();
          // Run due claim checks before each job result application
          this.runDueAndNotify(tickNow);

          let res: { done: boolean; retryReason?: string; notifyUids: string[]; changed: boolean };
          try {
            if (job.kind === 'ORDER') {
              res = await runOrderCreationJob(
                this.getStorageAdapter(),
                gateway,
                job.target,
                tickNow,
              );
            } else if (job.kind === 'VERIFY' || job.kind === 'RECHECK') {
              res = await runVerifyOrRecheckJob(this.getStorageAdapter(), gateway, job.target, () =>
                this.nowMs(),
              );
            } else if (job.kind === 'REFUND') {
              res = await runRefundJob(this.getStorageAdapter(), gateway, job.target, tickNow);
            } else if (job.kind === 'CLOSE_QUEUE') {
              const out = this.ctx.storage.transactionSync(() =>
                closeQueueBatchInTx(
                  this.ctx.storage.sql,
                  'system',
                  'ADMIN_CLEARED_QUEUE',
                  tickNow,
                  50,
                ),
              );
              if (out.remaining > 0) {
                res = {
                  done: false,
                  retryReason: 'MORE_WAITERS',
                  notifyUids: out.affectedUids,
                  changed: out.closed > 0,
                };
              } else {
                res = { done: true, notifyUids: out.affectedUids, changed: out.closed > 0 };
              }
            } else {
              res = { done: true, notifyUids: [], changed: false };
            }
          } catch (err) {
            res = {
              done: false,
              retryReason: err instanceof Error ? err.message : 'JOB_ERROR',
              notifyUids: [],
              changed: false,
            };
          }

          this.ctx.storage.transactionSync(() => {
            if (res.done) {
              const current = this.ctx.storage.sql
                .exec<{ run_ms: number; lease: string | null }>(
                  'SELECT run_ms, lease FROM jobs WHERE k = ?',
                  job.k,
                )
                .toArray()[0];
              if (current && current.lease === leaseId && current.run_ms <= tickNow) {
                completeJobInTx(this.ctx.storage.sql, job.k, leaseId);
              }
            } else {
              retryJobInTx(
                this.ctx.storage.sql,
                job,
                leaseId,
                this.nowMs(),
                res.retryReason ?? 'RETRY',
              );
            }
          });
          if (res.changed || res.notifyUids.length > 0) {
            this.afterMutationNotify(this.nowMs(), res.notifyUids);
          }
        }
      }

      if (this.stream.needsDeferredBroadcast()) {
        const snap = getAvailabilityDto(this.ctx.storage.sql, this.nowMs());
        this.stream.broadcastSnapshot(snap.data, snap.rev, this.nowMs());
      }

      const endNow = this.nowMs();
      // Replace our crash-recovery wake with the actual next deadline. A
      // successful pass should not wake every 30 seconds for a 72-hour job.
      await this.ensureAlarm(endNow, due.remainingDue ? endNow + 100 : undefined, nowMs + 30_000);
      // Clear rescue alarm if no future work remains
      const next = computeNextAlarmMs(this.ctx.storage.sql, endNow);
      if (next === null && !due.remainingDue && !this.stream.needsDeferredBroadcast()) {
        await this.ctx.storage.deleteAlarm();
        this.lastAlarmTarget = null;
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          code: 'ALARM_ERROR',
          message: err instanceof Error ? err.message.slice(0, 120) : 'alarm failure',
        }),
      );
      await this.ctx.storage.setAlarm(this.nowMs() + 5_000);
      this.lastAlarmTarget = this.nowMs() + 5_000;
    }
  }

  // --- RPC methods called by Worker ---

  async rpcGetAvailability() {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const due = this.runDueAndNotify(nowMs);
      const out = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      await this.ensureAlarm(nowMs, due.remainingDue ? nowMs + 100 : undefined);
      return { ...out, nowMs };
    });
  }

  async rpcUpsertSession(identity: {
    uid: string;
    email: string;
    name: string;
    expiresMs: number;
  }) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const result = this.ctx.storage.transactionSync(() => {
        const up = upsertUserInTx(this.ctx.storage.sql, identity, nowMs);
        if (up.status === 'EMAIL_CONFLICT') {
          throw new HttpError(
            'CONFLICT',
            'This email address is already linked to another account.',
            409,
          );
        }
        const { role, gate } = resolveRole(up.user, this.env.ADMIN_UID);
        if (up.emailChanged) {
          writeAudit(this.ctx.storage.sql, nowMs, up.user.uid, 'EMAIL_UPDATED', up.user.uid, {});
        }
        return {
          uid: up.user.uid,
          role,
          gate,
          email: up.user.email,
          expiresMs: identity.expiresMs,
        };
      });
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      const eligible = isEmailEligible(result.email, avail.data.domain);
      return {
        data: {
          uid: result.uid,
          role: result.role,
          gate: result.gate,
          eligible,
          expiresMs: result.expiresMs,
        },
        nowMs,
        rev: avail.rev,
      };
    });
  }

  async rpcGetMe(uid: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const due = this.runDueAndNotify(nowMs);
      const actor = this.buildActor(uid);
      const out = buildMeDto(this.ctx.storage.sql, actor, nowMs);
      await this.ensureAlarm(nowMs, due.remainingDue ? nowMs + 100 : undefined);
      return { ...out, nowMs };
    });
  }

  async rpcUpdateName(uid: string, name: string, idem: string, fingerprint: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const out = this.ctx.storage.transactionSync(() => {
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        if (!prev) {
          this.ctx.storage.sql.exec('UPDATE users SET name = ? WHERE uid = ?', name, uid);
          saveCommand(
            this.ctx.storage.sql,
            uid,
            idem,
            fingerprint,
            { kind: 'NAME', id: uid, http: 200 },
            nowMs,
          );
          writeAudit(this.ctx.storage.sql, nowMs, uid, 'NAME_UPDATED', uid, {});
        }
        const actor = this.buildActor(uid);
        return buildMeDto(this.ctx.storage.sql, actor, nowMs);
      });
      return { ...out, nowMs };
    });
  }

  async rpcHoldSeat(
    uid: string,
    verifiedEmail: string | null,
    seat: number,
    idem: string,
    fingerprint: string,
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const candidateClaimId = crypto.randomUUID();
      const res = this.ctx.storage.transactionSync(() => {
        const due = processDueClaimsInTx(this.ctx.storage.sql, nowMs, 20);
        const user = getUserByUid(this.ctx.storage.sql, uid);
        if (!user) throw new HttpError('UNAUTHORIZED', 'Account session not registered.', 401);

        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        if (prev) {
          const claim = getClaimById(this.ctx.storage.sql, prev.id);
          if (!claim) throw new HttpError('NOT_FOUND', 'Claim not found.', 404);
          const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
          return {
            due,
            claim: toClaimDto(claim),
            status: prev.http,
            rev: snap.rev,
            changed: false,
          };
        }

        if (due.remainingDue) {
          throw new HttpError(
            'RETRY_SHORT',
            'Updating expiring holds. Please retry in a moment.',
            503,
            {
              retryAfterMs: 500,
            },
          );
        }

        // Sync verified email if provided by fresh Firebase lookup
        this.syncVerifiedEmailInTx(uid, user.email, verifiedEmail);

        const claimRow = holdSeatInTx(this.ctx.storage.sql, {
          claimId: candidateClaimId,
          uid,
          email: verifiedEmail ?? user.email,
          seat,
          nowMs,
        });
        saveCommand(
          this.ctx.storage.sql,
          uid,
          idem,
          fingerprint,
          { kind: 'HOLD', id: claimRow.id, http: 201 },
          nowMs,
        );
        const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
        return { due, claim: toClaimDto(claimRow), status: 201, rev: snap.rev, changed: true };
      });

      if (res.changed || res.due.changed) {
        this.afterMutationNotify(nowMs, [...res.due.promotedUids, ...res.due.expiredUids]);
      }
      await this.ensureAlarm(nowMs, res.due.remainingDue ? nowMs + 100 : undefined);
      return { data: res.claim, status: res.status, rev: res.rev, nowMs };
    });
  }

  async rpcJoinQueue(uid: string, verifiedEmail: string | null, idem: string, fingerprint: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const candidateClaimId = crypto.randomUUID();
      const res = this.ctx.storage.transactionSync(() => {
        const due = processDueClaimsInTx(this.ctx.storage.sql, nowMs, 20);
        const user = getUserByUid(this.ctx.storage.sql, uid);
        if (!user) throw new HttpError('UNAUTHORIZED', 'Account session not registered.', 401);

        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        if (prev) {
          const claim = getClaimById(this.ctx.storage.sql, prev.id);
          if (!claim) throw new HttpError('NOT_FOUND', 'Queue entry not found.', 404);
          const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
          return {
            due,
            data: {
              claim: toClaimDto(claim),
              position: getQueuePosition(this.ctx.storage.sql, claim) ?? 0,
            },
            status: prev.http,
            rev: snap.rev,
            changed: false,
          };
        }

        if (due.remainingDue) {
          throw new HttpError(
            'RETRY_SHORT',
            'Updating expiring holds. Please retry in a moment.',
            503,
            {
              retryAfterMs: 500,
            },
          );
        }

        this.syncVerifiedEmailInTx(uid, user.email, verifiedEmail);

        const joined = joinQueueInTx(this.ctx.storage.sql, {
          claimId: candidateClaimId,
          uid,
          email: verifiedEmail ?? user.email,
          nowMs,
        });
        saveCommand(
          this.ctx.storage.sql,
          uid,
          idem,
          fingerprint,
          { kind: 'QUEUE', id: joined.claim.id, http: 201 },
          nowMs,
        );
        const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
        return {
          due,
          data: { claim: toClaimDto(joined.claim), position: joined.position },
          status: 201,
          rev: snap.rev,
          changed: true,
        };
      });

      if (res.changed || res.due.changed) {
        this.afterMutationNotify(nowMs, [...res.due.promotedUids, ...res.due.expiredUids]);
      }
      await this.ensureAlarm(nowMs, res.due.remainingDue ? nowMs + 100 : undefined);
      return { data: res.data, status: res.status, rev: res.rev, nowMs };
    });
  }

  async rpcLeaveQueue(uid: string, claimId: string, idem: string, fingerprint: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const res = this.ctx.storage.transactionSync(() => {
        const due = processDueClaimsInTx(this.ctx.storage.sql, nowMs, 20);
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        if (prev) {
          const claim = getClaimById(this.ctx.storage.sql, prev.id);
          if (!claim || claim.uid !== uid)
            throw new HttpError('NOT_FOUND', 'Queue entry not found.', 404);
          const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
          return { due, claim: toClaimDto(claim), rev: snap.rev, changed: false };
        }

        const claimRow = leaveQueueInTx(this.ctx.storage.sql, { uid, claimId, nowMs });
        saveCommand(
          this.ctx.storage.sql,
          uid,
          idem,
          fingerprint,
          { kind: 'LEAVE', id: claimRow.id, http: 200 },
          nowMs,
        );
        const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
        return { due, claim: toClaimDto(claimRow), rev: snap.rev, changed: true };
      });

      if (res.changed || res.due.changed) {
        this.afterMutationNotify(nowMs, [...res.due.promotedUids, ...res.due.expiredUids]);
      }
      await this.ensureAlarm(nowMs);
      return { data: res.claim, rev: res.rev, nowMs };
    });
  }

  async rpcCreateOrGetOrder(uid: string, claimId: string, idem: string, fingerprint: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const prep = this.ctx.storage.transactionSync(() => {
        const due = processDueClaimsInTx(this.ctx.storage.sql, nowMs, 20);
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        const claim = getClaimById(this.ctx.storage.sql, claimId);
        if (!claim || claim.uid !== uid) {
          throw new HttpError('NOT_FOUND', 'Hold not found.', 404);
        }
        const existingOrder = this.ctx.storage.sql
          .exec<OrderRow>(
            'SELECT claim, receipt, oid, state, amount, currency, created_ms, updated_ms FROM orders WHERE claim = ?',
            claimId,
          )
          .toArray()[0];

        if (existingOrder?.state === 'READY' && existingOrder.oid) {
          if (claim.state !== 'HELD' || claim.until_ms === null || nowMs >= claim.until_ms) {
            throw new HttpError('HOLD_EXPIRED', 'Your hold expired. Check recovery status.', 410);
          }
          if (!prev) {
            saveCommand(
              this.ctx.storage.sql,
              uid,
              idem,
              fingerprint,
              { kind: 'ORDER', id: claim.id, http: 200 },
              nowMs,
            );
          }
          const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
          return {
            mode: 'READY' as const,
            due,
            claim,
            order: existingOrder,
            rev: snap.rev,
            http: 200,
          };
        }

        if (claim.state !== 'HELD' || claim.until_ms === null || nowMs >= claim.until_ms) {
          throw new HttpError(
            'HOLD_EXPIRED',
            'Your hold expired. Payment is closed for this seat.',
            410,
          );
        }

        if (
          existingOrder &&
          (existingOrder.state === 'UNKNOWN' || existingOrder.state === 'REVIEW')
        ) {
          if (!prev) {
            saveCommand(
              this.ctx.storage.sql,
              uid,
              idem,
              fingerprint,
              { kind: 'ORDER', id: claim.id, http: 202 },
              nowMs,
            );
          }
          const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
          return {
            mode: 'PENDING' as const,
            due,
            claim,
            order: existingOrder,
            rev: snap.rev,
            http: 202,
          };
        }

        const order = beginOrderCreationInTx(this.ctx.storage.sql, claimId, uid, nowMs);
        if (!prev) {
          saveCommand(
            this.ctx.storage.sql,
            uid,
            idem,
            fingerprint,
            { kind: 'ORDER', id: claim.id, http: 201 },
            nowMs,
          );
        }
        const snap = getAvailabilityDto(this.ctx.storage.sql, nowMs);
        return { mode: 'CREATE' as const, due, claim, order, rev: snap.rev, http: 201 };
      });

      if (prep.due.changed) {
        this.afterMutationNotify(nowMs, [...prep.due.promotedUids, ...prep.due.expiredUids]);
      }

      const gateway = this.getGateway();
      if (!gateway) {
        throw new HttpError(
          'SERVICE_UNAVAILABLE',
          'Razorpay Test Mode credentials are not configured.',
          503,
        );
      }
      const keyId = this.env.RAZORPAY_KEY_ID ?? 'rzp_test_local';

      if (
        prep.mode === 'READY' &&
        prep.order.oid &&
        prep.claim.seat !== null &&
        prep.claim.until_ms !== null
      ) {
        return {
          status: 200,
          rev: prep.rev,
          nowMs,
          data: {
            claimId: prep.claim.id,
            orderId: prep.order.oid,
            keyId,
            amount: 19900 as const,
            currency: 'INR' as const,
            untilMs: prep.claim.until_ms,
            seat: seatToLabel(prep.claim.seat),
            gate: seatToGate(prep.claim.seat),
            name: 'Vivera',
          },
        };
      }

      if (prep.mode === 'CREATE') {
        // Preserve a wake-up for receipt recovery even if this RPC is interrupted.
        await this.ensureAlarm(this.nowMs());
        const jobRes = await runOrderCreationJob(
          this.getStorageAdapter(),
          gateway,
          claimId,
          this.nowMs(),
        );
        const afterOrder = this.ctx.storage.sql
          .exec<OrderRow>(
            'SELECT claim, receipt, oid, state, amount, currency, created_ms, updated_ms FROM orders WHERE claim = ?',
            claimId,
          )
          .toArray()[0];
        const afterClaim = getClaimById(this.ctx.storage.sql, claimId);
        if (jobRes.changed) {
          this.afterMutationNotify(this.nowMs(), jobRes.notifyUids);
        }
        await this.ensureAlarm(this.nowMs());
        const snap = getAvailabilityDto(this.ctx.storage.sql, this.nowMs());
        if (
          afterOrder?.state === 'READY' &&
          afterOrder.oid &&
          afterClaim?.state === 'HELD' &&
          afterClaim.seat !== null &&
          afterClaim.until_ms !== null &&
          this.nowMs() < afterClaim.until_ms
        ) {
          return {
            status: 201,
            rev: snap.rev,
            nowMs: this.nowMs(),
            data: {
              claimId: afterClaim.id,
              orderId: afterOrder.oid,
              keyId,
              amount: 19900 as const,
              currency: 'INR' as const,
              untilMs: afterClaim.until_ms,
              seat: seatToLabel(afterClaim.seat),
              gate: seatToGate(afterClaim.seat),
              name: 'Vivera',
            },
          };
        }
      }

      await this.ensureAlarm(this.nowMs());
      const snap = getAvailabilityDto(this.ctx.storage.sql, this.nowMs());
      return {
        status: 202,
        rev: snap.rev,
        nowMs: this.nowMs(),
        data: {
          claimId,
          status: prep.order.state === 'UNKNOWN' ? 'UNKNOWN' : 'CREATING',
          untilMs: prep.claim.until_ms ?? this.nowMs(),
        },
      };
    });
  }

  async rpcVerifyCheckout(
    uid: string,
    input: {
      claimId: string;
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    },
    idem: string,
    fingerprint: string,
  ) {
    return this.rpc(async () => {
      const orderRow = this.ctx.storage.sql
        .exec<OrderRow>(
          'SELECT claim, receipt, oid, state, amount, currency, created_ms, updated_ms FROM orders WHERE claim = ?',
          input.claimId,
        )
        .toArray()[0];
      const claim = getClaimById(this.ctx.storage.sql, input.claimId);
      if (!claim || claim.uid !== uid || !orderRow || !orderRow.oid) {
        throw new HttpError('NOT_FOUND', 'Order not found for this account.', 404);
      }
      if (orderRow.oid !== input.razorpay_order_id) {
        throw new HttpError('UNPROCESSABLE', 'Order ID mismatch.', 422);
      }

      const apiSecret = this.env.RAZORPAY_KEY_SECRET;
      if (!apiSecret) {
        throw new HttpError('SERVICE_UNAVAILABLE', 'Payment verification is not configured.', 503);
      }

      const validSig = await verifyCheckoutSignature(
        apiSecret,
        orderRow.oid,
        input.razorpay_payment_id,
        input.razorpay_signature,
      );
      if (!validSig) {
        throw new HttpError('UNAUTHORIZED', 'Invalid payment signature.', 401);
      }

      // Persist proof in inbox and enqueue VERIFY atomically BEFORE calling provider
      const proofNow = this.nowMs();
      const alreadyTicket = this.ctx.storage.transactionSync(() => {
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, proofNow);
        const inboxId = `checkout:${input.razorpay_payment_id}`;
        const existingInbox = this.ctx.storage.sql
          .exec<{ eid: string }>('SELECT eid FROM inbox WHERE eid = ?', inboxId)
          .toArray()[0];
        if (!existingInbox) {
          this.ctx.storage.sql.exec(
            `INSERT INTO inbox(eid, kind, digest, oid, pid, rid, event_s, received_ms, state)
           VALUES(?, 'checkout.callback', ?, ?, ?, NULL, NULL, ?, 'NEW')`,
            inboxId,
            input.razorpay_signature.toLowerCase(),
            orderRow.oid,
            input.razorpay_payment_id,
            proofNow,
          );
        }
        enqueueJobInTx(this.ctx.storage.sql, 'VERIFY', input.claimId, proofNow);
        const ticket = this.ctx.storage.sql
          .exec<{ ref: string; revoked_ms: number | null }>(
            'SELECT ref, revoked_ms FROM tickets WHERE claim = ?',
            input.claimId,
          )
          .toArray()[0];
        if (!prev) {
          saveCommand(
            this.ctx.storage.sql,
            uid,
            idem,
            fingerprint,
            { kind: 'VERIFY', id: input.claimId, http: ticket ? 200 : 202 },
            proofNow,
          );
        }
        writeAudit(
          this.ctx.storage.sql,
          proofNow,
          uid,
          'CHECKOUT_CALLBACK_ACCEPTED',
          input.claimId,
          {
            pid: input.razorpay_payment_id,
            oid: orderRow.oid,
          },
        );
        return ticket ?? null;
      });

      if (alreadyTicket && alreadyTicket.revoked_ms === null) {
        const snap = getAvailabilityDto(this.ctx.storage.sql, proofNow);
        return {
          status: 200,
          rev: snap.rev,
          nowMs: proofNow,
          data: {
            claimId: input.claimId,
            status: 'CONFIRMED' as const,
            ticketRef: alreadyTicket.ref,
          },
        };
      }

      // Attempt synchronous fast-path reconciliation via the exact same reducer
      const gateway = this.getGateway();
      if (gateway) {
        const res = await runVerifyOrRecheckJob(
          this.getStorageAdapter(),
          gateway,
          input.claimId,
          () => this.nowMs(),
        );
        if (res.changed) {
          this.afterMutationNotify(this.nowMs(), res.notifyUids);
        }
      }
      await this.ensureAlarm(this.nowMs());

      const postTicket = this.ctx.storage.sql
        .exec<{ ref: string; revoked_ms: number | null }>(
          'SELECT ref, revoked_ms FROM tickets WHERE claim = ?',
          input.claimId,
        )
        .toArray()[0];
      const snap = getAvailabilityDto(this.ctx.storage.sql, this.nowMs());
      if (postTicket && postTicket.revoked_ms === null) {
        return {
          status: 200,
          rev: snap.rev,
          nowMs: this.nowMs(),
          data: { claimId: input.claimId, status: 'CONFIRMED' as const, ticketRef: postTicket.ref },
        };
      }
      return {
        status: 202,
        rev: snap.rev,
        nowMs: this.nowMs(),
        data: { claimId: input.claimId, status: 'CHECKING' as const },
      };
    });
  }

  async rpcRecoverClaim(uid: string, claimId: string, idem: string, fingerprint: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const claim = getClaimById(this.ctx.storage.sql, claimId);
      if (!claim || claim.uid !== uid) {
        throw new HttpError('NOT_FOUND', 'Claim not found.', 404);
      }
      const last = this.lastRecoverAtByClaim.get(claimId) ?? 0;
      const throttled = nowMs - last < RECOVER_THROTTLE_MS;

      const snap = this.ctx.storage.transactionSync(() => {
        const due = processDueClaimsInTx(this.ctx.storage.sql, nowMs, 20);
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        if (!throttled) {
          enqueueJobInTx(this.ctx.storage.sql, 'RECHECK', claimId, nowMs);
        }
        if (!prev) {
          saveCommand(
            this.ctx.storage.sql,
            uid,
            idem,
            fingerprint,
            { kind: 'RECOVER', id: claimId, http: 202 },
            nowMs,
          );
        }
        return { due, avail: getAvailabilityDto(this.ctx.storage.sql, nowMs) };
      });

      if (!throttled) {
        this.lastRecoverAtByClaim.set(claimId, nowMs);
        const gateway = this.getGateway();
        if (gateway) {
          const res = await runVerifyOrRecheckJob(this.getStorageAdapter(), gateway, claimId, () =>
            this.nowMs(),
          );
          if (res.changed) {
            this.afterMutationNotify(this.nowMs(), res.notifyUids);
          }
        }
      }
      if (snap.due.changed) {
        this.afterMutationNotify(nowMs, [...snap.due.promotedUids, ...snap.due.expiredUids]);
      }
      await this.ensureAlarm(this.nowMs());
      const after = getAvailabilityDto(this.ctx.storage.sql, this.nowMs());
      return {
        status: 202,
        rev: after.rev,
        nowMs: this.nowMs(),
        data: { claimId, queued: !throttled, throttled },
      };
    });
  }

  async rpcRehearsalEvidence(uid: string) {
    if (this.ctx.id.name !== REHEARSAL_NAME) throw new Error('Not a rehearsal');
    return this.ctx.storage.sql
      .exec<{ kind: string; count: number }>(
        `SELECT i.kind, COUNT(*) AS count FROM inbox i
       WHERE i.state != 'REVIEW' AND (
         i.oid IN (SELECT o.oid FROM orders o JOIN claims c ON c.id=o.claim WHERE c.uid=?)
         OR i.pid IN (SELECT p.pid FROM payments p JOIN claims c ON c.id=p.claim WHERE c.uid=?)
       ) GROUP BY i.kind ORDER BY i.kind`,
        uid,
        uid,
      )
      .toArray();
  }

  async rpcIngestWebhook(parsed: ParsedWebhook, onlyKnown = false) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      if (
        onlyKnown &&
        !this.ctx.storage.sql
          .exec(
            'SELECT 1 FROM orders WHERE oid = ? UNION ALL SELECT 1 FROM payments WHERE pid = ? UNION ALL SELECT 1 FROM inbox WHERE eid = ? LIMIT 1',
            parsed.oid,
            parsed.pid,
            parsed.eid,
          )
          .toArray().length
      )
        return null;
      const res = this.ctx.storage.transactionSync(() => {
        processDueClaimsInTx(this.ctx.storage.sql, nowMs, 20);
        return ingestWebhookInTx(this.ctx.storage.sql, parsed, nowMs);
      });
      await this.ensureAlarm(nowMs);
      return res;
    });
  }

  async rpcGetTicket(uid: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.runDueAndNotify(nowMs);
      const ticket = await getOwnerTicketDto(this.ctx.storage.sql, uid, this.env.PASS_KEY);
      if (!ticket) {
        throw new HttpError('NOT_FOUND', 'No confirmed ticket found for this account.', 404);
      }
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      return { data: ticket, rev: avail.rev, nowMs };
    });
  }

  private requireReviewer(uid: string) {
    if (this.ctx.id.name !== REVIEW_NAME)
      throw new HttpError('FORBIDDEN', 'Private review only.', 403);
    this.buildActor(uid);
  }

  async rpcReviewOperations(uid: string) {
    return this.rpc(async () => {
      this.requireReviewer(uid);
      const nowMs = this.nowMs();
      this.runDueAndNotify(nowMs);
      const data = reviewOperations(this.ctx.storage.sql, uid, nowMs);
      return { data, rev: getConfig(this.ctx.storage.sql).rev, nowMs };
    });
  }

  async rpcReviewDoors(
    uid: string,
    input: { ifRev: number; doors: boolean },
    idem: string,
    fingerprint: string,
  ) {
    return this.rpc(async () => {
      this.requireReviewer(uid);
      return this.applySettings(uid, { ifRev: input.ifRev, doors: input.doors }, idem, fingerprint);
    });
  }

  async rpcScanQr(uid: string, input: { eid: string; gate: Gate; qr: string }) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      const actor = this.buildActor(uid);
      // Only this individual scan can act as gate staff in the review object.
      // Never write a role to the user, or consult a gate list from the public event.
      const res = await processQrScan(
        this.getStorageAdapter(),
        this.env.PASS_KEY,
        this.ctx.id.name === REVIEW_NAME ? { ...actor, role: 'GATE', gate: input.gate } : actor,
        input,
        nowMs,
      );
      if (res.changed) {
        this.afterMutationNotify(nowMs);
      }
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      return { data: res.data, rev: avail.rev, nowMs };
    });
  }

  async rpcAdminDeskRedeem(
    uid: string,
    input: { eid: string; ref: string; gate: Gate; checked: true; reason: string },
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const res = processDeskRedeem(this.getStorageAdapter(), uid, input, nowMs);
      if (res.changed) {
        this.afterMutationNotify(nowMs);
      }
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      return { data: res.data, rev: avail.rev, nowMs };
    });
  }

  async rpcAdminOverview(uid: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.runDueAndNotify(nowMs);
      this.requireAdmin(uid);
      const data = {
        ...getAdminOverviewInTx(this.ctx.storage.sql, nowMs),
        offlineEnabled: this.env.OFFLINE_GATES === 'true',
      };
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      return { data, rev: avail.rev, nowMs };
    });
  }

  async rpcAdminSearch(
    uid: string,
    input: {
      view: AdminSearchView;
      q?: string;
      filter?: string;
      after?: string;
      limit?: number;
      detailId?: string;
    },
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const data = this.ctx.storage.transactionSync(() =>
        searchAdminInTx(this.ctx.storage.sql, uid, input, nowMs),
      );
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      return { data, rev: avail.rev, nowMs };
    });
  }

  async rpcAdminExportCsv(
    uid: string,
    view: 'attendees' | 'transactions',
    idem: string,
    fingerprint: string,
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const csv = this.ctx.storage.transactionSync(() => {
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        const out = exportAdminCsvInTx(this.ctx.storage.sql, uid, view, nowMs);
        if (!prev) {
          saveCommand(
            this.ctx.storage.sql,
            uid,
            idem,
            fingerprint,
            { kind: 'EXPORT', id: view, http: 200 },
            nowMs,
          );
        }
        return out;
      });
      return { csv, nowMs };
    });
  }

  async rpcAdminUpdateSettings(
    uid: string,
    input: { ifRev: number; sales?: SalesState; doors?: boolean; domain?: string | null },
    idem: string,
    fingerprint: string,
  ) {
    return this.rpc(async () => {
      this.requireAdmin(uid);
      return this.applySettings(uid, input, idem, fingerprint);
    });
  }

  private async applySettings(
    uid: string,
    input: { ifRev: number; sales?: SalesState; doors?: boolean; domain?: string | null },
    idem: string,
    fingerprint: string,
  ) {
    const nowMs = this.nowMs();
    const res = this.ctx.storage.transactionSync(() => {
      const due = processDueClaimsInTx(this.ctx.storage.sql, nowMs, 20);
      const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
      if (prev) {
        const cfg = getConfig(this.ctx.storage.sql);
        return {
          due,
          data: {
            sales: cfg.sales,
            doors: cfg.doors === 1,
            domain: cfg.domain,
            policyRev: cfg.policy_rev,
          },
          rev: cfg.rev,
          changed: false,
        };
      }
      const data = updateSettingsInTx(this.ctx.storage.sql, uid, input, nowMs);
      saveCommand(
        this.ctx.storage.sql,
        uid,
        idem,
        fingerprint,
        { kind: 'SETTINGS', id: String(data.policyRev), http: 200 },
        nowMs,
      );
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      return { due, data, rev: avail.rev, changed: true };
    });
    if (res.changed || res.due.changed) {
      this.afterMutationNotify(nowMs, [...res.due.promotedUids, ...res.due.expiredUids]);
    }
    await this.ensureAlarm(nowMs);
    return { data: res.data, rev: res.rev, nowMs };
  }

  async rpcAdminCloseQueue(uid: string, reason: string, idem: string, fingerprint: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const res = this.ctx.storage.transactionSync(() => {
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        const out = closeQueueBatchInTx(this.ctx.storage.sql, uid, reason, nowMs, 50);
        if (out.remaining > 0) {
          enqueueJobInTx(this.ctx.storage.sql, 'CLOSE_QUEUE', 'waitlist', nowMs + 100);
        }
        if (!prev) {
          saveCommand(
            this.ctx.storage.sql,
            uid,
            idem,
            fingerprint,
            { kind: 'CLOSE_QUEUE', id: 'waitlist', http: 202 },
            nowMs,
          );
        }
        const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
        return { out, rev: avail.rev };
      });
      if (res.out.closed > 0) {
        this.afterMutationNotify(nowMs, res.out.affectedUids);
      }
      await this.ensureAlarm(nowMs, res.out.remaining > 0 ? nowMs + 100 : undefined);
      return {
        data: { closed: res.out.closed, remaining: res.out.remaining },
        rev: res.rev,
        nowMs,
      };
    });
  }

  async rpcAdminSetStaffGate(
    uid: string,
    targetUid: string,
    gate: Gate | null,
    idem: string,
    fingerprint: string,
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const res = this.ctx.storage.transactionSync(() => {
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        if (prev) {
          const u = getUserByUid(this.ctx.storage.sql, targetUid);
          if (!u) throw new HttpError('NOT_FOUND', 'User not found.', 404);
          const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
          return {
            data: { uid: u.uid, role: u.role, gate: u.gate === 1 || u.gate === 2 ? u.gate : null },
            rev: avail.rev,
            changed: false,
          };
        }
        const data = setStaffGateInTx(
          this.ctx.storage.sql,
          uid,
          this.env.ADMIN_UID,
          targetUid,
          gate,
          nowMs,
        );
        saveCommand(
          this.ctx.storage.sql,
          uid,
          idem,
          fingerprint,
          { kind: 'STAFF', id: targetUid, http: 200 },
          nowMs,
        );
        const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
        return { data, rev: avail.rev, changed: true };
      });
      if (res.changed) {
        this.stream.disconnectUser(targetUid, nowMs, 'Staff permissions changed');
        this.afterMutationNotify(nowMs);
      }
      return { data: res.data, rev: res.rev, nowMs };
    });
  }

  async rpcAdminReconcile(uid: string, claimId: string, idem: string, fingerprint: string) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const avail = this.ctx.storage.transactionSync(() => {
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        enqueueAdminReconcileInTx(this.ctx.storage.sql, uid, claimId, nowMs);
        if (!prev) {
          saveCommand(
            this.ctx.storage.sql,
            uid,
            idem,
            fingerprint,
            { kind: 'RECONCILE', id: claimId, http: 202 },
            nowMs,
          );
        }
        return getAvailabilityDto(this.ctx.storage.sql, nowMs);
      });
      await this.ensureAlarm(nowMs);
      return { data: { claimId, queued: true }, rev: avail.rev, nowMs };
    });
  }

  async rpcAdminCreateCase(
    uid: string,
    input: { ref: string; kind: 'ENTRY_DISPUTE'; note: string },
    idem: string,
    fingerprint: string,
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const res = this.ctx.storage.transactionSync(() => {
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        if (prev) {
          const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
          return { data: { key: prev.id, created: false }, rev: avail.rev };
        }
        const created = createAdminCaseInTx(
          this.ctx.storage.sql,
          uid,
          input.ref,
          input.kind,
          input.note,
          nowMs,
        );
        saveCommand(
          this.ctx.storage.sql,
          uid,
          idem,
          fingerprint,
          { kind: 'CASE', id: created.key, http: 201 },
          nowMs,
        );
        const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
        return { data: created, rev: avail.rev };
      });
      return { data: res.data, rev: res.rev, nowMs };
    });
  }

  async rpcAdminResolveCase(
    uid: string,
    input: { key: string; note: string },
    idem: string,
    fingerprint: string,
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const res = this.ctx.storage.transactionSync(() => {
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        if (prev) {
          const row = this.ctx.storage.sql
            .exec<{ closed_ms: number | null }>('SELECT closed_ms FROM cases WHERE k = ?', prev.id)
            .toArray()[0];
          const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
          return { data: { key: prev.id, closedMs: row?.closed_ms ?? nowMs }, rev: avail.rev };
        }
        const out = resolveAdminCaseInTx(this.ctx.storage.sql, uid, input.key, input.note, nowMs);
        saveCommand(
          this.ctx.storage.sql,
          uid,
          idem,
          fingerprint,
          { kind: 'CASE_RESOLVE', id: out.key, http: 200 },
          nowMs,
        );
        const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
        return { data: out, rev: avail.rev };
      });
      return { data: res.data, rev: res.rev, nowMs };
    });
  }

  // --- Offline custody RPC methods (Section 10) ---

  async rpcCreateLoan(
    uid: string,
    input: { gate: Gate; deviceKey: JsonWebKey },
    idem: string,
    fingerprint: string,
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const deviceKeyJson = validateDevicePublicJwk(input.deviceKey);
      const candidateId = crypto.randomUUID();
      const res = this.ctx.storage.transactionSync(() => {
        const prev = lookupCommand(this.ctx.storage.sql, uid, idem, fingerprint, nowMs);
        if (prev) {
          const loan = this.ctx.storage.sql
            .exec<{ id: string; gate: number; started_ms: number; end_ms: number }>(
              'SELECT id, gate, started_ms, end_ms FROM loans WHERE id = ?',
              prev.id,
            )
            .one();
          const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
          return {
            data: {
              loanId: loan.id,
              gate: (loan.gate === 1 ? 1 : 2) as Gate,
              startedMs: loan.started_ms,
              endMs: loan.end_ms,
            },
            rev: avail.rev,
            changed: false,
          };
        }
        const created = createLoanInTx(this.ctx.storage.sql, {
          offlineEnabled: this.env.OFFLINE_GATES === 'true',
          loanId: candidateId,
          adminUid: uid,
          gate: input.gate,
          deviceKeyJson,
          nowMs,
        });
        saveCommand(
          this.ctx.storage.sql,
          uid,
          idem,
          fingerprint,
          { kind: 'LOAN', id: created.loanId, http: 201 },
          nowMs,
        );
        const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
        return { data: created, rev: avail.rev, changed: true };
      });
      if (res.changed) this.afterMutationNotify(nowMs);
      return { data: res.data, rev: res.rev, nowMs };
    });
  }

  async rpcGetLoanManifest(
    uid: string,
    loanId: string,
    input: { nonce: string; issuedMs: number; signature: string },
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const fingerprint = `manifest:${loanId}:${input.issuedMs}`;
      const prev = lookupCommand(this.ctx.storage.sql, uid, input.nonce, fingerprint, nowMs);
      const manifest = await getManifestForLoan(
        this.ctx.storage.sql,
        this.env.PASS_KEY,
        loanId,
        uid,
        input,
        nowMs,
      );
      if (!prev) {
        this.ctx.storage.transactionSync(() => {
          saveCommand(
            this.ctx.storage.sql,
            uid,
            input.nonce,
            fingerprint,
            { kind: 'MANIFEST', id: loanId, http: 200 },
            nowMs,
          );
        });
      }
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      return { data: manifest, rev: avail.rev, nowMs };
    });
  }

  async rpcSyncLoan(
    uid: string,
    loanId: string,
    input: { from: number; events: OfflineEventDto[]; signature: string },
  ) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const res = await syncLoanEvents(this.getStorageAdapter(), loanId, uid, input, nowMs);
      if (res.changed) this.afterMutationNotify(nowMs);
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      return { data: res.data, rev: avail.rev, nowMs };
    });
  }

  async rpcReturnLoan(uid: string, loanId: string, input: { finalSeq: number; signature: string }) {
    return this.rpc(async () => {
      const nowMs = this.nowMs();
      this.requireAdmin(uid);
      const out = await returnLoan(this.getStorageAdapter(), loanId, uid, input, nowMs);
      this.afterMutationNotify(nowMs);
      const avail = getAvailabilityDto(this.ctx.storage.sql, nowMs);
      return { data: out, rev: avail.rev, nowMs };
    });
  }
}
