# Vivera Gate & Exception Runbook

## Gate Split

- **Gate 1:** Rows **A–E** (seats 01–50).
- **Gate 2:** Rows **F–J** (seats 51–100).
- Each volunteer signs in once via `/login`, then an admin assigns their verified UID to Gate 1 or Gate 2 under `/ops?tab=settings`. Gate staff cannot access `/ops`, transactions, CSV exports, or attendee emails.

## Online Scanning (`/scan`)

1. Open `/scan` over HTTPS on the assigned device.
2. Tap **Start rear camera** and grant camera permission. (If denied or unavailable, use the manual QR fallback or send the guest to the help desk.)
3. Hold the attendee's saved PNG or screen QR steady inside the square.
4. Read the fixed result band (never rely on color alone):
   - **ADMIT (✓):** Welcome guest inside, tap **Next guest**.
   - **WRONG GATE (↪):** Direct guest to the shown gate. The pass remains unused.
   - **ALREADY USED (✕):** Do not admit a second person. Check the first admission time and summon the gate supervisor if disputed.
   - **INVALID (!):** Not a valid Vivera QR. Send guest to help desk.
   - **REVOKED (✕):** Pass was refunded and invalidated. Do not admit.
   - **DESK REVIEW (?):** Partial refund or mismatch detected. Send guest to help desk.
   - **DOORS CLOSED (■):** Wait for organizer to toggle doors open in `/ops`.
   - **GATE LOCKED (⊘):** An offline scanner currently holds exclusive custody of this gate.
   - **NO CONNECTION (⚠):** Ask whether the guest already walked through before tapping **Retry same scan** (reuses the same `eid` so a recovered reply shows `REPLAY` and never double-counts).

## Dead Phone / Desk Redemption (`/ops`)

- Attendees with a dead battery or denied camera visit the organizer help desk beside Gate 1.
- Admin verifies account and payment in person without recording ID document numbers.
- Use **Supervised desk redemption** in `/ops` (`Overview` tab) with the 10-character lookup reference, gate, verified checkbox, and short reason. This uses the exact same atomic single-use admission path as camera scans.
- Never admit by name, lookup reference alone, or a payment screenshot alone.

## Disputed / Copied QR

- Do not admit a second person or auto-ban the buyer.
- Open an `ENTRY_DISPUTE` case via `/ops` (or `POST /api/admin/cases`), verify actual passage and identity with the gate lead, and record the resolution note.

## Optional Dedicated Offline Scanner Custody (`OFFLINE_GATES=true`)

- Disabled by default (`OFFLINE_GATES=false`). Enable only after a two-device physical rehearsal.
- Prerequisites: sales set to `FINAL`, doors `OPEN`, zero open payment/seat conflicts for that gate.
- Only one scanner may hold custody of a gate at a time. Server-side online and desk scans for that gate return `GATE_LOCKED` until the device seals its ledger, syncs every contiguous event, and submits a signed return matching `finalSeq`.
- Limit to explain clearly: a static copied QR is still authentic, and offline mode works safely only because exactly one device owns admission authority for each gate.
