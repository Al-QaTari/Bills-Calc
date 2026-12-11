import { ApiError } from './errors';
import { utf8 } from './http';

/** Seven days, then the customer signs in with Google again. */
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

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

const HEADER = b64urlEncode(utf8(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));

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
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<{ token: string; expiresAt: number }> {
  const exp = nowSeconds + SESSION_TTL_SECONDS;
  const payload: SessionClaims = { ...claims, iat: nowSeconds, exp };
  const body = `${HEADER}.${b64urlEncode(utf8(JSON.stringify(payload)))}`;
  const signature = await crypto.subtle.sign('HMAC', await key(secret), utf8(body));
  return { token: `${body}.${b64urlEncode(new Uint8Array(signature))}`, expiresAt: exp };
}

export async function verifySession(
  token: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<SessionClaims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  const [header, payload, signature] = parts as [string, string, string];

  let alg: unknown;
  try {
    alg = (JSON.parse(new TextDecoder().decode(b64urlDecode(header))) as { alg?: unknown }).alg;
  } catch {
    throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  }
  if (alg !== 'HS256') throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');

  const valid = await crypto.subtle.verify(
    'HMAC',
    await key(secret),
    b64urlDecode(signature),
    utf8(`${header}.${payload}`),
  );
  if (!valid) throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');

  let claims: SessionClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) as SessionClaims;
  } catch {
    throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  }
  if (typeof claims.sub !== 'string' || typeof claims.sid !== 'string' || typeof claims.sv !== 'number') {
    throw new ApiError(401, 'session_invalid', 'الجلسة غير صالحة.');
  }
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) {
    throw new ApiError(401, 'session_expired', 'انتهت صلاحية الجلسة، سجّل الدخول من جديد.');
  }
  return claims;
}
