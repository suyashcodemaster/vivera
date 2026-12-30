# Vivera Gate & Exception Runbook

## Gate Split

- **Gate 1** covers Rows **A–E** (seats 01–50).
- **Gate 2** covers Rows **F–J** (seats 51–100).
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

## Dedicated offline gate

Keep `OFFLINE_GATES=false` until the organizer completes a physical rehearsal on the actual two gate phones. Online scanning stays available independently. An offline scanner is a dedicated browser profile that takes sole responsibility for one entrance for up to four hours. A switch to airplane mode on an ordinary scanner cannot start this process.

1. Charge both phones and prepare power banks. Check camera focus, free storage and automatic date and time. Enable the device screen lock. Use the same HTTPS host and normal browser profile for the entire shift. Never clear site storage, use private browsing or share the profile.
2. After all purchases settle and the organizer intentionally finalizes sales and opens doors, clear unresolved payment cases for the gate. **FINAL is irreversible.** Keep the other gate available while the supervisor checks this one. Do not finalize sales just to test the scanner.
3. The organizer signs in at `/scan`, selects the entrance and chooses **Prepare Gate**. Set and repeat a 6–12 digit PIN, grant persistent storage and camera access, then download the list. Wait for **Organizer signed out**. If the connection fails, use **Resume setup** on that phone. The second tab is intentionally blocked. Never attempt to replace an uncertain assignment.
4. Unlock with the PIN. Check the gate number and **OFFLINE CUSTODY** label. The same local list is authoritative with or without Wi-Fi. A green verdict follows the durable write. Lock before handing the device to another operator. Backgrounding or reopening the scanner requires the PIN again. Check the pending count at handover.
5. For a lost online response, check actual passage and retry the same scan. After refreshing the same tab, present the original QR again. **REPLAY** is a previous decision. Never admit a second person based on it. A new tab or a lost browser session may lack that recovery detail. Use the desk for disputed passage.
6. To upload, lock the scanner, reconnect and sign in on the same device as the enrolling organizer. Wait for sync or press **Sync scan records**. Investigate conflicts in Operations. To continue the shift, sign out for gate staff. To end it, select **Seal and return gate** then **Confirm signed return**. This permanently stops local admissions. After a lost reply retry the return from that phone. Keep the phone until server confirmation.
7. If storage, time, version or key checks fail, or the phone is lost or damaged, stop passage and contact the supervisor. Neither expiry nor a dead battery releases the server lock. Keep doors physically staffed during an emergency closure. Any refund after the gate list was frozen needs direct communication to the gate.

Important limit — a static copied QR is still authentic, and offline mode works safely only because exactly one device owns admission authority for each gate.
