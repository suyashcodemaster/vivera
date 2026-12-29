import { useEffect, useState } from 'preact/hooks';
import { ApiClientError, apiFetch } from '../client/api.ts';
import {
  checkVerificationAndExchange,
  createAccountWithEmail,
  hasFirebaseConfig,
  isLocalFixtureMode,
  resendVerificationEmail,
  sendResetEmail,
  signInWithEmail,
  signInWithGooglePopup,
  signOutCompletely,
} from '../client/identity.ts';
import { readSelectedSeat } from '../client/selection.ts';
import type { MeDto, SessionDto } from '../shared/contract.ts';
import { sanitizeNextPath } from '../shared/validation.ts';

type Mode = 'signin' | 'create' | 'reset';

const LOCAL_ACCOUNTS = [
  { uid: 'u-admin', label: 'Organizer Admin (admin@vivera.test)' },
  { uid: 'u-gate1', label: 'Gate 1 Volunteer (gate1@vivera.test)' },
  { uid: 'u-gate2', label: 'Gate 2 Volunteer (gate2@vivera.test)' },
  { uid: 'u-student-1', label: 'VIT Student A (a@vitstudent.ac.in)' },
  { uid: 'u-student-2', label: 'VIT Student B (b@vitstudent.ac.in)' },
  { uid: 'u-guest-1', label: 'External Email (guest@example.com)' },
] as const;

