import { describe, expect, it } from 'vitest';
import { assertMultiAccountEnabled, mayCreateAccount } from '../src/accounts';
import type { Env } from '../src/env';

const base = { ADMIN_GOOGLE_SUB: 'admin-sub' } as Env;
const identity = (sub: string) => ({ sub, email: `${sub}@example.com`, emailVerified: true, name: sub });

describe('the single-account guard', () => {
  it('lets his own identity in while multi-account is off', () => {
    const env = { ...base, MULTI_ACCOUNT_ENABLED: '0' } as Env;
    expect(mayCreateAccount(env, identity('admin-sub'))).toEqual({ allowed: true, isAdmin: true });
  });

  it('refuses a stranger while multi-account is off', () => {
    const env = { ...base, MULTI_ACCOUNT_ENABLED: '0' } as Env;
    expect(mayCreateAccount(env, identity('someone-else'))).toEqual({ allowed: false, isAdmin: false });
  });

  it('refuses a stranger when the flag is missing entirely', () => {
    const env = { ADMIN_GOOGLE_SUB: 'admin-sub' } as Env;
    expect(mayCreateAccount(env, identity('someone-else')).allowed).toBe(false);
  });

  it('refuses everyone but him when no admin sub is configured', () => {
    const env = { MULTI_ACCOUNT_ENABLED: '0' } as Env;
    expect(mayCreateAccount(env, identity('admin-sub')).allowed).toBe(false);
  });

  it('allows a pending customer only when the flag is on', () => {
    const env = { ...base, MULTI_ACCOUNT_ENABLED: '1' } as Env;
    expect(mayCreateAccount(env, identity('someone-else'))).toEqual({ allowed: true, isAdmin: false });
  });

  it('blocks admin actions that could activate a second account while the flag is off', () => {
    expect(() => assertMultiAccountEnabled({ MULTI_ACCOUNT_ENABLED: '0' } as Env)).toThrowError(
      /تعدد الحسابات/,
    );
    expect(() => assertMultiAccountEnabled({ MULTI_ACCOUNT_ENABLED: '1' } as Env)).not.toThrow();
  });
});
