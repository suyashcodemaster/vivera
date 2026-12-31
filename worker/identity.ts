import { decodeProtectedHeader, importX509, jwtVerify } from 'jose';
import { normalizeEmail } from '../src/shared/validation.ts';
import type { IdentityAdapter, VerifiedIdentity } from './db.ts';
import { HttpError } from './headers.ts';

export const SESSION_COOKIE_NAME = '__Host-vivera';
const SESSION_MAX_AGE_SEC = 55 * 60;
const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const CERT_UNKNOWN_KID_COOLDOWN_MS = 10_000;
const SUPPORTED_PROVIDERS = new Set(['google.com', 'password']);

interface CertCache {
  certs: Record<string, string>;
  expiresMs: number;
  lastFetchMs: number;
}

let certCache: CertCache | null = null;
let inflightCertFetch: Promise<Record<string, string>> | null = null;

function parseMaxAgeMs(header: string | null): number {
  if (!header) return 300_000;
  const m = /max-age=(\d+)/i.exec(header);
  if (!m) return 300_000;
  const secs = Number(m[1]);
  if (!Number.isFinite(secs) || secs <= 0) return 60_000;
  return Math.min(secs * 1000, 3_600_000);
}

async function fetchFirebaseCerts(
  nowMs: number,
  forceRefresh: boolean,
): Promise<Record<string, string>> {
  if (certCache && !forceRefresh && nowMs < certCache.expiresMs) {
    return certCache.certs;
  }
  if (forceRefresh && certCache && nowMs - certCache.lastFetchMs < CERT_UNKNOWN_KID_COOLDOWN_MS) {
    return certCache.certs;
  }
  if (inflightCertFetch) {
    return inflightCertFetch;
  }
  inflightCertFetch = (async () => {
    const res = await fetch(FIREBASE_CERTS_URL, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new HttpError('SERVICE_UNAVAILABLE', 'Unable to fetch identity certificates.', 503);
    }
    const certs = (await res.json()) as Record<string, string>;
    const maxAgeMs = parseMaxAgeMs(res.headers.get('Cache-Control'));
    certCache = {
      certs,
      expiresMs: nowMs + maxAgeMs,
      lastFetchMs: nowMs,
    };
    return certs;
  })().finally(() => {
    inflightCertFetch = null;
  });
  return inflightCertFetch;
}

export class FirebaseIdentityAdapter implements IdentityAdapter {
  private readonly projectId: string;
  private readonly apiKey: string;

  constructor(projectId: string, apiKey: string) {
    this.projectId = projectId;
    this.apiKey = apiKey;
  }

  async verifyToken(token: string, nowMs: number): Promise<VerifiedIdentity> {
    if (!token || token.length > 4096) {
      throw new HttpError('UNAUTHORIZED', 'Invalid session token.', 401);
    }
    let header: { alg?: string; kid?: string };
    try {
      header = decodeProtectedHeader(token);
    } catch {
      throw new HttpError('UNAUTHORIZED', 'Malformed session token.', 401);
    }
    // Reject unsigned/emulator tokens and non-RS256 algorithms
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length === 0) {
      throw new HttpError('UNAUTHORIZED', 'Unsupported session token.', 401);
    }

    let certs = await fetchFirebaseCerts(nowMs, false);
    let pem = certs[header.kid];
    if (!pem) {
      certs = await fetchFirebaseCerts(nowMs, true);
      pem = certs[header.kid];
    }
    if (!pem) {
      throw new HttpError('UNAUTHORIZED', 'Unknown token signing key.', 401);
    }

    let payload: Record<string, unknown>;
    try {
      const key = await importX509(pem, 'RS256');
      const verified = await jwtVerify(token, key, {
        algorithms: ['RS256'],
        audience: this.projectId,
        issuer: `https://securetoken.google.com/${this.projectId}`,
        currentDate: new Date(nowMs),
      });
      payload = verified.payload as Record<string, unknown>;
    } catch {
      throw new HttpError('UNAUTHORIZED', 'Session token expired or invalid.', 401);
    }

