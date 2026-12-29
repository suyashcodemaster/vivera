import canonicalize from 'canonicalize';
import { HttpError } from './headers.ts';

export const MAX_JSON_BODY = 8 * 1024;
export const MAX_SYNC_BODY = 64 * 1024;
export const MAX_WEBHOOK_BODY = 128 * 1024;

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export async function enforceRateLimit(
  limiter: RateLimitBinding | undefined,
  key: string,
  retryAfterMs = 15_000,
): Promise<void> {
  if (!limiter) return;
  const result = await limiter.limit({ key });
  if (!result.success) {
    const jitter = Math.floor(Math.random() * 2000);
    throw new HttpError(
      'RATE_LIMITED',
      'Too many requests. Please pause briefly and try again.',
      429,
      { retryAfterMs: retryAfterMs + jitter },
    );
  }
}

export function assertExactOrigin(request: Request, expectedOrigin: string): void {
  const origin = request.headers.get('Origin');
  if (!origin || origin !== expectedOrigin) {
    throw new HttpError('FORBIDDEN', 'Origin mismatch.', 403);
  }
}

export function assertViveraHeader(request: Request): void {
  if (request.headers.get('X-Vivera') !== '1') {
    throw new HttpError('FORBIDDEN', 'Missing required request header.', 403);
  }
}

export async function readBytesBounded(request: Request, maxBytes: number): Promise<Uint8Array> {
  const cl = request.headers.get('Content-Length');
  if (cl !== null) {
    const parsed = Number(cl);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > maxBytes) {
      throw new HttpError('TOO_LARGE', 'Request body exceeds allowed size.', 413);
    }
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HttpError('TOO_LARGE', 'Request body exceeds allowed size.', 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readJsonBounded(
  request: Request,
  maxBytes = MAX_JSON_BODY,
): Promise<unknown> {
  const ct = request.headers.get('Content-Type') ?? '';
  if (!ct.toLowerCase().includes('application/json')) {
    throw new HttpError('UNSUPPORTED_MEDIA', 'Expected application/json body.', 415);
  }
  const bytes = await readBytesBounded(request, maxBytes);
  if (bytes.byteLength === 0) {
    throw new HttpError('BAD_REQUEST', 'Request body is required.', 400);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return JSON.parse(text);
  } catch {
    throw new HttpError('BAD_REQUEST', 'Invalid JSON body.', 400);
  }
}

export async function readOptionalEmptyJson(request: Request): Promise<void> {
  const bytes = await readBytesBounded(request, MAX_JSON_BODY);
  if (bytes.byteLength === 0) return;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  if (text === '' || text === '{}') return;
  throw new HttpError('BAD_REQUEST', 'Expected empty body.', 400);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padLen = (4 - (input.length % 4)) % 4;
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

export async function sha256Base64Url(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return bytesToBase64Url(new Uint8Array(digest));
}

export function canonicalJson(value: unknown): string {
  const out = canonicalize(value);
  if (typeof out !== 'string') {
    throw new Error('CANONICALIZE_FAILED');
  }
  return out;
}

export async function commandFingerprint(
  actor: string,
  method: string,
  path: string,
  validatedInput: unknown,
): Promise<string> {
  const payload = canonicalJson({
    actor,
    method: method.toUpperCase(),
    path,
    input: validatedInput,
  });
  return sha256Hex(payload);
}
