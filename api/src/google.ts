import { ApiError } from './errors';
import { b64urlDecode, b64urlEncode } from './session';
import { utf8 } from './http';

export interface GoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
}

interface Jwk {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
  alg?: string;
}

interface GoogleClaims {
  iss?: string;
  aud?: string;
  sub?: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  exp?: number;
  iat?: number;
  nbf?: number;
}

const DEFAULT_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const CLOCK_SKEW_SECONDS = 300;
const KEY_CACHE_MS = 60 * 60 * 1000;

/** Per-isolate cache. Keys are public; an isolate restart simply refetches. */
let keyCache: { url: string; keys: Map<string, CryptoKey>; expiresAt: number } | null = null;

/**
 * When the cache was last dropped for an unknown key id. An unknown kid used to
 * clear the cache and call Google again, twice per request, with no ceiling: one
 * unauthenticated caller could make the Worker hammer Google. Now at most one
 * forced refresh a minute, and never more than one per request.
 */
let lastForcedRefreshAt = 0;
const FORCED_REFRESH_MIN_MS = 60_000;

/** Tests only: forget cached keys between cases. */
export function __resetKeyCache(): void {
  keyCache = null;
}

async function loadKeys(url: string, fetchImpl: typeof fetch, now: number): Promise<Map<string, CryptoKey>> {
  if (keyCache && keyCache.url === url && keyCache.expiresAt > now) return keyCache.keys;

  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { accept: 'application/json' } });
  } catch {
    throw new ApiError(503, 'google_keys_unreachable', 'تعذّر التحقق من حساب جوجل الآن.');
  }
  if (!response.ok) {
    throw new ApiError(503, 'google_keys_unreachable', 'تعذّر التحقق من حساب جوجل الآن.');
  }
  const body = (await response.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (!jwk.kid || jwk.kty !== 'RSA' || !jwk.n || !jwk.e) continue;
    const imported = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    keys.set(jwk.kid, imported);
  }
  if (keys.size === 0) {
    throw new ApiError(503, 'google_keys_unreachable', 'تعذّر التحقق من حساب جوجل الآن.');
  }
  keyCache = { url, keys, expiresAt: now + KEY_CACHE_MS };
  return keys;
}

export interface VerifyOptions {
  clientId: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  jwksUrl?: string;
}

/**
 * Verifies a Google ID token (RS256, signature against Google's published keys)
 * and returns the identity. This is the only place a Google token is checked;
 * everything after it uses our own cheap session token.
 */
export async function verifyGoogleIdToken(
  token: string,
  options: VerifyOptions,
): Promise<GoogleIdentity> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.now ? options.now() : Date.now();
  const now = Math.floor(nowMs / 1000);

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new ApiError(401, 'google_token_invalid', 'تعذّر التحقق من حساب جوجل.');
  }
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];

  let header: { alg?: string; kid?: string };
  let claims: GoogleClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(headerB64))) as typeof header;
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payloadB64))) as GoogleClaims;
  } catch {
    throw new ApiError(401, 'google_token_invalid', 'تعذّر التحقق من حساب جوجل.');
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw new ApiError(401, 'google_token_invalid', 'تعذّر التحقق من حساب جوجل.');
  }

  const keys = await loadKeys(options.jwksUrl ?? DEFAULT_JWKS_URL, fetchImpl, nowMs);
  const key = keys.get(header.kid);
  if (!key) {
    // A key rotation can land between fetches: drop the cache and retry, but at
    // most once a minute, so an unknown kid cannot turn into a fetch storm.
    if (nowMs - lastForcedRefreshAt >= FORCED_REFRESH_MIN_MS) {
      lastForcedRefreshAt = nowMs;
      keyCache = null;
      const refreshed = await loadKeys(options.jwksUrl ?? DEFAULT_JWKS_URL, fetchImpl, nowMs);
      const retried = refreshed.get(header.kid);
      if (retried) {
        return verifyWithKey(retried, `${headerB64}.${payloadB64}`, signatureB64, claims, options.clientId, now);
      }
    }
    throw new ApiError(401, 'google_token_invalid', 'تعذّر التحقق من حساب جوجل.');
  }
  return verifyWithKey(key, `${headerB64}.${payloadB64}`, signatureB64, claims, options.clientId, now);
}

async function verifyWithKey(
  key: CryptoKey,
  signed: string,
  signatureB64: string,
  claims: GoogleClaims,
  clientId: string,
  now: number,
): Promise<GoogleIdentity> {
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlDecode(signatureB64),
    utf8(signed),
  );
  if (!valid) throw new ApiError(401, 'google_token_invalid', 'تعذّر التحقق من حساب جوجل.');

  const issuer = claims.iss;
  if (issuer !== 'accounts.google.com' && issuer !== 'https://accounts.google.com') {
    throw new ApiError(401, 'google_token_invalid', 'تعذّر التحقق من حساب جوجل.');
  }
  if (claims.aud !== clientId) {
    throw new ApiError(401, 'google_token_wrong_audience', 'هذا التطبيق غير مصرّح له بهذا الحساب.');
  }
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS <= now) {
    throw new ApiError(401, 'google_token_expired', 'انتهت صلاحية تسجيل الدخول، حاول من جديد.');
  }
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_SECONDS > now) {
    throw new ApiError(401, 'google_token_invalid', 'تعذّر التحقق من حساب جوجل.');
  }
  // A token that is not valid yet is not valid now. `nbf` was never read, so a
  // token minted with a start time in the future was accepted as soon as it was
  // signed. Same skew as every other time check here.
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_SECONDS > now) {
    throw new ApiError(401, 'google_token_invalid', 'تعذّر التحقق من حساب جوجل.');
  }
  if (!claims.sub || !claims.email) {
    throw new ApiError(401, 'google_token_invalid', 'تعذّر التحقق من حساب جوجل.');
  }
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  if (!verified) {
    throw new ApiError(403, 'google_email_unverified', 'حساب جوجل هذا غير مؤكّد البريد.');
  }

  return {
    sub: claims.sub,
    email: claims.email,
    emailVerified: true,
    name: claims.name ?? claims.email,
  };
}