    const sub = payload.sub;
    const exp = payload.exp;
    const iat = payload.iat;
    const authTime = payload.auth_time;
    const nowSec = Math.floor(nowMs / 1000);
    if (
      typeof sub !== 'string' ||
      sub.trim().length === 0 ||
      sub.length > 128 ||
      typeof exp !== 'number' ||
      exp <= nowSec ||
      typeof iat !== 'number' ||
      iat > nowSec + 30 ||
      typeof authTime !== 'number' ||
      authTime > nowSec + 30
    ) {
      throw new HttpError('UNAUTHORIZED', 'Invalid token claims.', 401);
    }

    const fb = payload.firebase as { sign_in_provider?: string } | undefined;
    const provider = fb?.sign_in_provider ?? '';
    if (!SUPPORTED_PROVIDERS.has(provider)) {
      throw new HttpError('FORBIDDEN', 'Unsupported sign-in provider.', 403);
    }

    if (payload.email_verified !== true) {
      throw new HttpError('EMAIL_UNVERIFIED', 'Verify your email address before continuing.', 403);
    }

    const rawEmail = typeof payload.email === 'string' ? payload.email : '';
    const email = normalizeEmail(rawEmail);
    if (!email) {
      throw new HttpError('UNAUTHORIZED', 'Account is missing a valid email address.', 401);
    }

    const rawName = typeof payload.name === 'string' ? payload.name.trim() : '';
    const name = rawName.slice(0, 60) || email.split('@')[0].slice(0, 60);

    return {
      uid: sub,
      email,
      name,
      emailVerified: true,
      provider,
      expiresMs: Math.min(exp * 1000, nowMs + SESSION_MAX_AGE_SEC * 1000),
    };
  }

  async lookupAccount(uid: string, token: string, nowMs: number): Promise<VerifiedIdentity | null> {
    if (!this.apiKey) {
      throw new HttpError('SERVICE_UNAVAILABLE', 'Identity lookup is not configured.', 503);
    }
    const url = `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(this.apiKey)}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token }),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new HttpError('SERVICE_UNAVAILABLE', 'Unable to verify account status right now.', 503);
    }
    if (!res.ok) {
      if (res.status === 400 || res.status === 401) {
        return null;
      }
      throw new HttpError('SERVICE_UNAVAILABLE', 'Identity service temporarily unavailable.', 503);
    }
    const json = (await res.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        displayName?: string;
        emailVerified?: boolean;
        disabled?: boolean;
      }>;
    };
    const u = json.users?.[0];
    if (!u || u.localId !== uid || u.disabled === true || u.emailVerified !== true || !u.email) {
      return null;
    }
    const email = normalizeEmail(u.email);
    if (!email) return null;
    return {
      uid: u.localId,
      email,
      name: (u.displayName ?? email.split('@')[0]).trim().slice(0, 60),
      emailVerified: true,
      provider: 'google.com',
      expiresMs: nowMs + SESSION_MAX_AGE_SEC * 1000,
      disabled: false,
    };
  }
}

const REVIEW_COOKIE_NAME = '__Secure-vivera-review-auth';

export function extractSessionCookie(request: Request, review = false): string | null {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key === (review ? REVIEW_COOKIE_NAME : SESSION_COOKIE_NAME)) {
      const value = part.slice(eq + 1).trim();
      try {
        return value.length > 0 ? decodeURIComponent(value) : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function buildSessionCookie(
  token: string,
  expiresMs: number,
  nowMs: number,
  review = false,
): string {
  const maxAge = Math.max(0, Math.min(SESSION_MAX_AGE_SEC, Math.floor((expiresMs - nowMs) / 1000)));
  return `${review ? REVIEW_COOKIE_NAME : SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Secure; HttpOnly; SameSite=Lax; Path=${review ? '/api/review' : '/'}; Max-Age=${maxAge}`;
}

export function clearSessionCookie(review = false): string {
  return `${review ? REVIEW_COOKIE_NAME : SESSION_COOKIE_NAME}=; Secure; HttpOnly; SameSite=Lax; Path=${review ? '/api/review' : '/'}; Max-Age=0`;
}

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (!auth) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return m ? m[1] : null;
}
