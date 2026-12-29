import type { IdentityAdapter, VerifiedIdentity } from '../../worker/db.ts';
import { HttpError } from '../../worker/headers.ts';

export interface LocalUserSpec {
  uid: string;
  email: string;
  name: string;
  emailVerified?: boolean;
  disabled?: boolean;
  provider?: string;
}

export const DEFAULT_LOCAL_USERS: LocalUserSpec[] = [
  { uid: 'u-admin', email: 'admin@vivera.test', name: 'Organizer Admin', emailVerified: true },
  { uid: 'u-gate1', email: 'gate1@vivera.test', name: 'Gate 1 Volunteer', emailVerified: true },
  { uid: 'u-gate2', email: 'gate2@vivera.test', name: 'Gate 2 Volunteer', emailVerified: true },
  { uid: 'u-student-1', email: 'a@vitstudent.ac.in', name: 'Aarav Rao', emailVerified: true },
  { uid: 'u-student-2', email: 'b@vitstudent.ac.in', name: 'Diya Nair', emailVerified: true },
  { uid: 'u-guest-1', email: 'guest@example.com', name: 'External Guest', emailVerified: true },
  {
    uid: 'u-unverified',
    email: 'unverified@vitstudent.ac.in',
    name: 'Unverified',
    emailVerified: false,
  },
];

export function makeLocalToken(uid: string): string {
  return `local-tok.${uid}`;
}

export class LocalIdentityAdapter implements IdentityAdapter {
  private users = new Map<string, LocalUserSpec>();

  constructor(initial: LocalUserSpec[] = DEFAULT_LOCAL_USERS) {
    for (const u of initial) this.users.set(u.uid, { ...u });
  }

  register(spec: LocalUserSpec): void {
    this.users.set(spec.uid, { ...spec });
  }

  setDisabled(uid: string, disabled: boolean): void {
    const u = this.users.get(uid);
    if (u) u.disabled = disabled;
  }

  setEmail(uid: string, email: string): void {
    const u = this.users.get(uid);
    if (u) u.email = email;
  }

  private resolve(token: string): LocalUserSpec | null {
    if (!token.startsWith('local-tok.')) return null;
    const uid = token.slice('local-tok.'.length);
    const known = this.users.get(uid);
    if (known) return known;
    // Allow deterministic synthetic load-test identities (`load-1`..`load-1000`)
    if (/^load-\d+$/.test(uid)) {
      return {
        uid,
        email: `${uid}@vitstudent.ac.in`,
        name: `Load User ${uid}`,
        emailVerified: true,
      };
    }
    return null;
  }

  async verifyToken(token: string, nowMs: number): Promise<VerifiedIdentity> {
    const u = this.resolve(token);
    if (!u) {
      throw new HttpError('UNAUTHORIZED', 'Unknown local test token.', 401);
    }
    if (u.disabled) {
      throw new HttpError('UNAUTHORIZED', 'Account disabled.', 401);
    }
    if (u.emailVerified === false) {
      throw new HttpError('EMAIL_UNVERIFIED', 'Verify your email address before continuing.', 403);
    }
    return {
      uid: u.uid,
      email: u.email.toLowerCase(),
      name: u.name,
      emailVerified: true,
      provider: u.provider ?? 'google.com',
      expiresMs: nowMs + 55 * 60_000,
    };
  }

  async lookupAccount(uid: string, token: string, nowMs: number): Promise<VerifiedIdentity | null> {
    const u = this.resolve(token);
    if (!u || u.uid !== uid || u.disabled || u.emailVerified === false) return null;
    return {
      uid: u.uid,
      email: u.email.toLowerCase(),
      name: u.name,
      emailVerified: true,
      provider: u.provider ?? 'google.com',
      expiresMs: nowMs + 55 * 60_000,
      disabled: false,
    };
  }
}
