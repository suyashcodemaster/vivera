# Vivera deployment and configuration

## Deployment

The public site runs on Cloudflare Pages. Only `/api/*` uses the Pages Function in `hosting/functions/api`. Its `BOOKING` service binding passes the full request including cookies and WebSocket upgrades to the existing Worker. The original Worker domain continues to serve the configured payment webhook and existing clients. Sign in again when moving between hostnames. All clients see the same event.

1. Run the checks below. Verify Firebase authorizes the public hostname and the Worker has its existing Test Mode secrets.
2. From the committed revision, run `npm run release -- --preserve-secrets` to rebuild and deploy the Worker with its current secrets. For an intentional secrets update, use `npm run release` after checking the local secret file.
3. Run `npm run release:site` to publish that build to the existing Pages project. Keep the production branch set to `main`. GitHub Actions verifies pushes. Deployment is explicit.
4. Run `npm run smoke` against Pages and repeat with `APP_ORIGIN` set to the Worker HTTPS origin. Check that the seat map says Live. Deployment does not open sales. Use [Settings](https://vivera.pages.dev/ops?tab=settings) once the event is ready.

## Local Setup & Scripts (No API Keys Needed)

Requires Node `24.19.0` (see `.nvmrc`).

```sh
npm ci
npx playwright install chromium firefox webkit
npm run prepare:app
npm run check
npm run test:unit
npm run test:worker
npm run test:browsers
npm run test:load -- --users 500 --concurrency 100 --seconds 60
npm run build
npm run budget
npx wrangler deploy --dry-run --outdir .wrangler/check
```

`npm run test:e2e` runs just Chromium. The full matrix uses an isolated HTTPS loopback server with a development certificate. The load test refuses remote hosts. Its optional `--seconds` argument adds 20 reads per second after sellout and admission races. `npm run test:profile` measures three cold, read-only Chromium visits to the public homepage on a throttled mobile connection.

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
| `RAZORPAY_WEBHOOK_SECRET` | `.secrets.local.json` | Auto-generated 32-byte base64url secret. Paste identically in Razorpay Test Webhook dashboard |
| `RAZORPAY_ACCOUNT_ID` | `.secrets.local.json` | Optional merchant account guard on webhook envelopes |
| `PASS_KEY` | `.secrets.local.json` | Auto-generated 32-byte base64url HMAC key for QR tags (keep stable for the whole event) |
| `OFFLINE_GATES` | `.secrets.local.json` | `"false"` by default. Enable only for rehearsed two-device custody |

## Policies & Trade-offs

- **Hold & verification window:** Five-minute hold (`HELD`), max 2 holds per UID in rolling 15 minutes. Lapsed holds with an order enter non-payable `CHECKING` until `untilMs + 90s`.
- **Role matrix:** Public (`/`–`/help`, `/api/health`, `/api/availability`), Verified Attendee (`POST /holds`, `/queue`, `/orders`, `/verify`, `/recover`, `GET /ticket`), Gate Volunteer (`POST /scans` for assigned gate only), Admin (`/ops`, desk redeem, CSV, settings, staff grants, cases, reconciliation, offline loans).
- **Verified results & remaining live checks:** See [docs/verification.md](verification.md), [docs/decisions.md](decisions.md), [docs/edge-cases.md](edge-cases.md), and [docs/gate-runbook.md](gate-runbook.md).
- **Free-tier limits:** Subject to Cloudflare Workers Free (100k dynamic req/day, 10 ms CPU), SQLite DO Free (100k req/day, 5M reads / 100k writes/day), and Firebase Spark (100 new accounts/hr/IP, 1,000 verification emails/day). Static assets served without invoking the Worker do not consume dynamic quotas.
- **Staff access** requires a verified UID assigned by an organizer in `/ops?tab=settings`.
