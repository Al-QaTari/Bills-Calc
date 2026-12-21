import { describe, expect, it } from 'vitest';
import { isRealDate } from '../src/handlers/admin';
import { readJsonOptional } from '../src/http';

/**
 * Four small rows, each one a shape that reached the caller as the wrong answer:
 * 26 - a malformed escape in the path was a 500 with no body;
 * 27 - 2026-02-31 passed the shape test and Postgres refused the cast (500);
 * 28 - the expiry warning logged the expiry event code;
 * 34 - an array was read as an options object and its fields silently ignored.
 */
describe('row 27: a subscription date has to exist', () => {
  it('accepts a real date', () => {
    expect(isRealDate('2027-01-31')).toBe(true);
    expect(isRealDate('2028-02-29')).toBe(true); // leap year
  });

  it('refuses a date that cannot exist, before Postgres sees it', () => {
    for (const value of ['2026-02-31', '2027-13-01', '2027-00-10', '2027-04-31', '2026-2-3', 'x']) {
      expect(isRealDate(value), value).toBe(false);
    }
  });
});

describe('row 34: an array is not an options object', () => {
  const body = (value: string): Request =>
    new Request('https://api.example.com/v1/auth/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: value,
    });

  it('refuses an array with a 400 the app can read', async () => {
    await expect(readJsonOptional(body('[{"allDevices":true}]'))).rejects.toMatchObject({
      status: 400,
      code: 'bad_json',
    });
  });

  it('still reads an object, and an empty body', async () => {
    await expect(readJsonOptional(body('{"allDevices":true}'))).resolves.toEqual({ allDevices: true });
    await expect(readJsonOptional(body(''))).resolves.toEqual({});
  });
});

describe('row 26: a malformed path parameter is a bad request', () => {
  it('answers 400, not 500, for a broken percent escape', async () => {
    const { default: worker } = await import('../src/index');
    const env = { ALLOWED_ORIGINS: 'https://al-qatari.github.io' } as never;
    const request = new Request('https://api.example.com/v1/admin/accounts/%E0%A4%A/remind', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;
    const response = await (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> })
      .fetch(request, env, ctx);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toContain('invalid_path');
  });
});
