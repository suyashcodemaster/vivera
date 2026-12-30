export const HOLD_MS = 300_000;
export const VERIFY_WINDOW_MS = 90_000;
export const COOLDOWN_WINDOW_MS = 15 * 60_000;
export const MAX_HOLDS_PER_WINDOW = 2;
export const COMMAND_TTL_MS = 24 * 60 * 60_000;
export const LOAN_SHIFT_MS = 4 * 60 * 60_000;
export const RECOVER_THROTTLE_MS = 10_000;
export const MAX_CLOCK_SKEW_MS = 60_000;
export const FOLLOW_UP_MS = [15 * 60_000, 6 * 3_600_000, 24 * 3_600_000, 72 * 3_600_000] as const;
export const RECHECK_OFFSETS_MS = [0, 5_000, 20_000, 60_000, 88_000] as const;
export const JOB_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 60_000] as const;
export const JOB_LATE_RETRY_MS = 5 * 60_000;
export const LEASE_MS = 30_000;

export function formatCountdown(remainingMs: number): string {
  const clamped = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatIstDateTime(value: number | string): string {
  const d = typeof value === 'number' ? new Date(value) : new Date(value);
  return (
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(d) + ' IST'
  );
}

export function formatIstShort(value: number | string): string {
  const d = typeof value === 'number' ? new Date(value) : new Date(value);
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

export function formatInr(paise: number): string {
  const rupees = paise / 100;
  const formatted = new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: paise % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(rupees);
  return `₹${formatted}`;
}

interface EventSecondVerdict {
  readonly status: 'TIMELY' | 'LATE' | 'ANOMALY';
  readonly reason: string;
}

/**
 * Evaluate a signed Razorpay webhook outer event second (`event_s`).
 * Uses `(event_s + 1) * 1000 <= untilMs` so partial seconds are never treated as timely.
 */
export function evaluateEventSecond(
  eventS: number,
  orderCreatedMs: number,
  untilMs: number,
  serverNowMs: number,
): EventSecondVerdict {
  if (!Number.isFinite(eventS) || !Number.isInteger(eventS) || eventS <= 0) {
    return { status: 'ANOMALY', reason: 'INVALID_EVENT_SECOND' };
  }
  const eventMs = eventS * 1000;
  if (eventMs < orderCreatedMs - 1000) {
    return { status: 'ANOMALY', reason: 'BEFORE_ORDER_CREATION' };
  }
  if (eventMs > serverNowMs + MAX_CLOCK_SKEW_MS) {
    return { status: 'ANOMALY', reason: 'FUTURE_TIMESTAMP' };
  }
  if ((eventS + 1) * 1000 <= untilMs) {
    return { status: 'TIMELY', reason: 'EVENT_SECOND_BEFORE_CUTOFF' };
  }
  return { status: 'LATE', reason: 'EVENT_SECOND_AFTER_CUTOFF' };
}

export function isWithinHold(nowMs: number, untilMs: number): boolean {
  return nowMs < untilMs;
}

export function isWithinVerifyWindow(nowMs: number, untilMs: number): boolean {
  return nowMs < untilMs + VERIFY_WINDOW_MS;
}

export interface ServerClockAnchor {
  serverNowMs: number;
  perfMs: number;
}

export function createClockAnchor(serverNowMs: number, rttMs = 0): ServerClockAnchor {
  return {
    serverNowMs: serverNowMs + Math.round(rttMs / 2),
    perfMs: performance.now(),
  };
}

export function remainingFromAnchor(anchor: ServerClockAnchor, untilMs: number): number {
  const est = anchor.serverNowMs + Math.max(0, performance.now() - anchor.perfMs);
  return Math.max(0, untilMs - est);
}

interface ThresholdTracker {
  announced60: boolean;
  announced15: boolean;
  announced0: boolean;
}

export function createThresholdTracker(): ThresholdTracker {
  return { announced60: false, announced15: false, announced0: false };
}

/** Announce only at 1 minute, 15 seconds, and expiry. */
export function checkCountdownAnnouncement(
  tracker: ThresholdTracker,
  remainingMs: number,
): string | null {
  const secs = Math.ceil(remainingMs / 1000);
  if (secs <= 0 && !tracker.announced0) {
    tracker.announced0 = true;
    tracker.announced15 = true;
    tracker.announced60 = true;
    return 'Hold expired. Checking payment status.';
  }
  if (secs <= 15 && secs > 0 && !tracker.announced15) {
    tracker.announced15 = true;
    tracker.announced60 = true;
    return '15 seconds remaining on your hold.';
  }
  if (secs <= 60 && secs > 15 && !tracker.announced60) {
    tracker.announced60 = true;
    return 'One minute remaining on your hold.';
  }
  return null;
}
