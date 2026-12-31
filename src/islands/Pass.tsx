import { bookingPath, reviewing } from '../client/booking-path.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  ApiClientError,
  apiFetch,
  errorMessage,
  redirectIfUnauthorized,
  subscribeAuthLogout,
} from '../client/api.ts';
import { signOutCompletely } from '../client/identity.ts';
import { exportTicketPng, renderQrToCanvas } from '../client/pass-export.ts';
import type { MeDto, TicketDto } from '../shared/contract.ts';
import { formatInr, formatIstDateTime, formatIstShort } from '../shared/clock.ts';
import { ALL_STROKES, seatIndexLabel } from '../shared/seat.ts';
import { EVENT } from '../event.ts';

export function Pass() {
  const [ticket, setTicket] = useState<TicketDto | null>(null);
  const [me, setMe] = useState<MeDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  useEffect(
    () => subscribeAuthLogout(() => location.replace(reviewing ? '/review/login' : '/')),
    [],
  );
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const meRes = await apiFetch<MeDto>('/api/me');
        if (!active) return;
        setMe(meRes.data);
        try {
          const tRes = await apiFetch<TicketDto>('/api/ticket');
          if (!active) return;
          setTicket(tRes.data);
        } catch (te) {
          if (te instanceof ApiClientError && te.status === 404) {
            setTicket(null);
          } else {
            setError(errorMessage(te, 'Unable to load pass.'));
          }
        }
      } catch (e) {
        if (redirectIfUnauthorized(e, '/ticket')) return;
        if (active) setError(errorMessage(e, 'Unable to load account.'));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!ticket?.qr || !canvasRef.current) return;
    void renderQrToCanvas(canvasRef.current, ticket.qr, 256).catch(() => {
      setError('Could not render QR image in this browser.');
    });
  }, [ticket?.qr]);

  async function onSavePng() {
    if (!ticket?.qr) return;
    setSaving(true);
    setError(null);
    try {
      await exportTicketPng(ticket);
    } catch {
      setError('Could not generate the PNG pass. Try Print instead.');
    } finally {
      setSaving(false);
    }
  }

  async function onSignOut() {
    try {
      await signOutCompletely();
      window.location.replace(reviewing ? '/review/login' : '/');
    } catch {
      setLogoutError('We couldn’t sign you out. Check your connection and try again.');
    }
  }

  if (loading) return <div class="skeleton" aria-busy="true" style="min-height:360px" />;

  if (!ticket && error)
    return (
      <div class="notice notice-bad" role="alert">
        {error} <a href={bookingPath('/ticket')}>Try again</a>
      </div>
    );
  if (!ticket) {
    return (
      <div class="card card-strong stack-4">
        {logoutError && (
          <div class="notice notice-bad" role="alert">
            {logoutError}
          </div>
        )}
        <span class="meta-label">My booking</span>
        <h2 style="margin:0">
          {me?.claim?.state === 'HELD' || me?.claim?.state === 'CHECKING'
            ? 'Finish checkout to issue your pass'
            : 'No ticket on this account'}
        </h2>
        <p class="muted" style="margin:0">
          {me?.recovery
            ? me.recovery.message
            : 'Choose a seat to start booking. If you’ve already paid, check that you used the same email.'}
        </p>
        <div class="row-wrap">
          {me?.claim?.state === 'HELD' || me?.claim?.state === 'CHECKING' ? (
            <a class="btn btn-primary" href={bookingPath('/checkout')}>
              Resume checkout
            </a>
          ) : (
            <a class="btn btn-primary" href={bookingPath('/seats')}>
              Choose your seat
            </a>
          )}
          <button type="button" class="btn btn-secondary" onClick={onSignOut}>
            Switch account
          </button>
        </div>

        {me && me.history.length > 0 && (
          <div style="border-top:1px solid var(--rule-light);padding-top:16px">
            <h3 style="margin:0 0 8px;font-size:0.9375rem">Previous attempts</h3>
            <HistoryList items={me.history} />
          </div>
        )}
      </div>
    );
  }

  const activeStroke = ALL_STROKES[ticket.seatNumber - 1];

  return (
    <div class="stack-5">
      {logoutError && (
        <div class="notice notice-bad" role="alert">
          {logoutError}
        </div>
      )}
      {error && (
        <div class="notice notice-bad" role="alert">
          {error}
        </div>
      )}

      <article
        class="pass-card"
        aria-label={`Ticket pass for seat ${ticket.seat}, Gate ${ticket.gate}`}
      >
        <div class="pass-top">
          <div class="stack-2">
            <div class="row-wrap">
              <span class="badge badge-test">
                {reviewing ? 'Vivera · Test pass' : 'Vivera · Admit one'}
              </span>
              {ticket.revoked && <span class="badge badge-bad">Revoked</span>}
              {!ticket.revoked && ticket.review && <span class="badge badge-warn">Review</span>}
              {!ticket.revoked && !ticket.review && ticket.usedMs !== null && (
                <span class="badge badge-ok">Used</span>
              )}
            </div>
            <div class="pass-seat">{ticket.seat}</div>
            <div style="font-size:1.375rem;font-weight:700">Gate {ticket.gate}</div>
            <div style="font-size:0.875rem;color:var(--sky)">
              {EVENT.dateDisplay} · Doors {EVENT.doorsDisplay}
              <br />
              {EVENT.venue}
            </div>
          </div>

          <div class="seat-print-frame">
            <svg
              viewBox="0 0 1000 640"
              class="seat-print-svg"
              role="img"
              aria-label={seatIndexLabel(ticket.seatNumber)}
            >
              {ALL_STROKES.map((st) => (
                <line
                  key={st.n}
                  x1={st.x1}
                  y1={st.y1}
                  x2={st.x2}
                  y2={st.y2}
                  stroke={st.n === ticket.seatNumber ? '#FF6238' : st.gold ? '#FFD589' : '#FF6238'}
                  stroke-width={st.n === ticket.seatNumber ? 10 : 3}
                  stroke-opacity={st.n === ticket.seatNumber ? 1 : 0.16}
                  stroke-linecap="butt"
                />
              ))}
              {activeStroke && (
                <circle
                  cx={activeStroke.midX}
                  cy={activeStroke.midY}
                  r="22"
                  fill="#FFD589"
                  stroke="#111412"
                  stroke-width="6"
                />
              )}
            </svg>
          </div>
        </div>

        <div class="pass-tear">
          {ticket.revoked ? (
            <div class="notice notice-bad" style="width:100%">
              This pass has been revoked and refunded. It cannot be used for entry.
            </div>
          ) : ticket.review ? (
            <div class="notice notice-warn" style="width:100%">
              A partial refund is under review on this payment. Visit the organizer help desk at
              entry.
            </div>
          ) : ticket.qr ? (
            <>
              <div class="qr-frame">
                <canvas ref={canvasRef} width={256} height={256} aria-label="Entry QR code" />
              </div>
              <p class="muted" style="margin:0;font-size:0.8125rem;max-width:44ch">
                {reviewing
                  ? 'Test entry only. Open Operations to check your booking and open the test doors, then scan this pass. It cannot admit you to the public event.'
                  : 'Keep this QR private. Save the pass before you leave Wi-Fi.'}
              </p>
            </>
          ) : (
            <div class="notice notice-warn">
              QR unavailable right now. Bring your lookup reference to the desk.
            </div>
          )}

          <div>
            <div class="meta-label">Desk lookup reference</div>
            <div style="font-family:monospace;font-size:1.75rem;font-weight:700;letter-spacing:0.08em">
              {ticket.ref}
            </div>
          </div>

          <div class="muted tabular" style="font-size:0.8125rem">
            {seatIndexLabel(ticket.seatNumber)} · {formatInr(ticket.amount)} ({ticket.orderStatus})
            {ticket.oidSuffix ? ` · Order …${ticket.oidSuffix}` : ''}
            {ticket.pidSuffix ? ` · Payment …${ticket.pidSuffix}` : ''}
            {ticket.usedMs ? ` · Admitted ${formatIstDateTime(ticket.usedMs)}` : ''}
          </div>

          <div class="row-wrap no-print" style="justify-content:center">
            {ticket.qr && (
              <button type="button" class="btn btn-primary" disabled={saving} onClick={onSavePng}>
                {saving ? 'Generating PNG…' : 'Save pass PNG'}
              </button>
            )}
            {reviewing ? (
              <>
                <a class="btn btn-ink" href="/review/ops">
                  Operations
                </a>
                <a class="btn btn-secondary" href="/review/scan">
                  Scanner
                </a>
              </>
            ) : (
              <a class="btn btn-secondary" href={'/entry#gate-' + ticket.gate}>
                Gate guide
              </a>
            )}
            <button type="button" class="btn btn-secondary" onClick={() => window.print()}>
              Print pass
            </button>
            <button type="button" class="btn btn-secondary" onClick={onSignOut}>
              Sign out
            </button>
          </div>
        </div>
      </article>

      {me && me.history.length > 1 && (
        <section class="card stack-3 no-print">
          <h2 style="margin:0;font-size:1.125rem">Order & attempt history</h2>
          <HistoryList items={me.history} verbose />
        </section>
      )}
    </div>
  );
}

function HistoryList({ items, verbose = false }: { items: MeDto['history']; verbose?: boolean }) {
  return (
    <ul class="history-list">
      {items.map((h) => (
        <li key={h.claimId}>
          <span>
            <strong>{h.seat ?? 'Waitlist'}</strong> · {h.state}
            {verbose && h.paymentStatus ? ` · ${h.paymentStatus}` : ''}
            {h.refundState ? (verbose ? ` · refund ${h.refundState}` : ` (${h.refundState})`) : ''}
          </span>
          <span class="muted tabular">{formatIstShort(h.updatedMs)}</span>
        </li>
      ))}
    </ul>
  );
}
