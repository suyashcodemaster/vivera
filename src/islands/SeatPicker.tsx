import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiClientError, apiFetch, clearStableKey, getStableKey } from '../client/api.ts';
import { LiveClient } from '../client/live.ts';
import { readSelectedSeat, writeSelectedSeat } from '../client/selection.ts';
import type { AvailabilityDto, ClaimDto, MeDto } from '../shared/contract.ts';
import {
  ALL_SEATS,
  labelToSeat,
  rowCounts,
  ROWS,
  seatAriaLabel,
  seatToGate,
  seatToLabel,
  suggestBestSeat,
  suggestNextClosestSeat,
  TOTAL_SEATS,
} from '../shared/seat.ts';
import { QueuePanel } from './QueuePanel.tsx';

export function SeatPicker() {
  const [avail, setAvail] = useState<AvailabilityDto | null>(null);
  const [me, setMe] = useState<MeDto | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [activeRow, setActiveRow] = useState<number>(5); // Row F default on mobile
  const [status, setStatus] = useState<
    'loading' | 'connected' | 'reconnecting' | 'offline' | 'manual'
  >('loading');
  const [lastUpdateMs, setLastUpdateMs] = useState<number | null>(null);
  const [holding, setHolding] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [netError, setNetError] = useState<string | null>(null);
  const liveRef = useRef<LiveClient | null>(null);

  async function refreshMe() {
    try {
      const r = await apiFetch<MeDto>('/api/me', { skipAuthRetry: true });
      setMe(r.data);
    } catch {
      setMe(null);
    }
  }

  async function refreshAvailability(): Promise<AvailabilityDto | null> {
    try {
      const r = await apiFetch<AvailabilityDto>('/api/availability');
      setAvail(r.data);
      setLastUpdateMs(Date.now());
      setNetError(null);
      return r.data;
    } catch (e) {
      setNetError(e instanceof ApiClientError ? e.message : 'Unable to load live seats right now.');
      return null;
    }
  }

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('seat');
    const validUrl = fromUrl && labelToSeat(fromUrl) !== null ? fromUrl.toUpperCase() : null;
    const saved = validUrl ?? readSelectedSeat();
    if (saved) {
      setSelected(saved);
      const n = labelToSeat(saved);
      if (n) setActiveRow(Math.floor((n - 1) / 10));
      writeSelectedSeat(saved);
    }

    void refreshAvailability();
    void refreshMe();

    const live = new LiveClient({
      onSnapshot: (data) => {
        setAvail(data);
        setLastUpdateMs(Date.now());
        setNetError(null);
      },
      onRefreshMe: () => {
        void refreshMe();
      },
      onStatus: (s, ts) => {
        setStatus(s);
        if (ts) setLastUpdateMs(ts);
      },
      onAuthExpired: () => {
        setMe(null);
      },
    });
    live.start();
    liveRef.current = live;

    return () => {
      live.close();
      liveRef.current = null;
    };
  }, []);

  function chooseSeat(label: string) {
    const n = labelToSeat(label);
    if (!n) return;
    setSelected(label);
    setActiveRow(Math.floor((n - 1) / 10));
    writeSelectedSeat(label);
    setError(null);
    setMessage(
      `Selected ${label}, Gate ${seatToGate(n)}. Press Hold seat to lock it for 5 minutes.`,
    );
  }

  function onSuggestBest() {
    if (!avail) return;
    const n = suggestBestSeat(avail.map);
    if (n === null) {
      setMessage('No free seats right now. Join the waitlist below.');
      return;
    }
    chooseSeat(seatToLabel(n));
  }

  async function onHold() {
    if (!selected) return;
    if (!me) {
      writeSelectedSeat(selected);
      window.location.assign('/login?next=/seats');
      return;
    }
    setHolding(true);
    setError(null);
    setMessage(null);
    const key = getStableKey(`hold:${selected}`);
    try {
      await apiFetch<ClaimDto>('/api/holds', {
        method: 'POST',
        body: { seat: selected },
        idempotencyKey: key,
      });
      clearStableKey(`hold:${selected}`);
      writeSelectedSeat(null);
      window.location.assign('/checkout');
    } catch (e) {
      clearStableKey(`hold:${selected}`);
      if (e instanceof ApiClientError) {
        if (e.code === 'SEAT_TAKEN') {
          const prevN = labelToSeat(selected) ?? 54;
          const fresh = await refreshAvailability();
          const freshMap = fresh?.map ?? avail?.map ?? '';
          const alt =
            freshMap.length === TOTAL_SEATS ? suggestNextClosestSeat(freshMap, prevN) : null;
          if (alt) {
            const altLabel = seatToLabel(alt);
            setSelected(altLabel);
            writeSelectedSeat(altLabel);
            setError(
              `${selected} was just taken. Suggested closest free seat: ${altLabel} (not held yet).`,
            );
          } else {
            setError(e.message);
          }
        } else if (e.code === 'ACTIVE_CLAIM') {
          await refreshMe();
          setError(e.message);
        } else if (e.code === 'UNAUTHORIZED') {
          writeSelectedSeat(selected);
          window.location.assign('/login?next=/seats');
        } else {
          setError(e.message);
        }
      } else {
        setError('Network error while holding seat. No charge was made.');
      }
    } finally {
      setHolding(false);
    }
  }

  const map = avail?.map ?? '.'.repeat(TOTAL_SEATS);
  const selectedN = selected ? labelToSeat(selected) : null;
  const selectedChar = selectedN ? map[selectedN - 1] : null;
  const selectedAvailable = selectedChar === '.';
  const activeClaim = me?.claim ?? null;
  const hasHold = activeClaim?.state === 'HELD' || activeClaim?.state === 'CHECKING';
  const hasTicket = activeClaim?.state === 'CONFIRMED' && me?.ticketRef !== null;
  const isSoldOut = avail !== null && avail.confirmed >= TOTAL_SEATS;
  const salesOpen = avail?.sales === 'OPEN';

  const statusAgeSec = lastUpdateMs
    ? Math.max(0, Math.round((Date.now() - lastUpdateMs) / 1000))
    : null;

  return (
    <div class="stack-5">
      {netError && (
        <div class="notice notice-warn row-wrap" role="alert">
          <span>
            {netError} Live status could not be refreshed — never assume sold out offline.
          </span>
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            onClick={() => liveRef.current?.manualRetry()}
          >
            Retry
          </button>
        </div>
      )}

      {hasTicket && (
        <div class="notice notice-ok row-wrap">
          <span>
            You already own a confirmed pass (<strong>{me?.ticketRef}</strong>).
          </span>
          <a class="btn btn-primary btn-sm" href="/ticket">
            Open my pass
          </a>
        </div>
      )}

      {hasHold && (
        <div class="notice notice-warn row-wrap">
          <span>
            {activeClaim?.state === 'CHECKING'
              ? 'We are checking your payment. Do not start another hold.'
              : `You are holding ${activeClaim?.seat ?? 'a seat'}.`}
          </span>
          <a class="btn btn-primary btn-sm" href="/checkout">
            Resume checkout
          </a>
        </div>
      )}

      {avail && avail.sales === 'PREVIEW' && (
        <div class="notice">
          Preview mode — inspect seats and sign in early. Seat holds open when the organizer starts
          sales.
        </div>
      )}
      {avail && avail.sales === 'PAUSED' && (
        <div class="notice notice-warn">
          Sales are paused briefly. Existing holds and payments continue normally.
        </div>
      )}
      {avail && (avail.sales === 'FINAL' || isSoldOut) && (
        <div class="notice notice-bad">
          {isSoldOut
            ? 'Sold out — all 100 numbered seats are confirmed.'
            : 'Sales are closed for this run.'}
        </div>
      )}

      <div class="seats-summary-bar">
        <div>
          <span class="meta-label">Live inventory</span>
          <div class="seats-count" aria-live="polite">
            {avail ? `${avail.free} of ${TOTAL_SEATS} free` : 'Loading…'}
          </div>
        </div>
        <div class="row-wrap" style="font-size:0.875rem">
          {avail && (
            <span class="muted tabular">
              {avail.held} held · {avail.confirmed} booked
            </span>
          )}
          <span class="badge" aria-live="polite">
            {status === 'connected'
              ? 'Live'
              : status === 'offline'
                ? 'Offline'
                : status === 'manual'
                  ? 'Manual refresh'
                  : 'Syncing'}
            {status !== 'connected' && statusAgeSec !== null ? ` · ${statusAgeSec}s ago` : ''}
          </span>
          {status === 'manual' && (
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              onClick={() => liveRef.current?.manualRetry()}
            >
              Refresh
            </button>
          )}
        </div>
      </div>

      <div class="seats-layout">
        <div class="stack-4" aria-busy={!avail}>
          <div class="stage-banner">Stage</div>

          <div class="legend-row" aria-label="Seat legend">
            <span class="legend-item">
              <span class="legend-swatch" aria-hidden="true" /> Free
            </span>
            <span class="legend-item">
              <span class="legend-swatch swatch-held" aria-hidden="true">
                /
              </span>{' '}
              Held
            </span>
            <span class="legend-item">
              <span class="legend-swatch swatch-booked" aria-hidden="true">
                ×
              </span>{' '}
              Booked
            </span>
            <span class="legend-item">
              <span class="legend-swatch swatch-selected" aria-hidden="true">
                ✓
              </span>{' '}
              Selected
            </span>
          </div>

          <div class="row-wrap">
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              disabled={!avail || avail.free === 0}
              onClick={onSuggestBest}
            >
              Suggest best free seat
            </button>
            <span class="muted" style="font-size:0.8125rem">
              Rows A–E: Gate 1 · Rows F–J: Gate 2
            </span>
          </div>

          {/* Desktop 10-column seat map */}
          <div class="seat-grid-desktop" role="group" aria-label="Auditoria seat map">
            {ROWS.map((rowLetter, rowIndex) => {
              const rowSeats = ALL_SEATS.slice(rowIndex * 10, rowIndex * 10 + 10);
              return (
                <div class="seat-row-line" key={rowLetter}>
                  <span class="seat-row-tag" aria-hidden="true">
                    {rowLetter}
                  </span>
                  {rowSeats.slice(0, 5).map((seat) => {
                    const ch = map[seat.n - 1] ?? '.';
                    const isSel = selected === seat.label;
                    const disabled = ch !== '.';
                    return (
                      <button
                        key={seat.label}
                        type="button"
                        class="seat-btn"
                        data-state={ch === '.' ? 'free' : ch === 'h' ? 'held' : 'booked'}
                        aria-pressed={isSel}
                        aria-label={seatAriaLabel(seat.n, ch)}
                        disabled={disabled}
                        onClick={() => chooseSeat(seat.label)}
                      >
                        <span>{seat.label}</span>
                        <span class="seat-btn-glyph" aria-hidden="true">
                          {isSel ? '✓' : ch === 'h' ? '/' : ch === 'x' ? '×' : ''}
                        </span>
                      </button>
                    );
                  })}
                  <span class="seat-aisle" aria-hidden="true" />
                  {rowSeats.slice(5, 10).map((seat) => {
                    const ch = map[seat.n - 1] ?? '.';
                    const isSel = selected === seat.label;
                    const disabled = ch !== '.';
                    return (
                      <button
                        key={seat.label}
                        type="button"
                        class="seat-btn"
                        data-state={ch === '.' ? 'free' : ch === 'h' ? 'held' : 'booked'}
                        aria-pressed={isSel}
                        aria-label={seatAriaLabel(seat.n, ch)}
                        disabled={disabled}
                        onClick={() => chooseSeat(seat.label)}
                      >
                        <span>{seat.label}</span>
                        <span class="seat-btn-glyph" aria-hidden="true">
                          {isSel ? '✓' : ch === 'h' ? '/' : ch === 'x' ? '×' : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>

          {/* Mobile two-step row selector + 5x2 grid */}
          <div class="seat-grid-mobile">
            <div class="mini-overview" aria-hidden="true">
              {ALL_SEATS.map((seat) => (
                <span
                  key={seat.n}
                  class="mini-dot"
                  data-s={map[seat.n - 1] ?? '.'}
                  data-sel={selected === seat.label ? '1' : '0'}
                />
              ))}
            </div>
            <div class="row-picker-grid" role="group" aria-label="Choose a row">
              {ROWS.map((letter, idx) => {
                const counts = rowCounts(map, idx);
                return (
                  <button
                    key={letter}
                    type="button"
                    class="row-chip"
                    aria-pressed={activeRow === idx}
                    onClick={() => setActiveRow(idx)}
                  >
                    <strong>Row {letter}</strong>
                    <span class="tabular">
                      {counts.free} free · G{idx < 5 ? 1 : 2}
                    </span>
                  </button>
                );
              })}
            </div>
            <div class="mobile-5x2" role="group" aria-label={`Seats in row ${ROWS[activeRow]}`}>
              {ALL_SEATS.slice(activeRow * 10, activeRow * 10 + 10).map((seat) => {
                const ch = map[seat.n - 1] ?? '.';
                const isSel = selected === seat.label;
                return (
                  <button
                    key={seat.label}
                    type="button"
                    class="seat-btn"
                    data-state={ch === '.' ? 'free' : ch === 'h' ? 'held' : 'booked'}
                    aria-pressed={isSel}
                    aria-label={seatAriaLabel(seat.n, ch)}
                    disabled={ch !== '.'}
                    onClick={() => chooseSeat(seat.label)}
                  >
                    <span>{seat.label}</span>
                    <span class="seat-btn-glyph" aria-hidden="true">
                      {isSel ? '✓' : ch === 'h' ? '/' : ch === 'x' ? '×' : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Native list alternative */}
          <details class="seat-list-alt">
            <summary style="cursor:pointer;font-weight:700;min-height:44px;display:flex;align-items:center">
              Accessible list of available seats
            </summary>
            <div class="row-wrap" style="padding-top:12px">
              {ALL_SEATS.filter((s) => map[s.n - 1] === '.').map((s) => (
                <button
                  key={s.label}
                  type="button"
                  class="btn btn-secondary btn-sm"
                  aria-pressed={selected === s.label}
                  onClick={() => chooseSeat(s.label)}
                >
                  {s.label} · G{s.gate}
                </button>
              ))}
              {avail && avail.free === 0 && <span class="muted">No seats free right now.</span>}
            </div>
          </details>
        </div>

        <aside class="seat-sidebar" aria-label="Seat selection summary">
          <div>
            <span class="meta-label">Your selection</span>
            <div class="selected-readout">{selected ?? 'None'}</div>
            {selectedN && (
              <p class="muted" style="margin:6px 0 0;font-size:0.9375rem">
                Gate {seatToGate(selectedN)} · ₹199 (Test Mode)
              </p>
            )}
          </div>

          {message && (
            <div class="notice notice-ok" role="status" aria-live="polite">
              {message}
            </div>
          )}
          {error && (
            <div class="notice notice-bad" role="alert">
              {error}
            </div>
          )}

          {me && !me.eligible && me.domain && (
            <div class="notice notice-warn">
              This event requires a verified <strong>@{me.domain}</strong> address.{' '}
              <a href="/login?next=/seats">Switch account</a>.
            </div>
          )}

          {!hasTicket && !hasHold && (
            <>
              <button
                type="button"
                class="btn btn-primary"
                disabled={
                  !selected ||
                  !selectedAvailable ||
                  !salesOpen ||
                  holding ||
                  (me !== null && !me.eligible) ||
                  activeClaim?.state === 'WAITING'
                }
                onClick={onHold}
              >
                {holding
                  ? 'Holding…'
                  : !me
                    ? selected
                      ? `Sign in to hold ${selected}`
                      : 'Choose a seat'
                    : selected && selectedAvailable
                      ? `Hold ${selected} for 5 min · ₹199`
                      : 'Choose an available seat'}
              </button>
              <p class="muted" style="margin:0;font-size:0.8125rem">
                Selecting a seat never reserves it. Holding locks the seat for exactly 300 seconds.
              </p>
            </>
          )}

          <QueuePanel
            claim={activeClaim}
            position={me?.position ?? null}
            queueOpen={Boolean(avail?.queueOpen)}
            connected={status === 'connected'}
            signedIn={me !== null}
            eligible={me?.eligible ?? true}
            onRefresh={() => {
              void refreshMe();
              void refreshAvailability();
            }}
          />
        </aside>
      </div>
    </div>
  );
}
