import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const usersCount = Number(getArg('--users', '500'));
const concurrency = Number(getArg('--concurrency', '100'));
const soakSeconds = Number(getArg('--seconds', '0'));
if (!Number.isInteger(soakSeconds) || soakSeconds < 0 || soakSeconds > 3600)
  throw new Error('Use 0–3600 seconds of loopback traffic');
const host = getArg('--host', '127.0.0.1');
const port = Number(getArg('--port', '8791'));

if (host !== '127.0.0.1' && host !== 'localhost') {
  console.error(`[load] REFUSED: non-loopback host "${host}". Load tests only run on loopback.`);
  process.exit(1);
}

const BASE = `http://${host}:${port}`;
const ROWS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
const seatLabel = (n) =>
  `${ROWS[Math.floor((n - 1) / 10)]}${String(((n - 1) % 10) + 1).padStart(2, '0')}`;

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]);
}

async function waitForServer(timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Load test server did not start in time');
}

async function runPool(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

function cookieFromSetCookie(header) {
  if (!header) return '';
  return header.split(';')[0];
}

async function loginUser(uid) {
  const res = await fetch(`${BASE}/__local/login?uid=${encodeURIComponent(uid)}`, {
    method: 'POST',
    headers: { 'X-Vivera': '1', Origin: BASE },
  });
  if (!res.ok) throw new Error(`Login failed for ${uid}: ${res.status}`);
  return cookieFromSetCookie(res.headers.get('set-cookie'));
}

async function resetServer() {
  const r = await fetch(`${BASE}/__local/reset`, { method: 'POST' });
  if (!r.ok) throw new Error('Reset failed');
}

async function checkInvariants(label) {
  const r = await fetch(`${BASE}/__local/invariants`);
  const report = await r.json();
  console.log(`[load] invariants (${label}):`, JSON.stringify(report));
  if (!report.ok) {
    throw new Error(`SQL invariant failure at ${label}: ${JSON.stringify(report)}`);
  }
  return report;
}

async function scenario1F04Storm(sessions) {
  await resetServer();
  const contenders = sessions.slice(0, Math.min(100, sessions.length));
  const latencies = [];
  const outcomes = await runPool(
    contenders,
    Math.min(concurrency, contenders.length),
    async (s) => {
      const t0 = performance.now();
      const res = await fetch(`${BASE}/api/holds`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vivera': '1',
          Origin: BASE,
          Cookie: s.cookie,
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({ seat: 'F04' }),
      });
      latencies.push(performance.now() - t0);
      return res.status;
    },
  );
  const won = outcomes.filter((st) => st === 201).length;
  const conflicts = outcomes.filter((st) => st === 409).length;
  console.log(
    `[load] Scenario 1 (100 concurrent F04): won=${won}, conflicts=${conflicts}, p50=${percentile(latencies, 50)}ms, p95=${percentile(latencies, 95)}ms`,
  );
  if (won !== 1 || conflicts !== contenders.length - 1) {
    throw new Error(
      `Expected 1 winner & ${contenders.length - 1} conflicts, got ${won}/${conflicts}`,
    );
  }
  await checkInvariants('f04-storm');
}

