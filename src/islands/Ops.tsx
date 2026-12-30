import { useEffect, useRef, useState } from 'preact/hooks';
import { Activity } from './Activity.tsx';
import {
  ApiClientError,
  apiFetch,
  errorMessage,
  newIdempotencyKey,
  getStableKey,
  clearStableKey,
  redirectIfUnauthorized,
} from '../client/api.ts';
import type {
  AdminAttendeeRow,
  AdminAuditRow,
  AdminCaseRow,
  AdminDetailDto,
  AdminOverviewDto,
  AdminSearchResponse,
  AdminTab,
  AdminTxRow,
  Gate,
  SalesState,
  SettingsUpdateResponse,
} from '../shared/contract.ts';
import { formatInr, formatIstDateTime, formatIstShort } from '../shared/clock.ts';

const ALLOWED_TABS: readonly AdminTab[] = [
  'overview',
  'transactions',
  'attendees',
  'settings',
  'audit',
];

function initialTab(): AdminTab {
  if (typeof window === 'undefined') return 'overview';
  const t = new URLSearchParams(window.location.search).get('tab');
  return t && (ALLOWED_TABS as readonly string[]).includes(t) ? (t as AdminTab) : 'overview';
}

export function Ops() {
  const [tab, setTab] = useState<AdminTab>(initialTab);
  const [overview, setOverview] = useState<AdminOverviewDto | null>(null);
  const [txRows, setTxRows] = useState<AdminTxRow[]>([]);
  const [txNext, setTxNext] = useState<string | null>(null);
  const [attRows, setAttRows] = useState<AdminAttendeeRow[]>([]);
  const [attNext, setAttNext] = useState<string | null>(null);
  const [caseRows, setCaseRows] = useState<AdminCaseRow[]>([]);
  const [auditRows, setAuditRows] = useState<AdminAuditRow[]>([]);
  const [auditNext, setAuditNext] = useState<string | null>(null);
  const [detail, setDetail] = useState<AdminDetailDto | null>(null);
  const [searchQ, setSearchQ] = useState('');
  const [filter, setFilter] = useState('ALL');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState(false);
  const [automatic, setAutomatic] = useState(true);
  const [updated, setUpdated] = useState(0);
  const overviewRequest = useRef(0);
  const searchRequest = useRef(0);
  const lastCases = useRef<number | null>(null);

  // Settings form state
  const [domainInput, setDomainInput] = useState('');
  const [closeQueueReason, setCloseQueueReason] = useState('');
  const [staffUid, setStaffUid] = useState('');
  const [staffGate, setStaffGate] = useState<string>('1');
  const [deskRef, setDeskRef] = useState('');
  const [deskGate, setDeskGate] = useState<Gate>(1);
  const [deskReason, setDeskReason] = useState('');
  const [deskChecked, setDeskChecked] = useState(false);
  const [caseRef, setCaseRef] = useState('');
  const [caseNote, setCaseNote] = useState('');
  const [filing, setFiling] = useState(false);
  const [caseMessage, setCaseMessage] = useState('');
  const [deskMessage, setDeskMessage] = useState('');
  const [redeeming, setRedeeming] = useState(false);

  function selectTab(next: AdminTab) {
    if (tab === next) return;
    searchRequest.current++;
    setTab(next);
    setFilter('ALL');
    setSearchQ('');
    setDetail(null);
    const url = new URL(window.location.href);
    url.searchParams.set('tab', next);
    window.history.replaceState(null, '', url.toString());
  }

  async function runOpsAction(fn: () => Promise<void>, fallback: string) {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e, fallback));
    }
  }

  async function loadOverview(background = false) {
    const request = ++overviewRequest.current;
    try {
      const res = await apiFetch<AdminOverviewDto>('/api/admin/overview');
      if (request !== overviewRequest.current) return;
      setUpdated(res.nowMs);
      setOverview(res.data);
      if (!background) setDomainInput(res.data.domain ?? '');
      if (background && lastCases.current !== res.data.openCases)
        void runSearch('cases', { filter: 'OPEN', q: '' });
      lastCases.current = res.data.openCases;
      setDenied(false);
    } catch (e) {
      if (request !== overviewRequest.current) return;
      if (background) setAutomatic(false);
      if (redirectIfUnauthorized(e, '/ops')) return;
      if (e instanceof ApiClientError && e.code === 'FORBIDDEN') {
        setDenied(true);
        return;
      }
      setError(errorMessage(e, 'Unable to load overview.'));
    } finally {
      if (request === overviewRequest.current) setLoading(false);
    }
  }

  async function runSearch(
    view: 'transactions' | 'attendees' | 'audit' | 'cases',
    opts?: {
      q?: string;
      filter?: string;
      after?: string;
      detailId?: string;
      append?: boolean;
    },
  ) {
    const request = ++searchRequest.current;
    await runOpsAction(async () => {
      const res = await apiFetch<AdminSearchResponse>('/api/admin/search', {
        method: 'POST',
        body: {
          view,
          q: opts?.q ?? searchQ,
          filter: opts?.filter ?? filter,
          ...(opts?.after ? { after: opts.after } : {}),
          ...(opts?.detailId ? { detailId: opts.detailId } : {}),
          limit: 25,
        },
      });
      if (request !== searchRequest.current) return;
      if (res.data.detail) setDetail(res.data.detail);
      if (view === 'transactions') {
        const rows = res.data.rows as AdminTxRow[];
        setTxRows((prev) => (opts?.append ? [...prev, ...rows] : rows));
        setTxNext(res.data.next);
      } else if (view === 'attendees') {
        const rows = res.data.rows as AdminAttendeeRow[];
        setAttRows((prev) => (opts?.append ? [...prev, ...rows] : rows));
        setAttNext(res.data.next);
      } else if (view === 'cases') {
        setCaseRows(res.data.rows as AdminCaseRow[]);
      } else {
        const rows = res.data.rows as AdminAuditRow[];
        setAuditRows((prev) => (opts?.append ? [...prev, ...rows] : rows));
        setAuditNext(res.data.next);
      }
    }, 'Search failed.');
  }

  useEffect(() => {
    void loadOverview();
  }, []);

  useEffect(() => {
    if (denied || loading) return;
    if (tab === 'overview') {
      void runSearch('cases', { filter: 'OPEN', q: '' });
    } else if (tab === 'transactions') {
      void runSearch('transactions', { filter, q: searchQ });
    } else if (tab === 'attendees') {
      void runSearch('attendees', { filter, q: searchQ });
    } else if (tab === 'audit') {
      void runSearch('audit', { filter, q: searchQ });
    }
  }, [tab, denied, loading]);

  useEffect(() => {
    if (loading || denied || tab !== 'overview' || !automatic) return;
    const tick = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) void loadOverview(true);
    };
    const timer = window.setInterval(tick, 15000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('online', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('online', tick);
    };
  }, [tab, automatic, denied, loading]);

  async function onExportCsv(view: 'attendees' | 'transactions') {
    await runOpsAction(async () => {
      const res = await apiFetch<string>('/api/admin/export', {
        method: 'POST',
        body: { view },
        idempotencyKey: newIdempotencyKey(),
        rawResponse: true,
      });
      const blob = new Blob([res.data], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vivera-${view}-test.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice(`Exported ${view} CSV (Test Mode).`);
    }, 'CSV export failed.');
  }

  async function onUpdateSettings(patch: {
    sales?: SalesState;
    doors?: boolean;
    domain?: string | null;
  }) {
    if (!overview) return;
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<SettingsUpdateResponse>('/api/admin/settings', {
        method: 'PATCH',
        body: { ifRev: overview.policyRev, ...patch },
        idempotencyKey: newIdempotencyKey(),
      });
      setNotice(`Settings saved (policy v${res.data.policyRev}).`);
    } catch (e) {
      setError(errorMessage(e, 'Settings update failed.'));
    }
    await loadOverview();
  }

  async function onReconcile(claimId: string) {
    await runOpsAction(async () => {
      await apiFetch('/api/admin/reconcile', {
        method: 'POST',
        body: { claimId },
        idempotencyKey: newIdempotencyKey(),
      });
      setNotice(`Reconciliation queued for claim …${claimId.slice(-6)}.`);
    }, 'Could not queue reconciliation.');
  }

  async function onResolveCase(key: string) {
    const note = window.prompt('Resolution note (logged in audit):', 'Verified provider evidence.');
    if (!note || note.trim().length < 3) return;
    await runOpsAction(async () => {
      await apiFetch('/api/admin/cases/resolve', {
        method: 'POST',
        body: { key, note: note.trim() },
        idempotencyKey: newIdempotencyKey(),
      });
      setNotice(`Case ${key} resolved.`);
      await runSearch('cases', { filter: 'OPEN', q: '' });
      await loadOverview();
    }, 'Case cannot be resolved yet.');
  }

  async function onCloseQueue() {
    if (closeQueueReason.trim().length < 3) return;
    await runOpsAction(async () => {
      const res = await apiFetch<{ closed: number; remaining: number }>('/api/admin/queue/close', {
        method: 'POST',
        body: { reason: closeQueueReason.trim() },
        idempotencyKey: newIdempotencyKey(),
      });
      setNotice(`Closed ${res.data.closed} waiters (${res.data.remaining} remaining).`);
      setCloseQueueReason('');
      await loadOverview();
    }, 'Could not close waitlist.');
  }

  async function onSetStaff() {
    if (!staffUid.trim()) return;
    const gate = staffGate === 'none' ? null : (Number(staffGate) as Gate);
    await runOpsAction(async () => {
      await apiFetch(`/api/admin/staff/${encodeURIComponent(staffUid.trim())}`, {
        method: 'PUT',
        body: { gate },
        idempotencyKey: newIdempotencyKey(),
      });
      setNotice(
        gate === null
          ? `Removed gate grant from ${staffUid.trim()}.`
          : `Assigned ${staffUid.trim()} to Gate ${gate}.`,
      );
      setStaffUid('');
    }, 'Could not update staff grant.');
  }

  async function onDispute(ev: Event) {
    ev.preventDefault();
    if (filing || caseNote.trim().length < 3) return;
    const ref = caseRef.trim().toUpperCase();
    const note = caseNote.trim();
    const action = JSON.stringify(['dispute', ref, note]);
    setFiling(true);
    setCaseMessage('');
    try {
      const { data } = await apiFetch<{ created: boolean }>('/api/admin/cases', {
        method: 'POST',
        body: { ref, note, kind: 'ENTRY_DISPUTE' },
        idempotencyKey: getStableKey(action),
      });
      clearStableKey(action);
      setCaseMessage(
        data.created
          ? 'Dispute recorded. Check the open cases above.'
          : 'A case for this ticket is already recorded.',
      );
      setCaseRef('');
      setCaseNote('');
      await Promise.all([loadOverview(true), runSearch('cases', { filter: 'OPEN', q: '' })]);
    } catch (e) {
      setCaseMessage(
        errorMessage(e, 'Unable to confirm the dispute. Retry with the same details.'),
      );
    } finally {
      setFiling(false);
    }
  }

  async function onDeskRedeem(ev: Event) {
    ev.preventDefault();
    if (redeeming || !deskChecked || !deskRef.trim() || deskReason.trim().length < 3) return;
    setDeskMessage('');
    setRedeeming(true);
    const action = JSON.stringify([
      'desk',
      deskRef.trim().toUpperCase(),
      deskGate,
      deskReason.trim(),
    ]);
    try {
      const res = await apiFetch<{ result: string; seat?: string; gate?: Gate; replay?: boolean }>(
        '/api/admin/desk',
        {
          method: 'POST',
          body: {
            eid: getStableKey(action),
            ref: deskRef.trim().toUpperCase(),
            gate: deskGate,
            checked: true,
            reason: deskReason.trim(),
          },
        },
      );
      clearStableKey(action);
      setDeskMessage(
        (res.data.replay ? 'Earlier decision. Check actual passage first. ' : 'Desk decision · ') +
          res.data.result +
          (res.data.seat ? ' · ' + res.data.seat : ''),
      );
      setDeskRef('');
      setDeskReason('');
      setDeskChecked(false);
      await loadOverview(true);
    } catch (e) {
      setDeskMessage(
        errorMessage(e, 'Result unknown. Verify passage and retry using the same details.'),
      );
    } finally {
      setRedeeming(false);
    }
  }

  if (loading) return <div class="skeleton" aria-busy="true" style="min-height:300px" />;

  if (denied) {
    return (
      <div class="notice notice-bad">
        Organizer administrator access is required for <code>/ops</code>.{' '}
        <a href="/seats">Return to seats</a>
      </div>
    );
  }

  return (
    <div class="stack-5">
      {error && (
        <div class="notice notice-bad" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div class="notice notice-ok" role="status">
          {notice}
        </div>
      )}

      <div class="ops-tabs" role="tablist" aria-label="Organizer sections">
        {ALLOWED_TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            class="ops-tab"
            aria-selected={tab === t}
            onClick={() => selectTab(t)}
          >
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      {overview && tab === 'overview' && (
        <Activity
          data={overview}
          updated={updated}
          automatic={automatic}
          onToggle={() => {
            if (!automatic) void loadOverview(true);
            setAutomatic(!automatic);
          }}
        />
      )}
      {overview && (
        <section class="ops-totals" aria-label="Live event totals">
          <div class="ops-stat">
            <div class="ops-stat-label">Free / Held / Check</div>
            <div class="ops-stat-val">
              {overview.free}/{overview.held}/{overview.checking}
            </div>
          </div>
          <div class="ops-stat">
            <div class="ops-stat-label">Valid Tickets</div>
            <div class="ops-stat-val">{overview.confirmed}</div>
          </div>
          <div class="ops-stat">
            <div class="ops-stat-label">Waitlist</div>
            <div class="ops-stat-val">{overview.waiting}</div>
          </div>
          <div class="ops-stat">
            <div class="ops-stat-label">Unique admissions</div>
            <div class="ops-stat-val">{overview.admitted}</div>
            {overview.reportedPassages !== undefined && (
              <small>{overview.reportedPassages} reported passages · Exits untracked</small>
            )}
          </div>
          <div class="ops-stat">
            <div class="ops-stat-label">Gross / Refunded</div>
            <div class="ops-stat-val" style="font-size:1.35rem">
              {formatInr(overview.gross)} / {formatInr(overview.refunded)}
            </div>
          </div>
          <div class="ops-stat">
            <div class="ops-stat-label">Net · Open Cases</div>
            <div class="ops-stat-val" style="font-size:1.35rem">
              {formatInr(overview.net)} · {overview.openCases}
            </div>
          </div>
        </section>
      )}

      {tab === 'overview' && overview && (
        <div class="stack-5">
          <div class="row-wrap" style="justify-content:space-between">
            <span class="muted" style="font-size:0.875rem">
              Sales: <strong>{overview.sales}</strong> · Doors:{' '}
              <strong>{overview.doors ? 'OPEN' : 'CLOSED'}</strong> · Policy v{overview.policyRev} ·
              Domain: <strong>{overview.domain ?? 'Any verified'}</strong>
            </span>
            <div class="row-wrap">
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                onClick={() => {
                  setError(null);
                  void loadOverview();
                  void runSearch('cases', { filter: 'OPEN', q: '' });
                }}
              >
                Refresh
              </button>
              <a class="btn btn-ink btn-sm" href="/scan">
                Open gate scanner
              </a>
            </div>
          </div>

          <section class="stack-3">
            <h2 class="ops-section-title">Flagged cases & exceptions</h2>
            <p class="muted" style="margin:0;font-size:0.875rem">
              Pending refunds: {overview.pendingRefunds} · Unallocated captures:{' '}
              {overview.unallocatedCaptures} · Partial refunds: {overview.partialRefunds} ·
              Blocked-resale seats: {overview.blockedResale}
            </p>
            <div class="ops-table-wrap">
              <table class="ops-table">
                <thead>
                  <tr>
                    <th>Kind</th>
                    <th>Target</th>
                    <th>Opened</th>
                    <th>Note</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {caseRows.length === 0 ? (
                    <tr>
                      <td colspan={5} class="muted">
                        No open exception cases.
                      </td>
                    </tr>
                  ) : (
                    caseRows.map((c) => (
                      <tr key={c.key}>
                        <td>
                          <span class="badge badge-warn">{c.kind}</span>
                        </td>
                        <td class="tabular">{c.target}</td>
                        <td class="tabular">{formatIstShort(c.openedMs)}</td>
                        <td>{c.note ?? '—'}</td>
                        <td>
                          <button
                            type="button"
                            class="btn btn-secondary btn-sm"
                            onClick={() => void onResolveCase(c.key)}
                          >
                            Resolve
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section class="card stack-3">
            <h2 class="ops-section-title">Supervised desk redemption</h2>
            <p class="muted" style="margin:0;font-size:0.875rem">
              Uses the exact same atomic admission path as camera scans. Check identity in person
              first. Never record ID numbers.
            </p>
            <form class="ops-toolbar" onSubmit={onDeskRedeem}>
              <div class="field" style="min-width:150px">
                <label for="desk-ref">Ticket ref</label>
                <input
                  id="desk-ref"
                  class="input"
                  value={deskRef}
                  placeholder="10-char ref"
                  onInput={(e) => setDeskRef((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="desk-gate">Gate</label>
                <select
                  id="desk-gate"
                  class="input"
                  value={String(deskGate)}
                  onChange={(e) =>
                    setDeskGate(Number((e.target as HTMLSelectElement).value) as Gate)
                  }
                >
                  <option value="1">Gate 1 (A–E)</option>
                  <option value="2">Gate 2 (F–J)</option>
                </select>
              </div>
              <div class="field" style="flex:1;min-width:180px">
                <label for="desk-reason">Reason</label>
                <input
                  id="desk-reason"
                  class="input"
                  value={deskReason}
                  placeholder="Phone dead, verified account"
                  onInput={(e) => setDeskReason((e.target as HTMLInputElement).value)}
                />
              </div>
              <label style="display:flex;gap:8px;align-items:center;min-height:44px;font-size:0.875rem">
                <input
                  type="checkbox"
                  checked={deskChecked}
                  onChange={(e) => setDeskChecked((e.target as HTMLInputElement).checked)}
                />
                ID verified
              </label>
              <button
                type="submit"
                class="btn btn-primary"
                disabled={
                  redeeming ||
                  !deskChecked ||
                  deskReason.trim().length < 3 ||
                  deskRef.trim().length !== 10
                }
              >
                Redeem at desk
              </button>
            </form>
            {deskMessage && <p role="status">{deskMessage}</p>}
          </section>
          <section class="card stack-3">
            <h2 class="ops-section-title">Report an entry dispute</h2>
            <p class="muted">
              If a guest reports a copied pass, record what happened and contact the gate lead. This
              leaves admission unchanged. Leave out personal ID numbers.
            </p>
            <form class="ops-toolbar" onSubmit={onDispute}>
              <div class="field">
                <label for="dispute-ref">Booking reference</label>
                <input
                  id="dispute-ref"
                  class="input"
                  required
                  pattern="[0-9A-HJ-KM-NP-TV-Za-hj-km-np-tv-z]{10}"
                  maxLength={10}
                  title="10-character pass reference"
                  value={caseRef}
                  onInput={(e) => setCaseRef(e.currentTarget.value)}
                />
              </div>
              <div class="field" style="flex:1;min-width:180px">
                <label for="dispute-note">What happened?</label>
                <textarea
                  id="dispute-note"
                  class="input"
                  minLength={3}
                  maxLength={240}
                  required
                  value={caseNote}
                  onInput={(e) => setCaseNote(e.currentTarget.value)}
                />
              </div>
              <button
                type="submit"
                class="btn btn-primary"
                disabled={filing || caseRef.trim().length !== 10 || caseNote.trim().length < 3}
              >
                Open dispute
              </button>
            </form>
            {caseMessage && <p role="status">{caseMessage}</p>}
          </section>
        </div>
      )}

      {tab === 'transactions' && (
        <div class="stack-4">
          <div class="ops-toolbar">
            <div class="field" style="flex:1;min-width:200px">
              <label for="tx-q">Exact search (email, ref, order ID, payment ID)</label>
              <input
                id="tx-q"
                class="input"
                maxLength={80}
                value={searchQ}
                onInput={(e) => setSearchQ((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label for="tx-filter">Filter</label>
              <select
                id="tx-filter"
                class="input"
                value={filter}
                onChange={(e) => setFilter((e.target as HTMLSelectElement).value)}
              >
                <option value="ALL">All</option>
                <option value="CONFIRMED">Confirmed</option>
                <option value="CHECKING">Checking</option>
                <option value="HELD">Held</option>
                <option value="EXPIRED">Expired</option>
                <option value="REFUND_PENDING">Refund pending</option>
                <option value="REVIEW">Review</option>
              </select>
            </div>
            <button
              type="button"
              class="btn btn-ink"
              onClick={() => void runSearch('transactions')}
            >
              Search
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              onClick={() => void onExportCsv('transactions')}
            >
              Export CSV
            </button>
          </div>
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead>
                <tr>
                  <th>Ref</th>
                  <th>Buyer</th>
                  <th>Seat</th>
                  <th>State</th>
                  <th>Amount</th>
                  <th>Order / Pay</th>
                  <th>Refund</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {txRows.map((r) => (
                  <tr key={`${r.claimId}-${r.pidSuffix ?? 'none'}`}>
                    <td class="tabular">{r.ref ?? '—'}</td>
                    <td>{r.maskedEmail}</td>
                    <td>{r.seat ?? '—'}</td>
                    <td>{r.state}</td>
                    <td class="tabular">{formatInr(r.amount)}</td>
                    <td class="tabular">
                      {r.oidSuffix ? `…${r.oidSuffix}` : '—'} /{' '}
                      {r.pidSuffix ? `…${r.pidSuffix}` : '—'}
                    </td>
                    <td>{r.refund ?? '—'}</td>
                    <td>
                      <div class="row-wrap">
                        <button
                          type="button"
                          class="btn btn-secondary btn-sm"
                          onClick={() => void runSearch('transactions', { detailId: r.claimId })}
                        >
                          Detail
                        </button>
                        <button
                          type="button"
                          class="btn btn-secondary btn-sm"
                          onClick={() => void onReconcile(r.claimId)}
                        >
                          Reconcile
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <LoadMoreButton
            cursor={txNext}
            onLoadMore={(after) => void runSearch('transactions', { after, append: true })}
          />
        </div>
      )}

      {tab === 'attendees' && (
        <div class="stack-4">
          <div class="ops-toolbar">
            <div class="field" style="flex:1;min-width:200px">
              <label for="att-q">Exact email, ref, or UID</label>
              <input
                id="att-q"
                class="input"
                maxLength={80}
                value={searchQ}
                onInput={(e) => setSearchQ((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label for="att-filter">Filter</label>
              <select
                id="att-filter"
                class="input"
                value={filter}
                onChange={(e) => setFilter((e.target as HTMLSelectElement).value)}
              >
                <option value="ALL">All tickets</option>
                <option value="ADMITTED">Admitted</option>
                <option value="UNADMITTED">Not admitted</option>
                <option value="GATE_1">Gate 1</option>
                <option value="GATE_2">Gate 2</option>
                <option value="STAFF_LOOKUP">Staff lookup (exact email)</option>
              </select>
            </div>
            <button type="button" class="btn btn-ink" onClick={() => void runSearch('attendees')}>
              Search
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              onClick={() => void onExportCsv('attendees')}
            >
              Export CSV
            </button>
          </div>
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead>
                <tr>
                  <th>Ref</th>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Seat / Gate</th>
                  <th>Role</th>
                  <th>Admitted</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {attRows.map((r) => (
                  <tr key={`${r.uid}-${r.ref ?? 'staff'}`}>
                    <td class="tabular">{r.ref ?? '—'}</td>
                    <td>{r.name}</td>
                    <td>{r.maskedEmail}</td>
                    <td>{r.seat ? `${r.seat} · G${r.gate}` : '—'}</td>
                    <td>
                      {r.role}
                      {r.staffGate ? ` (G${r.staffGate})` : ''}
                    </td>
                    <td class="tabular">{r.acceptedMs ? formatIstShort(r.acceptedMs) : '—'}</td>
                    <td>
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        onClick={() => void runSearch('attendees', { detailId: r.uid })}
                      >
                        Reveal
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <LoadMoreButton
            cursor={attNext}
            onLoadMore={(after) => void runSearch('attendees', { after, append: true })}
          />
        </div>
      )}

      {tab === 'settings' && overview && (
        <div class="settings-grid">
          <section class="card stack-4">
            <h2 class="ops-section-title">Sales & doors</h2>
            <p class="muted" style="margin:0;font-size:0.875rem">
              Current sales: <strong>{overview.sales}</strong> · Doors:{' '}
              <strong>{overview.doors ? 'OPEN' : 'CLOSED'}</strong> · Policy v{overview.policyRev}
            </p>
            <div class="row-wrap">
              <button
                type="button"
                class="btn btn-primary"
                disabled={overview.sales === 'OPEN' || overview.sales === 'FINAL'}
                onClick={() => void onUpdateSettings({ sales: 'OPEN' })}
              >
                Open sales
              </button>
              <button
                type="button"
                class="btn btn-secondary"
                disabled={overview.sales !== 'OPEN'}
                onClick={() => void onUpdateSettings({ sales: 'PAUSED' })}
              >
                Pause sales
              </button>
              <button
                type="button"
                class="btn btn-secondary"
                disabled={overview.sales !== 'PAUSED'}
                onClick={() => void onUpdateSettings({ sales: 'FINAL' })}
              >
                Finalize sales
              </button>
            </div>
            <div class="row-wrap">
              <button
                type="button"
                class="btn btn-ink"
                onClick={() => void onUpdateSettings({ doors: !overview.doors })}
              >
                {overview.doors ? 'Close doors' : 'Open doors'}
              </button>
            </div>
          </section>

          <section class="card stack-4">
            <h2 class="ops-section-title">Student email domain rule</h2>
            <p class="muted" style="margin:0;font-size:0.875rem">
              Empty allows any verified email. Changes require paused/preview sales and zero active
              holds, checks, or waiters.
            </p>
            <div class="field">
              <label for="domain-in">Exact email domain</label>
              <input
                id="domain-in"
                class="input"
                placeholder="vitstudent.ac.in"
                value={domainInput}
                onInput={(e) => setDomainInput((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="row-wrap">
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                onClick={() => void onUpdateSettings({ domain: 'vitstudent.ac.in' })}
              >
                Set VIT-only preset
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                onClick={() => void onUpdateSettings({ domain: null })}
              >
                Allow any verified
              </button>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                onClick={() => void onUpdateSettings({ domain: domainInput.trim() || null })}
              >
                Save domain
              </button>
            </div>
          </section>

          <section class="card stack-3">
            <h2 class="ops-section-title">Clear waitlist (PAUSED only)</h2>
            <div class="field">
              <label for="close-q-reason">Audit reason</label>
              <input
                id="close-q-reason"
                class="input"
                value={closeQueueReason}
                placeholder="Policy update before reopening"
                onInput={(e) => setCloseQueueReason((e.target as HTMLInputElement).value)}
              />
            </div>
            <button
              type="button"
              class="btn btn-secondary"
              disabled={overview.sales !== 'PAUSED' || closeQueueReason.trim().length < 3}
              onClick={() => void onCloseQueue()}
            >
              Clear waitlist batch
            </button>
          </section>

          <section class="card stack-3">
            <h2 class="ops-section-title">Gate volunteer grants</h2>
            <div class="field">
              <label for="staff-uid">Verified Firebase UID</label>
              <input
                id="staff-uid"
                class="input"
                value={staffUid}
                placeholder="Copy UID from Attendees lookup"
                onInput={(e) => setStaffUid((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label for="staff-gate">Gate assignment</label>
              <select
                id="staff-gate"
                class="input"
                value={staffGate}
                onChange={(e) => setStaffGate((e.target as HTMLSelectElement).value)}
              >
                <option value="1">Gate 1 (Rows A–E)</option>
                <option value="2">Gate 2 (Rows F–J)</option>
                <option value="none">Remove gate grant</option>
              </select>
            </div>
            <button type="button" class="btn btn-ink" onClick={() => void onSetStaff()}>
              Save staff grant
            </button>
          </section>

          <section class="card stack-3" style="grid-column:1 / -1">
            <h2 class="ops-section-title">Active & recent offline gate loans</h2>
            <a class="btn btn-secondary" href="/scan">
              Open gate scanner
            </a>
            <p class="muted" style="margin:0;font-size:0.875rem">
              Dedicated offline scanner loans lock the server-side gate until signed return.
            </p>
            <div class="ops-table-wrap">
              <table class="ops-table">
                <thead>
                  <tr>
                    <th>Loan</th>
                    <th>Gate</th>
                    <th>Ack</th>
                    <th>Started</th>
                    <th>Returned</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.loans.length === 0 ? (
                    <tr>
                      <td colspan={5} class="muted">
                        No offline gate loans recorded.
                      </td>
                    </tr>
                  ) : (
                    overview.loans.map((l) => (
                      <tr key={l.id}>
                        <td class="tabular">…{l.id.slice(-8)}</td>
                        <td>Gate {l.gate}</td>
                        <td class="tabular">{l.ack}</td>
                        <td class="tabular">{formatIstShort(l.startedMs)}</td>
                        <td class="tabular">
                          {l.returnedMs ? formatIstShort(l.returnedMs) : 'ACTIVE LOCK'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {tab === 'audit' && (
        <div class="stack-4">
          <div class="ops-toolbar">
            <div class="field" style="flex:1;min-width:200px">
              <label for="audit-q">Exact actor, action, or target</label>
              <input
                id="audit-q"
                class="input"
                value={searchQ}
                onInput={(e) => setSearchQ((e.target as HTMLInputElement).value)}
              />
            </div>
            <button type="button" class="btn btn-ink" onClick={() => void runSearch('audit')}>
              Filter audit
            </button>
          </div>
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead>
                <tr>
                  <th>Seq</th>
                  <th>Time</th>
                  <th>Actor</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {auditRows.map((a) => (
                  <tr key={a.seq}>
                    <td class="tabular">{a.seq}</td>
                    <td class="tabular">{formatIstDateTime(a.atMs)}</td>
                    <td>{a.actor}</td>
                    <td>{a.action}</td>
                    <td class="tabular">{a.target}</td>
                    <td style="font-family:monospace;font-size:0.75rem">{a.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <LoadMoreButton
            cursor={auditNext}
            onLoadMore={(after) => void runSearch('audit', { after, append: true })}
          />
        </div>
      )}

      {detail && (
        <aside class="ops-drawer" aria-label="Audited record detail">
          <div class="row-wrap" style="justify-content:space-between">
            <div>
              <span class="badge badge-warn">Audited email reveal</span>
              <h3 style="margin:6px 0 0">{detail.email}</h3>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" onClick={() => setDetail(null)}>
              Close
            </button>
          </div>
          <ul class="ops-timeline">
            {detail.timeline.map((item, i) => (
              <li key={i}>
                <strong class="tabular">{formatIstDateTime(item.atMs)}</strong> · {item.kind} —{' '}
                {item.summary}
              </li>
            ))}
          </ul>
        </aside>
      )}
    </div>
  );
}

function LoadMoreButton({
  cursor,
  onLoadMore,
}: {
  cursor: string | null;
  onLoadMore: (after: string) => void;
}) {
  if (!cursor) return null;
  return (
    <button type="button" class="btn btn-secondary" onClick={() => onLoadMore(cursor)}>
      Load more
    </button>
  );
}
