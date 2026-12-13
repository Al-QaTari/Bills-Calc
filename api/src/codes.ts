import { ApiError } from './errors';
import { utf8 } from './http';
import { ISO_TIMESTAMP_SQL, arabicCount } from './format';
import type { Sql } from './db';

/**
 * The one-day access code.
 *
 * Six digits, shown to him once when he issues it, stored only as an HMAC so the
 * database never holds the code itself. Bound to one account, valid one day,
 * single use, and five wrong guesses burn it.
 */

export const CODE_LENGTH = 6;
/** The default lifetime, used when the admin does not choose one: one day. */
export const CODE_TTL_HOURS = 24;
/**
 * The bounds. He chooses the lifetime, but a client bug must not issue a code for
 * ten years: the ceiling is his longest choice, one year.
 */
export const CODE_TTL_MIN_HOURS = 1;
export const CODE_TTL_MAX_HOURS = 365 * 24;
export const CODE_MAX_ATTEMPTS = 5;

export function generateCode(): string {
  // أ١٠: rejection sampling. `x % 900000` is biased towards the low end because
  // 2^32 is not a multiple of 900000, so a code could be predicted slightly
  // better than chance; a draw in the last, short range is thrown away instead.
  const range = 900000;
  const limit = Math.floor(0x100000000 / range) * range;
  const bytes = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(bytes);
    const draw = bytes[0]!;
    if (draw < limit) return String(100000 + (draw % range));
  }
}

export function requireCodeSecret(env: { SECRET_CODE?: string; SESSION_SECRET: string }): string {
  const value = env.SECRET_CODE;
  if (!value || value.length < 32 || value === env.SESSION_SECRET) {
    throw new ApiError(503, 'code_secret_not_configured', 'مفتاح أكواد الدخول غير مضبوط على الخادم.');
  }
  return value;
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
        : `الكود غير صحيح. بقي ${arabicCount(CODE_MAX_ATTEMPTS - row.attempts - 1)} محاولة.`,
      burn,
    };
  }
  return { ok: true };
}

/**
 * The lifetime, in hours, that the admin asked for.
 *
 * Hours is the unit everywhere: the screen offers 1 day, 1 week, 1 month,
 * 3 months, 6 months and 1 year, which is 24, 168, 720, 2160, 4320 and 8760 hours,
 * and hours is also the only unit that can express the one-hour minimum. Absent
 * means the default; anything outside 1..8760 is refused here, in Arabic, before
 * it can reach the database.
 */
export function assertCodeTtlHours(value: unknown): number {
  if (value === undefined || value === null) return CODE_TTL_HOURS;

  let hours: number;
  if (typeof value === 'number') {
    hours = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    hours = Number(value.trim());
  } else {
    throw new ApiError(400, 'code_ttl_invalid', 'مدة الكود يجب أن تكون عددًا صحيحًا من الساعات.');
  }

  if (!Number.isInteger(hours)) {
    throw new ApiError(400, 'code_ttl_invalid', 'مدة الكود يجب أن تكون عددًا صحيحًا من الساعات.');
  }
  if (hours < CODE_TTL_MIN_HOURS) {
    throw new ApiError(400, 'code_ttl_too_short', 'أقصر مدة للكود ساعة واحدة.');
  }
  if (hours > CODE_TTL_MAX_HOURS) {
    throw new ApiError(400, 'code_ttl_too_long', 'أطول مدة للكود سنة واحدة (8760 ساعة).');
  }
  return hours;
}

/**
 * One active code per account: the previous one dies, then the new one is
 * inserted with the lifetime it was given. Both in one transaction, so there is
 * never a moment with two live codes or none.
 */
export async function insertCode(
  tx: Sql,
  accountId: string,
  codeHash: string,
  ttlHours: number,
): Promise<{ id: string; issuedAt: string; expiresAt: string }> {
  await tx.unsafe(
    `update access_codes set revoked_at = now()
      where account_id = $1::uuid and used_at is null and revoked_at is null`,
    [accountId],
  );
  const rows = await tx.unsafe<{ id: string; issued_at: string; expires_at: string }[]>(
    `insert into access_codes (account_id, code_hash, expires_at)
     values ($1::uuid, $2, now() + ($3 || ' hours')::interval)
     returning id::text as id,
               ${ISO_TIMESTAMP_SQL('issued_at')} as issued_at,
               ${ISO_TIMESTAMP_SQL('expires_at')} as expires_at`,
    [accountId, codeHash, String(ttlHours)],
  );
  const row = rows[0];
  if (!row) throw new ApiError(500, 'code_issue_failed', 'تعذّر إصدار الكود.');
  return { id: row.id, issuedAt: row.issued_at, expiresAt: row.expires_at };
}

export function assertCodeShape(code: unknown): string {
  const text = typeof code === 'string' ? code.trim() : '';
  if (!new RegExp(`^\\d{${CODE_LENGTH}}$`).test(text)) {
    throw new ApiError(400, 'code_malformed', 'الكود يجب أن يكون ستة أرقام.');
  }
  return text;
}
