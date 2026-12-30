# Vivera release handoff

## Hardening pass · resume here

- Base `38641d9`. The owner requested fixes for the two reproduced payment bugs first, then scanner custody end to end, staff disputes, reload-safe pending scans, late reconciliation, accessible seat list, venue directions and thorough tests. Do not implement multi-event expansion. No public sales, doors, live payments or offline enablement. Leave unrelated local files alone.
- On Windows prepend `E:\NodeJS\node-v24.19.0-win-x64` to PATH and use `npm.cmd`. The default Node shim fails. See the release precautions below. Never expose local account settings.
- Payments fixed. All four new Worker regressions failed against the original code. All 17 Worker tests and base TypeScript then passed, including six new tests for concurrent creation, interrupted dispatch, response time, verification cutoff, delayed signed proof and 15 min/6 h/24 h/72 h rechecks. Use the installed Node and run the emulator with user-cache access. Playwright Chromium, Firefox and WebKit installed.
- Payment checkpoint `e3edc04`. GateStation now drives enrollment, PIN lock, durable admission, signed sync, sealed return and cache lifecycle. A Chromium run with simulated camera and persistence permission passed interrupted setup and return, duplicate protection across offline reloads, second tab and supervisor lock. Firefox and WebKit sign-in work on the HTTPS loopback fixture. Added lost-response scan recovery, desk disputes, native seat selector alongside existing buttons and venue search. Next run signed webhook and slow-network tests, complete the three-engine matrix, load checks, documentation, release and both smokes.
- Earlier incidents and full original requirements are in the parent workspace's project-context-and-audit.md. The optional planning file is private and untracked.

## Current release

- [Public website](https://vivera.pages.dev) and [source](https://github.com/suyashcodemaster/vivera) on main. Application build `e04eddb` was based on `b00bf27`. Pages production deployment `07952020` fronts Worker `8090d430-43ed-462d-8458-6f98955cd4ba`.
- The last checkout change shares a single pass redirect between Razorpay verification and live account confirmation. The regression test in `tests/e2e/recover.spec.ts` holds the pass document open until both events arrive.
- The original Worker still owns the single SQLite Durable Object `vivera-v1`, payment webhook, secrets, and QR signing key. No data migration. Keep both authorized hosts in Firebase. The public host is explicitly allowed in the Worker and Pages forwards only `/api/*` to service `BOOKING`. Sessions are per hostname.
- Sales remain in `PREVIEW` by organizer choice. There were 100 free, zero held and zero confirmed seats at verification. Leave sales, doors, staff roles and offline custody under organizer control. Use only Razorpay Test Mode.
- The redesign includes the concert poster, interactive timetable, calendar, gate guide, shareable 2D seat preview, deliberate hold confirmation, payment retries, ticket export and organizer activity. Original design and engineering constraints are in the supplied Vivera blueprint. The repository records event settings in `src/event.ts`, design rationale in [decisions](decisions.md) and the artwork prompt in [artwork](artwork.md).
- [Verification results and remaining checks](verification.md) cover automated tests, load, bundle limits, production browsing and outstanding physical and provider checks.

## Continuing work

1. Check the current branch and status before editing. Use the Node version in `.nvmrc` and the commands in the [README](../README.md). No secrets are required to run isolated tests.
2. Local builds use `dist-local`. Never point production Wrangler at the fixture server or its assets. Check `npm run budget` on the production build. Keep credentials and private production configuration out of Git.
3. For releases, verify the Worker first using `npm run release -- --preserve-secrets`, then publish the same commit with `npm run release:site`. Run `npm run smoke` on Pages and on the Worker. Wait for the current hashed assets and verify live WebSocket status, Firebase popup and sales state.
4. Do not recreate the Pages project. In Wrangler 4.177.0 an agent-driven Pages creation automatically delegated to Workers and briefly published a local frontend. The previous version was restored immediately. The separate build directories, hostname guard, production asset checks and existing-project release script guard against recurrence.

The previous [release handoff](https://github.com/suyashcodemaster/vivera/blob/b00bf27/docs/BUILD.md) is available in Git history.
