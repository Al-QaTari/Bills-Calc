import { describe, expect, it } from 'vitest';
import { assertNotReadOnly, readOnlyModeOn } from '../src/read-only';
import type { Env } from '../src/env';

/**
 * Item 6, the emergency brake.
 *
 * When something is wrong with the data, the useful move is to stop the writes and
 * keep the site readable: a customer can still see what he owns, and nothing new
 * lands while the problem is looked at. Before this, the only options were "leave it
 * writing" or "take it down", and taking it down means nobody can even look.
 *
 * The list is an allow-list, so a route added later is refused during an incident
 * rather than accidentally writable.
 */
const off = {} as Env;
const on = { READ_ONLY_MODE: '1' } as Env;

describe('read-only mode', () => {
  it('is off unless the environment says exactly 1', () => {
    expect(readOnlyModeOn(off)).toBe(false);
    expect(readOnlyModeOn({ READ_ONLY_MODE: '0' } as Env)).toBe(false);
    expect(readOnlyModeOn({ READ_ONLY_MODE: 'true' } as Env)).toBe(false);
    expect(readOnlyModeOn(on)).toBe(true);
    expect(readOnlyModeOn({ READ_ONLY_MODE: ' 1 ' } as Env)).toBe(true);
  });

  it('lets every read through', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(() => assertNotReadOnly(method, '/v1/ledger/bills', on)).not.toThrow();
      expect(() => assertNotReadOnly(method.toLowerCase(), '/v1/snapshot', on)).not.toThrow();
    }
  });

  it('refuses writes, with a code the app can show as it is', () => {
    for (const [method, path] of [
      ['POST', '/v1/ledger/bills'],
      ['PATCH', '/v1/ledger/bills/12'],
      ['DELETE', '/v1/ledger/bills/12'],
      ['POST', '/v1/ledger/wipe'],
      ['POST', '/v1/admin/accounts/x/code'],
      ['PATCH', '/v1/admin/accounts/x/subscription'],
      ['POST', '/v1/notifications/read'],
    ] as const) {
      expect(() => assertNotReadOnly(method, path, on)).toThrow(
        expect.objectContaining({ status: 503, code: 'read_only_mode' }),
      );
    }
  });

  it('keeps the routes that let a person read at all', () => {
    for (const path of ['/v1/auth/google', '/v1/auth/code', '/v1/auth/logout', '/v1/auth/logout-all', '/v1/admin/refresh']) {
      expect(() => assertNotReadOnly('POST', path, on)).not.toThrow();
    }
  });

  it('does nothing at all when the brake is off', () => {
    expect(() => assertNotReadOnly('POST', '/v1/ledger/bills', off)).not.toThrow();
  });
});