async function scenario2FullSellout(sessions) {
  await resetServer();
  const latencies = [];
  const winners = [];
  const missed = [];

  await runPool(sessions, concurrency, async (s, idx) => {
    const pref = seatLabel((idx % 100) + 1);
    const t0 = performance.now();
    const res = await fetch(`${BASE}/api/holds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vivera': '1',
        Origin: BASE,
        Cookie: s.cookie,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ seat: pref }),
    });
    latencies.push(performance.now() - t0);
    if (res.status === 201) {
      const json = await res.json();
      winners.push({ ...s, claimId: json.data.id });
    } else {
      missed.push(s);
    }
  });

  // Explicitly join queue for everyone who missed
  let queued = 0;
  let retries = 0;
  await runPool(missed, concurrency, async (s) => {
    const res = await fetch(`${BASE}/api/queue`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vivera': '1',
        Origin: BASE,
        Cookie: s.cookie,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ acceptAnySeat: true }),
    });
    if (res.status === 201) queued++;
    else if (res.status === 409) {
      // Retry direct hold if a seat opened unexpectedly
      retries++;
    }
  });

  const midInv = await checkInvariants('after-500-contend');
  console.log(
    `[load] Scenario 2 contend (${sessions.length} users): winners=${winners.length}, queued=${queued}, retries=${retries}, hold p50=${percentile(latencies, 50)}ms, p95=${percentile(latencies, 95)}ms`,
  );
  if (midInv.occupiedCount !== 100 || midInv.waitingCount !== sessions.length - 100) {
    throw new Error(
      `Expected occupied=100, waiting=${sessions.length - 100}; got ${midInv.occupiedCount}/${midInv.waitingCount}`,
    );
  }

  // Now complete 100 authorized captures
  let confirmed = 0;
  await runPool(winners, 20, async (w) => {
    const ordRes = await fetch(`${BASE}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vivera': '1',
        Origin: BASE,
        Cookie: w.cookie,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ claimId: w.claimId }),
    });
    if (!ordRes.ok) throw new Error(`Order failed for ${w.uid}: ${ordRes.status}`);
    const ord = (await ordRes.json()).data;
    const payRes = await fetch(`${BASE}/__local/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: ord.orderId, outcome: 'success' }),
    });
    const pay = await payRes.json();
    const verRes = await fetch(`${BASE}/api/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vivera': '1',
        Origin: BASE,
        Cookie: w.cookie,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({
        claimId: w.claimId,
        razorpay_order_id: pay.razorpay_order_id,
        razorpay_payment_id: pay.razorpay_payment_id,
        razorpay_signature: pay.razorpay_signature,
      }),
    });
    if (verRes.status === 200) confirmed++;
  });

  // Trigger alarm sweeps to close remaining waiters as SOLD_OUT
  for (let i = 0; i < 25; i++) {
    await fetch(`${BASE}/__local/alarm`, { method: 'POST' });
    const inv = await (await fetch(`${BASE}/__local/invariants`)).json();
    if (inv.waitingCount === 0) break;
  }

  const endInv = await checkInvariants('after-100-captures');
  console.log(
    `[load] Scenario 2 complete: confirmed=${confirmed}, tickets=${endInv.ticketsCount}, grossPaise=${endInv.grossPaise}, remainingWaiting=${endInv.waitingCount}`,
  );
  if (
    confirmed !== 100 ||
    endInv.ticketsCount !== 100 ||
    endInv.grossPaise !== 1_990_000 ||
    endInv.waitingCount !== 0
  ) {
    throw new Error('Final sellout invariants did not match 100 tickets / ₹19,900 / 0 waiting');
  }
  // Simulate two gate teams. Every issued QR is presented twice at its own gate.
  const gates = await Promise.all([loginUser('u-gate1'), loginUser('u-gate2')]);
  const scans = [];
  await runPool(winners, 5, async (buyer) => {
    const reply = await fetch(BASE + '/api/ticket', { headers: { Cookie: buyer.cookie } });
    const { qr, gate } = (await reply.json()).data;
    const pair = await Promise.all(
      [0, 1].map(async () => {
        const start = performance.now();
        const result = await fetch(BASE + '/api/scans', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Vivera': '1',
            Origin: BASE,
            Cookie: gates[gate - 1],
          },
          body: JSON.stringify({ eid: crypto.randomUUID(), gate, qr }),
        });
        const body = await result.json();
        scans.push(performance.now() - start);
        return body.data?.result;
      }),
    );
    if (pair.sort().join(',') !== 'ADMIT,ALREADY')
      throw new Error('Expected exactly one admission per pass');
  });
  console.log(
    '[load] 200 gate scans, 100 admissions, 100 repeat blocks. p95=' + percentile(scans, 95) + 'ms',
  );
  await checkInvariants('after-two-gates');
}

// Twenty staggered reads per second, split across public and personalized
// views. Check the full SQLite invariants again after the sustained interval.
async function sustain(sessions) {
  const times = [];
  const start = performance.now();
  for (let second = 0; second < soakSeconds; second++) {
    await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const slot = second * 20 + i;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, start + slot * 50 - performance.now())),
        );
        const t0 = performance.now();
        const res = await fetch(BASE + (slot % 2 === 0 ? '/api/availability' : '/api/me'), {
          headers: { Cookie: sessions[slot % sessions.length].cookie },
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok || !(await res.json()).data)
          throw new Error('Read failed during soak at request ' + slot);
        times.push(performance.now() - t0);
      }),
    );
  }
  console.log(
    '[load] ' +
      times.length +
      ' sustained reads in ' +
      Math.round((performance.now() - start) / 1000) +
      's. p95=' +
      percentile(times, 95) +
      'ms',
  );
  await checkInvariants('after-sustained-reads');
}

async function main() {
  const proc = spawn(
    process.execPath,
    [path.join(ROOT, 'scripts', 'local-server.mjs'), '--port', String(port), '--no-build'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  proc.stdout.resume();
  proc.stderr.resume();
  try {
    await waitForServer();
    console.log(`[load] Seeding ${usersCount} verified local sessions...`);
    const uids = Array.from({ length: usersCount }, (_, i) => `load-${i + 1}`);
    const sessions = await runPool(uids, 40, async (uid) => ({
      uid,
      cookie: await loginUser(uid),
    }));
    await scenario1F04Storm(sessions);
    await scenario2FullSellout(sessions);
    if (soakSeconds) await sustain(sessions);
    console.log('[load] ALL LOAD SCENARIOS PASSED.');
  } finally {
    proc.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error('[load] FAILED:', err.message);
  process.exit(1);
});
