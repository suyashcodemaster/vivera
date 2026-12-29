import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiClientError, apiFetch } from '../client/api.ts';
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

export function Scanner() {
  const [me, setMe] = useState<MeDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState(false);
  const [gate, setGate] = useState<Gate>(1);
  const [cameraOn, setCameraOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [manualQr, setManualQr] = useState('');
  const [result, setResult] = useState<ScanResponseDto | null>(null);
  const [pending, setPending] = useState<PendingScan | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [custodyActive, setCustodyActive] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cameraRef = useRef<GateCamera | null>(null);

  useEffect(() => {
    let active = true;
    apiFetch<MeDto>('/api/me')
      .then((res) => {
        if (!active) return;
        if (res.data.role !== 'GATE' && res.data.role !== 'ADMIN') {
          setDenied(true);
          return;
        }
        setMe(res.data);
        if (res.data.gate === 1 || res.data.gate === 2) {
          setGate(res.data.gate);
        }
      })
      .catch((e) => {
        if (e instanceof ApiClientError && e.code === 'UNAUTHORIZED') {
          window.location.assign('/login?next=/scan');
          return;
        }
        setErr(e instanceof ApiClientError ? e.message : 'Unable to load gate account.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      cameraRef.current?.stop();
    };
  }, []);

  async function submitScan(qr: string, existingPending?: PendingScan) {
    const trimmed = qr.trim();
    if (!trimmed) return;
    const scanReq: PendingScan = existingPending ?? { eid: crypto.randomUUID(), gate, qr: trimmed };
    setPending(scanReq);
    setBusy(true);
    setErr(null);

    try {
      if (custodyActive) {
        const { redeemOfflineQr } = await import('../client/custody.ts');
        const out = await redeemOfflineQr(trimmed);
        setResult({
          eid: scanReq.eid,
          result: out.result,
          seat: out.seat,
          gate: out.gate,
        });
        setPending(null);
        return;
      }

      const res = await apiFetch<ScanResponseDto>('/api/scans', {
        method: 'POST',
        body: { eid: scanReq.eid, gate: scanReq.gate, qr: scanReq.qr },
      });
      setResult(res.data);
      setPending(null);
      if (navigator.vibrate) {
        navigator.vibrate(res.data.result === 'ADMIT' ? 60 : [80, 40, 80]);
      }
    } catch (e) {
      if (e instanceof ApiClientError && (e.code === 'NETWORK_ERROR' || e.status >= 500)) {
        setResult({
          eid: scanReq.eid,
          result: 'NO_CONNECTION',
          message: 'Reply lost. Confirm whether guest passed, then retry this exact scan.',
        });
      } else {
        setErr(e instanceof ApiClientError ? e.message : 'Scan failed.');
        setPending(null);
      }
    } finally {
      setBusy(false);
    }
  }

  async function onStartCamera() {
    setErr(null);
    if (!videoRef.current) return;
    const cam = new GateCamera();
    cameraRef.current = cam;
    try {
      await cam.start(videoRef.current, (qr) => {
        void submitScan(qr);
      });
      setCameraOn(true);
      setTorchSupported(cam.hasTorch());
    } catch {
      setErr('Camera access denied or unavailable. Use manual QR paste or send guest to desk.');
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
    setResult(null);
    setPending(null);
    setManualQr('');
    setErr(null);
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

  async function onCheckOfflineMode() {
    try {
      const { getActiveLoanMeta } = await import('../client/custody.ts');
      const meta = await getActiveLoanMeta();
      if (meta && !meta.sealed) {
        setCustodyActive(true);
        setGate(meta.gate);
        setErr(`Offline custody active for Gate ${meta.gate}. Scans use local ledger.`);
      } else {
        setErr('No active offline scanner loan enrolled on this device.');
      }
    } catch {
      setErr('Offline custody storage unavailable in this browser.');
    }
  }

  if (loading) return <div class="skeleton" aria-busy="true" style="min-height:280px" />;

  if (denied) {
    return (
      <div class="notice notice-bad">
        Gate volunteer or organizer access is required to scan passes. <a href="/">Home</a>
      </div>
    );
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
        {me?.role === 'ADMIN' && !custodyActive && (
          <select
            class="input"
            aria-label="Active gate"
            style="width:auto;min-height:48px"
            value={String(gate)}
            onChange={(e) => setGate(Number((e.target as HTMLSelectElement).value) as Gate)}
          >
            <option value="1">Gate 1 (A–E)</option>
            <option value="2">Gate 2 (F–J)</option>
          </select>
        )}
      </div>

      {err && (
        <div class="notice notice-warn" role="alert">
          {err}
        </div>
      )}

      <div class="scan-viewport">
        <video ref={videoRef} playsInline muted style={{ display: cameraOn ? 'block' : 'none' }} />
        {!cameraOn && (
          <button
            type="button"
            class="btn btn-primary btn-gate"
            onClick={() => void onStartCamera()}
          >
            Start rear camera
          </button>
        )}
      </div>

      <section
        class="scan-result-panel"
        data-result={result?.result ?? 'IDLE'}
        role="status"
        aria-live="assertive"
      >
        {result && meta ? (
          <>
            <div class="scan-verdict">
              <span aria-hidden="true">{meta.icon}</span>{' '}
              {result.replay ? `${meta.title} (REPLAY)` : meta.title}
            </div>
            {(result.seat || result.gate) && (
              <div class="scan-detail">
                {result.seat ?? ''} {result.gate ? `· Gate ${result.gate}` : ''}
              </div>
            )}
            <p class="scan-sub">
              {result.message ?? meta.fallback}
              {result.result === 'ALREADY' && result.firstMs
                ? ` First admitted: ${formatIstDateTime(result.firstMs)}.`
                : ''}
            </p>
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
            Ready for next pass at Gate {gate}. Hold QR steady inside the square.
          </p>
        )}
      </section>

      <div class="scan-controls">
        <button
          type="button"
          class="btn btn-primary btn-gate"
          disabled={busy}
          onClick={onNextGuest}
        >
          Next guest
        </button>
        {cameraOn ? (
          <button type="button" class="btn btn-secondary btn-gate" onClick={onStopCamera}>
            Stop camera
          </button>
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
          placeholder="VV1.1...."
          autoComplete="off"
          onInput={(e) => setManualQr((e.target as HTMLInputElement).value)}
        />
        <button
          type="submit"
          class="btn btn-secondary btn-gate"
          disabled={busy || !manualQr.trim()}
        >
          Verify code
        </button>
      </form>

      {me?.role === 'ADMIN' && (
        <div class="row-wrap" style="border-top:1px solid var(--rule-dark);padding-top:12px">
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            onClick={() => void onCheckOfflineMode()}
          >
            Check offline loan custody
          </button>
          <a class="btn btn-secondary btn-sm" href="/ops">
            Exit to ops
          </a>
        </div>
      )}
    </div>
  );
}
