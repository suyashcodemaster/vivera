# Vivera · 100 seats, one night

**Status:** Local full-stack build, concurrency/payment/entry tests, accessibility checks, and bundle budgets are **verified**. Live HTTPS deployment URL will be added once Human Actions A & B (Cloudflare, Firebase Spark, Razorpay Test Mode) are connected and `npm run release` + `npm run smoke` pass.

- **Event (illustrative demo data):** VIT Vellore · Main Auditorium (demo) · Saturday, 20 February 2027 · Doors 17:30 IST · ₹199 per seat · **Razorpay Test Mode only**
- **Repository:** Local git repository (`main`); ready for authorized GitHub publish (`gh repo create vivera --public --source=. --remote=origin --push`).
- **Screenshot:** Capture synthetic pass screenshot from `/ticket` after live Test Mode deploy (not fabricated here).

## 90-Second Judge Walkthrough

1. **Poster & policy (15s):** Open `/` (renders fully with JS disabled; `358 B` gz JS, zero API calls). Inspect `/night`, `/entry`, and `/help`.
2. **Race F04 (20s):** Sign in on two browser contexts, open `/seats?seat=F04`, hold on Context A. Context B receives the live WebSocket push disabling F04 and server rejects racing direct holds with HTTP `409 SEAT_TAKEN`.
3. **Payment recovery & pass (20s):** Trigger a failed attempt (seat stays held), retry the same order, complete Test Mode capture (`success@razorpay` or domestic test card), and view/save the tear-off pass PNG at `/ticket`.
4. **Atomic entry (20s):** On `/scan` (Gate 2 volunteer), scan once (`ADMIT`), then present the same QR again (`ALREADY USED`). Repeat scans preserve a single admission row. Test desk lookup in `/ops`.
5. **Ledger & proof (15s):** In `/ops`, inspect totals (₹19,900 gross for 100 captured tickets), masked buyer emails, audited detail reveal, CSV export, and `docs/verification.md`.

## Architecture

- **Public site:** Astro 7 static output (`format: 'file'`, `trailingSlash: 'never'`), strict TypeScript, Anton & DM Sans variable Latin WOFF2 self-hosted and content-hashed.
- **Interactive islands:** Preact 11 (`Login`, `SeatPicker`, `QueuePanel`, `Checkout`, `Recovery`, `Pass`, `Ops`, `Scanner`) — mounted individually per route with lazy dynamic imports for Firebase, Razorpay Checkout, `qrcode`, `jsqr`, and `idb`.
- **Backend & authority:** Single Cloudflare Worker (`worker/index.ts`) routing `/api/*` to **one** SQLite-backed Durable Object (`vivera-v1`, class `ViveraEvent`, placement hint `apac`). Synchronous `transactionSync` owns all 100 seats, holds, FIFO waitlist, orders, payments, refunds, tickets, scans, admissions, loans, cases, and audit logs.
- **Live state & jobs:** WebSocket Hibernation API (coalesced ≤ 4/s full 100-char maps + targeted `refreshMe`), single serialized alarm, and leased SQL job queue.
- **Identity & money:** Firebase Spark (Google + verified email/password, RS256 verification via `jose` + `accounts:lookup`), Razorpay Test Mode (`rzp_test_` enforced at build/boot/dispatch, automatic capture, separate webhook secret HMAC, idempotent refunds).
- **Optional offline custody (`OFFLINE_GATES=false` by default):** Dedicated single-device snapshot loans using on-device ECDSA P-256 keys, RFC 8785 canonical JSON signatures, Web Locks, strict IndexedDB durability, contiguous sync, and sealed return.

## Local Setup & Scripts (No API Keys Needed)

Requires Node `24.19.0` (see `.nvmrc`).

```sh
npm ci
npx playwright install chromium
npm run prepare:app
npm run check
npm run test:unit
npm run test:worker
npm run test:e2e
npm run test:load -- --users 500 --concurrency 100
npm run build
npm run budget
npx wrangler deploy --dry-run --outdir .wrangler/check
```

Run `npm run dev` to start the isolated loopback fixture harness on `http://127.0.0.1:8787` (never included in production builds).

## Required Environment Keys (Private — Never Commit)

| Key | Location | Purpose |
|---|---|---|
| `PUBLIC_FIREBASE_API_KEY`, `PUBLIC_FIREBASE_AUTH_DOMAIN`, `PUBLIC_FIREBASE_PROJECT_ID`, `PUBLIC_FIREBASE_APP_ID` | `.env.production.local` | Build-time Firebase Web config (browser-visible) |
| `APP_ORIGIN` | `.secrets.local.json` | Exact deployed HTTPS origin (`https://vivera.<subdomain>.workers.dev`, no trailing slash) |
| `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY` | `.secrets.local.json` | Worker token issuer/audience + `accounts:lookup` |
| `ADMIN_UID` | `.secrets.local.json` | Exact Firebase UID of organizer admin (never auto-bootstrapped) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | `.secrets.local.json` | Test Mode pair (`RAZORPAY_KEY_ID` must start with `rzp_test_`) |
| `RAZORPAY_WEBHOOK_SECRET` | `.secrets.local.json` | Auto-generated 32-byte base64url secret; paste identically in Razorpay Test Webhook dashboard |
| `RAZORPAY_ACCOUNT_ID` | `.secrets.local.json` | Optional merchant account guard on webhook envelopes |
| `PASS_KEY` | `.secrets.local.json` | Auto-generated 32-byte base64url HMAC key for QR tags (keep stable for the whole event) |
| `OFFLINE_GATES` | `.secrets.local.json` | `"false"` by default; enable only for rehearsed two-device custody |

## Policies & Trade-offs

- **Hold & verification window:** 300s active hold (`HELD`), max 2 holds per UID in rolling 15 minutes. Lapsed holds with an order enter non-payable `CHECKING` until `untilMs + 90s`.
- **Role matrix:** Public (`/`–`/help`, `/api/health`, `/api/availability`), Verified Attendee (`POST /holds`, `/queue`, `/orders`, `/verify`, `/recover`, `GET /ticket`), Gate Volunteer (`POST /scans` for assigned gate only), Admin (`/ops`, desk redeem, CSV, settings, staff grants, cases, reconciliation, offline loans).
- **Verified results & remaining live checks:** See [docs/verification.md](docs/verification.md), [docs/decisions.md](docs/decisions.md), [docs/edge-cases.md](docs/edge-cases.md), and [docs/gate-runbook.md](docs/gate-runbook.md).
- **Free-tier limits:** Subject to Cloudflare Workers Free (100k dynamic req/day, 10 ms CPU), SQLite DO Free (100k req/day, 5M reads / 100k writes/day), and Firebase Spark (100 new accounts/hr/IP, 1,000 verification emails/day). Static assets served without invoking the Worker do not consume dynamic quotas.
- **No public staff credentials:** Judges receive supervised staff access via an admin-assigned verified UID in `/ops?tab=settings`.
