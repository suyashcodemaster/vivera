// Only the URL selects the UI. The Worker validates the invitation separately
// on every request, including WebSocket upgrades.
export const reviewing =
  typeof window !== 'undefined' && !!window.location.pathname?.startsWith('/review/');

export function bookingPath(path: string): string {
  return reviewing ? '/review' + path : path;
}

export function bookingApi(path: string): string {
  return reviewing && path.startsWith('/api/') ? '/api/review/' + path.slice(5) : path;
}
