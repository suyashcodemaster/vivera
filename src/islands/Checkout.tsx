import { bookingPath, reviewing } from '../client/booking-path.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  ApiClientError,
  apiFetch,
  errorMessage,
  getStableKey,
  newIdempotencyKey,
  redirectIfUnauthorized,
} from '../client/api.ts';
import {
  loadRazorpayScript,
  openRazorpayCheckout,
  subscribeCheckoutState,
} from '../client/checkout.ts';
import { isLocalFixtureMode } from '../client/identity.ts';
import { LiveClient } from '../client/live.ts';
import type { MeDto, OrderDto, OrderPendingDto, VerifyResultDto } from '../shared/contract.ts';
import {
  checkCountdownAnnouncement,
  createClockAnchor,
  createThresholdTracker,
  HOLD_MS,
  formatCountdown,
  formatInr,
  remainingFromAnchor,
  type ServerClockAnchor,
} from '../shared/clock.ts';
import { labelToSeat, seatToGate } from '../shared/seat.ts';
import { Recovery } from './Recovery.tsx';

export function Checkout() {
  const [me, setMe] = useState<MeDto | null>(null);
  const [order, setOrder] = useState<OrderDto | null>(null);
  const [orderPending, setOrderPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [remainingMs, setRemainingMs] = useState(0);
  const [announce, setAnnounce] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [otherTabOpen, setOtherTabOpen] = useState(false);
  const [localModal, setLocalModal] = useState(false);
  const anchorRef = useRef<ServerClockAnchor | null>(null);
  const trackerRef = useRef(createThresholdTracker());
  const localMode = import.meta.env.PUBLIC_VIVERA_LOCAL === 'true' && isLocalFixtureMode();
  const activeClaim = useRef<string | null>(null);
  const requestNumber = useRef(0);
  const orderLoading = useRef<string | null>(null);
  const openingPass = useRef(false);
  const [pendingChecks, setPendingChecks] = useState(0);

  // A webhook or live refresh can confirm the same order before /verify returns.
  // Starting a second navigation aborts the first one on a slow connection.
  function openPass() {
    if (openingPass.current) return;
    openingPass.current = true;
    location.replace(bookingPath('/ticket'));
  }

  async function loadMe(): Promise<MeDto | null> {
    const request = ++requestNumber.current;
    try {
      const r = await apiFetch<MeDto>('/api/me');
      if (request !== requestNumber.current) return null;
      const claimId = r.data.claim?.id ?? null;
      if (activeClaim.current !== claimId) {
        activeClaim.current = claimId;
        setOrder(null);
        setOrderPending(false);
        setPendingChecks(0);
        setOtherTabOpen(false);
        trackerRef.current = createThresholdTracker();
      }
      anchorRef.current = createClockAnchor(r.nowMs, r.rttMs);
      setMe(r.data);
      if (r.data.claim?.untilMs) {
        setRemainingMs(remainingFromAnchor(anchorRef.current, r.data.claim.untilMs));
      }
      return r.data;
    } catch (e) {
      if (request !== requestNumber.current) return null;
      if (redirectIfUnauthorized(e, '/checkout')) return null;
      setError(errorMessage(e, 'Could not load checkout status.'));
      return null;
    } finally {
      if (request === requestNumber.current) setLoading(false);
    }
  }

  async function ensureOrder(claimId: string) {
    if (orderLoading.current === claimId || claimId !== activeClaim.current) return;
    orderLoading.current = claimId;
    setError(null);
    const key = getStableKey(`order:${claimId}`);
    try {
      const r = await apiFetch<OrderDto | OrderPendingDto>('/api/orders', {
        method: 'POST',
        body: { claimId },
        idempotencyKey: key,
      });
      if (activeClaim.current !== claimId) return;
      if (r.status === 202) {
        setPendingChecks((n) => n + 1);
        setOrderPending(true);
        setOrder(null);
      } else {
        setOrder(r.data as OrderDto);
        setOrderPending(false);
      }
    } catch (e) {
      if (activeClaim.current !== claimId) return;
      setOrderPending(false);
      if (e instanceof ApiClientError && e.code === 'HOLD_EXPIRED') {
        await loadMe();
        return;
      }
      setError(errorMessage(e, 'Unable to prepare payment order.'));
    } finally {
      if (orderLoading.current === claimId) orderLoading.current = null;
    }
  }

  // The server reuses the existing order. Never poll after the hold or on hidden tabs.
  useEffect(() => {
    const claim = me?.claim;
    if (!orderPending || !claim || claim.state !== 'HELD' || pendingChecks > 3) return;
    const timer = window.setTimeout(
      () => {
        if (
          document.visibilityState === 'visible' &&
          anchorRef.current &&
          claim.untilMs &&
          remainingFromAnchor(anchorRef.current, claim.untilMs) > 0
        )
          void ensureOrder(claim.id);
      },
      2000 * 2 ** (pendingChecks - 1),
    );
    return () => window.clearTimeout(timer);
  }, [orderPending, pendingChecks, me?.claim?.id, me?.claim?.state]);

  useEffect(() => {
    void loadMe();

    const live = new LiveClient({
      onSnapshot: () => {},
      onRefreshMe: () => {
        void loadMe();
      },
      onAuthExpired: () => {
        window.location.assign(bookingPath('/login?next=/checkout'));
      },
    });
    live.start();

    const unsubTab = subscribeCheckoutState((st) => {
      if (st.claimId === activeClaim.current) setOtherTabOpen(st.open);
    });

    return () => {
      requestNumber.current++;
      activeClaim.current = null;
      live.close();
      unsubTab();
    };
  }, []);

  useEffect(() => {
    const claim = me?.claim;
    if (claim?.state === 'HELD') {
      void ensureOrder(claim.id);
      if (!localMode) void loadRazorpayScript().catch(() => {});
    }
    if (claim?.state === 'CONFIRMED' && me?.ticketRef) openPass();
  }, [me?.claim?.id, me?.claim?.state, me?.ticketRef]);

  useEffect(() => {
    const untilMs = me?.claim?.untilMs;
    if (!untilMs || me?.claim?.state !== 'HELD') return;
    const id = window.setInterval(() => {
      if (!anchorRef.current) return;
      const rem = remainingFromAnchor(anchorRef.current, untilMs);
      setRemainingMs(rem);
      const a = checkCountdownAnnouncement(trackerRef.current, rem);
      if (a) setAnnounce(a);
      if (rem <= 0) {
        window.clearInterval(id);
        void loadMe();
      }
    }, 500);
    return () => window.clearInterval(id);
  }, [me?.claim?.id, me?.claim?.untilMs, me?.claim?.state]);

  async function verifyAndRefresh(
    claimId: string,
    payload: {
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    },
  ) {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<VerifyResultDto>('/api/verify', {
        method: 'POST',
        body: { claimId, ...payload },
        idempotencyKey: newIdempotencyKey(),
      });
      if (res.data.status === 'CONFIRMED') {
        openPass();
        return;
      }
      await loadMe();
    } catch (e) {
      setError(errorMessage(e, 'Could not verify payment right now.'));
      await loadMe();
    } finally {
      setBusy(false);
    }
  }

  async function triggerRecover(claimId: string) {
    try {
      await apiFetch('/api/recover', {
        method: 'POST',
        body: { claimId },
        idempotencyKey: newIdempotencyKey(),
      });
    } catch {
      // ignore
    }
    await loadMe();
  }

  async function onPayClick() {
    if (!me?.claim || me.claim.state !== 'HELD') return;
    setError(null);
    setBusy(true);
    try {
      const fresh = await loadMe();
      if (!fresh?.claim || fresh.claim.state !== 'HELD' || !fresh.claim.untilMs) {
        return;
      }
      const rem = anchorRef.current
        ? remainingFromAnchor(anchorRef.current, fresh.claim.untilMs)
        : 0;
      if (rem <= 1000) {
        setError('Hold time has ended. Checking payment status.');
        return;
      }
      if (fresh.recovery?.action === 'WAIT' || fresh.recovery?.action === 'CONTACT_DESK') return;
      if (!order || order.claimId !== fresh.claim.id || order.seat !== fresh.claim.seat) {
        await ensureOrder(fresh.claim.id);
        return;
      }
      if (localMode) {
        setLocalModal(true);
        setBusy(false);
        return;
      }
      await openRazorpayCheckout(order, rem, {
        onSuccess: (payload) => {
          void verifyAndRefresh(fresh.claim!.id, payload);
        },
        onDismiss: () => {
          void triggerRecover(fresh.claim!.id);
        },
        onPaymentFailed: () => {
          void triggerRecover(fresh.claim!.id);
        },
      });
    } catch {
      setError('Could not open Razorpay Test Mode Checkout. Please retry.');
    } finally {
      setBusy(false);
    }
  }

  async function onLocalOutcome(outcome: 'success' | 'fail' | 'dismiss') {
    if (!localMode || !order || !me?.claim) return;
    setLocalModal(false);
    if (outcome === 'dismiss') {
      await triggerRecover(me.claim.id);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/__local/pay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vivera': '1' },
        body: JSON.stringify({ orderId: order.orderId, outcome }),
      });
      const data = (await res.json()) as {
        razorpay_order_id?: string;
        razorpay_payment_id?: string;
        razorpay_signature?: string;
      };
      if (
        outcome === 'success' &&
        data.razorpay_order_id &&
        data.razorpay_payment_id &&
        data.razorpay_signature
      ) {
        await verifyAndRefresh(me.claim.id, {
          razorpay_order_id: data.razorpay_order_id,
          razorpay_payment_id: data.razorpay_payment_id,
          razorpay_signature: data.razorpay_signature,
        });
      } else {
        await triggerRecover(me.claim.id);
      }
    } catch {
      setError('Local payment fixture failed.');
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <div class="skeleton" aria-busy="true" style="min-height:320px" />;

  if (!me) {
    return (
      <div class="notice notice-bad">
        {error ?? 'Could not load your booking.'} <a href={bookingPath('/seats')}>Back to seats</a>
      </div>
    );
  }

  const claim = me.claim;
  const recovery = me.recovery;

  if (!claim && !recovery) {
    return (
      <div class="card card-strong stack-4">
        <h2 style="margin:0">No active hold</h2>
        <p class="muted" style="margin:0">
          Choose an available seat to start a 5-minute checkout hold.
        </p>
        <a class="btn btn-primary" href={bookingPath('/seats')}>
          Choose your seat
        </a>
      </div>
    );
  }

  if (claim?.state === 'WAITING')
    return (
      <div class="card stack-3">
        <h2>You’re on the waitlist</h2>
        <p>
          We’ll assign a seat when one becomes available. Keep the seat map open to see your
          position.
        </p>
        <a class="btn btn-primary" href={bookingPath('/seats')}>
          View waitlist
        </a>
      </div>
    );
  if (claim?.state === 'CONFIRMED' && me.ticketRef) {
    return (
      <div class="card card-strong stack-4">
        <span class="badge badge-ok">Confirmed</span>
        <h2 style="margin:0">Your pass is ready</h2>
        <p style="margin:0">
          Seat <strong>{claim.seat}</strong> · Lookup ref <strong>{me.ticketRef}</strong>
        </p>
        <a class="btn btn-primary" href={bookingPath('/ticket')}>
          Open my pass
        </a>
      </div>
    );
  }

  const canPay =
    !openingPass.current &&
    claim?.state === 'HELD' &&
    remainingMs > 1000 &&
    order?.claimId === claim.id &&
    !orderPending &&
    !otherTabOpen &&
    recovery?.action !== 'WAIT' &&
    recovery?.action !== 'CONTACT_DESK';

  const seatN = claim?.seat ? labelToSeat(claim.seat) : null;
  const gate = seatN ? seatToGate(seatN) : null;

  return (
    <div class="stack-5">
      <div class="sr-only" role="status" aria-live="polite">
        {announce}
      </div>

      {claim?.state === 'HELD' && (
        <article class="receipt-box stack-4">
          <div class="receipt-head">
            <div>
              <span class="badge badge-test">Test Mode · No real charge</span>
              <h2 style="margin:10px 0 0;font-family:var(--font-display);font-size:2rem;line-height:1">
                {claim.seat} {gate ? `· Gate ${gate}` : ''}
              </h2>
            </div>
            <div style="text-align:right">
              <span class="meta-label">Time left</span>
              <div class="receipt-timer" data-urgent={remainingMs <= 60_000}>
                {formatCountdown(remainingMs)}
              </div>
            </div>
          </div>

          <div class="time-track" aria-hidden="true">
            <span style={{ transform: `scaleX(${Math.min(1, remainingMs / HOLD_MS)})` }} />
          </div>
          <ul class="receipt-lines">
            <li>
              <span>Show</span>
              <strong>Vivera · VIT Vellore</strong>
            </li>
            <li>
              <span>Date</span>
              <strong>20 Feb 2027 · 5:30 PM</strong>
            </li>
            <li>
              <span>Entry gate</span>
              <strong>{gate ? `Gate ${gate}` : '—'}</strong>
            </li>
            <li>
              <span>Order</span>
              <span class="tabular">
                {order ? `…${order.orderId.slice(-8)}` : orderPending ? 'Checking…' : 'Preparing…'}
              </span>
            </li>
            <li class="receipt-total">
              <span>Total</span>
              <span class="tabular">{formatInr(19900)}</span>
            </li>
          </ul>

          <p class="muted" style="margin:0;font-size:0.8125rem">
            {reviewing && (
              <strong>
                Use 9000090000 if asked for a test number. Choose Netbanking, select an available
                bank and choose Success or Failure on the test bank page.{' '}
              </strong>
            )}
            Pay before the timer ends. If you’ve already submitted payment, we’ll check with
            Razorpay for up to 90 more seconds. Please don’t pay twice.
          </p>

          {otherTabOpen && (
            <div class="notice notice-warn">
              Checkout is already open in another browser tab. Finish or close it there before
              retrying.
            </div>
          )}

          {error && (
            <div class="notice notice-bad" role="alert">
              {error}
            </div>
          )}

          <button
            type="button"
            class="btn btn-primary"
            style="width:100%"
            disabled={!canPay || busy}
            onClick={onPayClick}
          >
            {busy
              ? 'Processing…'
              : orderPending
                ? 'Preparing payment order…'
                : recovery?.action === 'WAIT'
                  ? 'Checking your payment. Please don’t pay again.'
                  : !order
                    ? 'Preparing payment…'
                    : `Pay ${formatInr(19900)} · Test Mode`}
          </button>

          {!order && (orderPending || error) && remainingMs > 1000 && (
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              onClick={() => claim && void ensureOrder(claim.id)}
            >
              {orderPending ? 'Check order status' : 'Retry preparing order'}
            </button>
          )}
        </article>
      )}

      {import.meta.env.PUBLIC_VIVERA_LOCAL === 'true' && localModal && localMode && (
        <section
          class="card card-strong stack-3"
          role="dialog"
          aria-label="Local test payment fixture"
        >
          <span class="badge badge-test">Loopback test fixture only</span>
          <h3 style="margin:0">Choose simulated payment outcome</h3>
          <p class="muted" style="margin:0;font-size:0.875rem">
            This dialog appears only in the isolated local harness. Production uses Razorpay
            Standard Checkout in Test Mode.
          </p>
          <div class="row-wrap">
            <button
              type="button"
              class="btn btn-primary"
              onClick={() => void onLocalOutcome('success')}
            >
              Simulate captured ₹199
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              onClick={() => void onLocalOutcome('fail')}
            >
              Simulate failure
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              onClick={() => void onLocalOutcome('dismiss')}
            >
              Dismiss modal
            </button>
          </div>
        </section>
      )}

      {recovery && (
        <Recovery
          recovery={recovery}
          onRefreshed={() => {
            void loadMe();
          }}
        />
      )}

      {!claim && (
        <div class="row-wrap">
          <a class="btn btn-primary" href={bookingPath('/seats')}>
            Choose another seat
          </a>
          <a class="btn btn-secondary" href="/help#refund">
            Payment & refund policy
          </a>
        </div>
      )}
    </div>
  );
}
