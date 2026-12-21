import { describe, expect, it } from 'vitest';
import { effectiveState, isReadOnly, type Account } from '../src/accounts';

/**
 * Row 42: an active customer with no `paid_until` answered `active` forever, so
 * an account that was never granted anything never lapsed - and clearing the date
 * from the admin screen created exactly that row.
 */
const account = (over: Partial<Account>): Account =>
  ({ id: 'x', state: 'active', isAdmin: false, paidUntil: null, ...over }) as Account;

const today = '2026-12-19';

describe('row 42: a customer with no paid date', () => {
  it('is read-only, not active forever', () => {
    expect(effectiveState(account({}), today)).toBe('readOnly');
    expect(isReadOnly(account({}), today)).toBe(true);
  });

  it('his own account is still exempt, because that is how the operator works', () => {
    expect(effectiveState(account({ isAdmin: true }), today)).toBe('active');
  });

  it('a paid customer inside the grace month is still active', () => {
    expect(effectiveState(account({ paidUntil: '2026-12-01' }), today)).toBe('active');
  });

  it('a paid customer past the grace month is read-only, as before', () => {
    expect(effectiveState(account({ paidUntil: '2026-10-01' }), today)).toBe('readOnly');
  });
});
