# Vivera release handoff

## Current deployment

[Public site](https://vivera.pages.dev) · [Source](https://github.com/suyashcodemaster/vivera) · [Verification and remaining checks](verification.md)

- Application `fe6ada6` passed Windows and [Linux CI](https://github.com/suyashcodemaster/vivera/actions/runs/52714149230). Cloudflare Pages `e51944a8` fronts Worker version `2c34433d-770a-4b8c-9ac1-d59b3058f9b1`. Both returned `PREVIEW`, closed doors, Test Mode, 100 free, no holds and no confirmed seats. A later documentation commit may differ from the application build.
- Preserve the existing `vivera-v1` SQLite Durable Object, production hosts, staff roles, Razorpay Test Mode webhook, Firebase configuration and QR key. Keep all secrets and private workspace notes outside Git. The Pages service binding forwards only `/api/*`. Sessions are per host.
- Payments use one durable order dispatch and exact-receipt recovery. Payment observation, hold expiry, the 90-second verification cutoff and the 15-minute, 6-hour, 24-hour and 72-hour checks are separate. Keep the timing and concurrency regressions in `tests/worker/payment-races.test.ts`.
- The [gate runbook](gate-runbook.md) covers enrollment, PIN, loss of connectivity, exclusive device custody and signed return. Leave offline checkout disabled until a physical rehearsal. Keep sales, doors and assignments under organizer control. The [event settings](../src/event.ts) still describe one fixed event.

## Resume point

The first deployed profile showed that a phone could postpone its press animation until release. Verify the follow-up for immediate pointer feedback on the homepage, rerun the release checks, then update the production IDs here. Keep the slow first connection in the report. Cross-device venue verification, live account mail flows and a controlled Razorpay Test Mode purchase still require an organizer rehearsal.

On this Windows workstation prepend the installed Node 24.19.0 directory to PATH and use `npm.cmd`. See [deployment](deployment.md) for the commands.

## Continuing work

1. Check the current branch and status before editing. Use the Node version in `.nvmrc` and the commands in the [README](../README.md). No secrets are required to run isolated tests.
2. Local builds use `dist-local`. Never point production Wrangler at the fixture server or its assets. Check `npm run budget` on the production build. Keep credentials and private production configuration out of Git.
3. For releases, verify the Worker first using `npm run release -- --preserve-secrets`, then publish the same commit with `npm run release:site`. Run `npm run smoke` on Pages and on the Worker. Wait for the current hashed assets and verify live WebSocket status, Firebase popup and sales state.
4. Do not recreate the Pages project. In Wrangler 4.177.0 an agent-driven Pages creation automatically delegated to Workers and briefly published a local frontend. The previous version was restored immediately. The separate build directories, hostname guard, production asset checks and existing-project release script guard against recurrence.

The previous [release handoff](https://github.com/suyashcodemaster/vivera/blob/b00bf27/docs/BUILD.md) is available in Git history.
