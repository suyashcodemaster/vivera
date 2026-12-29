import type { AvailabilityDto, Role, ServerPushEvent } from '../src/shared/contract.ts';

export interface SocketAttachment {
  uid: string | null;
  expiresMs: number | null;
  role: Role | null;
}

export class StreamHub {
  private lastBroadcastMs = 0;
  private pendingBroadcast = false;
  private ctx: DurableObjectState;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }

  accept(
    ws: WebSocket,
    attachment: SocketAttachment,
    snapshot: AvailabilityDto,
    rev: number,
    nowMs: number,
  ): void {
    const tags = attachment.uid ? [`u:${attachment.uid}`] : ['anon'];
    this.ctx.acceptWebSocket(ws, tags);
    ws.serializeAttachment(attachment);
    const payload: ServerPushEvent = {
      type: 'snapshot',
      rev,
      nowMs,
      data: snapshot,
    };
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Socket closed before initial send
    }
  }

  private closeWithAuthExpired(ws: WebSocket, nowMs: number, code: number, reason: string): void {
    try {
      ws.send(JSON.stringify({ type: 'authExpired', nowMs } satisfies ServerPushEvent));
      ws.close(code, reason);
    } catch {
      // Ignore closed socket errors
    }
  }

  private pruneSocketIfExpired(ws: WebSocket, nowMs: number): boolean {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (att?.uid && att.expiresMs !== null && nowMs >= att.expiresMs) {
      this.closeWithAuthExpired(ws, nowMs, 4001, 'Session expired');
      return true;
    }
    return false;
  }

  broadcastSnapshot(snapshot: AvailabilityDto, rev: number, nowMs: number): boolean {
    // Coalesce burst broadcasts to at most 4 per second (250ms spacing)
    if (nowMs - this.lastBroadcastMs < 250) {
      this.pendingBroadcast = true;
      return false;
    }
    this.lastBroadcastMs = nowMs;
    this.pendingBroadcast = false;
    const msg = JSON.stringify({
      type: 'snapshot',
      rev,
      nowMs,
      data: snapshot,
    } satisfies ServerPushEvent);

    for (const ws of this.ctx.getWebSockets()) {
      if (this.pruneSocketIfExpired(ws, nowMs)) {
        continue;
      }
      try {
        ws.send(msg);
      } catch {
        // Ignore broken sockets
      }
    }
    return true;
  }

  needsDeferredBroadcast(): boolean {
    return this.pendingBroadcast;
  }

  notifyUsers(uids: Iterable<string>, rev: number, nowMs: number): void {
    const unique = new Set(uids);
    if (unique.size === 0) return;
    const msg = JSON.stringify({ type: 'refreshMe', rev, nowMs } satisfies ServerPushEvent);
    for (const uid of unique) {
      for (const ws of this.ctx.getWebSockets(`u:${uid}`)) {
        try {
          ws.send(msg);
        } catch {
          // Ignore closed socket
        }
      }
    }
  }

  disconnectUser(uid: string, nowMs: number, reason = 'Role updated'): void {
    for (const ws of this.ctx.getWebSockets(`u:${uid}`)) {
      this.closeWithAuthExpired(ws, nowMs, 4003, reason);
    }
  }

  pruneExpired(nowMs: number): void {
    for (const ws of this.ctx.getWebSockets()) {
      this.pruneSocketIfExpired(ws, nowMs);
    }
  }
}
