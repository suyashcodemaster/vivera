import { memo } from 'preact/compat';
import { useEffect, useRef } from 'preact/hooks';
import {
  ALL_SEATS,
  ROWS,
  rowCounts,
  seatAriaLabel,
  suggestBestSeat,
  seatToLabel,
} from '../shared/seat.ts';

interface Props {
  map: string;
  selected: string | null;
  row: number;
  onRow: (row: number) => void;
  onSelect: (label: string) => void;
}

// Keep pointer animation out of the component tree and leave hit targets stationary.
function useSeatLight() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const field = ref.current;
    if (!field) return;
    const glow = field.querySelector<HTMLElement>('.seat-glow');
    if (!glow) return;
    const motion = matchMedia('(hover:hover) and (prefers-reduced-motion:no-preference)');
    let frame = 0,
      x = 0,
      y = 0,
      goalX = 0,
      goalY = 0;
    const draw = () => {
      frame = 0;
      x += (goalX - x) * 0.22;
      y += (goalY - y) * 0.22;
      glow.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
      if (Math.abs(x - goalX) + Math.abs(y - goalY) > 0.5) frame = requestAnimationFrame(draw);
    };
    const move = (e: PointerEvent) => {
      if (!motion.matches || e.pointerType !== 'mouse') return;
      const rect = field.getBoundingClientRect();
      goalX = e.clientX - rect.left;
      goalY = e.clientY - rect.top;
      if (e.type === 'pointerenter') {
        x = goalX;
        y = goalY;
      }
      if (!frame) frame = requestAnimationFrame(draw);
    };
    field.addEventListener('pointerenter', move);
    field.addEventListener('pointermove', move);
    return () => {
      cancelAnimationFrame(frame);
      field.removeEventListener('pointerenter', move);
      field.removeEventListener('pointermove', move);
    };
  }, []);
  return ref;
}

export const SeatMap = memo(function SeatMap({ map, selected, row, onRow, onSelect }: Props) {
  const light = useSeatLight();
  const best = suggestBestSeat(map);
  function button(seat: (typeof ALL_SEATS)[number]) {
    const state = map[seat.n - 1];
    const chosen = selected === seat.label && state === '.';
    return (
      <button
        key={seat.label}
        type="button"
        class="seat-btn"
        data-state={state === '.' ? 'free' : state === 'h' ? 'held' : 'booked'}
        aria-pressed={chosen}
        aria-label={seatAriaLabel(seat.n, state)}
        disabled={state !== '.'}
        onClick={() => onSelect(seat.label)}
      >
        <span>{seat.label}</span>
        {(chosen || state !== '.') && (
          <span class="seat-btn-glyph" aria-hidden="true">
            {chosen ? '✓' : state === 'h' ? '/' : '×'}
          </span>
        )}
      </button>
    );
  }
  return (
    <div class="seat-panel">
      <div class="seat-tools">
        <div class="legend-row" aria-label="Seat legend">
          {['Free', 'Held', 'Booked', 'Selected'].map((label, i) => (
            <span key={label} class="legend-item">
              <span class={'legend-swatch swatch-' + label.toLowerCase()} aria-hidden="true">
                {['', '/', '×', '✓'][i]}
              </span>{' '}
              {label}
            </span>
          ))}
        </div>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          disabled={!best}
          onClick={() => best && onSelect(seatToLabel(best))}
        >
          <span aria-hidden="true">✦</span> Suggest best free seat
        </button>
      </div>
      <div class="stage-banner">Stage</div>
      <div class="seat-grid-desktop" role="group" aria-label="Auditorium seat map" ref={light}>
        <span aria-hidden="true" class="seat-light">
          <span class="seat-glow" />
        </span>
        {ROWS.map((letter, index) => (
          <div class="seat-row-line" key={letter}>
            <span class="seat-row-tag" aria-hidden="true">
              {letter}
            </span>
            {ALL_SEATS.slice(index * 10, index * 10 + 10).map(button)}
            <span class="seat-row-tag" aria-hidden="true">
              {letter}
            </span>
          </div>
        ))}
      </div>
      <div class="seat-grid-mobile">
        <div class="row-choice">
          <div class="mini-overview" aria-hidden="true">
            {ALL_SEATS.map((seat) => (
              <span
                key={seat.n}
                class="mini-dot"
                data-s={map[seat.n - 1]}
                data-active={seat.rowIndex === row}
                data-sel={selected === seat.label && map[seat.n - 1] === '.'}
              />
            ))}
          </div>
          <div>
            <strong>
              Row {ROWS[row]} · Gate {row < 5 ? 1 : 2}
            </strong>
            <span>{rowCounts(map, row).free} seats free</span>
            <span>Row A is closest to the stage.</span>
          </div>
        </div>
        <div class="row-picker-grid" role="group" aria-label="Choose a row">
          {ROWS.map((letter, i) => {
            const free = rowCounts(map, i).free;
            return (
              <button
                key={letter}
                type="button"
                class="row-chip"
                aria-label={`Row ${letter}, ${free} free`}
                aria-pressed={row === i}
                onClick={() => onRow(i)}
              >
                <strong>{letter}</strong>
                <span>{free} free</span>
              </button>
            );
          })}
        </div>
        <div class="mobile-5x2" role="group" aria-label={`Seats in row ${ROWS[row]}`}>
          {ALL_SEATS.slice(row * 10, row * 10 + 10).map(button)}
        </div>
      </div>
      <details class="seat-list-alt">
        <summary>Accessible list of available seats</summary>
        <div class="row-wrap">
          {ALL_SEATS.filter((s) => map[s.n - 1] === '.').map((s) => (
            <button
              key={s.n}
              type="button"
              class="btn btn-secondary btn-sm"
              aria-pressed={selected === s.label}
              onClick={() => onSelect(s.label)}
            >
              {s.label} · G{s.gate}
            </button>
          ))}
          {!best && <span class="muted">No seats free right now.</span>}
        </div>
      </details>
    </div>
  );
});
