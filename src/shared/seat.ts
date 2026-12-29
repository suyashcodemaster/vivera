import type { Gate } from './contract.ts';

export const TOTAL_SEATS = 100;
export const ROWS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'] as const;
export const SEATS_PER_ROW = 10;

export interface SeatInfo {
  readonly n: number;
  readonly rowIndex: number;
  readonly row: (typeof ROWS)[number];
  readonly col: number;
  readonly label: string;
  readonly gate: Gate;
  readonly distSq: number;
}

export interface SeatStroke {
  readonly n: number;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly gold: boolean;
  readonly midX: number;
  readonly midY: number;
}

export function seatToLabel(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > TOTAL_SEATS) {
    throw new RangeError(`Invalid seat number: ${n}`);
  }
  const rowIndex = Math.floor((n - 1) / SEATS_PER_ROW);
  const col = ((n - 1) % SEATS_PER_ROW) + 1;
  return `${ROWS[rowIndex]}${String(col).padStart(2, '0')}`;
}

export function labelToSeat(raw: string): number | null {
  const s = raw.trim().toUpperCase();
  const m = /^([A-J])(0[1-9]|10)$/.exec(s);
  if (!m) return null;
  const rowIndex = ROWS.indexOf(m[1] as (typeof ROWS)[number]);
  const col = Number(m[2]);
  return rowIndex * SEATS_PER_ROW + col;
}

export function seatToGate(n: number): Gate {
  if (!Number.isInteger(n) || n < 1 || n > TOTAL_SEATS) {
    throw new RangeError(`Invalid seat number: ${n}`);
  }
  return n <= 50 ? 1 : 2;
}

export function seatDistanceSq(n: number): number {
  const rowIndex = Math.floor((n - 1) / SEATS_PER_ROW);
  const col = ((n - 1) % SEATS_PER_ROW) + 1;
  const dr = rowIndex - 4.5;
  const dc = col - 5.5;
  return dr * dr + dc * dc;
}

export const ALL_SEATS: readonly SeatInfo[] = Array.from({ length: TOTAL_SEATS }, (_, idx) => {
  const n = idx + 1;
  const rowIndex = Math.floor((n - 1) / SEATS_PER_ROW);
  const col = ((n - 1) % SEATS_PER_ROW) + 1;
  return {
    n,
    rowIndex,
    row: ROWS[rowIndex],
    col,
    label: seatToLabel(n),
    gate: seatToGate(n),
    distSq: seatDistanceSq(n),
  };
});

/** Centre-first order: ascending squared distance to (row 4.5, col 5.5), then n ascending. */
export const CENTRE_FIRST_ORDER: readonly number[] = [...ALL_SEATS]
  .sort((a, b) => a.distSq - b.distSq || a.n - b.n)
  .map((s) => s.n);

export function suggestBestSeat(map: string): number | null {
  if (map.length !== TOTAL_SEATS) return null;
  for (const n of CENTRE_FIRST_ORDER) {
    if (map[n - 1] === '.') return n;
  }
  return null;
}

export function suggestNextClosestSeat(map: string, fromSeat: number): number | null {
  if (map.length !== TOTAL_SEATS) return null;
  const fromRow = Math.floor((fromSeat - 1) / SEATS_PER_ROW);
  const fromCol = ((fromSeat - 1) % SEATS_PER_ROW) + 1;
  let best: number | null = null;
  let bestScore = Infinity;
  let bestCentre = Infinity;
  for (const seat of ALL_SEATS) {
    if (seat.n === fromSeat || map[seat.n - 1] !== '.') continue;
    const dr = seat.rowIndex - fromRow;
    const dc = seat.col - fromCol;
    const score = dr * dr + dc * dc;
    if (
      score < bestScore ||
      (score === bestScore && seat.distSq < bestCentre) ||
      (score === bestScore && seat.distSq === bestCentre && best !== null && seat.n < best)
    ) {
      best = seat.n;
      bestScore = score;
      bestCentre = seat.distSq;
    }
  }
  return best;
}

export function seatStroke(n: number): SeatStroke {
  const i = (n - 1) % 50;
  const t = i / 49;
  const lx1 = 24 + 370 * t;
  const lx2 = 423 + 76 * t;
  const x1 = n <= 50 ? lx1 : 1000 - lx1;
  const x2 = n <= 50 ? lx2 : 1000 - lx2;
  const y1 = 48;
  const y2 = 599;
  return {
    n,
    x1: Math.round(x1 * 100) / 100,
    y1,
    x2: Math.round(x2 * 100) / 100,
    y2,
    gold: n % 5 === 0,
    midX: Math.round(((x1 + x2) / 2) * 100) / 100,
    midY: Math.round(((y1 + y2) / 2) * 100) / 100,
  };
}

export const ALL_STROKES: readonly SeatStroke[] = Array.from({ length: TOTAL_SEATS }, (_, idx) =>
  seatStroke(idx + 1),
);

export function seatAriaLabel(n: number, char: string): string {
  const label = seatToLabel(n);
  const gate = seatToGate(n);
  if (char === '.') return `${label}, available, Gate ${gate}`;
  if (char === 'h') return `${label}, held, Gate ${gate}`;
  return `${label}, booked, Gate ${gate}`;
}

export function rowCounts(
  map: string,
  rowIndex: number,
): { free: number; held: number; booked: number } {
  const start = rowIndex * SEATS_PER_ROW;
  let free = 0;
  let held = 0;
  let booked = 0;
  for (let i = 0; i < SEATS_PER_ROW; i++) {
    const ch = map[start + i];
    if (ch === '.') free++;
    else if (ch === 'h') held++;
    else booked++;
  }
  return { free, held, booked };
}

export function seatIndexLabel(n: number): string {
  return `Seat ${seatToLabel(n)} · No. ${String(n).padStart(3, '0')} of ${TOTAL_SEATS}`;
}
