import { bookingPath, bookingApi, reviewing } from './booking-path.ts';
import type { ApiErr, ApiOk, ErrorCode } from '../shared/contract.ts';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: ErrorCode | 'NETWORK_ERROR';
  readonly retryAfterMs?: number;
  readonly fields?: Record<string, string>;
  readonly requestId?: string;

  constructor(
    message: string,
    status: number,
    code: ErrorCode | 'NETWORK_ERROR',
    options?: { retryAfterMs?: number; fields?: Record<string, string>; requestId?: string },
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.retryAfterMs = options?.retryAfterMs;
    this.fields = options?.fields;
    this.requestId = options?.requestId;
  }
}

export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiClientError ? err.message : fallback;
}

export function redirectIfUnauthorized(err: unknown, nextPath: string): boolean {
  if (err instanceof ApiClientError && err.code === 'UNAUTHORIZED') {
    window.location.assign(bookingPath(`/login?next=${encodeURIComponent(nextPath)}`));
    return true;
  }
  return false;
}

interface ApiResult<T> {
  data: T;
  nowMs: number;
  rev: number;
  status: number;
  rttMs: number;
}

let inflightRefresh: Promise<boolean> | null = null;
const pendingKeys = new Map<string, string>();

export function getStableKey(actionId: string): string {
  let k = pendingKeys.get(actionId);
  if (!k) {
    k = crypto.randomUUID();
    pendingKeys.set(actionId, k);
  }
  return k;
}

export function clearStableKey(actionId: string): void {
  pendingKeys.delete(actionId);
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

async function refreshSessionOnce(): Promise<boolean> {
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = (async () => {
    try {
      const { refreshFirebaseSession } = await import('./identity.ts');
      return await refreshFirebaseSession();
    } catch {
      return false;
    }
  })().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

export async function apiFetch<T>(
  path: string,
  options?: {
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    body?: unknown;
    idempotencyKey?: string;
    skipAuthRetry?: boolean;
    rawResponse?: boolean;
    extraHeaders?: Record<string, string>;
  },
): Promise<ApiResult<T>> {
  const method = options?.method ?? 'GET';
  const isMutation = method !== 'GET';
  const headers: Record<string, string> = {
    'X-Vivera': '1',
    ...options?.extraHeaders,
  };
  if (options?.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  let body: string | undefined;
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const doRequest = async (): Promise<Response> => {
    return fetch(bookingApi(path), {
      method,
      signal: AbortSignal.timeout?.(isMutation ? 30_000 : 12_000),
      headers,
      body,
      credentials: 'same-origin',
      cache: isMutation ? 'no-store' : 'default',
    });
  };

  const t0 = performance.now();
  let res: Response;
  try {
    res = await doRequest();
  } catch {
    throw new ApiClientError(
      'Unable to reach Vivera right now. Check your connection and retry.',
      0,
      'NETWORK_ERROR',
    );
  }

  // Single coalesced refresh-and-retry on 401 with the exact same Idempotency-Key
  if (res.status === 401 && !options?.skipAuthRetry && path !== '/api/session') {
    const refreshed = await refreshSessionOnce();
    if (refreshed) {
      try {
        res = await doRequest();
      } catch {
        throw new ApiClientError(
          'Network dropped while retrying. Check your connection.',
          0,
          'NETWORK_ERROR',
        );
      }
    }
  }

  if (reviewing && res.status === 403 && res.headers.get('X-Vivera-Invite') === 'invalid') {
    window.location.replace('/review');
    throw new ApiClientError('Please reopen your private link.', 403, 'FORBIDDEN');
  }

  const rttMs = Math.max(0, performance.now() - t0);

  if (res.status === 204) {
    return { data: undefined as T, nowMs: Date.now(), rev: 0, status: 204, rttMs };
  }

  if (options?.rawResponse && res.ok) {
    const text = await res.text();
    return { data: text as T, nowMs: Date.now(), rev: 0, status: res.status, rttMs };
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    if (!res.ok) {
      throw new ApiClientError(
        `Server returned HTTP ${res.status}.`,
        res.status,
        'SERVICE_UNAVAILABLE',
      );
    }
    throw new ApiClientError('Unexpected server response.', res.status, 'SERVICE_UNAVAILABLE');
  }

  if (!res.ok) {
    const errBody = json as Partial<ApiErr>;
    const code = errBody.error?.code ?? 'SERVICE_UNAVAILABLE';
    const message = errBody.error?.message ?? 'Request failed. Please try again.';
    throw new ApiClientError(message, res.status, code, {
      retryAfterMs: errBody.error?.retryAfterMs,
      fields: errBody.error?.fields,
      requestId: errBody.requestId,
    });
  }

  const okBody = json as ApiOk<T>;
  return {
    data: okBody.data,
    nowMs: okBody.nowMs,
    rev: okBody.rev,
    status: res.status,
    rttMs,
  };
}

export function broadcastAuthLogout(): void {
  try {
    const bc = new BroadcastChannel(reviewing ? 'vivera-review-auth' : 'vivera-auth');
    bc.postMessage({ type: 'logout' });
    bc.close();
  } catch {
    // BroadcastChannel unavailable
  }
}

export function subscribeAuthLogout(onLogout: () => void): () => void {
  try {
    const bc = new BroadcastChannel(reviewing ? 'vivera-review-auth' : 'vivera-auth');
    bc.onmessage = (ev) => {
      if (ev.data?.type === 'logout') onLogout();
    };
    return () => bc.close();
  } catch {
    return () => {};
  }
}
