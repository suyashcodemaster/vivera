import { useEffect, useRef, useState } from 'preact/hooks';
import {
  apiFetch,
  errorMessage,
  redirectIfUnauthorized,
  subscribeAuthLogout,
} from '../client/api.ts';
import { formatInr, formatIstDateTime } from '../shared/clock.ts';
import type { ReviewOperationsDto } from '../shared/contract.ts';
import { Activity } from './Activity.tsx';
import { OpsTotals } from './OpsTotals.tsx';

function exportSeats(rows: ReviewOperationsDto['bookings']) {
  const content = [
    'Test seat,Gate,Amount (paise),Refunded (paise),Issued UTC,Admitted UTC',
    ...rows.map((r) =>
      [
        r.seat,
        r.gate,
        r.amount,
        r.refunded,
        new Date(r.issued).toISOString(),
        r.used ? new Date(r.used).toISOString() : '',
      ].join(','),
    ),
  ].join('\r\n');
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  link.href = url;
  link.download = 'vivera-review-seats.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function ReviewOps() {
  const [data, setData] = useState<ReviewOperationsDto | null>(null);
  const [updated, setUpdated] = useState(0);
  const [automatic, setAutomatic] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [saving, setSaving] = useState(false);
  const request = useRef(0);
  async function refresh() {
    const id = ++request.current;
    try {
      const res = await apiFetch<ReviewOperationsDto>('/api/operations');
      if (id !== request.current) return;
      setData(res.data);
      setUpdated(res.nowMs);
      setError('');
    } catch (e) {
      if (id === request.current && !redirectIfUnauthorized(e, '/ops'))
        setError(errorMessage(e, 'Could not refresh the room. Check your connection.'));
    }
  }
  useEffect(() => {
    void refresh();
    const unsubscribe = subscribeAuthLogout(() => location.replace('/review/login'));
    return () => {
      request.current++;
      unsubscribe();
    };
  }, []);
  useEffect(() => {
    if (!automatic) return;
    const update = () => {
      if (!document.hidden) void refresh();
    };
    const timer = setInterval(update, 15000);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [automatic]);
  async function toggleDoors() {
    if (!data || saving) return;
    setSaving(true);
    try {
      await apiFetch('/api/doors', {
        method: 'PATCH',
        idempotencyKey: crypto.randomUUID(),
        body: { ifRev: data.overview.policyRev, doors: !data.overview.doors },
      });
      await refresh();
    } catch (e) {
      if (!redirectIfUnauthorized(e, '/ops')) {
        await refresh();
        setError(errorMessage(e, 'Change unconfirmed. Refresh before trying again.'));
      }
    } finally {
      setSaving(false);
    }
  }
  const reload = (
    <button class="btn btn-secondary btn-sm" onClick={() => void refresh()}>
      Refresh
    </button>
  );
  const warning = error && (
    <div class="notice notice-warn" role="alert">
      {error}
    </div>
  );
  if (!data)
    return (
      <div class="stack-3">
        {warning || 'Checking the review room…'}
        {error && reload}
      </div>
    );
  const { overview, bookings, scans } = data;
  const visible = bookings.filter((r) => r.seat.includes(filter.trim().toUpperCase()));
  return (
    <div class="stack-4">
      {warning}
      <section class="review-control stack-3">
        <div class="row-wrap" style="justify-content:space-between">
          <h2>Test doors {overview.doors ? 'open' : 'closed'}</h2>
          <button class="btn btn-primary" disabled={saving} onClick={() => void toggleDoors()}>
            {saving ? 'Updating…' : overview.doors ? 'Close test doors' : 'Open test doors'}
          </button>
        </div>
        <p>
          These doors are shared by invited reviewers. Opening them allows check-in for test passes
          only. Public sales and gates stay separate.
        </p>
        <div class="row-wrap">
          <a class="btn btn-secondary" href="/review/scan">
            Open gate scanner
          </a>
          <a href="/review/ticket">My pass</a>
          <a href="/review/seats">Book a seat</a>
        </div>
      </section>
      <Activity
        data={overview}
        updated={updated}
        automatic={automatic}
        onToggle={() => {
          if (!automatic) void refresh();
          setAutomatic(!automatic);
        }}
      />
      <OpsTotals overview={overview} />
      <section class="stack-3">
        <div class="row-wrap" style="justify-content:space-between">
          <h2 class="ops-section-title">Bookings &amp; payments</h2>
          {reload}
        </div>
        <div class="row-wrap">
          <input
            class="input"
            type="search"
            value={filter}
            onInput={(e) => setFilter(e.currentTarget.value)}
            aria-label="Find a seat"
            placeholder="Find a seat, e.g. F04"
            style="max-width:230px"
          />
          <button
            class="btn btn-secondary btn-sm"
            disabled={!visible.length}
            onClick={() => exportSeats(visible)}
          >
            Export seats CSV
          </button>
        </div>
        {visible.length ? (
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead>
                <tr>
                  <th>Seat</th>
                  <th>Gate</th>
                  <th>Paid</th>
                  <th>Issued</th>
                  <th>Entry</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((b) => (
                  <tr key={b.seat}>
                    <th scope="row">
                      {b.seat}
                      {b.mine ? ' · You' : ''}
                    </th>
                    <td>{b.gate}</td>
                    <td>
                      {formatInr(b.amount - b.refunded)}
                      {b.refunded ? ' · Partial refund' : ''}
                    </td>
                    <td>{formatIstDateTime(b.issued)}</td>
                    <td>{b.used ? 'Admitted · ' + formatIstDateTime(b.used) : 'Not scanned'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>
            {bookings.length
              ? 'No matching seats.'
              : 'Complete a private booking to see the seat and its payment here.'}
          </p>
        )}
      </section>
      <section class="stack-3">
        <h2 class="ops-section-title">Recent gate scans</h2>
        {scans.length ? (
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead>
                <tr>
                  <th>Decision</th>
                  <th>Seat</th>
                  <th>Gate</th>
                  <th>Scanned</th>
                </tr>
              </thead>
              <tbody>
                {scans.map((s) => (
                  <tr>
                    <th scope="row">{s.result.replaceAll('_', ' ')}</th>
                    <td>{s.seat ?? '—'}</td>
                    <td>{s.gate}</td>
                    <td>{formatIstDateTime(s.time)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>
            Scan a test pass to see the decision. A repeat scan leaves the admission count
            unchanged.
          </p>
        )}
      </section>
    </div>
  );
}
