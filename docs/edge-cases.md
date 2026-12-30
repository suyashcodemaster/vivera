# Vivera Edge-Case Matrix

| Edge case | Enforcement | Verification target |
|---|---|---|
| 100 concurrent users request F04 | SQLite partial unique index `one_seat` + single DO transaction | `tests/worker/claims.test.ts`, `scripts/load.mjs` Scenario 1 |
| Two simultaneous holds from one UID | SQLite partial unique index `one_person` | `tests/worker/claims.test.ts` |
| 500 users contend across 100 seats | Explicit queue opt-in, centre-first promotion on release, `SOLD_OUT` sweep at 100 confirmed | `scripts/load.mjs` Scenario 2 |
| Expired hold with vs without open order | Without order -> `EXPIRED`; with order -> `CHECKING` up to `untilMs + 90_000` | `tests/worker/payments.test.ts`, `tests/worker/alarms.test.ts` |
| Ambiguous `POST /orders` timeout | Transition to `UNKNOWN` -> `GET /orders?receipt=...` exact match (never blind second POST) | `tests/worker/payments.test.ts` |
| Partial-second webhook timestamp | `(event_s + 1) * 1000 <= untilMs`; rejects before-order and future anomalies | `tests/unit/clock.test.ts`, `tests/worker/payments.test.ts` |
| Duplicate webhook same/different digest | Same `eid` + digest -> 204 noop; different digest -> quarantined `REVIEW` + case | `tests/worker/payments.test.ts` |
| Late capture after release | Queues single `PENDING` refund (`X-Refund-Idempotency`); never issues ticket | `tests/worker/payments.test.ts` |
| Refund timeout after provider dispatch | Checks `/payments/{pid}/refunds` by receipt before any retry | `tests/worker/payments.test.ts` |
| Refund after admission or during offline loan | Revokes ticket, keeps claim `CONFIRMED` blocking resale, opens supervisor case | `worker/payments.ts` |
| Partial refund on issued pass | Blocks entry with `REVIEW`, retains seat, opens `PARTIAL_REFUND` case | `worker/payments.ts`, `worker/gate.ts` |
| Wrong-gate or tampered QR prefix | Tampered prefix fails HMAC -> `INVALID`; valid wrong gate -> `WRONG_GATE`, pass unused | `tests/worker/entry.test.ts` |
| Repeat scan / dropped reply / desk race | Same `eid` replays (`replay: true`); new `eid` logs `ALREADY`; 3+ in 60s opens `REPEAT_SCAN` case | `tests/worker/entry.test.ts`, `tests/e2e/gate.spec.ts` |
| Domain lookalike / subdomain / unverified | Exact equality after last `@`; `email_verified === true` required | `tests/unit/domain.test.ts`, `tests/worker/roles.test.ts` |
| Policy change while OPEN or active claims | Blocked with `POLICY_FROZEN`; `ifRev` prevents stale overwrites | `tests/worker/roles.test.ts` |
| CSV formula injection | Neutralizes leading `=`, `+`, `-`, `@`, control chars with `'` | `tests/unit/domain.test.ts`, `tests/unit/ledger.test.ts` |
| Offline scanner gap / double loan / lock | Unique `gate_lock` index, contiguous `seq` check, `GATE_LOCKED` on server while loaned | `tests/worker/custody.test.ts` |
| Interrupted order POST | Record dispatch before leaving SQLite. Recover by exact receipt, retry creation only after a definite throttle rejection | `tests/worker/payment-races.test.ts` |
| Provider response arrives after hold or cutoff | Use payment response time for observation and commit time for final eligibility. Recheck expired orders at 15 minutes, 6 hours, 24 hours and 72 hours after cutoff | `tests/worker/payment-races.test.ts` |
| Closed checkout or refunded pass | Authenticate raw webhook bytes, reconcile provider data, quarantine bad account and suppress refunded QR even after replay | `tests/e2e/webhooks.spec.ts` |
| Gate setup, reloading, lost return reply | Preserve the original setup key and PIN, lock on loss of persistence, retry signed return only for the exact final sequence | `tests/e2e/offline.spec.ts` |
| Cross-origin mutation / missing `X-Vivera` | Rejected 403 before DO call | `worker/index.ts` |
| Network outage or quota failure | Static pages remain accessible; seats never claim "sold out" offline | `src/islands/SeatPicker.tsx`, `src/client/live.ts` |
