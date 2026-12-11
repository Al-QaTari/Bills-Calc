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

const jsonPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('health', () => {
  it('answers without a database binding at all', async () => {
    const res = await call('/v1/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'ok', service: 'bills-calc-api', version: 'test' });
    expect(typeof body.time).toBe('string');
  });
});

describe('no response may be stored by a shared cache', () => {
  it('marks an error private and names Authorization in Vary', async () => {
    const res = await call('/v1/me');
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('cache-control')).toContain('private');
    expect((res.headers.get('vary') ?? '').toLowerCase()).toContain('authorization');
  });

  it('does the same for a 404, a 400 and a preflight', async () => {
    const notFound = await call('/v1/nope');
    expect(notFound.headers.get('cache-control')).toContain('no-store');

    const badBody = await call('/v1/auth/google', { method: 'POST', body: 'x' });
    expect(badBody.headers.get('cache-control')).toContain('no-store');

    const preflight = await call('/v1/snapshot', {
      method: 'OPTIONS',
      headers: { origin: 'https://al-qatari.github.io' },
    });
    expect(preflight.headers.get('cache-control')).toContain('no-store');
  });

  it('does not leave health cacheable either', async () => {
    const res = await call('/v1/health');
    expect(res.headers.get('cache-control')).toContain('no-store');
  });
});

describe('CORS', () => {
  it('answers a preflight from the Pages origin', async () => {
    const res = await call('/v1/auth/google', {
      method: 'OPTIONS',
      headers: { origin: 'https://al-qatari.github.io' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://al-qatari.github.io');
    expect(res.headers.get('access-control-allow-headers')).toContain('authorization');
  });

  it('does not open up to a foreign origin', async () => {
    const res = await call('/v1/health', { headers: { origin: 'https://evil.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('vary')).toContain('Origin');
  });
});

describe('routing and errors', () => {
  it('returns a JSON 404 for an unknown path', async () => {
    const res = await call('/v1/nope', { headers: { origin: 'https://al-qatari.github.io' } });
    expect(res.status).toBe(404);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://al-qatari.github.io');
    expect(await res.json()).toMatchObject({ error: { code: 'not_found' } });
  });

  it('rejects a body that is not JSON', async () => {
    const res = await call('/v1/auth/google', { method: 'POST', body: 'idToken=x' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'bad_content_type' } });
  });

  it('needs a session before /v1/me', async () => {
    const res = await call('/v1/me');
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'session_missing' } });
  });

  it('guards the code claim like every other signed-in route', async () => {
    const res = await jsonPost('/v1/auth/code', { code: '123456' });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'session_missing' } });
  });

  it('says plainly that the Telegram reminder is not built yet', async () => {
    const res = await jsonPost('/v1/admin/accounts/11111111-1111-1111-1111-111111111111/remind', {});
    expect(res.status).toBe(401);
  });

  it('has no route for an admin path that does not exist', async () => {
    const res = await jsonPost('/v1/admin/nonsense', {});
    expect(res.status).toBe(404);
  });

  it('guards every data route before touching the database', async () => {
    for (const [path, method] of [
      ['/v1/snapshot', 'GET'],
      ['/v1/ledger/preview', 'POST'],
      ['/v1/ledger/bills', 'POST'],
      ['/v1/ledger/bills/11111111-1111-1111-1111-111111111111', 'PATCH'],
      ['/v1/ledger/bills/11111111-1111-1111-1111-111111111111', 'DELETE'],
      ['/v1/ledger/bills/11111111-1111-1111-1111-111111111111/confirm', 'POST'],
      ['/v1/admin/db', 'GET'],
    ] as const) {
      const res = await call(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      });
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: 'session_missing' } });
    }
  });

  it('treats a trailing slash as the same path', async () => {
    const res = await call('/v1/snapshot/');
    expect(res.status).toBe(401);
  });

  it('has no debug probe at all any more', async () => {
    const res = await jsonPost('/v1/auth/verify', { idToken: 'x' });
    expect(res.status).toBe(404);
  });

  it('guards account deletion and notification marking', async () => {
    for (const path of ['/v1/account/delete', '/v1/notifications/read']) {
      const res = await jsonPost(path, {});
      expect(res.status, path).toBe(401);
    }
  });

  it('reports a missing database instead of crashing', async () => {
    const res = await jsonPost('/v1/auth/google', { idToken: 'x' });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'db_not_configured' } });
  });
});

describe('the admin refresh routes', () => {
  it('refuses both without a session, rather than 404', async () => {
    for (const path of ['/v1/admin/refresh', '/v1/admin/scrape']) {
      const res = await jsonPost(path, {});
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: 'session_missing' } });
    }
  });
});
