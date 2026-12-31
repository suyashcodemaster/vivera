# Vivera · 100 seats, one night

[Explore the concert](https://vivera.pages.dev) · [Preview seat F04](https://vivera.pages.dev/seats?seat=F04) · [Open your pass](https://vivera.pages.dev/ticket)

Vivera handles reserved seating for a 100-seat concert, from picking a ₹199 seat to scanning a pass at the door. Razorpay runs in **Test Mode**. No real money changes hands.

## From the poster to the front door

**Plan the night.** The interactive [show guide](https://vivera.pages.dev/night) connects set times, a downloadable calendar and [gate directions](https://vivera.pages.dev/entry). Astro renders the schedule as static HTML. Preact adds interactive controls where needed, so browsing the poster never loads the payment or scanner libraries.

**Pick a seat together.** Share a link to F04 and a friend can see its row, position relative to the stage and assigned gate. Opening the link leaves the seat available. WebSockets deliver live updates, and the browser checks revision numbers so a slow response can’t overwrite newer availability.

**Reserve fairly.** What if two people choose F04 at the same time? A Cloudflare Durable Object checks availability and records the hold in one SQLite transaction. One buyer gets five minutes to pay. When the room fills, guests can join a first-in, first-out waitlist for released seats.

**Recover from an interrupted payment.** Firebase ties the booking to a verified account. Retrying checkout reuses the original order. If a hold expires while payment is uncertain, Vivera pauses further payment attempts for up to 90 seconds while it checks for confirmation from Razorpay.

**Check in once.** Guests can save their QR pass as an image. The [gate scanner](https://vivera.pages.dev/scan) checks the assigned entrance and flags repeat scans. In [Operations](https://vivera.pages.dev/ops), organizers can monitor holds, bookings and admissions, assign staff, settle entry disputes and reconcile payments. A dedicated gate phone can also take exclusive responsibility for its entrance during an outage, then sync its signed scan history. This mode stays off until the organizer rehearses it.

## Verify the booking flow

Public sales are in preview. **Invited reviewers can book entirely in their browser.** Open the private link supplied by the organizer, sign in, hold a seat and complete Razorpay Test Mode checkout. Open **Operations** to find your payment and open the test doors. In **Scanner**, scan your saved pass, then try it again. The dashboard should show one admission. The [reviewer guide](docs/provider-verification.md) covers payment retries, camera and single-device testing. Reviewers share a separate 100-seat room. Its QR passes cannot admit anyone to the public event.

In a local load test, 100 simultaneous requests for F04 produced one hold and 99 conflicts. In a separate run with 500 buyers, 100 got seats and 400 joined the queue. Database checks found no duplicate seats, duplicate buyers or invalid admissions. [See the verification results](docs/verification.md).

## Future scope

The goal is to grow Vivera into a ticketing platform where any event organiser can publish events and set the seating capacity and layout for each venue. Interactive venue maps would let guests explore sections, compare seats and see how close they are to the stage before booking.

## Run locally

Use Node.js 24.19.0. Local test accounts and simulated payments work without API keys.

```sh
npm ci
npm run dev
```

Open [localhost on port 8787](http://127.0.0.1:8787). Run `npm run check` for type and formatting checks.

[Architecture decisions](docs/decisions.md) · [Booking edge cases](docs/edge-cases.md) · [Testing and deployment](docs/deployment.md) · [Gate runbook](docs/gate-runbook.md)
