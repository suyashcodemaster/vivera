import { describe, expect, it } from 'vitest';
import {
  evaluateEventSecond,
  formatCountdown,
  formatInr,
  isWithinHold,
  isWithinVerifyWindow,
  VERIFY_WINDOW_MS,
} from '../../src/shared/clock.ts';

describe('clock boundaries', () => {
  const heldMs = 1_700_000_000_000;
  const untilMs = heldMs + 300_000;

  it('enforces exact T-1ms, T, T+1ms, T+89999ms, and T+90000ms boundaries', () => {
    expect(isWithinHold(untilMs - 1, untilMs)).toBe(true);
    expect(isWithinHold(untilMs, untilMs)).toBe(false);
    expect(isWithinHold(untilMs + 1, untilMs)).toBe(false);

    expect(isWithinVerifyWindow(untilMs + VERIFY_WINDOW_MS - 1, untilMs)).toBe(true);
    expect(isWithinVerifyWindow(untilMs + VERIFY_WINDOW_MS, untilMs)).toBe(false);
  });

  it('treats webhook event_s as timely only when (event_s + 1) * 1000 <= untilMs', () => {
    const exactSecond = Math.floor(untilMs / 1000);
    // If untilMs is exactSecond * 1000: event_s = exactSecond - 1 satisfies (event_s + 1)*1000 <= untilMs
    expect(evaluateEventSecond(exactSecond - 1, heldMs, untilMs, untilMs + 20_000).status).toBe(
      'TIMELY',
    );
    // Partial/boundary second fails strict <= untilMs rule
    expect(evaluateEventSecond(exactSecond, heldMs, untilMs, untilMs + 20_000).status).toBe('LATE');
    // Before order creation (beyond 1s skew) is anomaly
    expect(
      evaluateEventSecond(Math.floor(heldMs / 1000) - 5, heldMs, untilMs, untilMs).status,
    ).toBe('ANOMALY');
    // Future timestamp beyond 60s skew is anomaly
    expect(
      evaluateEventSecond(Math.floor((untilMs + 120_000) / 1000), heldMs, untilMs, untilMs).status,
    ).toBe('ANOMALY');
  });

  it('formats countdowns and INR cleanly', () => {
    expect(formatCountdown(300_000)).toBe('05:00');
    expect(formatCountdown(298_001)).toBe('04:59');
    expect(formatCountdown(0)).toBe('00:00');
    expect(formatCountdown(-5000)).toBe('00:00');
    expect(formatInr(19900)).toBe('₹199');
    expect(formatInr(1_990_000)).toBe('₹19,900');
  });
});
