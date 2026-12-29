# Vivera Verification Log

All results below were recorded directly from command runs on Windows (Node `v24.19.0`, npm `11.17.0`, Wrangler `4.177.0`, Vitest `4.1.0`, Playwright Chromium) on **2026-12-29**.

## Local Verification Matrix (Verified)

| Command | Result | Key observed measurements |
|---|---|---|
| `npm run check` (`prepare` + `astro check` + `tsc --noEmit` + `prettier --check`) | PASS | `0` errors, `0` warnings, Prettier clean across all authored files |
| `npm run test:unit` | PASS | `5/5` files, `16/16` tests (`305 ms`) |
| `npm run test:worker` | PASS | `6/6` files, `11/11` tests (`2.95 s`) against real local `workerd` SQLite Durable Objects |
| `npm run test:e2e` | PASS | `12/12` Playwright Chromium tests (`22.2 s`), incl. `6/6` axe WCAG 2A/2AA route audits (`0` serious/critical violations) |
| `npm run test:load -- --users 500 --concurrency 100` | PASS | Scenario 1 (100 concurrent F04): `won=1, conflicts=99`, `p50=1227 ms, p95=1241 ms`. Scenario 2 (500 contend across 100 seats): `winners=100, queued=400, retries=0`, `hold p50=1164 ms, p95=1809 ms`. After 100 captures: `confirmed=100, tickets=100, grossPaise=1990000` (₹19,900), `remainingWaiting=0` |
| `npm run build` (clean preview/prod mode) | PASS | `11` static Astro pages built in `971 ms`, fonts content-hashed, `_headers` and `scan-sw.js` (`10` precached entries) generated |
| `npm run budget` | PASS | `/` = `7,408 B` gz total (limit `112,640 B`), `358 B` gz JS (limit `8,192 B`); `/seats` = `14,731 B` gz JS (limit `56,320 B`); zero forbidden cross-route imports or `tests/` imports |
| `npx wrangler deploy --dry-run --outdir .wrangler/check` | PASS | `Total Upload: 1045.27 KiB / gzip: 177.91 KiB`; bindings `EVENT`, `WRITE_LIMIT`, `READ_LIMIT`, `GATE_LIMIT` verified |

## SQLite Invariant Assertions (Verified after every load scenario)

- `seedSeats`: `100`
- `foreignKeyViolations` (`PRAGMA foreign_key_check`): `0`
- `dupSeats`: `0`
- `dupUsers`: `0`
- `confirmedWithoutTicket`: `0`
- `invalidActiveTickets`: `0`
- `badAdmissions`: `0`

## Route Gzipped Asset Closure

| Route | HTML gz | CSS gz | JS gz | Total 1st-party gz |
|---|---:|---:|---:|---:|
| `/` | 2,992 B | 4,058 B | 358 B | 7,408 B |
| `/night` | 3,463 B | 4,058 B | 204 B | 7,725 B |
| `/entry` | 2,080 B | 4,058 B | 204 B | 6,342 B |
| `/help` | 2,829 B | 4,058 B | 204 B | 7,091 B |
| `/login` | 1,570 B | 4,392 B | 13,861 B | 19,823 B |
| `/seats` | 1,506 B | 4,392 B | 14,731 B | 20,629 B |
| `/checkout` | 761 B | 4,392 B | 16,127 B | 21,280 B |
| `/ticket` | 1,528 B | 4,392 B | 14,890 B | 20,810 B |
| `/ops` | 817 B | 3,458 B | 13,491 B | 17,766 B |
| `/scan` | 678 B | 3,400 B | 12,260 B | 16,338 B |

## Defects Found & Fixed During Verification

1. **Durable Object RPC stripped custom `HttpError` class**, turning `403`/`409`/`404` into `503` across the Worker↔DO boundary. Fixed with `encodeRpcError`/`decodeRpcError` in `worker/headers.ts` and `this.rpc(...)` wrapping all 27 RPC methods in `worker/event.ts`.
2. **CSS cascade order in `src/styles/booking.css`** placed `.seat-grid-mobile { display: grid; }` after the `720px` media query hiding it on desktop. Moved `.seat-grid-mobile` above `@media (min-width: 720px)`.
3. **Astro named `<slot name="scripts">` left `<script>` tags unbundled** verbatim in HTML. Moved island mount `<script>` blocks out of the named slot so Vite bundles external hashed ES modules compliant with `script-src 'self'`.
4. **Vitest 5 vs `@cloudflare/vitest-pool-workers@0.23.0` compatibility**: pinned `vitest@4.1.0` and configured `cloudflareTest(...)` in `vitest.worker.config.ts`.

