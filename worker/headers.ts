import type { ApiErr, ApiOk, ErrorCode } from '../src/shared/contract.ts';

export class HttpError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryAfterMs?: number;
  readonly fields?: Record<string, string>;

  constructor(
    code: ErrorCode,
    message: string,
    status: number,
    options?: { retryAfterMs?: number; fields?: Record<string, string> },
  ) {
    super(message);
    this.name = 'HttpError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = options?.retryAfterMs;
    this.fields = options?.fields;
  }
}

export function baseSecurityHeaders(options?: { camera?: boolean }): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': options?.camera
      ? 'camera=(self), microphone=(), geolocation=()'
      : 'camera=(), microphone=(), geolocation=()',
  };
}

export function apiSecurityHeaders(): Record<string, string> {
  return {
    ...baseSecurityHeaders(),
    'Content-Security-Policy':
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
}

export function jsonOk<T>(
  data: T,
  nowMs: number,
  rev: number,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const body: ApiOk<T> = { data, nowMs, rev };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      ...apiSecurityHeaders(),
      ...extraHeaders,
    },
  });
}

export function jsonErr(
  code: ErrorCode,
  message: string,
  nowMs: number,
  requestId: string,
  status: number,
  options?: {
    rev?: number;
    retryAfterMs?: number;
    fields?: Record<string, string>;
    extraHeaders?: Record<string, string>;
  },
): Response {
  const body: ApiErr = {
    error: {
      code,
      message,
      ...(options?.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
      ...(options?.fields ? { fields: options.fields } : {}),
    },
    nowMs,
    requestId,
    ...(options?.rev !== undefined ? { rev: options.rev } : {}),
  };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    ...apiSecurityHeaders(),
    ...options?.extraHeaders,
  };
  if (options?.retryAfterMs !== undefined) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil(options.retryAfterMs / 1000)));
  }
  return new Response(JSON.stringify(body), { status, headers });
}

const RPC_ERR_PREFIX = 'VIVERA_RPC_ERR:';

export function encodeRpcError(err: unknown): never {
  if (err instanceof HttpError) {
    const payload = JSON.stringify({
      code: err.code,
      message: err.message,
      status: err.status,
      ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
      ...(err.fields ? { fields: err.fields } : {}),
    });
    throw new Error(`${RPC_ERR_PREFIX}${payload}`);
  }
  throw err;
}

export function decodeRpcError(err: unknown): HttpError | null {
  if (err instanceof HttpError) return err;
  if (err instanceof Error && typeof err.message === 'string') {
    const idx = err.message.indexOf(RPC_ERR_PREFIX);
    if (idx !== -1) {
      try {
        const parsed = JSON.parse(err.message.slice(idx + RPC_ERR_PREFIX.length)) as {
          code: ErrorCode;
          message: string;
          status: number;
          retryAfterMs?: number;
          fields?: Record<string, string>;
        };
        return new HttpError(parsed.code, parsed.message, parsed.status, {
          retryAfterMs: parsed.retryAfterMs,
          fields: parsed.fields,
        });
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function mapHttpError(err: unknown, nowMs: number, requestId: string): Response {
  const httpErr = decodeRpcError(err);
  if (httpErr) {
    return jsonErr(httpErr.code, httpErr.message, nowMs, requestId, httpErr.status, {
      retryAfterMs: httpErr.retryAfterMs,
      fields: httpErr.fields,
    });
  }
  const msg = err instanceof Error ? err.message : 'Unexpected server error';
  console.error(
    JSON.stringify({ level: 'error', requestId, code: 'INTERNAL', message: msg.slice(0, 120) }),
  );
  return jsonErr(
    'SERVICE_UNAVAILABLE',
    'Temporary service error. Please retry.',
    nowMs,
    requestId,
    503,
  );
}
