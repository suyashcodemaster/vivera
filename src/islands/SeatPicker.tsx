import { bookingPath, reviewing } from '../client/booking-path.ts';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  ApiClientError,
  apiFetch,
  clearStableKey,
  errorMessage,
  getStableKey,
  redirectIfUnauthorized,
} from '../client/api.ts';
import { LiveClient } from '../client/live.ts';
import { readSelectedSeat, seatLink, selectSeat, writeSelectedSeat } from '../client/selection.ts';
import type { AvailabilityDto, ClaimDto, MeDto } from '../shared/contract.ts';
import {
  ALL_SEATS,
  labelToSeat,
  seatToLabel,
  suggestNextClosestSeat,
  TOTAL_SEATS,
} from '../shared/seat.ts';
import { QueuePanel } from './QueuePanel.tsx';
import { SeatMap } from './SeatMap.tsx';

function initialSeat() {
  const raw = new URLSearchParams(location.search).get('seat');
  const n = raw && labelToSeat(raw);
  return n ? seatToLabel(n) : readSelectedSeat();
}

export function SeatPicker() {
  const [avail, setAvail] = useState<AvailabilityDto | null>(null);
  const [me, setMe] = useState<MeDto | null | undefined>(undefined);
  const [selected, setSelected] = useState(initialSeat);
  const seatNumber = selected ? labelToSeat(selected) : null;
  const seat = seatNumber ? ALL_SEATS[seatNumber - 1] : null;
  const [row, setRow] = useState(seat?.rowIndex ?? 5);
  const [status, setStatus] = useState<
    'loading' | 'connected' | 'reconnecting' | 'offline' | 'manual'
  >('loading');
  const [holding, setHolding] = useState(false);
  const [error, setError] = useState('');
  const [netError, setNetError] = useState('');
  const [accountError, setAccountError] = useState('');
  const [sharing, setSharing] = useState<'copied' | 'manual' | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const liveRef = useRef<LiveClient | null>(null);
  const accountRequest = useRef(0);
  const holdInProgress = useRef(false);

  async function refreshMe() {
    const request = ++accountRequest.current;
    try {
      const { data } = await apiFetch<MeDto>('/api/me', { skipAuthRetry: !reviewing });
      if (request !== accountRequest.current) return;
      setAccountError('');
      setMe(data);
    } catch (e) {
      if (request !== accountRequest.current) return;
      if (e instanceof ApiClientError && e.status === 401) {
        if (reviewing) {
          redirectIfUnauthorized(e, '/seats');
          return;
        }
        setMe(null);
        setAccountError('');
      } else setAccountError('We couldn’t check your account. Try again before reserving.');
    }
  }

  useEffect(() => {
    if (selected) writeSelectedSeat(selected);
    const live = new LiveClient({
      onSnapshot: (data) => {
        setAvail(data);
        setConflict((current) => {
          const n = current && labelToSeat(current);
          return n && data.map[n - 1] !== '.' ? null : current;
        });
        setNetError('');
      },
      onSnapshotError: (e) => setNetError(errorMessage(e, 'Unable to refresh seats.')),
      onRefreshMe: () => void refreshMe(),
      onStatus: setStatus,
      onAuthExpired: () => {
        accountRequest.current++;
        setMe(null);
        window.location.reload();
      },
    });
    liveRef.current = live;
    void live.refresh();
    live.start();
    void refreshMe();
    return () => {
      accountRequest.current++;
      live.close();
      liveRef.current = null;
    };
  }, []);

  const choose = useCallback((label: string) => {
    if (holdInProgress.current) return;
    const n = labelToSeat(label);
    if (!n) return;
    setSelected(label);
    setRow(ALL_SEATS[n - 1].rowIndex);
    selectSeat(label);
    setSharing(null);
    setError('');
    setConflict(null);
  }, []);
  async function shareSeat() {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(seatLink(selected).href);
      setSharing('copied');
    } catch {
      setSharing('manual');
    }
  }
  function refresh() {
    void refreshMe();
    liveRef.current?.manualRetry();
  }

  const claim = me?.claim;
  const reserved = claim?.state === 'HELD' || claim?.state === 'CHECKING';
  const confirmed = claim?.state === 'CONFIRMED' && !!me?.ticketRef;
  const waiting = claim?.state === 'WAITING';
  const available = seat && avail?.map[seat.n - 1] === '.' && conflict !== selected;
  const alternate = seat && avail && !available ? suggestNextClosestSeat(avail.map, seat.n) : null;
  const open = avail?.sales === 'OPEN';
  const offline = status === 'offline';
  const blocked =
    !!accountError || me === undefined || offline || !!netError || me?.eligible === false;

  async function hold() {
    if (!selected || !available || !open || blocked || holdInProgress.current) return;
    if (!me) {
      writeSelectedSeat(selected);
      location.assign(bookingPath('/login?next=/seats'));
      return;
    }
    holdInProgress.current = true;
    setHolding(true);
    setError('');
    const action = 'hold:' + selected;
    try {
      await apiFetch<ClaimDto>('/api/holds', {
        method: 'POST',
        body: { seat: selected },
        idempotencyKey: getStableKey(action),
      });
      clearStableKey(action);
      writeSelectedSeat(null);
      location.assign(bookingPath('/checkout'));
    } catch (e) {
      if (e instanceof ApiClientError && e.status >= 400 && e.status < 500) clearStableKey(action);
      if (redirectIfUnauthorized(e, '/seats')) return;
      if (e instanceof ApiClientError && e.code === 'SEAT_TAKEN') setConflict(selected);
      else
        setError(
          errorMessage(e, 'Unable to confirm this reservation. Please check your connection.'),
        );
      refresh();
      holdInProgress.current = false;
      setHolding(false);
    }
  }

  const soldOut = avail?.confirmed === TOTAL_SEATS;
  const unavailable = seat && avail && !available && !reserved && !confirmed && !holding;
  return (
    <div class="stack-4">
      <div class="seats-summary-bar">
        <strong class="seats-count">
          {avail ? `${avail.free} of ${TOTAL_SEATS} free` : 'Checking availability…'}
        </strong>
        <div class="row-wrap">
          {avail && (
            <span class="muted tabular">
              {avail.held} held · {avail.confirmed} booked
            </span>
          )}
          <span
            class="live-status"
            data-live={status === 'connected' && !!avail && !netError}
            role="status"
          >
            {offline
              ? 'Offline'
              : status === 'manual'
                ? 'Manual refresh'
                : status === 'connected' && avail && !netError
                  ? 'Live'
                  : 'Updating…'}
          </span>
          {status === 'manual' && (
            <button type="button" class="btn btn-secondary btn-sm" onClick={refresh}>
              Refresh
            </button>
          )}
        </div>
      </div>
      {(netError || accountError || offline) && (
        <div class="notice notice-warn row-wrap" role="alert">
          {offline ? 'You’re offline. Availability may have changed.' : netError || accountError}
          <button type="button" class="btn btn-secondary btn-sm" onClick={refresh}>
            Retry
          </button>
        </div>
      )}
      {confirmed && (
        <div class="notice notice-ok row-wrap">
          Your pass is confirmed.{' '}
          <a class="btn btn-primary btn-sm" href={bookingPath('/ticket')}>
            Open my pass
          </a>
        </div>
      )}
      {reserved && (
        <div class="notice notice-warn row-wrap">
          {claim.state === 'CHECKING'
            ? 'Checking your payment. Please don’t pay again.'
            : `You’re holding ${claim.seat}.`}{' '}
          <a class="btn btn-primary btn-sm" href={bookingPath('/checkout')}>
            Resume checkout
          </a>
        </div>
      )}
      {avail?.sales === 'PREVIEW' && (
        <div class="notice sale-note">
          Booking hasn’t opened yet. Explore the room and save a seat link for later.
        </div>
      )}
      {avail?.sales === 'PAUSED' && (
        <div class="notice notice-warn">
          New bookings are paused. You can still finish checkout.
        </div>
      )}
      {(avail?.sales === 'FINAL' || soldOut) && (
        <div class="notice notice-warn">
          {soldOut ? 'Sold out · All 100 seats are booked.' : 'Booking is closed.'}
        </div>
      )}
      {avail?.domain && !me && (
        <div class="notice">Use your verified @{avail.domain} email to book.</div>
      )}
      {!avail ? (
        !netError &&
        !offline && (
          <div
            class="skeleton"
            aria-label="Loading seat map"
            aria-busy="true"
            style="min-height:480px"
          />
        )
      ) : (
        <div class="seats-layout">
          <SeatMap
            map={avail.map}
            selected={available ? selected : null}
            row={row}
            onRow={setRow}
            onSelect={choose}
          />
          <aside class="seat-sidebar" aria-label="Seat selection summary">
            <div class="seat-stub" aria-live="polite">
              <div class="stub-line">
                <span>Vivera</span>
                <span>20 Feb ’27</span>
              </div>
              <div class="stub-line stub-main">
                <div>
                  <span>Seat</span>
                  <strong class="selected-readout">{selected ?? '—'}</strong>
                </div>
                <div>
                  <span>Gate</span>
                  <strong>{seat?.gate ?? '—'}</strong>
                </div>
                <div>
                  <span>Price</span>
                  <strong>₹199</strong>
                </div>
              </div>
              <div class="stub-location">
                {seat
                  ? `Row ${seat.row} · ${seat.rowIndex + 1} of 10 from stage · ${seat.col === 5 || seat.col === 6 ? 'Centre aisle' : seat.col < 5 ? 'Left' : 'Right'}`
                  : 'Select a seat to preview your position'}
              </div>
            </div>
            <div class="seat-actions stack-3">
              {avail.sales === 'PREVIEW' &&
                (me === null ? (
                  <a class="btn btn-primary" href={bookingPath('/login?next=/seats')}>
                    Sign in early
                  </a>
                ) : (
                  me && (
                    <a class="btn btn-primary" href="/vivera.ics" download>
                      Add to calendar
                    </a>
                  )
                ))}
              {unavailable && (
                <div class="notice notice-warn" role="status">
                  {selected} is no longer available.
                  {alternate && (
                    <button
                      type="button"
                      class="text-btn"
                      onClick={() => choose(seatToLabel(alternate))}
                    >
                      Select nearby {seatToLabel(alternate)}
                    </button>
                  )}
                </div>
              )}
              {error && (
                <div class="notice notice-bad" role="alert">
                  {error}
                </div>
              )}
              {me && !me.eligible && me.domain && (
                <div class="notice notice-warn">
                  Use a verified @{me.domain} address.{' '}
                  <a href={bookingPath('/login?next=/seats')}>Switch account</a>
                </div>
              )}
              {!confirmed && !reserved && !waiting && open && !avail.queueOpen && !soldOut && (
                <>
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={!available || blocked || holding}
                    onClick={hold}
                  >
                    {holding
                      ? 'Reserving…'
                      : !available
                        ? 'Choose an available seat'
                        : me === undefined
                          ? 'Checking account…'
                          : !me
                            ? `Sign in to hold ${selected}`
                            : `Hold ${selected} for 5 min · ₹199`}
                  </button>
                  <p>
                    Once you hold a seat, you have five minutes to pay. Razorpay Test Mode applies.
                    No real charge.
                  </p>
                </>
              )}
              {selected && (
                <div class="share-seat">
                  <button type="button" class="text-btn" onClick={shareSeat}>
                    Copy seat link
                  </button>
                  <span role="status">{sharing === 'copied' ? 'Link copied' : ''}</span>
                  {sharing === 'manual' && (
                    <input
                      class="input"
                      aria-label="Seat link"
                      readOnly
                      value={seatLink(selected).href}
                      onFocus={(e) => e.currentTarget.select()}
                    />
                  )}
                  <p>The link shows this seat to friends. It doesn’t reserve it.</p>
                </div>
              )}
              {!reserved && !confirmed && (
                <QueuePanel
                  claim={claim ?? null}
                  position={me?.position ?? null}
                  queueOpen={avail.queueOpen && !offline && me !== undefined && !accountError}
                  connected={status === 'connected'}
                  signedIn={!!me}
                  eligible={me?.eligible ?? true}
                  onRefresh={refresh}
                />
              )}
              <a class="gate-link" href={seat ? '/entry#gate-' + seat.gate : '/entry'}>
                Gate guide ↗
              </a>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
