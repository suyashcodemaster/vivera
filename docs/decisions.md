# Vivera Architecture & Product Decisions

## Core Choices

- **Single authoritative Durable Object (`vivera-v1`, class `ViveraEvent`).** Seats, holds, FIFO queue, orders, payments, refunds, tickets, scans, admissions, loans, audit, and exception cases all live in one SQLite-backed Durable Object. Synchronous `ctx.storage.transactionSync` eliminates cross-database locking, distributed race windows, and cache-mutex staleness.
- **Cloudflare Pages and a single Worker.** The public address is `https://vivera.pages.dev`. A same-origin service binding routes API requests to the original Worker. The booking records, payment webhook and QR key stay in place. Deployment previews have no access through this binding.
- **Static Astro + Preact islands.** Public pages ship static HTML, CSS, native navigation and lightweight motion. The poster and schedule stay usable without JS. Interactive pages mount only the island they need, lazy-loading Firebase, Razorpay Checkout, `qrcode`, `jsqr`, and `idb` strictly where required.
- **Demand handling (Model B).** First eligible transaction serialized at the object wins a free seat for exactly 300 seconds. Once every seat is held or confirmed, an opt-in FIFO waitlist allocates released seats automatically in `seq` order (centre-first ordering on simultaneous releases).
- **Exact identity domain equality.** Firebase Spark handles Google and verified email/password. Production verifies RS256 ID tokens against Google's cached x509 certs via `jose` and rechecks account status via `accounts:lookup`. When a domain restriction is set (e.g., `vitstudent.ac.in`), matching uses exact equality after the last `@`.
- **Test Mode only.** `RAZORPAY_KEY_ID` must begin with `rzp_test_`; live keys are rejected at build, boot, and release. Server-only HMAC verification uses Web Crypto `subtle.verify` on decoded bytes.
- **90-second non-payable verification window.** When a 300-second hold lapses with an exposed or possibly created order, the seat transitions to `CHECKING` until `untilMs + 90_000`. Timely submission proof (`checkout`, `fetch`, or signed webhook with `(event_s + 1) * 1000 <= untilMs`) can still confirm the ticket; unproven late captures are automatically queued for a single idempotent refund.
- **Two gates, single-device offline custody (opt-in).** Gate 1 handles rows A–E (seats 1–50); Gate 2 handles rows F–J (seats 51–100). `OFFLINE_GATES` defaults to `"false"`. When explicitly enabled on a finalized event, one dedicated device can check out an exclusive gate snapshot with an on-device non-extractable ECDSA P-256 key, RFC 8785 canonical JSON signatures, Web Locks single-tab guard, strict IndexedDB durability, and contiguous sequence sync prior to sealed return.

## Explicitly Left Out

- Public queue/payment simulator, paid waiting room, or artificial delays
- WebGL, video backgrounds, intro gates, loading percentages, or chained page transitions
- Chart libraries, fraud scoring, automatic bans, or custom role builders
- ID photo uploads, rotating QR codes, or uncontrolled offline green screens
- Any second authoritative database or third-party QR/analytics service
