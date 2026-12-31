# Verify Vivera without opening sales

[Public site](https://vivera.pages.dev) · [Seat availability](https://vivera.pages.dev/api/availability) · [Build and Test Mode](https://vivera.pages.dev/api/health) · [CI results](https://github.com/suyashcodemaster/vivera/actions/workflows/ci.yml)

**Public sales are in preview.** Test Mode prevents money moving. A successful checkout still creates a seat reservation and a pass in whichever inventory handled it. The hosted checks used separate inventory so the public event stayed empty.

## Book with a private invitation

1. Open the complete link from the organizer in a normal browser. The invitation disappears from the address bar after use. Look for **Private review**. Each person should sign in with their own Google account or verify their email.
2. Choose any free seat and hold it. Press **Pay ₹199**. Check that Razorpay shows **Test Mode**. Use `9000090000` if a contact number is requested.
3. Choose **Netbanking** and an available bank. Allow the test bank window to open. Choose **Success** there. To test a retry first, choose **Failure** and retry during the same five-minute hold. Never enter real banking details.
4. Save the test pass as a PNG. Reload **My pass** to confirm it persists. A confirmed account can revisit its pass, with one seat per account. Compare the same seat on the [public map](https://vivera.pages.dev/seats) in a different tab.

Reviewers share a separate pool of 100 seats. Anyone with the invitation can sign in, so keep it private. Reopen the original link on another device or after seven days. Access ends at midnight IST after 20 February 2027, or sooner if revoked. No local setup, organizer credentials or API keys are needed.

## Verify operations and admission on the deployed site

After signing in through the invitation, use the **Operations** and **Scanner** links in the private navigation. For a second device, open the same full invitation and sign in there. Another invited reviewer can act as gate staff with their own account. Keep the QR private until you are ready to check in.

1. In **Operations**, search for your seat. Check the amount, gate and admission state. Download a filtered CSV if you want a record. Totals include earlier Test Mode captures and refunds.
2. Choose **Open test doors** if closed. If you try scanning while closed, expect **DOORS CLOSED**. The test doors are shared, so coordinate with other reviewers before closing them.
3. Open **Scanner**. Choose the opposite gate to the one printed on your pass. Use **Scan my pass**, **Scan saved image** with the PNG or **Start rear camera** with a pass on another screen. Expect **WRONG GATE** and no admission.
4. Choose **Next guest**, switch to the printed gate and scan again. Expect **ADMIT**. Choose **Next guest** and repeat. Expect **ALREADY USED**. A pass can be admitted only once.
5. Return to **Operations**. Check **Unique admissions**, your seat’s entry time and the recent scan history. Refresh or wait 15 seconds for another device’s changes. Close the test doors when your group finishes.

The shared dashboard shows seat-level activity without names, emails, QR codes, references or payment IDs. The invitation grants no public permissions. Reviewers cannot change sales, assign staff, reconcile money or take a gate offline. The private scanner uses the regular online admission rules with a separate signing key. Images are decoded on the device. Offline gate custody requires finalized sales, so it stays outside this shared booking exercise.

### Hosted check-in evidence

On 31 December 2026, a verified reviewer booked J10 through hosted Razorpay Test Mode. The dashboard showed the ₹199 payment. With the doors closed the scanner refused entry. With test doors open, Gate 1 redirected J10 to Gate 2. Decoding the downloaded PNG admitted the ticket there. Feeding the same image through a simulated camera stream returned **ALREADY USED**. Operations recorded one admission. Test doors were closed again. The sample stays in the review room so another reviewer can inspect the record. An admitted seat is never resold.

The public inventory remained in preview with 100 free seats and closed doors. Separately, automated browser tests booked E04 in two local inventories. Each scanner rejected the other inventory’s QR and accepted its own.

## Optional local regression checks

1. [Sign in](https://vivera.pages.dev/login?next=/seats) with your own account. Explore the seating chart and [preview F04](https://vivera.pages.dev/seats?seat=F04). Public checkout is intentionally closed.
2. To try the whole flow, use Node.js 24.19.0 in a fresh clone. Run `npm ci` followed by `npm run dev`. Open [local sign-in](http://127.0.0.1:8787/login?next=/seats), choose the Student A account and hold F04. Choose **Pay**, simulate a failure, then retry and simulate capture. The pass should show **F04 · Gate 2**. Save its PNG.
3. For an automated check, run these commands from the repository root after `npm ci`. The test server starts and stops automatically.

```sh
npx playwright install chromium
npm run test:e2e -- recover.spec.ts webhooks.spec.ts reserve.spec.ts
```

The four tests cover two buyers racing for F04, a failed attempt followed by a successful retry, concurrent confirmations opening the pass once, and a closed checkout recovered by webhook followed by refund and QR rejection. These repeatable local tests use simulated identity and payment services. They require no API keys or organizer access.

## Earlier organizer rehearsal on 31 December 2026 IST

The deployed app used the configured Firebase project and Razorpay’s hosted Test Mode checkout with its netbanking test bank. Each order was for 19,900 paise (₹199). No real funds moved.

**Firebase.** A new attendee had no Vivera session before email verification. The verification and reset emails arrived, their action codes worked, and the reset password signed in. The verified user received an eligible attendee session with a Secure, HttpOnly, SameSite=Lax host cookie. Sign-out returned the account endpoint to HTTP 401. Removing that cookie and visiting My Pass triggered a fresh Firebase exchange and restored HTTP 200. This simulated a lost cookie without waiting for natural token expiry. Google sign-in reached the existing organizer dashboard. The organizer session was signed out after checking public totals.

**F04 · failure and retry.** Closing and reopening checkout preserved the original hold deadline and order. The failed attempt left the seat held with no pass. Retrying produced one capture on the same order. Signed `payment.failed`, `payment.authorized`, `payment.captured` and `order.paid` events reached the Worker. A ₹100 refund blocked the QR. Refunding the remaining ₹99 marked the ticket revoked and the claim `VOID`, with both `refund.created` and `refund.processed` received twice. The first attempt at a full refund returned HTTP 400. Razorpay reported a ₹4.70 test fee, and the remaining refund succeeded after a second capture. The error did not identify the cause.

**D03 · signed browser callback.** With WebSocket updates paused in the browser, the returned signature matched the order and payment. `POST /api/verify` returned HTTP 200. The private ledger recorded one callback and one pass. A subsequent single ₹199 refund processed and released the seat.

**C08 · lost browser callback.** With WebSocket updates paused, the browser closed as it tried to send `/api/verify`. The request never reached the server. Signed provider events confirmed the booking. Reopening My Pass recovered C08 without another payment. For both D03 and C08 the QR decoded from the rendered canvas and the 1080 × 1600 PNG matched the issued payload exactly.

<details>
<summary>View the recovered C08 pass with the QR, reference and venue masked</summary>

![Recovered C08 pass showing Gate 1 and ₹199 captured](recovered-pass.png)

</details>

## Check the records

Razorpay’s authenticated API matched all three order receipts. The run recorded one failed attempt, three captures totalling ₹597 and three processed refunds totalling ₹398. C08 remains a ₹199 Test Mode capture in the private ledger. Its signing key is separate from the public event. The public dashboard reported **100 free, zero held, zero tickets, ₹0 gross, ₹0 refunded and zero open cases**.

For an owner-led presentation, `node scripts/check-receipts.mjs` rechecks those orders directly through read-only provider requests. It uses the owner’s ignored `.secrets.local.json` and `.secrets.rehearsal.json`, an array of `seat`, `claimId` and `orderId` records. Only ID suffixes appear in the output. Keep both files private. Reviewers can run the four tests above without these files.

The [Worker](../worker/index.ts) required the selected, verified Firebase UID, an explicit browser opt-in and a time-limited deployment. [Isolation tests](../tests/worker/rehearsal.test.ts) cover denied access, distinct inventories, altered and duplicate deliveries, and webhook routing after expiry. Both temporary settings were removed. The public Pages and Worker hosts each passed 15 read-only smoke checks, and the formerly authorized browser received HTTP 403 for the private inventory.
