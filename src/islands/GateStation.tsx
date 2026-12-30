import { useEffect, useRef, useState } from 'preact/hooks';
import { apiFetch, ApiClientError, redirectIfUnauthorized } from '../client/api.ts';
import {
  type CustodyMeta,
  type Setup,
  setHandoff,
  enrollOfflineLoan,
  getActiveLoanMeta,
  getSetup,
  runWithSingleTabLock,
  scanBlock,
  sealAndReturnLoan,
  syncOfflineOutbox,
  unlockScanner,
} from '../client/custody.ts';
import { formatIstDateTime } from '../shared/clock.ts';
import type { AdminOverviewDto, Gate, MeDto } from '../shared/contract.ts';
import { ScanConsole } from './Scanner.tsx';

function reason(err: unknown) {
  return err instanceof Error
    ? err.message
    : 'Something went wrong. Stop scanning until a supervisor checks the device.';
}

export function Scanner() {
  const [owned, setOwned] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let release = () => {};
    const lifetime = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Keep this lock for the lifetime of the screen, including setup and return.
    // Ordinary online scanners can still run on browsers without Web Locks.
    if (!navigator.locks) setOwned(true);
    else
      void runWithSingleTabLock(async () => {
        if (active) setOwned(true);
        await lifetime;
      }).catch(() => {
        if (active) setError('Another scanner tab owns this device. Close it before retrying.');
      });
    return () => {
      active = false;
      release();
    };
  }, []);
  if (error)
    return (
      <div role="alert" class="notice notice-warn">
        {error} <a href="/scan">Retry</a>
      </div>
    );
  return owned ? <Station /> : <div aria-busy="true">Checking device…</div>;
}

