import type { Env } from './db.ts';
import { HttpError, jsonOk } from './headers.ts';
import {
  assertExactOrigin,
  assertViveraHeader,
  enforceRateLimit,
  readJsonBounded,
  sha256Hex,
} from './limits.ts';

export const REVIEW_NAME = 'vivera-review-v1';
const GRANT = '__Secure-vivera-review';
const ALLOWED =
  /^\/api\/(?:session|availability|live|me|holds|queue(?:\/[a-f0-9-]+)?|orders|verify|recover|ticket|operations|doors|scans)$/;

function denied(): Response {
  return new Response(null, {
    status: 403,
    headers: { 'Cache-Control': 'private, no-store', 'X-Vivera-Invite': 'invalid' },
  });
}

// This grant only covers the isolated review room. Administrative URLs stay blocked.
// Every booking still needs an independently verified Firebase identity.
export async function authorizeReview(
  request: Request,
  env: Env,
  path: string,
  origin: string,
  nowMs: number,
): Promise<number | Response> {
  const [deadline, digest] = (env.REVIEW_ACCESS ?? '').split(':');
  const until = Number(deadline);
  if (
    !Number.isSafeInteger(until) ||
    until <= nowMs ||
    !/^[a-f0-9]{64}$/.test(digest ?? '') ||
    !env.RAZORPAY_KEY_ID?.startsWith('rzp_test_') ||
    !env.RAZORPAY_KEY_SECRET ||
    new URL(request.url).origin !== origin
  )
    return denied();

  const exchange = path === '/api/access' && request.method === 'POST';
  let token: unknown;
  if (exchange) {
    assertExactOrigin(request, origin);
    assertViveraHeader(request);
    const body = await readJsonBounded(request, 256);
    token = (body as { token?: unknown } | null)?.token;
  } else {
    const cookie = request.headers
      .get('Cookie')
      ?.split(';')
      .map((v) => v.trim())
      .find((part) => part.startsWith(GRANT + '='));
    token = cookie?.slice(GRANT.length + 1);
  }

  if (
    typeof token !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(token) ||
    (await sha256Hex(token)) !== digest
  ) {
    if (exchange)
      await enforceRateLimit(
        env.WRITE_LIMIT,
        'review-invite:' + (request.headers.get('CF-Connecting-IP') ?? 'unknown'),
      );
    return denied();
  }
  if (path === '/api/access' && (exchange || request.method === 'GET')) {
    const maxAge = Math.min(7 * 86400, Math.floor((until - nowMs) / 1000));
    return jsonOk(
      { until },
      nowMs,
      0,
      200,
      exchange
        ? {
            'Set-Cookie': `${GRANT}=${token}; Path=/api/review; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`,
          }
        : undefined,
    );
  }
  if (!ALLOWED.test(path))
    throw new HttpError('FORBIDDEN', 'This action is unavailable in private review.', 403);
  return until;
}
