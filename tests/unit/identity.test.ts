/// <reference types="astro/client" />
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { apiFetch } from '../../src/client/api.ts';
import {
  checkVerificationAndExchange,
  createAccountWithEmail,
  resendVerificationEmail,
  sendResetEmail,
  signInWithEmail,
  signInWithGooglePopup,
  signOutCompletely,
} from '../../src/client/identity.ts';
import { buildSessionCookie } from '../../worker/identity.ts';

const fixture = vi.hoisted(() => {
  const user = {
    email: 'guest@example.org',
    emailVerified: false,
    getIdToken: vi.fn(async () => 'fixture-token'),
  };
  const auth = { currentUser: user, authStateReady: vi.fn(async () => {}) };
  return {
    user,
    auth,
    verification: vi.fn(),
    reset: vi.fn(),
    logout: vi.fn(),
    popup: vi.fn(async () => ({ user })),
    request: vi.fn(),
  };
});
vi.mock('firebase/app', () => ({ getApps: () => [{}], initializeApp: vi.fn() }));
vi.mock('firebase/auth', () => ({
  getAuth: () => fixture.auth,
  reload: vi.fn(),
  signOut: fixture.logout,
  signInWithEmailAndPassword: async () => ({ user: fixture.user }),
  createUserWithEmailAndPassword: async () => ({ user: fixture.user }),
  sendEmailVerification: fixture.verification,
  sendPasswordResetEmail: fixture.reset,
  GoogleAuthProvider: class {
    setCustomParameters() {}
  },
  signInWithPopup: fixture.popup,
}));
const reply = () => Response.json({ data: { uid: 'local-guest' }, rev: 1, nowMs: 1 });
beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ['API_KEY', 'AUTH_DOMAIN', 'PROJECT_ID', 'APP_ID'])
    vi.stubEnv('PUBLIC_FIREBASE_' + key, 'local-fixture');
  vi.stubEnv('PUBLIC_VIVERA_LOCAL', 'false');
  vi.stubGlobal('window', { location: { origin: 'https://test.invalid' } });
  fixture.user.emailVerified = false;
  fixture.request.mockImplementation(reply);
  vi.stubGlobal('fetch', fixture.request);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('does not exchange unverified email and uses the same host for verification, resend and reset', async () => {
  const email = fixture.user.email;
  await createAccountWithEmail(email, 'fixture');
  expect(await signInWithEmail(email, 'fixture')).toEqual({ verified: false, email });
  await resendVerificationEmail();
  const settings = { url: 'https://test.invalid/login', handleCodeInApp: false };
  expect(fixture.verification).toHaveBeenCalledTimes(2);
  expect(fixture.verification).toHaveBeenCalledWith(fixture.user, settings);
  await sendResetEmail(' ' + email + ' ');
  expect(fixture.reset).toHaveBeenCalledWith(fixture.auth, email, settings);
  expect(fixture.request).not.toHaveBeenCalled();
  fixture.user.emailVerified = true;
  expect(await checkVerificationAndExchange()).toMatchObject({
    verified: true,
    session: { uid: 'local-guest' },
  });
  expect(fixture.user.getIdToken).toHaveBeenCalledWith(true);
  expect(fixture.request).toHaveBeenCalledWith(
    '/api/session',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer fixture-token' }),
    }),
  );
});
it('exchanges a completed Google sign-in and refuses to report logout after a failed server response', async () => {
  fixture.user.emailVerified = true;
  expect(await signInWithGooglePopup()).toMatchObject({ uid: 'local-guest' });
  fixture.request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(signOutCompletely()).rejects.toMatchObject({ status: 503 });
  expect(fixture.logout).toHaveBeenCalledOnce();
});
it('coalesces simultaneous expired sessions and reuses the exact mutation keys', async () => {
  fixture.user.emailVerified = true;
  const ids: string[] = [];
  let refreshed = false;
  fixture.request.mockImplementation((path: string, options: RequestInit) => {
    if (path === '/api/session') {
      refreshed = true;
      return reply();
    }
    ids.push(new Headers(options.headers).get('Idempotency-Key')!);
    return refreshed
      ? reply()
      : Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 });
  });
  await Promise.all(
    ['key-a', 'key-b'].map((idempotencyKey) =>
      apiFetch('/api/orders', { method: 'POST', idempotencyKey }),
    ),
  );
  expect(ids.sort()).toEqual(['key-a', 'key-a', 'key-b', 'key-b']);
  expect(fixture.user.getIdToken).toHaveBeenCalledOnce();
  expect(fixture.auth.authStateReady).toHaveBeenCalledOnce();
});
it('limits the secure host-only cookie to the shorter of token expiry and 55 minutes', () => {
  expect(buildSessionCookie('local', 3600000, 0)).toBe(
    '__Host-vivera=local; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=3300',
  );
  expect(buildSessionCookie('local', 15000, 1000)).toContain('Max-Age=14');
  expect(buildSessionCookie('local', 1000, 15000)).toContain('Max-Age=0');
});
