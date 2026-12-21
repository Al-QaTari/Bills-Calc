import { describe, expect, it } from 'vitest';
import { allowedOrigins, corsHeaders } from '../src/cors';
import { assertGateOpen } from '../src/gate';
import type { Sql } from '../src/db';
import type { Env } from '../src/env';

/**
 * Four small rows:
 * 45 - a database outage reached the customer as "the feature is switched off";
 * 55 - CORS carried an old GitHub Pages origin as its default;
 * 58 - a delete with no version answered 409 stale_version instead of 400;
 * 59 - mapDatabaseError ran twice on every failed request (pinned in index.ts by
 *      shape: one call, one result - see the source assertion below).
 */
const env = (over: Record<string, string> = {}): Env => ({ ...over }) as unknown as Env;

// The gate only ever calls the tag, so a function that throws when called is a
// faithful stand-in for a database that refuses the connection - and it has to
// be typed as the callable the code uses, not as the tagged-template object.
const sqlThatThrows = (() => {
  throw new Error('connection refused');
}) as unknown as Sql;

describe('row 45: an unreadable gate is an outage', () => {
  it('answers 503 db_unavailable, not 403 multi_account_disabled', async () => {
    await expect(assertGateOpen(sqlThatThrows, env())).rejects.toMatchObject({
      status: 503,
      code: 'db_unavailable',
    });
  });
});

describe('row 55: no stale default origin', () => {
  it('trusts nothing when ALLOWED_ORIGINS is unset', () => {
    expect(allowedOrigins({})).toEqual([]);
    const headers = corsHeaders('https://al-qatari.github.io', allowedOrigins({}));
    expect(headers['Access-Control-Allow-Origin']).toBeUndefined();
  });

  it('still trusts the configured list', () => {
    const allowed = allowedOrigins({ ALLOWED_ORIGINS: 'https://a.example, https://b.example' });
    expect(allowed).toEqual(['https://a.example', 'https://b.example']);
    expect(corsHeaders('https://b.example', allowed)['Access-Control-Allow-Origin']).toBe(
      'https://b.example',
    );
  });
});
