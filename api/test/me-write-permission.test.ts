import { describe, expect, it } from 'vitest';
import { canWriteLedger } from '../src/handlers/auth';
import type { Account } from '../src/accounts';
import type { Env } from '../src/env';

/**
 * Row 8: /v1/me promised `canWriteLedger` from `state === 'active'` alone, which is
 * not what the write guard asks. A lapsed subscription inside its grace month is
 * still `active` in the row and already read-only to the guard, and the read-only
 * brake refuses every write whatever the row says - so the app drew an open form
 * over a 403. These are the four answers the guard gives, and /me now gives them.
 */
const account = (over: Partial<Account>): Account =>
  ({
    id: '11111111-1111-4111-8111-111111111111',
    state: 'active',
    isAdmin: false,
    paidUntil: null,
    ...over,
  }) as Account;

const env = (over: Record<string, string> = {}): Env => ({ ...over }) as unknown as Env;

/** Cairo today minus `days`, the calendar the guard reads. */
const daysAgo = (days: number): string => {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
};

describe('the write permission /v1/me reports', () => {
  it('is true for an active, paid account', () => {
    expect(canWriteLedger(account({ paidUntil: daysAgo(-20) }), env())).toBe(true);
  });

  it('is false for a lapsed subscription past its grace month', () => {
    // paidUntil + 30 days < today
    expect(canWriteLedger(account({ paidUntil: daysAgo(40) }), env())).toBe(false);
  });

  it('is true for a lapsed subscription still inside the grace month', () => {
    expect(canWriteLedger(account({ paidUntil: daysAgo(10) }), env())).toBe(true);
  });

  it('is false while the read-only brake is on', () => {
    expect(canWriteLedger(account({ paidUntil: daysAgo(-20) }), env({ READ_ONLY_MODE: '1' }))).toBe(false);
  });

  it('is false for a suspended account, whatever the dates say', () => {
    expect(canWriteLedger(account({ state: 'suspended' }), env())).toBe(false);
  });
});