function Station() {
  const [loading, setLoading] = useState(true);
  const [me, setMe] = useState<MeDto | null>(null);
  const [mayEnroll, setMayEnroll] = useState(false);
  const [setupGate, setSetupGate] = useState<Gate | null>(null);
  const [draft, setDraft] = useState<Setup>();
  const [device, setDevice] = useState<CustodyMeta | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const inProgress = useRef(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [returning, setReturning] = useState(false);

  async function refreshDevice() {
    const local = await getActiveLoanMeta();
    setDevice(local);
    const pending = await getSetup();
    setDraft(pending);
    if (pending) setSetupGate(pending.gate);
    return !!(local || pending);
  }

  async function account(hasLocal: boolean, storageAvailable = true) {
    if (hasLocal && !navigator.onLine) return;
    setChecking(true);
    try {
      const user = (await apiFetch<MeDto>('/api/me', { skipAuthRetry: hasLocal })).data;
      if (hasLocal) {
        const local = await getActiveLoanMeta();
        if (local?.handedOff) setDevice(await setHandoff(local.loanId, false));
      }
      setMe(user);
      if (
        storageAvailable &&
        user.role === 'ADMIN' &&
        !hasLocal &&
        user.sales === 'FINAL' &&
        user.doors
      ) {
        const overview = await apiFetch<AdminOverviewDto>('/api/admin/overview');
        setMayEnroll(overview.data.offlineEnabled === true && !!navigator.locks);
      }
    } catch (e) {
      if (!hasLocal && !redirectIfUnauthorized(e, '/scan')) setError(reason(e));
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    void (async () => {
      let local: boolean;
      try {
        local = await refreshDevice();
      } catch {
        // A server-held gate always rejects online admissions. Browser storage
        // failures must never enable offline admission or a replacement loan.
        setError(
          'Local gate storage unavailable. Online scans only. If assigned offline, stop and contact the supervisor.',
        );
        await account(false, false);
        return;
      }
      if (local && !navigator.locks)
        throw new Error(
          'This device cannot guarantee exclusive scanner access. Stop and contact the supervisor.',
        );
      if (local) {
        setChecking(navigator.onLine);
        setLoading(false);
      }
      await account(local);
    })()
      .catch((e) => setError(reason(e)))
      .finally(() => setLoading(false));
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  async function act(work: () => Promise<void>) {
    if (inProgress.current) return;
    inProgress.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await work();
    } catch (e) {
      setError(reason(e));
      if (e instanceof ApiClientError && (e.status === 401 || e.status === 403)) setMe(null);
      await refreshDevice().catch(() => setUnlocked(false));
    } finally {
      setPin('');
      setConfirmPin('');
      setAcknowledged(false);
      setBusy(false);
      inProgress.current = false;
    }
  }

  async function sync() {
    const res = await syncOfflineOutbox();
    await refreshDevice();
    setMessage('Server confirmed ' + res.ack + ' scan records.');
  }
  const admin = me?.role === 'ADMIN';
  // A supervisor can reconnect after an outage. Never upload under a volunteer's session.
  useEffect(() => {
    if (!online || !device || !admin || unlocked || device.seq === device.ack || device.sealed)
      return;
    let stopped = false;
    let timer: number | undefined;
    function attempt(n: number) {
      if (stopped || inProgress.current) return;
      void act(async () => {
        try {
          await sync();
        } catch (e) {
          if (
            !stopped &&
            n < 4 &&
            e instanceof ApiClientError &&
            (e.status === 0 || e.status >= 500 || e.status === 429)
          ) {
            timer = window.setTimeout(
              () => attempt(n + 1),
              Math.max(e.retryAfterMs ?? 0, 2000 * 2 ** n + Math.random() * 500),
            );
          }
          throw e;
        }
      });
    }
    timer = window.setTimeout(() => attempt(0), 300);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [admin, online, unlocked, device?.loanId, device?.sealed]);
  useEffect(() => {
    if (!device || !unlocked) return;
    function lockIfNeeded() {
      if (document.hidden || (device && scanBlock(device))) setUnlocked(false);
    }
    document.addEventListener('visibilitychange', lockIfNeeded);
    const timer = window.setInterval(lockIfNeeded, 1000);
    return () => {
      document.removeEventListener('visibilitychange', lockIfNeeded);
      window.clearInterval(timer);
    };
  }, [device, unlocked]);

  async function handoff(meta: CustodyMeta) {
    const { signOutCompletely } = await import('../client/identity.ts');
    await signOutCompletely();
    setMe(null);
    setDevice(await setHandoff(meta.loanId, true));
    setMessage('Organizer signed out. Unlock with the supervisor PIN.');
  }
  async function startSetup() {
    if (!setupGate) return;
    if (!draft && (!acknowledged || pin !== confirmPin))
      throw new Error('Confirm the PIN and the exclusive gate assignment.');
    const meta = await enrollOfflineLoan(setupGate, pin);
    setSetupGate(null);
    setDraft(undefined);
    setDevice(meta);
    await handoff(meta);
  }

  if (loading) return <div class="skeleton" aria-busy="true" style="min-height:320px" />;
  const blocked = device ? scanBlock(device) : '';
  const signIn = (
    <a
      class="btn btn-secondary"
      href="/login?next=/scan"
      onClick={(event) => {
        if (!device?.handedOff) return;
        event.preventDefault();
        void act(async () => {
          // Persist the lock before leaving for sign-in, even if connectivity
          // disappears before the next /scan load can check the session.
          setDevice(await setHandoff(device.loanId, false));
          location.assign('/login?next=/scan');
        });
      }}
    >
      Organizer sign-in to sync or return
    </a>
  );
  const consoleView = (
    <ScanConsole
      device={device}
      me={device ? null : me}
      onSetup={setSetupGate}
      onLock={() => setUnlocked(false)}
      onRecord={() => void refreshDevice().catch(() => setUnlocked(false))}
      mayEnroll={mayEnroll}
    />
  );
  if (device && unlocked && !blocked)
    return (
      <div class="stack-3">
        <div class="shift-totals">
          <strong>{device.admitted} admitted</strong>
          <span>{device.seq - device.ack} awaiting sync</span>
        </div>
        {consoleView}
      </div>
    );
  return (
    <div class="stack-4">
      {error && (
        <div class="notice notice-bad" role="alert">
          {error}
        </div>
      )}
      {message && (
        <div class="notice notice-ok" role="status">
          {message}
        </div>
      )}
      {device ? (
        <section class="shift-panel stack-3">
          <span class="meta-label">Dedicated scanner · {device.sealed ? 'Sealed' : 'Locked'}</span>
          <h2>Gate {device.gate}</h2>
          <p>
            Assigned until {formatIstDateTime(device.endMs)}. This gate stays locked on the server
            until signed return.
          </p>
          <div class="shift-totals">
            <strong>{device.admitted ?? 0} admitted</strong>
            <span>{device.seq - device.ack} awaiting sync</span>
          </div>
          {!!device.conflicts && (
            <p role="alert">{device.conflicts} conflicts recorded. Review cases in Operations.</p>
          )}
          {blocked && (
            <div role="alert" class="notice notice-warn">
              {blocked}
            </div>
          )}
          {me || !device.handedOff ? (
            <>
              {admin && (
                <>
                  <button
                    class="btn btn-secondary"
                    disabled={busy || !online}
                    onClick={() => void act(sync)}
                  >
                    Sync scan records
                  </button>
                  {returning ? (
                    <>
                      <p>
                        Sealing stops all local admissions. Records stay here until the server
                        confirms every scan.
                      </p>
                      <button
                        class="btn btn-primary"
                        disabled={busy || !online}
                        onClick={() =>
                          void act(async () => {
                            const result = await sealAndReturnLoan();
                            setDevice(null);
                            setReturning(false);
                            setMayEnroll(true);
                            setMessage(
                              'Gate returned. Server confirmed ' + result.ack + ' scan records.',
                            );
                          })
                        }
                      >
                        Confirm signed return
                      </button>
                      {!device.sealed && (
                        <button
                          class="btn btn-secondary"
                          disabled={busy}
                          onClick={() => setReturning(false)}
                        >
                          Cancel
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      class="btn btn-primary"
                      disabled={busy || !online}
                      onClick={() => setReturning(true)}
                    >
                      {device.sealed ? 'Retry gate return' : 'Seal and return gate'}
                    </button>
                  )}
                </>
              )}
              {!blocked && (
                <button
                  class="btn btn-secondary"
                  disabled={busy || !online}
                  onClick={() => void act(() => handoff(device))}
                >
                  Sign out for gate staff
                </button>
              )}
              {!admin && signIn}
            </>
          ) : (
            <>
              {!blocked && (
                <form
                  class="stack-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act(async () => {
                      setDevice(await unlockScanner(device, pin));
                      setUnlocked(true);
                    });
                  }}
                >
                  <label for="unlock-pin">Supervisor PIN</label>
                  <input
                    id="unlock-pin"
                    class="input"
                    type="password"
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={12}
                    required
                    value={pin}
                    onInput={(e) => setPin(e.currentTarget.value)}
                  />
                  <button class="btn btn-primary" disabled={busy || (checking && online)}>
                    Unlock scanner
                  </button>
                </form>
              )}
              {online ? signIn : <p>Offline · reconnect to sync or return this gate.</p>}
            </>
          )}
        </section>
      ) : setupGate ? (
        <section class="shift-panel stack-3">
          <span class="meta-label">Exclusive assignment · 4 hours</span>
          <h2>Gate {setupGate}</h2>
          <p>
            This device will be the only scanner for rows {setupGate === 1 ? 'A–E' : 'F–J'}. Online
            and desk admissions stop for this gate until return. Keep this device charged and never
            clear its storage.
          </p>
          {draft && <p>Setup interrupted. Resume on this device with the original key and PIN.</p>}
          {admin ? (
            <form
              class="stack-3"
              onSubmit={(e) => {
                e.preventDefault();
                void act(startSetup);
              }}
            >
              {!draft && (
                <>
                  <label for="new-pin">Supervisor PIN · 6–12 digits</label>
                  <input
                    class="input"
                    id="new-pin"
                    inputMode="numeric"
                    type="password"
                    pattern="[0-9]{6,12}"
                    required
                    autoComplete="new-password"
                    value={pin}
                    onInput={(e) => setPin(e.currentTarget.value)}
                  />
                  <label for="confirm-pin">Repeat PIN</label>
                  <input
                    class="input"
                    id="confirm-pin"
                    type="password"
                    inputMode="numeric"
                    required
                    autoComplete="new-password"
                    value={confirmPin}
                    onInput={(e) => setConfirmPin(e.currentTarget.value)}
                  />
                  <label>
                    <input
                      type="checkbox"
                      required
                      checked={acknowledged}
                      onChange={(e) => setAcknowledged(e.currentTarget.checked)}
                    />{' '}
                    I have the dedicated device and can return the gate from it.
                  </label>
                </>
              )}
              <button class="btn btn-primary" disabled={busy || !online}>
                {busy
                  ? 'Preparing scanner…'
                  : draft
                    ? 'Resume setup'
                    : 'Download gate list and sign out'}
              </button>
              {!draft && (
                <button
                  type="button"
                  class="btn btn-secondary"
                  disabled={busy}
                  onClick={() => {
                    setPin('');
                    setConfirmPin('');
                    setSetupGate(null);
                    setError('');
                    setAcknowledged(false);
                  }}
                >
                  Cancel
                </button>
              )}
            </form>
          ) : (
            signIn
          )}
        </section>
      ) : me && (admin || me.role === 'GATE') ? (
        consoleView
      ) : me ? (
        <p>
          Gate volunteer or organizer access is required to scan passes. <a href="/">Home</a>
        </p>
      ) : (
        <a href="/scan">Retry scanner</a>
      )}
    </div>
  );
}
