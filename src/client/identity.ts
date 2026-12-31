import { bookingPath, reviewing } from './booking-path.ts';
import type { SessionDto } from '../shared/contract.ts';
import { apiFetch, broadcastAuthLogout } from './api.ts';

interface FirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
}

function getFirebaseConfig(): FirebaseConfig | null {
  const apiKey = import.meta.env.PUBLIC_FIREBASE_API_KEY;
  const authDomain = import.meta.env.PUBLIC_FIREBASE_AUTH_DOMAIN;
  const projectId = import.meta.env.PUBLIC_FIREBASE_PROJECT_ID;
  const appId = import.meta.env.PUBLIC_FIREBASE_APP_ID;
  if (!apiKey || !authDomain || !projectId || !appId) return null;
  return { apiKey, authDomain, projectId, appId };
}

export function isLocalFixtureMode(): boolean {
  return (
    import.meta.env.PUBLIC_VIVERA_LOCAL === 'true' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)
  );
}

export function hasFirebaseConfig(): boolean {
  return !isLocalFixtureMode() && getFirebaseConfig() !== null;
}

interface FirebaseAuthContext {
  auth: import('firebase/auth').Auth;
  authMod: typeof import('firebase/auth');
}

let cachedAuth: FirebaseAuthContext | null = null;
let authLoadPromise: Promise<FirebaseAuthContext> | null = null;

async function getFirebaseAuth(): Promise<FirebaseAuthContext> {
  if (cachedAuth) return cachedAuth;
  if (authLoadPromise) return authLoadPromise;
  const cfg = getFirebaseConfig();
  if (!cfg) {
    throw new Error('FIREBASE_NOT_CONFIGURED');
  }
  authLoadPromise = Promise.all([import('firebase/app'), import('firebase/auth')])
    .then(([{ initializeApp, getApps }, authMod]) => {
      const app = reviewing
        ? initializeApp(cfg, 'vivera-review')
        : getApps().length > 0
          ? getApps()[0]
          : initializeApp(cfg);
      const auth = authMod.getAuth(app);
      cachedAuth = { auth, authMod };
      return cachedAuth;
    })
    .catch((err) => {
      authLoadPromise = null;
      throw err;
    });
  return authLoadPromise;
}

export function preloadFirebaseAuth(): void {
  if (!hasFirebaseConfig() || cachedAuth || authLoadPromise) return;
  void getFirebaseAuth().catch(() => {
    // Retry lazily on user action
  });
}

async function exchangeTokenForSession(idToken: string): Promise<SessionDto> {
  const res = await apiFetch<SessionDto>('/api/session', {
    method: 'POST',
    extraHeaders: { Authorization: `Bearer ${idToken}` },
    skipAuthRetry: true,
  });
  return res.data;
}

function startGooglePopup({ auth, authMod }: FirebaseAuthContext): Promise<SessionDto> {
  const provider = new authMod.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const credPromise = authMod.signInWithPopup(auth, provider);
  return credPromise.then(async (cred) => {
    await authMod.reload(cred.user);
    const token = await cred.user.getIdToken(true);
    return exchangeTokenForSession(token);
  });
}

export function signInWithGooglePopup(): Promise<SessionDto> {
  if (cachedAuth) return startGooglePopup(cachedAuth);
  return getFirebaseAuth().then(startGooglePopup);
}

export async function signInWithEmail(
  email: string,
  password: string,
): Promise<{
  verified: boolean;
  session?: SessionDto;
  email: string;
}> {
  const { auth, authMod } = await getFirebaseAuth();
  const cred = await authMod.signInWithEmailAndPassword(auth, email.trim(), password);
  await authMod.reload(cred.user);
  if (!cred.user.emailVerified) {
    return { verified: false, email: cred.user.email ?? email.trim() };
  }
  const token = await cred.user.getIdToken(true);
  const session = await exchangeTokenForSession(token);
  return { verified: true, session, email: cred.user.email ?? email.trim() };
}

export async function createAccountWithEmail(
  email: string,
  password: string,
): Promise<{ email: string }> {
  const { auth, authMod } = await getFirebaseAuth();
  const cred = await authMod.createUserWithEmailAndPassword(auth, email.trim(), password);
  const actionCodeSettings = {
    url: new URL(bookingPath('/login'), window.location.origin).href,
    handleCodeInApp: false,
  };
  await authMod.sendEmailVerification(cred.user, actionCodeSettings);
  return { email: cred.user.email ?? email.trim() };
}

export async function resendVerificationEmail(): Promise<void> {
  const { auth, authMod } = await getFirebaseAuth();
  if (!auth.currentUser) throw new Error('NO_CURRENT_USER');
  await authMod.sendEmailVerification(auth.currentUser, {
    url: new URL(bookingPath('/login'), window.location.origin).href,
    handleCodeInApp: false,
  });
}

export async function checkVerificationAndExchange(): Promise<{
  verified: boolean;
  session?: SessionDto;
}> {
  const { auth, authMod } = await getFirebaseAuth();
  if (!auth.currentUser) return { verified: false };
  await authMod.reload(auth.currentUser);
  if (!auth.currentUser.emailVerified) return { verified: false };
  const token = await auth.currentUser.getIdToken(true);
  const session = await exchangeTokenForSession(token);
  return { verified: true, session };
}

export async function sendResetEmail(email: string): Promise<void> {
  const { auth, authMod } = await getFirebaseAuth();
  await authMod.sendPasswordResetEmail(auth, email.trim(), {
    url: new URL(bookingPath('/login'), window.location.origin).href,
    handleCodeInApp: false,
  });
}

export async function refreshFirebaseSession(): Promise<boolean> {
  if (isLocalFixtureMode()) {
    return false;
  }
  const cfg = getFirebaseConfig();
  if (!cfg) return false;
  const { auth, authMod } = await getFirebaseAuth();
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) return false;
  await authMod.reload(user);
  if (!user.emailVerified) return false;
  const token = await user.getIdToken(true);
  await exchangeTokenForSession(token);
  return true;
}

export async function signOutCompletely(): Promise<void> {
  // Clear persistent Firebase state before removing the server session. Never
  // claim a successful logout if the host-only cookie couldn't be cleared.
  if (hasFirebaseConfig()) {
    const { auth, authMod } = await getFirebaseAuth();
    await authMod.signOut(auth);
  }
  await apiFetch('/api/session', { method: 'DELETE', skipAuthRetry: true });
  broadcastAuthLogout();
}
