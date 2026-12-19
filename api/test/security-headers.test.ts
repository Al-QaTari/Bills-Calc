import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';

const env = {
  GOOGLE_CLIENT_ID: 'test-client-id',
  MULTI_ACCOUNT_ENABLED: '0',
  ALLOWED_ORIGINS: 'https://al-qatari.github.io',
  SESSION_SECRET: 'test-secret-not-the-real-one-0123456789',
  ADMIN_GOOGLE_SUB: 'admin-sub',
  SERVICE_VERSION: 'test',
} as unknown as Env;

const executionCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const call = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`https://api.example.com${path}`, init), env, executionCtx);

/**
 * Every answer leaves with HSTS and a policy that permits nothing, including
 * the ones a browser reads before any handler ran: a preflight, a 404 and a
 * refusal all used to travel without either header.
 */
const answers: Array<[string, () => Promise<Response>]> = [
  ['a normal route', () => call('/v1/health')],
  ['a 404', () => call('/v1/nope')],
  ['a 401', () => call('/v1/me')],
  ['a preflight', () => call('/v1/me', { method: 'OPTIONS', headers: { origin: 'https://al-qatari.github.io' } })],
  ['a refused origin', () => call('/v1/ledger/wipe', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })],
];

describe('security headers', () => {
  for (const [name, run] of answers) {
    it(`HSTS and the strict policy are on ${name}`, async () => {
      const res = await run();
      expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
      const csp = res.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain('unsafe-inline');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    });
  }

  it('a preflight still answers 204 with the CORS methods', async () => {
    const res = await call('/v1/me', {
      method: 'OPTIONS',
      headers: { origin: 'https://al-qatari.github.io' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://al-qatari.github.io');
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
  });

  it('CORS stays a named origin, never a wildcard', async () => {
    const res = await call('/v1/health', { headers: { origin: 'https://evil.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-origin')).not.toBe('*');
  });
});
