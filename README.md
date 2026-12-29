# Vivera · 100 seats, one night

[Explore the concert](https://vivera.pages.dev) · [Choose a seat](https://vivera.pages.dev/seats) · [View your pass](https://vivera.pages.dev/ticket)

Vivera is a reserved-seat concert at the Main Auditorium, VIT Vellore. Doors open at 5:30 pm IST on Saturday, 20 February 2027. Each of the 100 numbered seats costs ₹199. Razorpay runs exclusively in Test Mode and no money changes hands.

## Planning the evening

- Browse the [show guide](https://vivera.pages.dev/night), add the event to your calendar and [find your entrance](https://vivera.pages.dev/entry) by row.
- During preview, you can sign in and share a [seat link](https://vivera.pages.dev/seats?seat=F04). The link shows the current availability. A seat is only reserved when the server accepts a hold while sales are open.
- Once you hold a seat, you have five minutes to pay. If payment status is unclear, return to checkout with the same account. Save the issued QR pass to your phone before leaving for the show.
- Organizers manage sales, activity, staff access, exceptions and reconciliation in [Operations](https://vivera.pages.dev/ops). Gate staff use the [scanner](https://vivera.pages.dev/scan) for their assigned entrance. Read the [gate runbook](docs/gate-runbook.md) before opening doors.

## Deployment

The public site runs on Cloudflare Pages. Only `/api/*` uses the Pages Function in `hosting/functions/api`. Its `BOOKING` service binding passes the full request including cookies and WebSocket upgrades to the existing Worker. The original Worker domain continues to serve the configured payment webhook and existing clients. Sign in again when moving between hostnames. All clients see the same event.

1. Run the checks below. Verify Firebase authorizes the public hostname and the Worker has its existing Test Mode secrets.
2. From the committed revision, run `npm run release -- --preserve-secrets` to rebuild and deploy the Worker with its current secrets. For an intentional secrets update, use `npm run release` after checking the local secret file.
3. Run `npm run release:site` to publish that build to the existing Pages project. Keep the production branch set to `main`. GitHub Actions verifies pushes. Deployment is explicit.
4. Run `npm run smoke` against Pages and repeat with `APP_ORIGIN` set to the Worker HTTPS origin. Check that the seat map says Live. Deployment does not open sales. Use [Settings](https://vivera.pages.dev/ops?tab=settings) once the event is ready.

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
| `APP_ORIGIN` | `.secrets.local.json` | Exact original Worker HTTPS origin with no trailing slash |
| `PUBLIC_ORIGIN` | `wrangler.jsonc` | Exact public Pages origin |
| `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY` | `.secrets.local.json` | Worker token issuer/audience + `accounts:lookup` |
| `ADMIN_UID` | `.secrets.local.json` | Exact Firebase UID of organizer admin (never auto-bootstrapped) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | `.secrets.local.json` | Test Mode pair (`RAZORPAY_KEY_ID` must start with `rzp_test_`) |
| `RAZORPAY_WEBHOOK_SECRET` | `.secrets.local.json` | Auto-generated 32-byte base64url secret; paste identically in Razorpay Test Webhook dashboard |
| `RAZORPAY_ACCOUNT_ID` | `.secrets.local.json` | Optional merchant account guard on webhook envelopes |
| `PASS_KEY` | `.secrets.local.json` | Auto-generated 32-byte base64url HMAC key for QR tags (keep stable for the whole event) |
| `OFFLINE_GATES` | `.secrets.local.json` | `"false"` by default; enable only for rehearsed two-device custody |

## Policies & Trade-offs

- **Hold & verification window:** Five-minute hold (`HELD`), max 2 holds per UID in rolling 15 minutes. Lapsed holds with an order enter non-payable `CHECKING` until `untilMs + 90s`.
- **Role matrix:** Public (`/`–`/help`, `/api/health`, `/api/availability`), Verified Attendee (`POST /holds`, `/queue`, `/orders`, `/verify`, `/recover`, `GET /ticket`), Gate Volunteer (`POST /scans` for assigned gate only), Admin (`/ops`, desk redeem, CSV, settings, staff grants, cases, reconciliation, offline loans).
- **Verified results & remaining live checks:** See [docs/verification.md](docs/verification.md), [docs/decisions.md](docs/decisions.md), [docs/edge-cases.md](docs/edge-cases.md), and [docs/gate-runbook.md](docs/gate-runbook.md).
- **Free-tier limits:** Subject to Cloudflare Workers Free (100k dynamic req/day, 10 ms CPU), SQLite DO Free (100k req/day, 5M reads / 100k writes/day), and Firebase Spark (100 new accounts/hr/IP, 1,000 verification emails/day). Static assets served without invoking the Worker do not consume dynamic quotas.
- **Staff access** requires a verified UID assigned by an organizer in `/ops?tab=settings`.
