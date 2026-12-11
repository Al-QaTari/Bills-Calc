/**
 * The one-day access code that turns an approved signup into an active account.
 *
 * The code is never stored: only its SHA-256 hash, salted with the account id.
 * Five wrong attempts kill it, and issuing a new one revokes the old.
 */

import { ApiError } from './errors';

export const CODE_TTL_HOURS = 24;
export const MAX_ATTEMPTS = 5;

export interface IssuedCode {
  code: string;
  expiresAt: string;
}

export type ClaimResult = 'ok' | 'invalid' | 'expired' | 'used' | 'too_many';

export interface CodeStore {
  /** Revokes any live code and returns the new one in clear (only once). */
  issue(accountId: string): Promise<IssuedCode>;
  claim(accountId: string, code: string): Promise<ClaimResult>;
  activate(accountId: string): Promise<void>;
}

/** Six digits, uniformly random, no leading-zero trap. */
export function randomCode(random: () => number = Math.random): string {
  return String(100000 + Math.floor(random() * 900000));
}

export async function hashCode(accountId: string, code: string): Promise<string> {
  const data = new TextEncoder().encode(`${accountId}:${code}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function assertCodeShape(code: unknown): string {
  const value = String(code ?? '').trim();
  if (!/^\d{6}$/.test(value)) {
    throw new ApiError(400, 'code_invalid', 'الكود غير صحيح أو منتهي الصلاحية.');
  }
  return value;
}

/** The messages the client may show, one per outcome. */
export function claimError(result: Exclude<ClaimResult, 'ok'>): ApiError {
  switch (result) {
    case 'expired':
      return new ApiError(409, 'code_expired', 'انتهت صلاحية الكود، اطلب كودًا جديدًا.');
    case 'used':
      return new ApiError(409, 'code_used', 'هذا الكود مستخدم بالفعل.');
    case 'too_many':
      return new ApiError(429, 'code_attempts', 'محاولات كثيرة. اطلب كودًا جديدًا.');
    default:
      return new ApiError(400, 'code_invalid', 'الكود غير صحيح أو منتهي الصلاحية.');
  }
}
