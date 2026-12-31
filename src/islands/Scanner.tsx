import { reviewing } from '../client/booking-path.ts';
import type { TicketDto } from '../shared/contract.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiClientError, apiFetch } from '../client/api.ts';
import { redeemOfflineQr, type CustodyMeta } from '../client/custody.ts';
import { GateCamera } from '../client/camera.ts';
import type { Gate, MeDto, ScanResponseDto, ScanResult } from '../shared/contract.ts';
import { formatIstDateTime } from '../shared/clock.ts';

interface PendingScan {
  eid: string;
  gate: Gate;
  qr: string;
}

const VERDICT_META: Record<ScanResult, { title: string; icon: string; fallback: string }> = {
  ADMIT: { title: 'ADMIT', icon: '✓', fallback: 'Valid pass. Welcome inside.' },
  WRONG_GATE: {
    title: 'WRONG GATE',
    icon: '↪',
    fallback: 'Redirect guest to the right gate. Pass unused.',
  },
  ALREADY: { title: 'ALREADY USED', icon: '✕', fallback: 'Pass already admitted.' },
  INVALID: { title: 'INVALID PASS', icon: '!', fallback: 'Not a recognized Vivera pass.' },
  REVOKED: { title: 'REVOKED', icon: '✕', fallback: 'Pass was refunded or revoked.' },
  REVIEW: { title: 'DESK REVIEW', icon: '?', fallback: 'Send guest to organizer help desk.' },
  CLOSED: { title: 'DOORS CLOSED', icon: '■', fallback: 'Entry is currently closed.' },
  GATE_LOCKED: {
    title: 'GATE LOCKED',
    icon: '⊘',
    fallback: 'Offline scanner holds custody of this gate.',
  },
  NO_CONNECTION: {
    title: 'NO CONNECTION',
    icon: '⚠',
    fallback: 'Retry with the same scan before admitting.',
  },
};

interface ConsoleProps {
  me: MeDto | null;
  device: CustodyMeta | null;
  onLock: () => void;
  onSetup: (gate: Gate) => void;
  onRecord: () => void;
  mayEnroll: boolean;
}

