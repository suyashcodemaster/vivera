// The original Worker remains the sole owner of the event and payment secrets.
// Keep the browser's URL, Origin, cookie and WebSocket upgrade intact.
export function onRequest({ request, env }: { request: Request; env: { BOOKING: Fetcher } }) {
  if (new URL(request.url).origin !== 'https://vivera.pages.dev') {
    return new Response('Bookings are unavailable on preview URLs.', { status: 403 });
  }
  return env.BOOKING.fetch(request);
}
