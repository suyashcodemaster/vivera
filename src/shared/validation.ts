import type { Gate } from './contract.ts';

export const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const HEX_64_RE = /^[0-9a-f]{64}$/i;
export const BASE32_CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const REF_RE = /^[0-9A-HJKMNP-TV-Z]{10}$/;
export const QR_MAX_LEN = 160;
export const QR_RE =
  /^VV1\.(1|2)\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
export const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
export const PROVIDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const ALLOWED_NEXT_PATHS = [
  '/',
  '/night',
  '/entry',
  '/help',
  '/seats',
  '/checkout',
  '/ticket',
  '/ops',
  '/scan',
] as const;

export type AllowedNextPath = (typeof ALLOWED_NEXT_PATHS)[number];

export function sanitizeNextPath(
  raw: string | null | undefined,
  fallback: AllowedNextPath = '/seats',
): AllowedNextPath {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if ((ALLOWED_NEXT_PATHS as readonly string[]).includes(trimmed)) {
    return trimmed as AllowedNextPath;
  }
  return fallback;
}

/**
 * Normalize an admin-configured email domain:
 * trim, strip one optional leading @, lowercase, validate DNS labels.
 * Reject wildcards, URLs, whitespace, trailing dots.
 */
export function normalizeDomain(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const stripped = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  const lower = stripped.toLowerCase();
  if (
    lower.length === 0 ||
    lower.length > 253 ||
    lower.endsWith('.') ||
    lower.startsWith('.') ||
    lower.includes('..') ||
    lower.includes('*') ||
    lower.includes('/') ||
    lower.includes(':') ||
    /\s/.test(lower)
  ) {
    throw new Error('INVALID_DOMAIN');
  }
  const labels = lower.split('.');
  if (labels.length < 2) {
    throw new Error('INVALID_DOMAIN');
  }
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) {
      throw new Error('INVALID_DOMAIN');
    }
  }
  return lower;
}

export function normalizeEmail(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 254 || /\s/.test(trimmed)) return null;
  const firstAt = trimmed.indexOf('@');
  const lastAt = trimmed.lastIndexOf('@');
  if (firstAt <= 0 || firstAt !== lastAt || lastAt === trimmed.length - 1) return null;
  const domain = trimmed.slice(lastAt + 1);
  if (!domain.includes('.') || domain.endsWith('.')) return null;
  return trimmed;
}

/** Exact equality after the last `@`. Rejects subdomains and lookalikes. */
export function isEmailEligible(email: string, requiredDomain: string | null): boolean {
  const norm = normalizeEmail(email);
  if (!norm) return false;
  if (requiredDomain === null) return true;
  const actualDomain = norm.slice(norm.lastIndexOf('@') + 1);
  return actualDomain === requiredDomain;
}

export function maskEmail(email: string): string {
  const norm = normalizeEmail(email);
  if (!norm) return '***';
  const at = norm.indexOf('@');
  const local = norm.slice(0, at);
  const domain = norm.slice(at + 1);
  if (local.length <= 2) {
    return `${local[0] ?? '*'}***@${domain}`;
  }
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

export function sanitizeDisplayName(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 60) return null;
  // Reject ASCII control characters and DEL
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

export function parseCanonicalQr(qr: string): { gate: Gate; ticketId: string; tag: string } | null {
  if (typeof qr !== 'string' || qr.length === 0 || qr.length > QR_MAX_LEN) return null;
  const m = QR_RE.exec(qr);
  if (!m) return null;
  return {
    gate: m[1] === '1' ? 1 : 2,
    ticketId: m[2].toLowerCase(),
    tag: m[3],
  };
}

export function isUuidV4(value: string): boolean {
  return UUID_V4_RE.test(value);
}

/** Neutralize spreadsheet formula prefixes (including leading control chars) and escape CSV cell. */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Strip CR/LF from formula prefix check but preserve content safely inside quotes
  const trimmedLeft = str.replace(/^[\x00-\x20]+/, '');
  const firstRaw = str.charCodeAt(0);
  const dangerousStart =
    firstRaw <= 0x1f ||
    str.startsWith('=') ||
    str.startsWith('+') ||
    str.startsWith('-') ||
    str.startsWith('@') ||
    trimmedLeft.startsWith('=') ||
    trimmedLeft.startsWith('+') ||
    trimmedLeft.startsWith('-') ||
    trimmedLeft.startsWith('@');
  if (dangerousStart && str.length > 0) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function idSuffix(id: string | null | undefined, length = 6): string | null {
  if (!id) return null;
  if (id.length <= length) return id;
  return id.slice(-length);
}
