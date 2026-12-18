/**
 * Cache policy for the API.
 *
 * The wallet, the notifications and the admin block are per-account. A shared
 * cache serving one customer's wallet to another is the worst failure this
 * product can have, so every response the Worker produces is marked private and
 * not storable, and `Vary` names the header that distinguishes one caller from
 * another.
 *
 * Nothing is public today: the market feed the app reads is a static file on
 * GitHub Pages, which is public by design and cached there, not here. A future
 * public market route would have to opt out of this on purpose, in one visible
 * place, with its own short max-age.
 */

export const PRIVATE_CACHE = 'private, no-store, max-age=0';

/**
 * The header a route uses to say "this answer is the same for everybody, cache it
 * for N seconds". Nothing else may opt out, and the marker never reaches the
 * client: it is read here, turned into a real Cache-Control, and deleted.
 *
 * The market feed is the one route that sets it. Without this the wrapper below
 * overwrote the feed's own `public, max-age=300` with `private, no-store`, so a
 * public route that reads 4000 rows was cached nowhere and every landing-screen
 * open was a database query.
 */
export const PUBLIC_CACHE_HEADER = 'x-cache-policy';

export function applyCachePolicy(response: Response): Response {
  const headers = new Headers(response.headers);
  const declared = (headers.get(PUBLIC_CACHE_HEADER) ?? '').trim();
  headers.delete(PUBLIC_CACHE_HEADER);
  if (declared.startsWith('public')) {
    // The route's own policy, and no Pragma: this one may be stored by a cache.
    headers.set('Cache-Control', declared);
    headers.delete('Pragma');
  } else {
    headers.set('Cache-Control', PRIVATE_CACHE);
    headers.set('Pragma', 'no-cache');
  }

  const vary = new Set(
    (headers.get('Vary') ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );
  vary.add('Origin');
  vary.add('Authorization');
  // The session now travels in a cookie too, and two callers differ by it just as
  // they differ by their header.
  vary.add('Cookie');
  headers.set('Vary', [...vary].join(', '));

  // A 304 carries no body; re-wrapping it keeps the headers and the status.
  return new Response(response.body, { status: response.status, headers });
}