## Phase 5 Minimization & Bug-Fix Pass (Verified)

- **Files removed (`5`):** `worker/commands.ts`, `worker/migrate.ts` (inlined into `worker/event.ts`), `src/components/Masthead.astro` (inlined into `src/layouts/Shell.astro`), `src/components/Notice.astro` (unused), `src/client/countdown.ts` (merged into `src/shared/clock.ts`).
- **Bugs fixed during cleanup:** `worker/payments.ts` `applyRemainingDuplicates` FK/validation ordering bug, `RECHECK` milestone lease/completion race in `worker/reconcile.ts` + `worker/event.ts`, deferred throttled WebSocket broadcast alarm + `alarmScheduleChain` rejection recovery in `worker/event.ts`, and `rpcAdminResolveCase` replay returning stored `closed_ms`.
- **Re-verified results:** `npm run check` (`35 files`, `0` errors, `0` warnings, `0` hints, Prettier clean), `test:unit` (`5/5`, `16/16`), `test:worker` (`6/6`, `11/11`), `test:e2e` (`12/12` incl. 6 axe audits), `test:load -- --users 500 --concurrency 100` (F04 `won=1, conflicts=99`, 500 contend `100/400`, `100` tickets / `₹19,900` gross, all SQL invariants clean), `build` + `budget` (`/` `7,401 B` gz total / `358 B` gz JS; `/seats` `14,870 B` gz JS), `wrangler deploy --dry-run` (`1040.03 KiB / gzip: 178.30 KiB`).

## Live Production Test Mode Deployment & Smoke Check (Verified)

- **URL:** `https://vivera.vivera.workers.dev` (Cloudflare Workers Free, Version ID `c4c5c29f-3700-4443-95ed-31a065d7e72a`, startup `12 ms`, Firebase Auth enabled for `vivera-vit-2027`)
- **Bindings & Secrets:** `EVENT` (`ViveraEvent` SQLite Durable Object), `WRITE_LIMIT` (12/60s), `READ_LIMIT` (90/60s), `GATE_LIMIT` (120/60s), and all 10 secrets set (`APP_ORIGIN`, `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY`, `ADMIN_UID`, `RAZORPAY_KEY_ID` (`rzp_test_*`), `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_ACCOUNT_ID`, `PASS_KEY`, `OFFLINE_GATES=false`).
- **Google Sign-In fix (`6110b96`):** Detached inherited `_headers` rules with `! Content-Security-Policy` / `! Cache-Control` / `! Permissions-Policy` (fixing Cloudflare header stacking that blocked `apis.google.com/js/api.js`), preloaded/cached Firebase Auth on `/login` mount, confirmed `vivera.vivera.workers.dev` authorized in Firebase (`createAuthUri` HTTP `200`), and verified in headless Chromium that **Continue with Google** opens `https://accounts.google.com/v3/signin/identifier` with zero error banners on `/login`.
- **`npm run smoke`:** **PASS (`11/11` GET-only checks)** over HTTPS — `/api/health` sanitized + `nosniff`, `/api/availability` 100-char map, `/api/does-not-exist` JSON 404, `/__local/invariants` blocked, `/api/me` 401 `no-store`, `/api/admin/overview` 401, and `/`, `/night`, `/entry`, `/help`, `/seats` return HTML 200 with `Referrer-Policy: no-referrer`.

## Remaining Manual QA Checks

- Sign in as `ADMIN_UID` on `/ops`, verify admin overview and controls, and assign a gate volunteer if testing entry scanning
- Real Razorpay **Test Mode** Checkout transaction (`success@razorpay` / `failure@razorpay` + live signed webhook delivery at `https://vivera.vivera.workers.dev/api/hooks/payments`)
- Physical phone HTTPS camera scan, airplane-mode PNG pass scan, and two-device offline custody rehearsal (`OFFLINE_GATES=true`)
- Three throttled Lighthouse mobile runs on the deployed HTTPS origin
