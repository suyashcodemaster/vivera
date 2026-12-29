import { useEffect, useRef, useState } from 'preact/hooks';
import type { AdminOverviewDto } from '../shared/contract.ts';
import { formatIstShort } from '../shared/clock.ts';
import { TOTAL_SEATS } from '../shared/seat.ts';

interface Props {
  data: AdminOverviewDto;
  updated: number;
  automatic: boolean;
  onToggle: () => void;
}

export function Activity({ data, updated, automatic, onToggle }: Props) {
  const previous = useRef(data);
  const [changes, setChanges] = useState<{ ms: number; text: string }[]>([]);
  useEffect(() => {
    const last = previous.current;
    previous.current = data;
    const counts = [
      ['Tickets', data.confirmed - last.confirmed],
      ['Admissions', data.admitted - last.admitted],
      ['Holds', data.held - last.held],
      ['Waiting', data.waiting - last.waiting],
    ] as const;
    const text = counts
      .filter(([, n]) => n !== 0)
      .map(([label, n]) => label + ' ' + (n > 0 ? '+' : '') + n)
      .join(' · ');
    if (text) setChanges((list) => [{ ms: updated, text }, ...list].slice(0, 4));
  }, [data, updated]);

  return (
    <section class="activity" aria-label="Booking and entry activity">
      <div class="activity-head">
        <div>
          <h2>Room activity</h2>
          <span>
            Updated {formatIstShort(updated)} IST · {automatic ? 'Every 15 seconds' : 'Paused'}
          </span>
        </div>
        <button class="btn btn-secondary btn-sm" type="button" onClick={onToggle}>
          {automatic ? 'Pause updates' : 'Resume updates'}
        </button>
      </div>
      <div class="activity-bars">
        {(
          [
            ['Booked', data.confirmed],
            ['Checked in', data.admitted],
          ] as const
        ).map(([label, count]) => (
          <div key={label}>
            <label>
              {label}{' '}
              <strong>
                {count} / {TOTAL_SEATS}
              </strong>
              <progress value={count} max={TOTAL_SEATS} aria-label={label} />
            </label>
          </div>
        ))}
      </div>
      <div class="activity-feed">
        <strong>Net changes while viewing</strong>
        {changes.length === 0 ? (
          <span>No changes recorded yet.</span>
        ) : (
          changes.map((c) => (
            <span key={c.ms}>
              {formatIstShort(c.ms)} · {c.text}
            </span>
          ))
        )}
      </div>
    </section>
  );
}