interface PendingIdentity {
  eid: string;
  gate: Gate;
  digest: string;
}
export function ScanConsole({ me, device, onLock, onSetup, onRecord, mayEnroll }: ConsoleProps) {
  const custodyActive = !!device;
  const [gate, setGate] = useState<Gate>(device?.gate ?? me?.gate ?? 1);
  const storageKey =
    (reviewing ? 'vivera.review.pending-scan.' : 'vivera.pending-scan.') + (me?.uid ?? '');
  const imageInput = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const resultPanel = useRef<HTMLElement>(null);
  const gateControl = useRef<HTMLSelectElement>(null);
  const [recovered, setRecovered] = useState<PendingIdentity | null>(() => {
    if (device) return null;
    try {
      return JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    } catch {
      return null;
    }
  });
  const submitting = useRef(false);
  const verdict = useRef(false);
  const [cameraOn, setCameraOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [manualQr, setManualQr] = useState('');
  const [result, setResult] = useState<ScanResponseDto | null>(null);
  const [pending, setPending] = useState<PendingScan | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  // The stream outlives renders, a gate switch and pending scan recovery.
  const submitLatest = useRef(submitScan);
  submitLatest.current = submitScan;
  const cameraRef = useRef<GateCamera | null>(null);

  useEffect(() => () => cameraRef.current?.stop(), []);
  useEffect(() => {
    if (recovered) setGate(recovered.gate);
  }, [recovered]);

  function clearPending() {
    if (!device) sessionStorage.removeItem(storageKey);
    setPending(null);
    setRecovered(null);
  }

  async function submitScan(qr: string, existingPending?: PendingScan) {
    const trimmed = qr.trim();
    if (submitting.current || (verdict.current && !existingPending)) return;
    if (!trimmed || trimmed.length > 160) {
      cameraRef.current?.resume();
      setErr('Invalid QR. Check the printed pass.');
      return;
    }
    submitting.current = true;
    cameraRef.current?.pause();
    setBusy(true);
    setErr(null);
    setResult(null);
    const req = existingPending ?? {
      eid: recovered?.eid ?? crypto.randomUUID(),
      gate: recovered?.gate ?? gate,
      qr: trimmed,
    };
    try {
      if (device) {
        const out = await redeemOfflineQr(trimmed);
        setResult({ eid: req.eid, result: out.result, seat: out.seat, gate: out.gate });
        verdict.current = true;
        onRecord();
        return;
      }
      // Persist only the operation ID, gate and a one-way match for a rescan.
      // Raw bearer codes never survive a page reload.
      const digest = Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(trimmed))),
      ).join('.');
      if (recovered && recovered.digest !== digest)
        throw new Error('Present the same pass to recover the previous decision.');
      sessionStorage.setItem(storageKey, JSON.stringify({ eid: req.eid, gate: req.gate, digest }));
      setPending(req);
      const res = await apiFetch<ScanResponseDto>('/api/scans', { method: 'POST', body: req });
      clearPending();
      verdict.current = true;
      setResult(res.data);
      navigator.vibrate?.(res.data.result === 'ADMIT' && !res.data.replay ? 60 : [80, 40, 80]);
    } catch (e) {
      if (
        e instanceof ApiClientError &&
        (e.status === 0 || e.status >= 500 || e.code === 'SERVICE_UNAVAILABLE')
      ) {
        setResult({
          eid: req.eid,
          result: 'NO_CONNECTION',
          message: 'Reply lost. Confirm whether this guest passed before retrying.',
        });
        verdict.current = true;
      } else {
        if (e instanceof ApiClientError && !recovered && !existingPending) clearPending();
        setErr(e instanceof Error ? e.message : 'Unable to record this scan. Do not admit.');
        cameraRef.current?.resume();
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    if (reviewing && result) resultPanel.current?.scrollIntoView({ block: 'nearest' });
  }, [result]);

  async function scanSavedPass(file?: File) {
    if (reading || busy || result || cameraOn || cameraRef.current) return;
    setReading(true);
    setErr(null);
    try {
      const qr = file
        ? await (await import('../client/pass-image.ts')).readPassImage(file)
        : (await apiFetch<TicketDto>('/api/ticket')).data.qr;
      if (!qr) throw new Error('No active QR. Check My pass for this account.');
      await submitScan(qr);
    } catch (e) {
      setErr(
        e instanceof ApiClientError && e.status === 404
          ? 'Book a seat first or choose a saved test pass.'
          : e instanceof Error
            ? e.message
            : 'Unable to read the pass.',
      );
    } finally {
      setReading(false);
    }
  }

  async function onStartCamera() {
    setErr(null);
    if (!videoRef.current || cameraRef.current || verdict.current || reading || busy) return;
    const cam = new GateCamera();
    cameraRef.current = cam;
    try {
      await cam.start(videoRef.current, (qr) => {
        void submitLatest.current(qr);
      });
      if (cameraRef.current !== cam) {
        cam.stop();
        return;
      }
      setCameraOn(true);
      setTorchSupported(cam.hasTorch());
    } catch {
      cam.stop();
      cameraRef.current = null;
      setErr(
        reviewing
          ? 'Camera access denied or unavailable. Choose Scan saved image or Scan my pass.'
          : 'Camera access denied or unavailable. Use manual QR paste or send guest to desk.',
      );
      setCameraOn(false);
    }
  }

  function onStopCamera() {
    cameraRef.current?.stop();
    cameraRef.current = null;
    setCameraOn(false);
    setTorchSupported(false);
  }

  function onNextGuest() {
    if (
      (recovered || pending) &&
      !confirm(
        'Only continue after the supervisor checks whether the previous guest entered. Clear the pending scan?',
      )
    )
      return;
    verdict.current = false;
    setErr(null);
    setResult(null);
    clearPending();
    setManualQr('');
    if (reviewing && !cameraOn) {
      requestAnimationFrame(() => {
        gateControl.current?.focus({ preventScroll: true });
        gateControl.current?.scrollIntoView({ block: 'nearest' });
      });
    }
    cameraRef.current?.resume();
  }

  async function onToggleTorch() {
    if (!cameraRef.current) return;
    try {
      await cameraRef.current.toggleTorch();
    } catch {
      setTorchSupported(false);
    }
  }

  const meta = result ? VERDICT_META[result.result] : null;

  return (
    <div class="stack-4">
      <div class="row-wrap" style="justify-content:space-between">
        <div>
          <span class="meta-label">Gate scanner</span>
          <div style="font-weight:700;font-size:1.125rem">
            Gate {gate} {custodyActive ? '· OFFLINE CUSTODY' : '· ONLINE'}
          </div>
        </div>
        {(me?.role === 'ADMIN' || reviewing) && !custodyActive && (
          <select
            class="input"
            ref={gateControl}
            aria-label="Active gate"
            disabled={busy || reading || !!result || !!recovered}
            style="width:auto;min-height:48px"
            value={String(gate)}
            onChange={(e) => setGate(Number((e.target as HTMLSelectElement).value) as Gate)}
          >
            <option value="1">Gate 1 (A–E)</option>
            <option value="2">Gate 2 (F–J)</option>
          </select>
        )}
      </div>

      {recovered && !result && (
        <div role="alert" class="notice notice-warn">
          Previous scan unresolved. Check whether the guest passed, then rescan the same pass at
          Gate {recovered.gate}.
        </div>
      )}
      {err && (
        <div class="notice notice-warn" role="alert">
          {err}
        </div>
      )}

      {reviewing && !cameraOn && (
        <div class="stack-2">
          <div class="scan-controls">
            <button
              class="btn btn-primary"
              type="button"
              disabled={busy || reading || !!result}
              onClick={() => void scanSavedPass()}
            >
              Scan my pass
            </button>
            <button
              class="btn btn-secondary"
              type="button"
              disabled={busy || reading || !!result}
              onClick={() => imageInput.current?.click()}
            >
              Scan saved image
            </button>
          </div>
          <input
            hidden
            type="file"
            ref={imageInput}
            accept="image/png,image/jpeg,image/webp"
            aria-label="Saved test pass"
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              e.currentTarget.value = '';
              if (file) void scanSavedPass(file);
            }}
          />
          <p class="scan-sub">
            {reading
              ? 'Reading pass…'
              : 'Images stay on this device. Only the QR code is submitted.'}
          </p>
        </div>
      )}
      <div class={reviewing && !cameraOn ? 'review-start' : 'scan-viewport'}>
        <video ref={videoRef} playsInline muted style={{ display: cameraOn ? 'block' : 'none' }} />
        {!cameraOn && (
          <button
            type="button"
            class="btn btn-primary btn-gate"
            disabled={reading || busy || !!result}
            onClick={() => void onStartCamera()}
          >
            Start rear camera
          </button>
        )}
      </div>

      <section
        ref={resultPanel}
        class="scan-result-panel"
        data-result={result?.replay ? 'REVIEW' : (result?.result ?? 'IDLE')}
        role="status"
        aria-live="assertive"
      >
        {result && meta ? (
          <>
            <div class="scan-verdict">
              <span aria-hidden="true">{result.replay ? '↺' : meta.icon}</span>{' '}
              {result.replay ? 'REPLAY' : meta.title}
            </div>
            {(result.seat || result.gate) && (
              <div class="scan-detail">
                {result.seat ?? ''} {result.gate ? `· Gate ${result.gate}` : ''}
              </div>
            )}
            <p class="scan-sub">
              {result.replay
                ? 'Earlier result: ' +
                  meta.title +
                  '. Verify actual passage. Never admit a second guest.'
                : (result.message ?? meta.fallback)}
              {result.result === 'ALREADY' && result.firstMs
                ? ` First admitted: ${formatIstDateTime(result.firstMs)}.`
                : ''}
            </p>
            {result.result === 'CLOSED' && reviewing && (
              <a class="btn btn-ink" href="/review/ops">
                Open test doors in Operations
              </a>
            )}
            {result.result === 'NO_CONNECTION' && pending && (
              <button
                type="button"
                class="btn btn-ink btn-gate"
                disabled={busy}
                onClick={() => void submitScan(pending.qr, pending)}
              >
                Retry same scan
              </button>
            )}
          </>
        ) : (
          <p class="scan-sub" style="color:var(--muted-dark)">
            Ready for next pass at Gate {gate}.{' '}
            {reviewing && !cameraOn
              ? 'Choose a pass or start the camera.'
              : 'Hold QR steady inside the square.'}
          </p>
        )}
      </section>

      <div class="scan-controls">
        <button
          type="button"
          class="btn btn-primary btn-gate"
          disabled={busy || reading}
          onClick={onNextGuest}
        >
          Next guest
        </button>
        {cameraOn ? (
          <button type="button" class="btn btn-secondary btn-gate" onClick={onStopCamera}>
            Stop camera
          </button>
        ) : reviewing ? (
          <a class="btn btn-secondary btn-gate" href="/review/ops">
            Operations
          </a>
        ) : (
          <button
            type="button"
            class="btn btn-secondary btn-gate"
            onClick={() => void onStartCamera()}
          >
            Enable camera
          </button>
        )}
      </div>

      {torchSupported && (
        <button
          type="button"
          class="btn btn-secondary btn-gate"
          onClick={() => void onToggleTorch()}
        >
          Toggle torch
        </button>
      )}

      <form
        class="scan-manual"
        onSubmit={(e) => {
          e.preventDefault();
          void submitScan(manualQr);
        }}
      >
        <label for="manual-qr" style="font-size:0.875rem;font-weight:700">
          Manual QR code fallback (camera unavailable)
        </label>
        <input
          id="manual-qr"
          class="input"
          value={manualQr}
          maxLength={160}
          placeholder="VV1.1...."
          autoComplete="off"
          onInput={(e) => setManualQr((e.target as HTMLInputElement).value)}
        />
        <button
          type="submit"
          class="btn btn-secondary btn-gate"
          disabled={busy || reading || !!result || !manualQr.trim()}
        >
          Verify code
        </button>
      </form>

      {device && (
        <button type="button" disabled={busy} class="btn btn-secondary btn-gate" onClick={onLock}>
          Lock scanner
        </button>
      )}
      {me?.role === 'ADMIN' && (
        <div class="stack-3">
          {mayEnroll ? (
            <button
              class="btn btn-primary"
              disabled={busy || !!pending || !!recovered || !!result}
              onClick={() => onSetup(gate)}
            >
              Prepare Gate {gate} for offline entry
            </button>
          ) : (
            <p class="scan-sub">
              Offline setup requires an enabled deployment, finalized sales and open doors.
            </p>
          )}
          <a class="btn btn-secondary" href="/ops">
            Exit to operations
          </a>
        </div>
      )}
    </div>
  );
}
