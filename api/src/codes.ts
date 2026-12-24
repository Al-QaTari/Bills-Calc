import { ApiError } from './errors';
import { utf8 } from './http';
import { ISO_TIMESTAMP_SQL, arabicCount } from './format';
import type { Sql } from './db';

/**
 * The one-hour access code.
 *
 * Six digits, shown to him once when he issues it, stored only as an HMAC so the
 * database never holds the code itself. Bound to one account, valid one hour,
 * single use, and five wrong guesses burn it.
 *
 * One hour, and not a choice: his decision, 24 December - «و الكود صلاحيته ساعه بس
 * الغي باقي الاوقات». A code is a door he opens for a customer who is on the phone
 * with him; an hour is long enough to type six digits and short enough that a code
 * left in a screenshot is worthless. The screen used to offer a day, a week, a
 * month, three, six and a year; those are gone.
 */

export const CODE_LENGTH = 6;
/** The lifetime, in hours. Fixed: one hour, whatever an older client sends. */
export const CODE_TTL_HOURS = 1;
export const CODE_MAX_ATTEMPTS = 5;

/**
 * How long a code grants, in days. His choice, made when he issues it: one, two,
 * four, six, eight or ten months, plus the quarter and the year. Nothing else is
 * accepted, and nothing is assumed - a code that carries no grant cannot be
 * claimed, because guessing a length here would hand out time he did not grant.
 *
 * His periods, 24 December: «1, 2, 4, 6, 8, 10 months» beside the 30/90/365 that
 * were already there. Months are 30 days each here, the same arithmetic the rest of
 * the app uses, so 1 month is 30 and 12 months is 365.
 */
export const GRANT_DAYS_CHOICES = [30, 60, 90, 120, 180, 240, 300, 365] as const;
export type GrantDays = (typeof GRANT_DAYS_CHOICES)[number];

/** The grant on the code he is issuing, refused in Arabic before the database. */
export function assertGrantDays(value: unknown): GrantDays {
  if (value === undefined || value === null) {
    throw new ApiError(
      400,
      'grant_days_required',
      'اختر مدة التجديد: شهر، شهرين، ٤ أو ٦ أو ٨ أو ١٠ شهور، ٣ شهور، أو سنة. الكود من غير مدة مش بيتصدر.',
    );
  }
  const days = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!(GRANT_DAYS_CHOICES as readonly number[]).includes(days)) {
    throw new ApiError(
      400,
      'grant_days_invalid',
      'مدة التجديد لازم تكون واحدة من: شهر (٣٠ يومًا)، شهرين (٦٠)، ٣ شهور (٩٠)، ٤ شهور (١٢٠)، ٦ شهور (١٨٠)، ٨ شهور (٢٤٠)، ١٠ شهور (٣٠٠)، سنة (٣٦٥).',
    );
  }
  return days as GrantDays;
}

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
  /** How long claiming this code grants. Null on a row issued before 030. */
  grantDays: number | null;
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
 * The stored form of a Telegram link code.
 *
 * HMAC-SHA256 under the same secret the access codes use, but keyed on the code
 * alone: the webhook has to hash what the person typed *before* it knows whose
 * code it is, so there is no account to salt with. That is why this is not
 * `hashCode` above, which mixes the account id in.
 */
export async function hashLinkCode(code: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, utf8(code.trim()));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Count a wrong guess and return what the counter holds now.
 *
 * The increment cannot live in the transaction the refusal rolls back, so it runs
 * on its own connection - but it still has to run inside the account's own scope:
 * `access_codes` is under row-level security (004), and the same statement on the
 * bare connection updated zero rows and said nothing, so five wrong guesses never
 * burned anything. The caller reads the number this returns and refuses to answer
 * normally when it is zero, so a counter that did not land can never pass quietly.
 */
export async function bumpCodeAttempts(tx: Sql, codeId: string): Promise<number> {
  const rows = await tx.unsafe<{ attempts: number }[]>(
    `update access_codes set attempts = attempts + 1 where id = $1::uuid returning attempts`,
    [codeId],
  );
  return Number(rows[0]?.attempts ?? 0);
}

/**
 * The lifetime, in hours. One, always.
 *
 * It takes the body's value and ignores it: an app built before his decision still
 * sends 168 or 720, and refusing those would break a screen over a choice that no
 * longer exists. The value is not used, so there is nothing for a client bug to
 * widen - a code cannot live longer than an hour because nothing here can return
 * anything else.
 */
export function assertCodeTtlHours(_value?: unknown): number {
  return CODE_TTL_HOURS;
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
  grantDays: number,
): Promise<{ id: string; issuedAt: string; expiresAt: string }> {
  await tx.unsafe(
    `update access_codes set revoked_at = now()
      where account_id = $1::uuid and used_at is null and revoked_at is null`,
    [accountId],
  );
  const rows = await tx.unsafe<{ id: string; issued_at: string; expires_at: string }[]>(
    `insert into access_codes (account_id, code_hash, expires_at, grant_days)
     values ($1::uuid, $2, now() + ($3 || ' hours')::interval, $4::int)
     returning id::text as id,
               ${ISO_TIMESTAMP_SQL('issued_at')} as issued_at,
               ${ISO_TIMESTAMP_SQL('expires_at')} as expires_at`,
    [accountId, codeHash, String(ttlHours), grantDays],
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
