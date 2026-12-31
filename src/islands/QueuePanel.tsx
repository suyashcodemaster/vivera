import { bookingPath } from '../client/booking-path.ts';
import { useState } from 'preact/hooks';
import {
  ApiClientError,
  apiFetch,
  clearStableKey,
  errorMessage,
  getStableKey,
} from '../client/api.ts';
import type { ClaimDto } from '../shared/contract.ts';

interface QueuePanelProps {
  claim: ClaimDto | null;
  position: number | null;
  queueOpen: boolean;
  connected: boolean;
  signedIn: boolean;
  eligible: boolean;
  onRefresh: () => void;
}

export function QueuePanel({
  claim,
  position,
  queueOpen,
  connected,
  signedIn,
  eligible,
  onRefresh,
}: QueuePanelProps) {
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  if (claim?.state === 'WAITING') {
    async function onLeave() {
      if (!claim) return;
      setBusy(true);
      setErr(null);
      setMsg(null);
      const key = getStableKey(`leave:${claim.id}`);
      try {
        await apiFetch(`/api/queue/${claim.id}`, {
          method: 'DELETE',
          idempotencyKey: key,
        });
        clearStableKey(`leave:${claim.id}`);
        setMsg('You left the waitlist.');
        onRefresh();
      } catch (e) {
        if (e instanceof ApiClientError && e.code === 'PROMOTED') {
          setMsg('A seat was just assigned to you! Reloading your hold.');
          onRefresh();
        } else {
          setErr(errorMessage(e, 'Unable to leave queue right now.'));
        }
      } finally {
        setBusy(false);
      }
    }

    return (
      <div class="stack-3" role="status" aria-live="polite">
        <span class="badge badge-warn">On the waitlist</span>
        <div class="selected-readout tabular">#{position ?? '—'}</div>
        <p style="margin:0;font-size:0.875rem" class="muted">
          {connected ? 'Queue position' : 'Position last checked'} · Released seats are assigned in
          order with a fresh 5-minute hold. Your hold starts even if this tab is hidden.
        </p>
        {err && <div class="notice notice-bad">{err}</div>}
        {msg && <div class="notice notice-ok">{msg}</div>}
        <div class="row-wrap">
          <button type="button" class="btn btn-secondary" onClick={onRefresh}>
            Refresh position
          </button>
          <button type="button" class="btn btn-secondary" disabled={busy} onClick={onLeave}>
            Leave waitlist
          </button>
        </div>
      </div>
    );
  }

  if (!queueOpen) return null;

  async function onJoin() {
    if (!consent) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    const key = getStableKey('join-queue');
    try {
      await apiFetch('/api/queue', {
        method: 'POST',
        body: { acceptAnySeat: true },
        idempotencyKey: key,
      });
      clearStableKey('join-queue');
      setMsg('You’re on the waitlist.');
      onRefresh();
    } catch (e) {
      if (e instanceof ApiClientError && e.status >= 400 && e.status < 500)
        clearStableKey('join-queue');
      setErr(errorMessage(e, 'Could not join waitlist.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="stack-3" style="border-top:1px solid var(--rule-light);padding-top:16px">
      <h3 style="margin:0;font-size:1rem">Next available waitlist</h3>
      <p class="muted" style="margin:0;font-size:0.875rem">
        There are no free seats right now. Join for free and we’ll assign the next seat to the first
        person in line.
      </p>
      {err && <div class="notice notice-bad">{err}</div>}
      {msg && <div class="notice notice-ok">{msg}</div>}
      {!signedIn ? (
        <a class="btn btn-primary" href={bookingPath('/login?next=/seats')}>
          Sign in to join waitlist
        </a>
      ) : !eligible ? (
        <p class="notice notice-warn" style="margin:0">
          Your signed-in email is not eligible under the current domain rule.
        </p>
      ) : (
        <>
          <label style="display:flex;gap:8px;align-items:flex-start;font-size:0.875rem;cursor:pointer">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent((e.target as HTMLInputElement).checked)}
              style="margin-top:4px;min-width:18px;min-height:18px"
            />
            <span>
              I’ll take any seat. My five minutes to pay start when I get a seat, even if I close
              this page.
            </span>
          </label>
          <button
            type="button"
            class="btn btn-primary"
            disabled={!consent || busy}
            onClick={onJoin}
          >
            {busy ? 'Joining…' : 'Join waitlist · Free'}
          </button>
        </>
      )}
    </div>
  );
}
