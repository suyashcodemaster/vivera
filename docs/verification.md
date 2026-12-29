# Release verification

Application commit [e04eddb](https://github.com/suyashcodemaster/vivera/commit/e04eddbeb75aba6be5d1f34e7bbb463e0e8d6d3a) completed the 29–30 December 2026 release checks. The local environment was Windows with Node 24.19.0, Playwright Chromium, Wrangler 4.177.0 and Vitest 4.1.0.

## Automated checks

| Command | Result |
| --- | --- |
| `npm run check` | Astro checked 36 files with zero errors, warnings or hints. Both TypeScript projects and Prettier passed. |
| `npm run test:unit` | 16 passed in 5 files |
| `npm run test:worker` | 11 passed in 6 files |
| `npm run test:e2e` | 20 passed, including axe scans on home, show guide, entry, help, seats and sign-in. No serious or critical axe violations were found on these pages. |
| `npm run test:load -- --users 500 --concurrency 100` | 100 requests for F04 resulted in one hold and 99 conflicts. The 500-buyer run reached 100 seats and 400 queued. It issued 100 tickets representing ₹19,900 in fixture payments. |
| `npm run build` and `npm run budget` | Passed production build, isolation and size limits |
| `npx wrangler deploy --dry-run --outdir .wrangler/check` | Passed with the existing event object, three rate limits and the public origin |
| `npm run smoke` | 14 of 14 read-only checks passed on each of the public and original hosts after propagation |

The load test ran locally. It found 100 seeded seats and zero foreign-key violations, duplicate seats, duplicate users, missing confirmed tickets, invalid active tickets or bad admissions. This checks correctness under contention. It does not measure Cloudflare production capacity.

Browser coverage includes zero-JavaScript rendering, narrow layouts, reduced motion, a pausable marquee, stable seat targets during pointer motion, calendar and gate links, slow and failed availability reads, login with a selected seat, the two-buyer race, duplicate-proof order retries, a failed and retried checkout, QR issue, repeat-scan blocking and staff authorization. Payment and identity flows in this suite use local fixtures.

The Linux run for `609233b` caught a checkout navigation race. Both a live account update and the verification response could navigate to the pass. Build `e04eddb` uses a single redirect. The regression test delays verification until the first navigation is underway and asserts one pass document request. The test now controls the WebSocket message directly to avoid browser evaluation during navigation. The delayed-reply case passed five consecutive runs and the full suite.

## Compressed entry sizes in bytes

| Page | HTML | CSS | JS | Total |
| --- | ---: | ---: | ---: | ---: |
| `/` | 5,645 | 6,837 | 814 | 13,296 |
| `/night` | 2,327 | 4,934 | 280 | 7,541 |
| `/entry` | 2,317 | 4,934 | 280 | 7,531 |
| `/help` | 2,833 | 4,934 | 280 | 8,047 |
| `/login` | 2,983 | 6,939 | 14,338 | 24,260 |
| `/seats` | 1,766 | 6,939 | 17,500 | 26,205 |
| `/checkout` | 850 | 6,939 | 17,105 | 24,894 |
| `/ticket` | 1,739 | 6,939 | 15,734 | 24,412 |
| `/ops` | 838 | 4,579 | 15,962 | 21,379 |
| `/scan` | 817 | 4,102 | 12,916 | 17,835 |

These are the HTML and directly linked first-party styles and scripts in `bundle-report.json`. Fonts, responsive images, module dependencies and lazy vendor libraries are separate. The WebP poster is 79,044 bytes at 640 px or 227,502 bytes at 1120 px. The homepage makes no API requests. These sizes are not a measured page-load duration.

## Mobile image delivery

The first mobile audit picked the 227,502-byte desktop image on a 412-pixel screen. The deployed picture now explicitly selects the 79,044-byte asset on screens up to 540 CSS pixels wide, saving 148,458 bytes per cold image request. The public browser test checks the actual network requests at 320, 390 and 412 CSS pixels, including a 1.75 device pixel ratio at 412. The test also checks the accessible names for both seat links.

Three Lighthouse 13.9.1 mobile lab runs of the deployed homepage on `2cf2f8a` scored 97, 100 and 100 for performance. Accessibility, best practices and SEO scored 100 in each run. Median largest contentful paint was 1.43 seconds with zero layout shift. Median transfer was 156,012 bytes. The subsequent changes fixed checkout navigation and the homepage canonical URL. All 333 internal references across 11 built pages resolved and the homepage CSS, JS and artwork were unchanged.

## Live verification

- [Cloudflare Pages](https://vivera.pages.dev) serves production deployment `07952020`. The Worker version is `8090d430-43ed-462d-8458-6f98955cd4ba`. Both health checks returned build `e04eddb` and Test Mode. The deployment-specific preview host returned HTTP 403 for the booking API.
- The HTTPS checks cover health, availability, JSON 404, blocked local endpoints, unauthorized personal and organizer endpoints, security headers, production login and checkout bundles, calendar and homepage links.
- Desktop and narrow-screen checks on the public hostname showed live availability with 100 free, zero held and zero booked. The F04 preview showed Gate 2 and continued to sign-in without creating a hold. Google sign-in reached the Google identifier page. No account was selected.
- When reserving the hostname, Wrangler delegated a Pages command to Workers and published a local frontend for about a minute. The production Worker had no local fixture handlers. The prior version was restored and all 11 previous smoke checks passed. The local build is now isolated and both releases check their assets. During the final rollout one Worker check briefly saw an old sign-in asset and the Pages hostname initially timed out. Both hosts subsequently passed all 14 checks.

## Organizer rehearsal

- Validate the venue, set times, gate directions and help-desk arrangements. The poster shows a fictional performer. Confirm access to [Operations](https://vivera.pages.dev/ops) with the organizer account.
- When ready for a controlled sales opening, run one successful and one failed Razorpay Test Mode flow and check the signed webhook, pass, recovery and totals. Keep the existing Worker webhook URL unchanged.
- Test a saved pass on a physical phone, including airplane mode, and verify the assigned gate admits it exactly once. Rehearse offline custody separately before enabling it.

[Earlier verification evidence and fixes](https://github.com/suyashcodemaster/vivera/blob/b00bf27/docs/verification.md) are retained in Git history.
