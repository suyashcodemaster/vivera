import { describe, expect, it } from 'vitest';
import { csvCell } from '../../src/shared/validation.ts';
import {
  checkCountdownAnnouncement,
  createClockAnchor,
  createThresholdTracker,
  remainingFromAnchor,
} from '../../src/client/countdown.ts';

describe('countdown announcements and ledger CSV safety', () => {
  it('announces only at 60s, 15s, and 0s thresholds', () => {
    const tracker = createThresholdTracker();
    expect(checkCountdownAnnouncement(tracker, 120_000)).toBeNull();
    expect(checkCountdownAnnouncement(tracker, 60_000)).toContain('One minute');
    expect(checkCountdownAnnouncement(tracker, 55_000)).toBeNull();
    expect(checkCountdownAnnouncement(tracker, 15_000)).toContain('15 seconds');
    expect(checkCountdownAnnouncement(tracker, 10_000)).toBeNull();
    expect(checkCountdownAnnouncement(tracker, 0)).toContain('expired');
    expect(checkCountdownAnnouncement(tracker, 0)).toBeNull();
  });

  it('anchors monotonic clock accounting for half RTT', () => {
    const anchor = createClockAnchor(1_000_000, 100);
    const rem = remainingFromAnchor(anchor, 1_010_000);
    expect(rem).toBeLessThanOrEqual(9955);
    expect(rem).toBeGreaterThan(9500);
  });

  it('neutralizes formula injection in CSV export cells', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('-50')).toBe("'-50");
    expect(csvCell('@HYPERLINK("http://x")')).toBe('"\'@HYPERLINK(""http://x"")"');
    expect(csvCell('Normal Seat F04')).toBe('Normal Seat F04');
  });
});
