# Vivera release verification

The payment and gate release [fe6ada6](https://github.com/suyashcodemaster/vivera/commit/fe6ada6baebb1d6be4350f4521de97ac52bb2e32) passed the checks below on 30 December 2026. The deployment retained the original database, host-only sessions, QR signing key and Razorpay Test Mode. The organizer controls sales, doors and offline custody.

## Reproduced failures and recovery

Concurrent requests previously dispatched two provider orders. A request that began before expiry could also credit a late payment. The regression cases failed on the old implementation. The Worker now records the uncertain state before dispatch, checks the exact receipt after interruption and only retries creation after a definite throttle rejection.

The payment response determines when the system observed authorization. The commit time determines whether verification remains open. The five-minute hold, 90-second non-payable interval and follow-ups at 15 minutes, 6 hours, 24 hours and 72 hours after cutoff are separate. Timely signed evidence can settle a delayed capture during the verification window.

The HTTP rehearsal clears the session before checkout returns. It exercises altered webhook bytes, failed payment, capture, duplicate delivery, a late failure, another buyer, partial and complete refunds, stale capture and a revoked QR. It uses the application endpoint with a local gateway and signing key.

The scanner rehearsal drops enrollment and return replies after server commit. It covers an offline reload, a second tab, wrong PIN and backoff, re-entry after restart, loss of persistent storage, shift expiry, supervisor sign-in, signed sync and sealed return. Online retries store the scan ID, gate and a digest in the current tab. Staff still need to establish whether a person actually entered. Operations supports opening and resolving entry disputes.

A repeat WebKit run stalled during two rapid navigations. The booking tests now select a seat through the map. A dedicated regression blocks the seat module, uses the static reload link and verifies the F04 selection survives. Eight focused WebKit cases passed across two repetitions.

## Automated checks

- Node 24.19.0 on Windows. `npm run check` covered 56 files with zero Astro errors, warnings or hints. Both TypeScript projects and Prettier passed. The type checks now include browser and Worker tests.
- `npm run test:unit` passed 20 tests. Tests with a simulated Firebase SDK cover verification, resend, reset, Google token exchange, failed sign-out and simultaneous session refresh with the original mutation keys.
- `npm run test:worker` passed 21 tests against the local Cloudflare runtime. Coverage includes 205 expired commands in bounded batches, a six-hour wake, device clock skew, signed gate ownership, partial refunds after a list was frozen and replayed events.
- `npm run test:browsers` passed 92 cases on Windows and 92 on [Linux CI](https://github.com/suyashcodemaster/vivera/actions/runs/52714149230). Chromium ran 32 cases. Firefox and WebKit each ran 30. Each skipped the two Chromium-only camera and outage simulations. Camera permission, video source and persistent storage grants are simulated. The PNG, decoder, IndexedDB transactions, service worker, browser locks and signed requests run in the application.
- Automated axe checks found no serious or critical findings on the home, show guide, entry, help, seats, login, checkout, pass, operations and scanner screens. Manual screen reader usability remains a separate check.

## Contention and sustained use

`npm run test:load -- --users 500 --concurrency 100 --seconds 60` ran on loopback.

- Of 100 simultaneous requests for F04, one acquired it and 99 received a conflict. The 95th percentile was 1,156 ms.
- In a separate 500-buyer run, 100 held seats and 400 joined the queue. Hold p95 was 1,442 ms. All 100 fixture captures issued tickets for a combined ₹19,900 and the queue drained.
- Presenting each pass twice at its assigned gate produced 100 admissions and 100 repeat blocks. The 200 scan requests had a p95 of 107 ms.
- Another 1,200 reads in 60 seconds had a p95 of 37 ms. Foreign key, duplicate seat, duplicate user, ticket and admission checks stayed clean. These figures describe the emulator only.

## Deployment checks

Production build, size and isolation budgets, Wrangler dry run and `git diff --check` passed. The first release had 13,296 compressed bytes of homepage HTML, CSS and JavaScript including 814 bytes of JavaScript. Fonts and poster art are separate. Seat JavaScript was 17,835 compressed bytes. All 348 static references across 11 pages resolved.

The original Worker and public Pages hostname each passed 15 read-only checks. Both returned build `fe6ada6`, Test Mode, `PREVIEW`, closed doors and 100 free seats with none held or confirmed. The preview host refused API access with 403. A clean browser installed 15 public scanner assets, connected to live availability, preserved F04 in the native selector and opened the password-reset and Google sign-in screens. No email was sent or account selected.

## Throttled phone profile

`npm run test:profile` uses three separate Chromium contexts with caching disabled, a 390 × 844 viewport, 400 kb/s download, 400 ms latency and 4× CPU slowdown. Usable time is the later of first contentful paint and the first frame when the link is a visible hit target. The script cancels navigation.

On `fe6ada6` the link was usable after 4.71, 3.01 and 2.17 seconds. The first connection took 2.82 seconds before the browser sent its request. The first byte arrived after 3.22 seconds, already beyond the three-second action target. Mouse feedback on the mobile viewport took 201, 147 and 182 ms. A separate touch test found that some presses showed no change until release. The follow-up profile uses touch input instead of a mouse on a mobile viewport.

## Current production follow-up

[Build e963c60](https://github.com/suyashcodemaster/vivera/commit/e963c602c2c0878e393b87b38e92589f5ae96a32) applies the pressed state immediately and clears it on release, pointer cancellation, leaving the target or leaving the page. The normal link continues to support keyboard activation. Nine focused Windows browser tests passed. [Linux CI](https://github.com/suyashcodemaster/vivera/actions/runs/52758273499) passed 20 unit, 21 Worker and 95 browser cases plus the load, build, budget and Wrangler dry-run checks. The four exclusions are the same two Chromium simulations on each other engine.

Cloudflare Pages `d91d871f` and Worker `f53b8cc3-e809-4cf7-873d-597c31cf47b0` each passed all 15 read-only smoke checks. Both hosts returned Test Mode, closed doors, `PREVIEW`, 100 free seats, zero holds and zero bookings. The preview host blocked the API. All 348 static references resolved. The homepage now contains 13,478 compressed bytes of HTML, CSS and scripts including 942 bytes of JavaScript.

Under the same 400 kb/s, 400 ms, 4× CPU profile, three local visits reached the link in 2.43, 2.09 and 2.02 seconds. The public visits reached it in 4.44, 3.48 and 1.94 seconds. Touch feedback took 13, 17 and 22 ms. All three reached the action before the artwork arrived. Layout shift was under 0.002 in each. **Two visits missed the three-second target.** The first connection completed in 2.82 seconds and its first byte arrived at 3.22 seconds. A second batch with resource timings reached the link in 2.23, 1.81 and 2.16 seconds. First bytes arrived at 0.47–0.53 seconds, the last blocking stylesheet completed at 1.47–1.66 seconds and the poster at 4.05–4.14 seconds. Overall four of six public visits met the loading target. All six met the 100 ms feedback target. These are synthetic measurements from one machine. Keep `npm run test:profile` separate from correctness tests and repeat on a representative venue connection.

## Controlled rehearsal still needed

1. Confirm the actual auditorium entrance, set times, artist details, gate staffing and help desk. The directions link searches the configured venue. An exact door pin has not been verified.
2. Exercise real Google and email sign-in, mailbox verification, reset and session expiry with authorized accounts. Keep credentials and email links outside this repository.
3. During an authorized Test Mode sales window, exercise failure, success, browser closure and refund. Check delivery in Razorpay, ticket recovery, totals and the existing Worker webhook. No real-money flow is supported.
4. Rehearse with two actual gate phones, dim light, saved passes, airplane mode, charging and restart. Verify exclusive custody and signed return before enabling offline gates. Desktop WebKit cannot certify iPhone Safari behavior. Follow the [gate runbook](gate-runbook.md). Never finalize production sales for a drill.

[Previous verification record](https://github.com/suyashcodemaster/vivera/blob/38641d9/docs/verification.md)
