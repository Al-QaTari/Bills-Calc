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

const call = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`https://api.example.com${path}`, init), env);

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

  it('asks for a session before the code flow will talk', async () => {
    const res = await jsonPost('/v1/auth/code', { code: '123456' });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'session_missing' } });
  });

  it('routes a bill path to the ledger, not to the 404', async () => {
    const res = await call('/v1/ledger/bills/12', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1 }),
    });
    // No session: refused before anything touches the database.
    expect(res.status).toBe(401);
  });

  it('hides the verify probe unless it is switched on', async () => {
    const res = await jsonPost('/v1/auth/verify', { idToken: 'x' });
    expect(res.status).toBe(404);
  });

  it('reports a missing database instead of crashing', async () => {
    const res = await jsonPost('/v1/auth/google', { idToken: 'x' });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'db_not_configured' } });
  });
});
