import { ApiError } from './errors';
import { utf8 } from './http';

/**
 * The one-day access code.
 *
 * Six digits, shown to him once when he issues it, stored only as an HMAC so the
 * database never holds the code itself. Bound to one account, valid one day,
 * single use, and five wrong guesses burn it.
 */

export const CODE_LENGTH = 6;
export const CODE_TTL_HOURS = 24;
export const CODE_MAX_ATTEMPTS = 5;

export function generateCode(): string {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  const value = 100000 + (bytes[0]! % 900000);
  return String(value);
}

export async function hashCode(code: string, accountId: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, utf8(`${accountId}:${code.trim()}`));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface CodeRow {
  id: string;
  accountId: string;
  codeHash: string;
  issuedAt: string;
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
  attempts: number;
}

export function codeState(row: CodeRow, now: Date): 'active' | 'used' | 'revoked' | 'expired' | 'burned' {
  if (row.usedAt) return 'used';
  if (row.revokedAt) return 'revoked';
  if (row.attempts >= CODE_MAX_ATTEMPTS) return 'burned';
  if (new Date(row.expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'active';
}

/** The claim itself: state first, then the hash, then burn on the fifth miss. */
export async function claimCode(
  row: CodeRow | null,
  submitted: string,
  secret: string,
  now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; code: string; message: string; burn: boolean }> {
  if (!row) {
    return { ok: false, code: 'code_missing', message: 'لا يوجد كود فعّال لهذا الحساب.', burn: false };
  }
  const state = codeState(row, now);
  if (state === 'used') {
    return { ok: false, code: 'code_used', message: 'تم استخدام هذا الكود من قبل.', burn: false };
  }
  if (state === 'revoked') {
    return { ok: false, code: 'code_revoked', message: 'أُلغي هذا الكود. اطلب كودًا جديدًا.', burn: false };
  }
  if (state === 'expired') {
    return { ok: false, code: 'code_expired', message: 'انتهت صلاحية الكود. اطلب كودًا جديدًا.', burn: false };
  }
  if (state === 'burned') {
    return { ok: false, code: 'too_many_attempts', message: 'محاولات كثيرة على هذا الكود. اطلب كودًا جديدًا.', burn: false };
  }

  const expected = row.codeHash;
  const actual = await hashCode(submitted, row.accountId, secret);
  let diff = expected.length === actual.length ? 0 : 1;
  for (let i = 0; i < Math.min(expected.length, actual.length); i += 1) {
    diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  }
  if (diff !== 0) {
    const burn = row.attempts + 1 >= CODE_MAX_ATTEMPTS;
    return {
      ok: false,
      code: 'code_invalid',
      message: burn
        ? 'الكود غير صحيح. استُنفدت المحاولات، اطلب كودًا جديدًا.'
        : `الكود غير صحيح. بقي ${CODE_MAX_ATTEMPTS - row.attempts - 1} محاولة.`,
      burn,
    };
  }
  return { ok: true };
}

export function assertCodeShape(code: unknown): string {
  const text = typeof code === 'string' ? code.trim() : '';
  if (!new RegExp(`^\\d{${CODE_LENGTH}}$`).test(text)) {
    throw new ApiError(400, 'code_malformed', 'الكود يجب أن يكون ستة أرقام.');
  }
  return text;
}
