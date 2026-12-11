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

export function applyCachePolicy(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', PRIVATE_CACHE);
  headers.set('Pragma', 'no-cache');

  const vary = new Set(
    (headers.get('Vary') ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );
  vary.add('Origin');
  vary.add('Authorization');
  headers.set('Vary', [...vary].join(', '));

  // A 304 carries no body; re-wrapping it keeps the headers and the status.
  return new Response(response.body, { status: response.status, headers });
}
