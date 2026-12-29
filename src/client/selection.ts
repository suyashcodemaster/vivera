import { labelToSeat } from '../shared/seat.ts';

const SELECTION_KEY = 'vivera:selectedSeat';

export function readSelectedSeat(): string | null {
  try {
    const raw = sessionStorage.getItem(SELECTION_KEY);
    if (!raw) return null;
    return labelToSeat(raw) !== null ? raw.toUpperCase() : null;
  } catch {
    return null;
  }
}

export function writeSelectedSeat(label: string | null): void {
  try {
    if (!label) {
      sessionStorage.removeItem(SELECTION_KEY);
    } else if (labelToSeat(label) !== null) {
      sessionStorage.setItem(SELECTION_KEY, label.toUpperCase());
    }
  } catch {
    // Storage unavailable (e.g., private mode quota); ignore cleanly
  }
}
