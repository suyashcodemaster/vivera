import { describe, expect, it } from 'vitest';
import {
  ALL_SEATS,
  ALL_STROKES,
  CENTRE_FIRST_ORDER,
  labelToSeat,
  rowCounts,
  seatAriaLabel,
  seatStroke,
  seatToGate,
  seatToLabel,
  suggestBestSeat,
  suggestNextClosestSeat,
} from '../../src/shared/seat.ts';

describe('seat mapping and artwork math', () => {
  it('maps 1..100 cleanly with A-E Gate 1 and F-J Gate 2', () => {
    expect(ALL_SEATS).toHaveLength(100);
    expect(seatToLabel(1)).toBe('A01');
    expect(seatToGate(1)).toBe(1);
    expect(seatToLabel(50)).toBe('E10');
    expect(seatToGate(50)).toBe(1);
    expect(seatToLabel(51)).toBe('F01');
    expect(seatToGate(51)).toBe(2);
    expect(seatToLabel(54)).toBe('F04');
    expect(seatToGate(54)).toBe(2);
    expect(seatToLabel(100)).toBe('J10');
    expect(seatToGate(100)).toBe(2);

    for (let n = 1; n <= 100; n++) {
      expect(labelToSeat(seatToLabel(n))).toBe(n);
    }
    expect(labelToSeat('K01')).toBeNull();
    expect(labelToSeat('A00')).toBeNull();
    expect(labelToSeat('A11')).toBeNull();
  });

  it('suggests centre-first seats and next closest on conflict', () => {
    const empty = '.'.repeat(100);
    const best = suggestBestSeat(empty);
    // Centre (row 4.5, col 5.5) ties E05, E06, F05, F06 -> lowest n is E05 (45)
    expect(best).toBe(45);
    expect(CENTRE_FIRST_ORDER.slice(0, 4)).toEqual([45, 46, 55, 56]);

    const taken = empty.split('');
    taken[53] = 'h'; // F04 taken
    const alt = suggestNextClosestSeat(taken.join(''), 54);
    expect(alt).toBe(55); // F05 adjacent & closest to centre
  });

  it('reflects right fan strokes symmetrically with unprinted seam', () => {
    expect(ALL_STROKES).toHaveLength(100);
    const leftEdge = seatStroke(50); // i=49, t=1
    const rightEdge = seatStroke(100); // i=49, t=1
    expect(leftEdge.x1 + rightEdge.x1).toBe(1000);
    expect(leftEdge.x2 + rightEdge.x2).toBe(1000);
    expect(rightEdge.x2 - leftEdge.x2).toBe(2); // narrow unprinted seam
    expect(seatStroke(5).gold).toBe(true);
    expect(seatStroke(1).gold).toBe(false);
  });

  it('produces accessible labels and row counts', () => {
    expect(seatAriaLabel(54, '.')).toBe('F04, available, Gate 2');
    expect(seatAriaLabel(54, 'h')).toBe('F04, held, Gate 2');
    expect(seatAriaLabel(54, 'x')).toBe('F04, booked, Gate 2');
    const map = 'h'.repeat(3) + 'x'.repeat(2) + '.'.repeat(95);
    expect(rowCounts(map, 0)).toEqual({ free: 5, held: 3, booked: 2 });
  });
});
