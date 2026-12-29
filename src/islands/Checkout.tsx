import { useEffect, useRef, useState } from 'preact/hooks';
import {
  ApiClientError,
  apiFetch,
  clearStableKey,
  getStableKey,
  newIdempotencyKey,
} from '../client/api.ts';
import {
  loadRazorpayScript,
  openRazorpayCheckout,
  subscribeCheckoutState,
} from '../client/checkout.ts';
import {
  checkCountdownAnnouncement,
  createClockAnchor,
  createThresholdTracker,
  remainingFromAnchor,
  type ServerClockAnchor,
} from '../client/countdown.ts';
import { isLocalFixtureMode } from '../client/identity.ts';
import { LiveClient } from '../client/live.ts';
import type { MeDto, OrderDto, OrderPendingDto, VerifyResultDto } from '../shared/contract.ts';
import { formatCountdown, formatInr } from '../shared/clock.ts';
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
  const localMode = isLocalFixtureMode();

  async function loadMe(): Promise<MeDto | null> {
    try {
      const r = await apiFetch<MeDto>('/api/me');
      anchorRef.current = createClockAnchor(r.nowMs, r.rttMs);
      setMe(r.data);
      if (r.data.claim?.untilMs) {
        setRemainingMs(remainingFromAnchor(anchorRef.current, r.data.claim.untilMs));
      }
      return r.data;
    } catch (e) {
      if (e instanceof ApiClientError && e.code === 'UNAUTHORIZED') {
        window.location.assign('/login?next=/checkout');
        return null;
      }
      setError(e instanceof ApiClientError ? e.message : 'Could not load checkout status.');
      return null;
    } finally {
      setLoading(false);
    }
  }

  async function ensureOrder(claimId: string) {
    const key = getStableKey(`order:${claimId}`);
    try {
      const r = await apiFetch<OrderDto | OrderPendingDto>('/api/orders', {
        method: 'POST',
        body: { claimId },
        idempotencyKey: key,
      });
      if (r.status === 202) {
        setOrderPending(true);
        setOrder(null);
      } else {
        setOrder(r.data as OrderDto);
        setOrderPending(false);
      }
    } catch (e) {
      clearStableKey(`order:${claimId}`);
      if (e instanceof ApiClientError && e.code === 'HOLD_EXPIRED') {
        await loadMe();
        return;
      }
      setError(e instanceof ApiClientError ? e.message : 'Unable to prepare payment order.');
    }
  }

  useEffect(() => {
    void (async () => {
      const data = await loadMe();
      if (!data) return;
      if (data.claim?.state === 'CONFIRMED' && data.ticketRef) {
        window.location.assign('/ticket');
        return;
      }
      if (data.claim?.state === 'HELD') {
        void ensureOrder(data.claim.id);
        if (!localMode) {
          void loadRazorpayScript().catch(() => {});
        }
      }
    })();

    const live = new LiveClient({
      onSnapshot: () => {},
      onRefreshMe: () => {
        void loadMe();
      },
      onAuthExpired: () => {
        window.location.assign('/login?next=/checkout');
      },
    });
    live.start();

    const unsubTab = subscribeCheckoutState((st) => {
      setOtherTabOpen(st.open);
    });

    return () => {
      live.close();
      unsubTab();
    };
  }, []);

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
    }, 250);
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
        window.location.assign('/ticket');
        return;
      }
      await loadMe();
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : 'Could not verify payment right now.');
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
      if (!order) {
        await ensureOrder(fresh.claim.id);
        setBusy(false);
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
        {error ?? 'Could not load your booking.'} <a href="/seats">Back to seats</a>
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
        <a class="btn btn-primary" href="/seats">
          Choose your seat
        </a>
      </div>
    );
  }

  if (claim?.state === 'CONFIRMED' && me.ticketRef) {
    return (
      <div class="card card-strong stack-4">
        <span class="badge badge-ok">Confirmed</span>
        <h2 style="margin:0">Your pass is ready</h2>
        <p style="margin:0">
          Seat <strong>{claim.seat}</strong> · Lookup ref <strong>{me.ticketRef}</strong>
        </p>
        <a class="btn btn-primary" href="/ticket">
          Open my pass
        </a>
      </div>
    );
  }

  const canPay =
    claim?.state === 'HELD' &&
    remainingMs > 0 &&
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
              <div class="receipt-timer">{formatCountdown(remainingMs)}</div>
            </div>
          </div>

          <ul class="receipt-lines">
            <li>
              <span>Show</span>
              <strong>Vivera · VIT Vellore (demo)</strong>
            </li>
            <li>
              <span>Seat</span>
              <strong>{claim.seat}</strong>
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
              <span>Total (Test Mode)</span>
              <span class="tabular">{formatInr(19900)}</span>
            </li>
          </ul>

          <p class="muted" style="margin:0;font-size:0.8125rem">
            Policy: 5 minutes to submit payment, plus a separate 90-second verification window for
            slow delivery. Payments verified after release are automatically refunded.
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
                    ? 'Prepare payment order'
                    : `Pay ${formatInr(19900)} · Test Mode`}
          </button>

          {!order && !orderPending && (
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              onClick={() => claim && void ensureOrder(claim.id)}
            >
              Retry preparing order
            </button>
          )}
        </article>
      )}

      {localModal && localMode && (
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
          <a class="btn btn-primary" href="/seats">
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