export function Login() {
  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [needsVerify, setNeedsVerify] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [current, setCurrent] = useState<MeDto | null>(null);
  const [checkingMe, setCheckingMe] = useState(true);

  const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const nextPath = sanitizeNextPath(params?.get('next'), '/seats');
  const savedSeat = typeof window !== 'undefined' ? readSelectedSeat() : null;
  const localMode = isLocalFixtureMode();
  const configured = hasFirebaseConfig();

  useEffect(() => {
    let active = true;
    apiFetch<MeDto>('/api/me', { skipAuthRetry: true })
      .then((r) => {
        if (active) setCurrent(r.data);
      })
      .catch(() => {
        if (active) setCurrent(null);
      })
      .finally(() => {
        if (active) setCheckingMe(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = window.setTimeout(() => setResendCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [resendCooldown]);

  function finishSignIn(session: SessionDto) {
    if (
      !session.eligible &&
      nextPath !== '/ops' &&
      nextPath !== '/scan' &&
      nextPath !== '/ticket'
    ) {
      setNotice(
        'Signed in. Note: this account is currently outside the required student email domain for booking.',
      );
      window.location.assign('/seats');
      return;
    }
    window.location.assign(nextPath);
  }

  async function onGoogle() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const session = await signInWithGooglePopup();
      finishSignIn(session);
    } catch (err) {
      setError(mapAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(ev: Event) {
    ev.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      if (mode === 'reset') {
        await sendResetEmail(email);
        setNotice('Password reset link sent if an account exists for that email.');
        return;
      }
      if (mode === 'create') {
        const res = await createAccountWithEmail(email, password);
        setNeedsVerify(true);
        setResendCooldown(60);
        setNotice(
          `Verification link sent to ${res.email}. Open it, then press “I verified my email”.`,
        );
        return;
      }
      const res = await signInWithEmail(email, password);
      if (!res.verified || !res.session) {
        setNeedsVerify(true);
        setNotice(`Verify ${res.email} before booking. Check your inbox or resend below.`);
        return;
      }
      finishSignIn(res.session);
    } catch (err) {
      setError(mapAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  async function onResend() {
    if (resendCooldown > 0) return;
    setError(null);
    setBusy(true);
    try {
      await resendVerificationEmail();
      setResendCooldown(60);
      setNotice('Verification email sent again. Allow a minute for delivery.');
    } catch (err) {
      setError(mapAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  async function onCheckVerified() {
    setError(null);
    setBusy(true);
    try {
      const res = await checkVerificationAndExchange();
      if (!res.verified || !res.session) {
        setNotice('Email is not marked verified yet. Open the link in your inbox, then retry.');
        return;
      }
      finishSignIn(res.session);
    } catch (err) {
      setError(mapAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSwitchAccount() {
    setBusy(true);
    await signOutCompletely();
    setCurrent(null);
    setNeedsVerify(false);
    setNotice('Signed out. Choose another account.');
    setBusy(false);
  }

  async function onLocalSignIn(uid: string) {
    if (!localMode) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`/__local/login?uid=${encodeURIComponent(uid)}`, {
        method: 'POST',
        headers: { 'X-Vivera': '1' },
      });
      if (!res.ok) throw new Error('LOCAL_LOGIN_FAILED');
      const body = (await res.json()) as { data: SessionDto };
      finishSignIn(body.data);
    } catch (err) {
      setError(mapAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  if (checkingMe) {
    return <div class="skeleton" aria-busy="true" />;
  }

  if (current) {
    return (
      <div class="card card-strong stack-4">
        <span class="meta-label">Signed in</span>
        <div class="stack-2">
          <h2 style="margin:0;font-size:1.375rem">{current.name}</h2>
          <p class="muted" style="margin:0">
            {current.email}
          </p>
          <p style="margin:0;font-size:0.875rem">
            Role: <strong>{current.role}</strong>
            {current.gate ? ` · Gate ${current.gate}` : ''}
          </p>
        </div>
        {!current.eligible && current.domain && (
          <div class="notice notice-warn">
            Booking currently requires a verified <strong>@{current.domain}</strong> address. Switch
            accounts to reserve a seat.
          </div>
        )}
        <div class="row-wrap">
          <a class="btn btn-primary" href={nextPath}>
            Continue
          </a>
          <button type="button" class="btn btn-secondary" disabled={busy} onClick={onSwitchAccount}>
            Switch account
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="card card-strong stack-5">
      {savedSeat && (
        <div class="notice">
          Seat <strong>{savedSeat}</strong> is saved as your preference. Signing in does not hold it
          automatically.
        </div>
      )}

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

      {needsVerify ? (
        <div class="stack-4">
          <h2 style="margin:0">Verify your email</h2>
          <p class="muted" style="margin:0">
            Open the verification link from Firebase in your inbox, then confirm below.
          </p>
          <button type="button" class="btn btn-primary" disabled={busy} onClick={onCheckVerified}>
            I verified my email
          </button>
          <div class="row-wrap">
            <button
              type="button"
              class="btn btn-secondary"
              disabled={busy || resendCooldown > 0}
              onClick={onResend}
            >
              {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Resend verification email'}
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              disabled={busy}
              onClick={onSwitchAccount}
            >
              Switch account
            </button>
          </div>
        </div>
      ) : (
        <>
          {configured && (
            <button type="button" class="btn btn-primary" disabled={busy} onClick={onGoogle}>
              Continue with Google
            </button>
          )}

          {!configured && !localMode && (
            <div class="notice notice-warn">
              Sign-in preview mode: Firebase web configuration is not attached to this build yet.
            </div>
          )}

          {configured && (
            <div class="stack-4">
              <div class="mode-tabs" role="tablist" aria-label="Email sign-in options">
                <button
                  type="button"
                  role="tab"
                  class="mode-tab"
                  aria-selected={mode === 'signin'}
                  onClick={() => setMode('signin')}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  role="tab"
                  class="mode-tab"
                  aria-selected={mode === 'create'}
                  onClick={() => setMode('create')}
                >
                  Create account
                </button>
              </div>

              <form class="stack-4" onSubmit={onSubmit}>
                <div class="field">
                  <label for="login-email">Email address</label>
                  <input
                    id="login-email"
                    class="input"
                    type="email"
                    required
                    autocomplete="email"
                    value={email}
                    onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
                  />
                </div>
                {mode !== 'reset' && (
                  <div class="field">
                    <label for="login-password">Password</label>
                    <input
                      id="login-password"
                      class="input"
                      type="password"
                      required
                      minLength={6}
                      autocomplete={mode === 'create' ? 'new-password' : 'current-password'}
                      value={password}
                      onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
                    />
                  </div>
                )}
                <button type="submit" class="btn btn-ink" disabled={busy}>
                  {mode === 'signin'
                    ? 'Sign in with email'
                    : mode === 'create'
                      ? 'Create account & send verification'
                      : 'Send password reset email'}
                </button>
                <div class="row-wrap">
                  {mode !== 'reset' ? (
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      onClick={() => setMode('reset')}
                    >
                      Forgot password?
                    </button>
                  ) : (
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      onClick={() => setMode('signin')}
                    >
                      Back to sign in
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}

          {localMode && (
            <div class="stack-3" style="border-top:1px solid var(--rule-light);padding-top:16px">
              <span class="meta-label">Local test harness sign-in (loopback only)</span>
              {LOCAL_ACCOUNTS.map((acct) => (
                <button
                  key={acct.uid}
                  type="button"
                  class="btn btn-secondary"
                  disabled={busy}
                  onClick={() => onLocalSignIn(acct.uid)}
                >
                  {acct.label}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function mapAuthError(err: unknown): string {
  if (err instanceof ApiClientError) {
    return err.message;
  }
  const code = (err as { code?: string })?.code ?? '';
  if (code === 'auth/popup-blocked') {
    return 'Browser blocked the Google popup. Allow popups for this site or use email sign-in.';
  }
  if (code === 'auth/popup-closed-by-user') {
    return 'Sign-in popup was closed before completing.';
  }
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password') {
    return 'Incorrect email or password.';
  }
  if (code === 'auth/email-already-in-use') {
    return 'That email already has an account. Switch to Sign in.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Too many sign-in attempts right now. Please wait a minute and retry.';
  }
  return 'Sign-in could not be completed. Please try again.';
}
