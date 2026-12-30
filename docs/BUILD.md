# Vivera release handoff

## Current deployment

[Public site](https://vivera.pages.dev) · [Source](https://github.com/suyashcodemaster/vivera) · [Verification and remaining checks](verification.md)

- Application [e963c60](https://github.com/suyashcodemaster/vivera/commit/e963c602c2c0878e393b87b38e92589f5ae96a32) passed [Linux CI](https://github.com/suyashcodemaster/vivera/actions/runs/52758273499) with 20 unit, 21 Worker and 95 browser cases. Four Chromium-only simulations were excluded on Firefox and WebKit. Cloudflare Pages `d91d871f` fronts Worker `f53b8cc3-e809-4cf7-873d-597c31cf47b0`. Both hosts passed all 15 read-only checks. They reported `PREVIEW`, closed doors, Test Mode, 100 free seats, no holds and no confirmed bookings. The preview domain returned 403 for the API.
- Preserve the existing `vivera-v1` SQLite Durable Object, production hosts, staff roles, Razorpay Test Mode webhook, Firebase configuration and QR key. Keep all secrets and private workspace notes outside Git. The Pages service binding forwards only `/api/*`. Sessions are per host.
- Payments use one durable order dispatch and exact-receipt recovery. Payment observation, hold expiry, the 90-second verification cutoff and the 15-minute, 6-hour, 24-hour and 72-hour checks are separate. Keep the timing and concurrency regressions in `tests/worker/payment-races.test.ts`.
- The [gate runbook](gate-runbook.md) covers enrollment, PIN, loss of connectivity, exclusive device custody and signed return. Leave offline checkout disabled until a physical rehearsal. Keep sales, doors and assignments under organizer control. The [event settings](../src/event.ts) still describe one fixed event.

## Resume point

The payment, scanner, organizer and touch updates are deployed. Later documentation commits do not require a redeploy. The remaining checks involve physical gate phones, real accounts and mail delivery, a controlled vendor Test Mode rehearsal, precise venue directions and mobile performance on representative networks. See the [release evidence](verification.md). Never enable public sales or finalize the event to run an automated test.

On this Windows workstation prepend the installed Node 24.19.0 directory to PATH and use `npm.cmd`. See [deployment](deployment.md) for the commands.

## Continuing work

1. Check the current branch and status before editing. Use the Node version in `.nvmrc` and the commands in the [README](../README.md). No secrets are required to run isolated tests.
2. Local builds use `dist-local`. Never point production Wrangler at the fixture server or its assets. Check `npm run budget` on the production build. Keep credentials and private production configuration out of Git.
3. For releases, verify the Worker first using `npm run release -- --preserve-secrets`, then publish the same commit with `npm run release:site`. Run `npm run smoke` on Pages and on the Worker. Wait for the current hashed assets and verify live WebSocket status, Firebase popup and sales state.
4. Do not recreate the Pages project. In Wrangler 4.177.0 an agent-driven Pages creation automatically delegated to Workers and briefly published a local frontend. The previous version was restored immediately. The separate build directories, hostname guard, production asset checks and existing-project release script guard against recurrence.

The previous [release handoff](https://github.com/suyashcodemaster/vivera/blob/b00bf27/docs/BUILD.md) is available in Git history.
