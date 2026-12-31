import { bookingPath } from '../client/booking-path.ts';
import { useState } from 'preact/hooks';
import { apiFetch, errorMessage, newIdempotencyKey } from '../client/api.ts';
import type { RecoveryDto } from '../shared/contract.ts';
import { formatInr, formatIstShort } from '../shared/clock.ts';

interface RecoveryProps {
  recovery: RecoveryDto;
  onRefreshed: () => void;
}

export function Recovery({ recovery, onRefreshed }: RecoveryProps) {
  const [busy, setBusy] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  async function onCheckStatus() {
    setBusy(true);
    setStatusNote(null);
    try {
      const res = await apiFetch<{ queued: boolean; throttled: boolean }>('/api/recover', {
        method: 'POST',
        body: { claimId: recovery.claimId },
        idempotencyKey: newIdempotencyKey(),
      });
      setStatusNote(
        res.data.throttled
          ? 'Already checked in the last 10 seconds. Showing the latest verified state.'
          : 'Status check requested. We’ll show any updates here.',
      );
      onRefreshed();
    } catch (e) {
      setStatusNote(errorMessage(e, 'Unable to check right now.'));
    } finally {
      setBusy(false);
    }
  }

  const badgeClass =
    recovery.action === 'VIEW_PASS'
      ? 'badge-ok'
      : recovery.action === 'WAIT' || recovery.action === 'REFUND_PENDING'
        ? 'badge-warn'
        : recovery.action === 'REFUNDED'
          ? 'badge'
          : 'badge-bad';

  return (
    <section class="card stack-3" aria-label="Payment recovery status" aria-live="polite">
      <div class="row-wrap" style="justify-content:space-between">
        <span class={`badge ${badgeClass}`}>{recovery.state.replaceAll('_', ' ')}</span>
        <span class="muted tabular" style="font-size:0.8125rem">
          Updated {formatIstShort(recovery.updatedMs)}
        </span>
      </div>
      <p style="margin:0;font-weight:700;font-size:1.0625rem">{recovery.message}</p>
      <p class="muted tabular" style="margin:0;font-size:0.8125rem">
        Amount: {formatInr(recovery.amount)}
        {recovery.oidSuffix ? ` · Order …${recovery.oidSuffix}` : ''}
        {recovery.pidSuffix ? ` · Payment …${recovery.pidSuffix}` : ''}
      </p>
      {statusNote && (
        <div class="notice" style="margin:0">
          {statusNote}
        </div>
      )}
      <div class="row-wrap">
        {recovery.action === 'VIEW_PASS' && (
          <a class="btn btn-primary" href={bookingPath('/ticket')}>
            Open my pass
          </a>
        )}
        <button type="button" class="btn btn-secondary" disabled={busy} onClick={onCheckStatus}>
          {busy ? 'Checking…' : 'Check status'}
        </button>
        {recovery.action === 'CONTACT_DESK' && (
          <a class="btn btn-secondary" href="/help#refund">
            Refund help
          </a>
        )}
      </div>
    </section>
  );
}
