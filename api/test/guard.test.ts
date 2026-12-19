import { describe, expect, it } from 'vitest';
import { mayCreateAccount } from '../src/accounts';
import { provisioningError } from '../src/handlers/auth';
import type { Env } from '../src/env';

const base = { ADMIN_GOOGLE_SUB: 'admin-sub' } as Env;
const identity = (sub: string) => ({ sub, email: `${sub}@example.com`, emailVerified: true, name: sub });

/**
 * The guard that decides whether an identity may have an account at all.
 *
 * Since sql/039 the answer for anyone but him comes from the gate (the one row
 * in app_settings), which is read once by the caller and passed in here, so this
 * stays a pure function and the whole gate is proved against a real database in
 * gate.test.ts.
 */
describe('the single-account guard', () => {
  it('lets his own identity in with the gate closed', () => {
    expect(mayCreateAccount(base, identity('admin-sub'), false)).toEqual({ allowed: true, isAdmin: true });
  });

  it('refuses a stranger while the gate is closed', () => {
    expect(mayCreateAccount(base, identity('someone-else'), false)).toEqual({ allowed: false, isAdmin: false });
  });

  it('refuses everyone but him when no admin sub is configured', () => {
    expect(mayCreateAccount({} as Env, identity('admin-sub'), true).allowed).toBe(false);
  });

  it('allows a stranger only when the gate is open', () => {
    expect(mayCreateAccount(base, identity('someone-else'), true)).toEqual({ allowed: true, isAdmin: false });
  });

  it('treats a blank admin sub as unconfigured', () => {
    expect(mayCreateAccount({ ADMIN_GOOGLE_SUB: '   ' } as Env, identity('admin-sub'), true).allowed).toBe(false);
  });
});

describe('what a stranger is told when refused', () => {
  it('says nothing but "not registered" once the deployment is configured', () => {
    const err = provisioningError({ ADMIN_GOOGLE_SUB: 'admin-sub' } as Env, { sub: 'their-sub' });
    expect(err.status).toBe(403);
    expect(err.code).toBe('account_not_provisioned');
    expect(err.extra).toEqual({});
    expect(err.message).not.toContain('their-sub');
  });

  it('hands the caller their own subject id while the deployment is unconfigured', () => {
    const err = provisioningError({} as Env, { sub: 'their-sub' });
    expect(err.code).toBe('account_not_provisioned');
    expect(err.extra).toEqual({ sub: 'their-sub' });
    expect(err.message).toContain('ADMIN_GOOGLE_SUB');
  });

  it('treats a blank admin sub as unconfigured', () => {
    const err = provisioningError({ ADMIN_GOOGLE_SUB: '   ' } as Env, { sub: 'their-sub' });
    expect(err.extra).toEqual({ sub: 'their-sub' });
  });
});
