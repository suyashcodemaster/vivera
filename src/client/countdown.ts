export interface ServerClockAnchor {
  serverNowMs: number;
  perfMs: number;
}

export function createClockAnchor(serverNowMs: number, rttMs = 0): ServerClockAnchor {
  // Correct sample by half RTT so client countdown stays conservative & accurate
  return {
    serverNowMs: serverNowMs + Math.round(rttMs / 2),
    perfMs: performance.now(),
  };
}

export function estimateServerNowMs(anchor: ServerClockAnchor): number {
  return anchor.serverNowMs + Math.max(0, performance.now() - anchor.perfMs);
}

export function remainingFromAnchor(anchor: ServerClockAnchor, untilMs: number): number {
  return Math.max(0, untilMs - estimateServerNowMs(anchor));
}

export interface ThresholdTracker {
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
