import { bookingApi } from './booking-path.ts';
import type { AvailabilityDto, ServerPushEvent } from '../shared/contract.ts';
import { apiFetch, subscribeAuthLogout } from './api.ts';

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
const FALLBACK_POLLS_MS = [15_000, 30_000, 60_000] as const;

interface LiveHandlers {
  onSnapshot: (data: AvailabilityDto, rev: number, nowMs: number) => void;
  onSnapshotError?: (error: unknown) => void;
  onRefreshMe?: () => void;
  onStatus?: (
    state: 'connected' | 'reconnecting' | 'offline' | 'manual',
    lastUpdateMs: number | null,
  ) => void;
  onAuthExpired?: () => void;
}

export class LiveClient {
  private ws: WebSocket | null = null;
  private closed = false;
  private retryIdx = 0;
  private retryTimer: number | null = null;
  private fallbackIdx = 0;
  private fallbackTimer: number | null = null;
  private lastRev = -1;
  private latestAsOf = -1;
  private lastUpdateMs: number | null = null;
  private handlers: LiveHandlers;
  private unsubLogout: () => void;

  constructor(handlers: LiveHandlers) {
    this.handlers = handlers;
    this.unsubLogout = subscribeAuthLogout(() => {
      this.close();
      this.handlers.onAuthExpired?.();
    });
  }

  start(): void {
    this.closed = false;
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    if (document.visibilityState === 'visible') {
      this.connect();
    }
  }

  manualRetry(): void {
    this.retryIdx = 0;
    this.fallbackIdx = 0;
    this.clearTimers();
    void this.refresh();
    this.connect();
    if (this.ws?.readyState === WebSocket.OPEN)
      this.handlers.onStatus?.('connected', this.lastUpdateMs);
  }

  close(): void {
    this.closed = true;
    this.clearTimers();
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    this.unsubLogout();
    if (this.ws) {
      try {
        this.ws.close(1000, 'Closing');
      } catch {
        // Ignore
      }
      this.ws = null;
    }
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.fallbackTimer !== null) {
      window.clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  private onVisibility = (): void => {
    if (this.closed) return;
    if (document.visibilityState === 'visible') {
      void this.refresh();
      this.handlers.onRefreshMe?.();
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.connect();
      }
    }
  };

  private onOnline = (): void => {
    if (this.closed) return;
    this.manualRetry();
    this.handlers.onRefreshMe?.();
  };

  private onOffline = (): void => {
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
    this.handlers.onStatus?.('offline', this.lastUpdateMs);
  };

  // HTTP snapshots may come from the short-lived edge cache while WebSocket pushes
  // are ordered by the Durable Object. Both must pass the same freshness check.
  private accept(data: AvailabilityDto, rev: number, nowMs: number) {
    if (
      this.closed ||
      rev < this.lastRev ||
      (rev === this.lastRev && data.asOfMs < this.latestAsOf)
    )
      return;
    this.lastRev = rev;
    this.latestAsOf = data.asOfMs;
    this.lastUpdateMs = Date.now();
    this.handlers.onSnapshot(data, rev, nowMs);
  }

  async refresh(): Promise<void> {
    const previous = this.lastUpdateMs;
    try {
      const res = await apiFetch<AvailabilityDto>('/api/availability');
      this.accept(res.data, res.rev, res.nowMs);
    } catch (error) {
      if (!this.closed && previous === this.lastUpdateMs) this.handlers.onSnapshotError?.(error);
    }
  }

  private scheduleFallbackPoll(): void {
    if (this.closed || this.fallbackTimer !== null || this.ws?.readyState === WebSocket.OPEN)
      return;
    if (this.fallbackIdx >= FALLBACK_POLLS_MS.length) {
      this.handlers.onStatus?.('manual', this.lastUpdateMs);
      return;
    }
    const delay = FALLBACK_POLLS_MS[this.fallbackIdx++];
    this.fallbackTimer = window.setTimeout(async () => {
      this.fallbackTimer = null;
      if (this.closed || document.visibilityState !== 'visible') return;
      if (this.ws?.readyState === WebSocket.OPEN) return;
      await this.refresh();
      this.scheduleFallbackPoll();
    }, delay);
  }

  private connect(): void {
    if (this.closed) return;
    if (typeof WebSocket === 'undefined') {
      this.handlers.onStatus?.('manual', this.lastUpdateMs);
      return;
    }
    if (!navigator.onLine) {
      this.handlers.onStatus?.('offline', this.lastUpdateMs);
      return;
    }
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)
    ) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}${bookingApi('/api/live')}`;
    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        if (this.closed || this.ws !== ws) {
          ws.close();
          return;
        }
        this.retryIdx = 0;
        this.fallbackIdx = 0;
        this.clearTimers();
        this.handlers.onStatus?.('connected', this.lastUpdateMs);
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws || this.closed) return;
        if (typeof ev.data !== 'string') return;
        let msg: ServerPushEvent;
        try {
          msg = JSON.parse(ev.data) as ServerPushEvent;
        } catch {
          return;
        }
        if (msg.type === 'snapshot') {
          this.accept(msg.data, msg.rev, msg.nowMs);
        } else if (msg.type === 'refreshMe') {
          this.handlers.onRefreshMe?.();
        } else if (msg.type === 'authExpired') {
          this.handlers.onAuthExpired?.();
        }
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        if (this.closed) return;
        if (!navigator.onLine) {
          this.handlers.onStatus?.('offline', this.lastUpdateMs);
          return;
        }
        this.handlers.onStatus?.('reconnecting', this.lastUpdateMs);
        this.scheduleFallbackPoll();
        const base = RETRY_DELAYS_MS[Math.min(this.retryIdx++, RETRY_DELAYS_MS.length - 1)];
        const jittered = Math.floor(Math.random() * base);
        this.retryTimer = window.setTimeout(
          () => {
            this.retryTimer = null;
            if (!this.closed && document.visibilityState === 'visible') {
              this.connect();
            }
          },
          Math.max(250, jittered),
        );
      };

      ws.onerror = () => {
        // Close handler manages reconnect & status
      };
    } catch {
      this.handlers.onStatus?.('reconnecting', this.lastUpdateMs);
      this.scheduleFallbackPoll();
    }
  }
}
