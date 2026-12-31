import { reviewing, bookingPath } from './booking-path.ts';
import { labelToSeat } from '../shared/seat.ts';

const SELECTION_KEY = reviewing ? 'vivera:review:selectedSeat' : 'vivera:selectedSeat';

export function readSelectedSeat(): string | null {
  try {
    const raw = sessionStorage.getItem(SELECTION_KEY);
    if (!raw) return null;
    return labelToSeat(raw) !== null ? raw.trim().toUpperCase() : null;
  } catch {
    return null;
  }
}

export function writeSelectedSeat(label: string | null): void {
  try {
    if (!label) {
      sessionStorage.removeItem(SELECTION_KEY);
    } else if (labelToSeat(label) !== null) {
      sessionStorage.setItem(SELECTION_KEY, label.trim().toUpperCase());
    }
  } catch {
    // Storage unavailable (e.g., private mode quota); ignore cleanly
  }
}

export function seatLink(label: string): URL {
  const link = new URL(bookingPath('/seats'), window.location.origin);
  link.searchParams.set('seat', label);
  return link;
}

export function selectSeat(label: string) {
  writeSelectedSeat(label);
  history.replaceState(history.state, '', seatLink(label));
}
