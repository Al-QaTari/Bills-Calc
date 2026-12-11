import { describe, expect, it } from 'vitest';
import { assertMultiAccountEnabled, mayCreateAccount } from '../src/accounts';
import { provisioningError } from '../src/handlers/auth';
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
