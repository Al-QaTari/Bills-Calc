import { allowedOrigins } from './cors';
import { cookieMode, readSessionCookie, type CookieMode } from './session-cookie';

/**
 * The CSRF gate a cookie needs and a bearer header did not.
 *
 * A browser never attaches an `Authorization` header to a request another site
 * caused, so the bearer token could not be ridden. A cookie is attached automatically,
 * which is exactly what makes it a CSRF target: another site can make the browser send
 * a POST that arrives already authenticated.
 *
 * Three things keep that closed, in order of strength:
 *   1. `SameSite=Lax` on the cookie, so a cross-site POST does not carry it at all.
 *   2. The `__Host-` prefix, so no sibling host can plant or overwrite it.
 *   3. This check: every unsafe request that would be authenticated by the cookie must
 *      carry an `Origin` (or a `Referer` when a client omits Origin) naming an origin
 *      this API serves. SameSite is a browser's promise; this is the Worker's own.
 *
 * What is deliberately NOT checked:
 *   - a request with an `Authorization` header. The browser does not add one, so
 *     there is nothing to ride, and refusing it would break the Android APK, the
 *     scheduled workflows and any service caller - none of which send an Origin.
 *   - a request with no session cookie. There is no ambient credential, so there is
 *     no CSRF: that is the login POSTs and every public route.
 *   - safe methods. GET, HEAD and OPTIONS change nothing, and a cross-site top-level
 *     GET can read nothing back.
 * The decision is one question - is this request authenticated by the cookie - and
 * nothing about the scheme. An earlier version skipped the check on a request that
 * looked like plain http, which is the same downgrade shape as a weaker cookie: what
 * a request looks like must never decide whether it is checked.
 */

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface OriginVerdict {
  /** Whether the gate applies to this request at all. */
  checked: boolean;
  /** The origin (or referer origin) seen, for the log and for the tests. */
  origin: string | null;
  /** Why it was refused: missing, unreadable or not allowed. */
  problem: 'origin_missing' | 'origin_not_allowed' | null;
}

export function originVerdict(request: Request, allowed: string[], mode: CookieMode): OriginVerdict {
  const method = request.method.toUpperCase();
  if (!UNSAFE_METHODS.has(method)) return { checked: false, origin: null, problem: null };
  if ((request.headers.get('authorization') ?? '').trim() !== '') {
    return { checked: false, origin: null, problem: null };
  }
  if (readSessionCookie(request, mode) === null) return { checked: false, origin: null, problem: null };

  const origin = request.headers.get('origin');
  if (origin !== null && origin !== '') {
    return {
      checked: true,
      origin,
      problem: allowed.includes(origin) ? null : 'origin_not_allowed',
    };
  }

  // A client that sends no Origin may still send a Referer; its origin is the same
  // answer. An opaque referer ("null") or one that does not parse is a refusal.
  const referer = request.headers.get('referer');
  if (referer !== null && referer !== '') {
    try {
      const fromReferer = new URL(referer).origin;
      return {
        checked: true,
        origin: fromReferer,
        problem: allowed.includes(fromReferer) ? null : 'origin_not_allowed',
      };
    } catch {
      return { checked: true, origin: referer, problem: 'origin_not_allowed' };
    }
  }

  return { checked: true, origin: null, problem: 'origin_missing' };
}

/** Convenience for the router: the verdict against the environment's own list. */
export function originVerdictFor(request: Request, env: { ALLOWED_ORIGINS?: string; APP_ENV?: string }): OriginVerdict {
  return originVerdict(request, allowedOrigins(env), cookieMode(env));
}
