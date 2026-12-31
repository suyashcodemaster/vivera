# Vivera release handoff

## Current deployment

[Public site](https://vivera.pages.dev) · [Source](https://github.com/suyashcodemaster/vivera) · [Verification and remaining checks](verification.md)

- The [private reviewer flow](provider-verification.md) uses `vivera-review-v1` with its own pass key, attendee sessions and inventory. The same grant permits a redacted operations view, a version-checked test door switch and online QR scans. These operations are scoped to the review object. Preserve the production role checks, separate signing keys and prohibition on private access to admin and offline custody routes. The owner can run `node scripts/review-link.mjs issue` with production Wrangler access to issue or replace the invitation. Share only the contents of the ignored `.secrets.review-link.txt` privately. Never publish it in the README, issue tracker or build logs.
- Run `node scripts/review-link.mjs revoke` to disable access early. Either command replaces `REVIEW_ACCESS` on the deployed Worker, invalidating previous grants for subsequent requests. Neither resets bookings. Preserve this secret during normal releases. Signed payment webhooks still resolve after access ends.
- Previous application [c5b4bbb](https://github.com/suyashcodemaster/vivera/commit/c5b4bbb840511ddf59fd5c448ad7bab0734682ba) passed 21 unit, 23 Worker and 95 browser tests on Windows. Four Chromium-only simulations were skipped on Firefox and WebKit. Cloudflare Pages `76cf70a6` fronts Worker `86aeaee5-15a4-4449-b785-bc413d1eda89`. Both hosts passed all 15 read-only checks with Test Mode, `PREVIEW`, closed doors, all 100 seats free, zero holds and zero confirmed seats. Private access returned 403 after teardown.
- [Hosted verification](provider-verification.md) used the separate `vivera-provider-rehearsal-v1` object. Normal releases must omit `REHEARSAL_UID_SHA256` and `REHEARSAL_UNTIL_MS`. A browser hint alone cannot access it. Keep the signed webhook ownership check for delayed refunds.
- Preserve the existing `vivera-v1` SQLite Durable Object, production hosts, staff roles, Razorpay Test Mode webhook, Firebase configuration and QR key. Keep all secrets and private workspace notes outside Git. The Pages service binding forwards only `/api/*`. Sessions are per host.
- Payments use one durable order dispatch and exact-receipt recovery. Payment observation, hold expiry, the 90-second verification cutoff and the 15-minute, 6-hour, 24-hour and 72-hour checks are separate. Keep the timing and concurrency regressions in `tests/worker/payment-races.test.ts`.
- The [gate runbook](gate-runbook.md) covers enrollment, PIN, loss of connectivity, exclusive device custody and signed return. Leave offline checkout disabled until a physical rehearsal. Keep sales, doors and assignments under organizer control. The [event settings](../src/event.ts) still describe one fixed event.

## Resume point

The payment, scanner, organizer and touch updates are deployed. The review walkthrough in `tests/e2e/review.spec.ts` exercises booking, retry, doors, the downloaded PNG, duplicate protection, CSV and two-way QR isolation with independent sessions. Later documentation commits do not require a redeploy. The remaining checks involve physical gate phones, precise venue directions and mobile performance on representative networks. See the [release evidence](verification.md). Never enable public sales or finalize the event to run an automated test.

On this Windows workstation prepend the installed Node 24.19.0 directory to PATH and use `npm.cmd`. See [deployment](deployment.md) for the commands.

## Continuing work

1. Check the current branch and status before editing. Use the Node version in `.nvmrc` and the commands in the [README](../README.md). No secrets are required to run isolated tests.
2. Local builds use `dist-local`. Never point production Wrangler at the fixture server or its assets. Check `npm run budget` on the production build. Keep credentials and private production configuration out of Git.
3. For releases, verify the Worker first using `npm run release -- --preserve-secrets`, then publish the same commit with `npm run release:site`. Run `npm run smoke` on Pages and on the Worker. Wait for the current hashed assets and verify live WebSocket status, Firebase popup and sales state.
4. Do not recreate the Pages project. In Wrangler 4.177.0 an agent-driven Pages creation automatically delegated to Workers and briefly published a local frontend. The previous version was restored immediately. The separate build directories, hostname guard, production asset checks and existing-project release script guard against recurrence.

The previous [release handoff](https://github.com/suyashcodemaster/vivera/blob/b00bf27/docs/BUILD.md) is available in Git history.
