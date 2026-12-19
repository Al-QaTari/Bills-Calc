import { ApiError } from './errors';
import { utf8 } from './http';

/** Seven days, then the customer signs in with Google again. */
export const SESSION_TTL_DAYS = 7;
export const SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 60 * 60;

/**
 * The device id the app sends, in one canonical form.
 *
 * The app generates it once per install and keeps it. Trimmed, capped at 64
 * characters and limited to a safe alphabet, because it ends up in a header the
 * customer's device controls and in the database. Anything absent or unusable
 * becomes null, which the device list reads as "this row predates the header" and
 * falls back to the user-agent string.
 */
export function deviceIdFrom(request: Request): string | null {
  const raw = (request.headers.get('x-device-id') ?? '').trim();
  if (raw === '') return null;
  const cleaned = raw.replace(/[^A-Za-z0-9._:-]/g, '');
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, 64);
}

export interface SessionClaims {
  /** account id */
  sub: string;
  /** session row id, so a single device can be dropped */
  sid: string;
  /** the account's session_version when the token was issued */
  sv: number;
  iat: number;
  exp: number;
}

export interface SessionKeys {
  current: { kid: string; secret: string };
  previous?: { kid: string; secret: string };
}

export function sessionKeys(env: {
  SESSION_SECRET: string; SESSION_KID?: string; PREVIOUS_SESSION_SECRET?: string; PREVIOUS_SESSION_KID?: string;
}): SessionKeys {
  return {
    current: { kid: env.SESSION_KID ?? 'v1', secret: env.SESSION_SECRET },
    previous: env.PREVIOUS_SESSION_SECRET && env.PREVIOUS_SESSION_KID
      ? { kid: env.PREVIOUS_SESSION_KID, secret: env.PREVIOUS_SESSION_SECRET }
      : undefined,
  };
}

const configuredKeys = (value: string | SessionKeys): SessionKeys =>
  typeof value === 'string' ? { current: { kid: 'v1', secret: value } } : value;

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  const binary = atob(padded + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function key(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', utf8(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

export async function signSession(
  claims: Omit<SessionClaims, 'iat' | 'exp'>,
  secret: string | SessionKeys,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<{ token: string; expiresAt: number }> {
  const exp = nowSeconds + SESSION_TTL_SECONDS;
  const payload: SessionClaims = { ...claims, iat: nowSeconds, exp };
  const signing = configuredKeys(secret).current;
  const header = b64urlEncode(utf8(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: signing.kid })));
  const body = `${header}.${b64urlEncode(utf8(JSON.stringify(payload)))}`;
  const signature = await crypto.subtle.sign('HMAC', await key(signing.secret), utf8(body));
  return { token: `${body}.${b64urlEncode(new Uint8Array(signature))}`, expiresAt: exp };
}

export async function verifySession(
  token: string,
  secret: string | SessionKeys,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<SessionClaims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  const [header, payload, signature] = parts as [string, string, string];

  let valid = false;
  try {
    const fields = JSON.parse(new TextDecoder().decode(b64urlDecode(header))) as { alg?: unknown; kid?: unknown };
    const keys = configuredKeys(secret);
    // Old no-kid sessions were issued as v1. Never try unrelated keys.
    const kid = fields.kid === undefined ? 'v1' : fields.kid;
    const selected = kid === keys.current.kid ? keys.current : kid === keys.previous?.kid ? keys.previous : undefined;
    if (fields.alg === 'HS256' && selected) {
      valid = await crypto.subtle.verify('HMAC', await key(selected.secret), b64urlDecode(signature), utf8(`${header}.${payload}`));
    }
  } catch {
    valid = false;
  }
  if (!valid) throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');

  let claims: SessionClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) as SessionClaims;
  } catch {
    throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  }
  // An empty sid used to pass: the token was accepted and every later query ran with
  // an empty session id, which matches no row and reports success. A session id has
  // to be there, and has to look like the uuid the sessions table stores.
  if (
    typeof claims.sub !== 'string' ||
    claims.sub.trim() === '' ||
    typeof claims.sid !== 'string' ||
    claims.sid.trim() === '' ||
    typeof claims.sv !== 'number'
  ) {
    throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  }
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) {
    throw new ApiError(401, 'session_expired', 'انتهت صلاحية الجلسة، سجّل الدخول من جديد.');
  }
  return claims;
}

/** One row of the sessions table, as far as the device list cares. */
export interface SessionRecord {
  id: string;
  userAgent: string | null;
  /** The device the app says it is (034); null on a row from an app without it. */
  deviceId?: string | null;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601, or null while the session is still good */
  revokedAt: string | null;
}

export interface SessionSummary {
  /** Distinct user agents among the valid sessions: what "devices" means here. */
  devicesCount: number;
  /** Valid session rows, which is a different question: one device can hold several. */
  sessionsCount: number;
}

/**
 * What the notifications block may say about devices.
 *
 * A session row is a sign-in, not a device: the same phone signing in five times
 * leaves five rows, and counting rows is how the app came to claim eight devices.
 * So the count is distinct user agents among the rows that are still valid, and
 * valid means "not revoked, and younger than the session lifetime" - the same
 * lifetime the token itself carries. Rows are kept rather than deleted on logout
 * (the previous login has to survive that), and pruned on the next sign-in.
 *
 * The rule lives here, in one place, so the test and the app agree on it.
 */
export function summarizeSessions(
  rows: readonly SessionRecord[],
  options: { currentSessionId?: string | null; now?: Date; ttlDays?: number } = {},
): SessionSummary {
  const now = options.now ?? new Date();
  const ttlMillis = (options.ttlDays ?? SESSION_TTL_DAYS) * 86_400_000;

  const valid = rows
    .filter((row) => {
      if (row.revokedAt) return false;
      const created = new Date(row.createdAt).getTime();
      return Number.isFinite(created) && now.getTime() - created < ttlMillis;
    })
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  // A device is the id the app generates (034) when the row carries one, and the
  // browser string when it does not. Two phones of the same model used to count as
  // one device here for the same reason they were one row in the list.
  const devices = new Set(
    valid.map((row) => (row.deviceId ?? '').trim() || (row.userAgent ?? '').trim() || 'unknown'),
  );

  // No last-login here on purpose. It used to be «the newest valid sign-in that
  // is not this request's own», which meant the customer's own newest sign-in was
  // always excluded: «آخر دخول» never moved when he signed in again, and it could
  // show another device's login as his. The account row carries the real stamp
  // (accounts.last_login_at, written on every sign-in), and the snapshot reads it
  // from there.
  return {
    devicesCount: devices.size,
    sessionsCount: valid.length,
  };
}
