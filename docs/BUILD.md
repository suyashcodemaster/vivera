# Vivera release handoff

## Current release

- [Public website](https://vivera.pages.dev) and [source](https://github.com/suyashcodemaster/vivera) on main. Application build `22a8d32` was based on `b00bf27`. Pages production deployment `b4a2477b` fronts Worker `a36d95b3-287f-47ae-bcfb-15ccec67b3f2`.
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
