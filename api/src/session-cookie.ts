import { SESSION_TTL_SECONDS } from './session';

/**
 * The session cookie.
 *
 * The web build kept its session token in localStorage, where any script on the page
 * can read it. The token now travels in an httpOnly cookie the Worker sets, and the
 * page keeps only non-secret metadata (signed in, which account) in sessionStorage.
 *
 * The shape is decided by configuration, never by the request. An earlier version of
 * this file read the request's own scheme and switched to a weaker cookie when it saw
 * http - the classic downgrade shape: whatever an intermediary or a proxy in front of
 * the Worker does to a request would decide how strong the cookie is. The mode now
 * comes from `APP_ENV` (wrangler.jsonc, set to "production"), and only the exact
 * value "development" relaxes anything. Absent, "production" or a typo all mean
 * production, because the safe reading of a missing setting is the strict one.
 *
 * Production:
 *   - the name is `__Host-session`, which a browser only accepts with Secure, Path=/
 *     and no Domain - so no sibling host can set or overwrite it, and it never
 *     travels over plain http;
 *   - over a request that is not https the cookie is not set at all. Setting a weaker
 *     one instead would silently downgrade the very thing this change is for.
 * Development (APP_ENV=development):
 *   - the name is `session` without Secure, because a browser refuses both `__Host-`
 *     and Secure over the http a local dev server speaks.
 */
export const HOST_SESSION_COOKIE = '__Host-session';
export const DEV_SESSION_COOKIE = 'session';

export const SESSION_COOKIE_MAX_AGE = SESSION_TTL_SECONDS;

export type CookieMode = 'production' | 'development';

/** "development" and only that; everything else is production. */
export function cookieMode(env: { APP_ENV?: string }): CookieMode {
  return (env.APP_ENV ?? '').trim() === 'development' ? 'development' : 'production';
}

export function sessionCookieName(mode: CookieMode): string {
  return mode === 'production' ? HOST_SESSION_COOKIE : DEV_SESSION_COOKIE;
}

/**
 * The token from the `Cookie` header, or null.
 *
 * Only the one name is read for the mode: on production a cookie called `session` is
 * a name nothing set, and trusting it would be a way to sneak a token past the
 * `__Host-` contract.
 */
export function readSessionCookie(request: Request, mode: CookieMode): string | null {
  const raw = request.headers.get('cookie');
  if (!raw) return null;
  const wanted = sessionCookieName(mode);
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== wanted) continue;
    const value = part.slice(index + 1).trim();
    if (value === '') return null;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

/** The `Set-Cookie` value that plants a token. */
export function sessionCookie(mode: CookieMode, token: string): string {
  const parts = [`${sessionCookieName(mode)}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly'];
  if (mode === 'production') parts.push('Secure');
  parts.push('SameSite=Lax', `Max-Age=${SESSION_COOKIE_MAX_AGE}`);
  return parts.join('; ');
}

/**
 * The `Set-Cookie` value that clears it.
 *
 * Same name, same Path, same Secure flag: a browser only replaces a cookie with one
 * that matches on name, domain and path, and dropping Secure here would leave the old
 * one in place.
 */
export function clearedSessionCookie(mode: CookieMode): string {
  const parts = [`${sessionCookieName(mode)}=`, 'Path=/', 'HttpOnly'];
  if (mode === 'production') parts.push('Secure');
  parts.push('SameSite=Lax', 'Max-Age=0');
  return parts.join('; ');
}

/** Whether a cookie may be written for this request at all. */
export function cookieWritable(url: URL, mode: CookieMode): boolean {
  // Production never plants a cookie over plain http: a browser would refuse the
  // Secure flag anyway, and sending a weaker one instead is the downgrade this file
  // exists to prevent. The caller answers as it would without a cookie.
  return mode === 'development' || url.protocol === 'https:';
}

/** The same response with the session cookie attached. */
export function withSessionCookie(response: Response, request: Request, mode: CookieMode, token: string): Response {
  if (!cookieWritable(new URL(request.url), mode)) return response;
  const out = new Response(response.body, response);
  out.headers.append('Set-Cookie', sessionCookie(mode, token));
  return out;
}

/** The same response with the session cookie removed. */
export function withClearedSessionCookie(response: Response, request: Request, mode: CookieMode): Response {
  if (!cookieWritable(new URL(request.url), mode)) return response;
  const out = new Response(response.body, response);
  out.headers.append('Set-Cookie', clearedSessionCookie(mode));
  return out;
}
