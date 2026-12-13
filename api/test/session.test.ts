import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/errors';
import { SESSION_TTL_SECONDS, b64urlEncode, signSession, verifySession } from '../src/session';

const SECRET = 'test-secret-not-the-real-one-0123456789';

describe('session token', () => {
  it('round-trips the claims', async () => {
    const { token, expiresAt } = await signSession({ sub: 'acc-1', sid: 'ses-1', sv: 3 }, SECRET, 1000);
    expect(expiresAt).toBe(1000 + SESSION_TTL_SECONDS);
    const claims = await verifySession(token, SECRET, 1001);
    expect(claims).toMatchObject({ sub: 'acc-1', sid: 'ses-1', sv: 3, iat: 1000 });
  });

  it('refuses a token signed with another secret', async () => {
    const { token } = await signSession({ sub: 'acc-1', sid: 'ses-1', sv: 0 }, SECRET, 1000);
    await expect(verifySession(token, 'a-different-secret', 1001)).rejects.toBeInstanceOf(ApiError);
  });

  it('refuses a tampered payload', async () => {
    const { token } = await signSession({ sub: 'acc-1', sid: 'ses-1', sv: 0 }, SECRET, 1000);
    const [header, , signature] = token.split('.');
    const forged = b64urlEncode(new TextEncoder().encode(JSON.stringify({
      sub: 'someone-else', sid: 'ses-1', sv: 0, iat: 1000, exp: 9999999999,
    })));
    await expect(verifySession(`${header}.${forged}.${signature}`, SECRET, 1001)).rejects.toMatchObject({
      code: 'session_invalid',
    });
  });

  it('refuses an expired token', async () => {
    const { token } = await signSession({ sub: 'acc-1', sid: 'ses-1', sv: 0 }, SECRET, 1000);
    await expect(verifySession(token, SECRET, 1000 + SESSION_TTL_SECONDS + 1)).rejects.toMatchObject({
      code: 'session_expired',
    });
  });

  it('refuses alg none', async () => {
    const header = b64urlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'none', typ: 'JWT' })));
    const body = b64urlEncode(new TextEncoder().encode(JSON.stringify({ sub: 'x', sid: 'y', sv: 0, iat: 1, exp: 9999999999 })));
    await expect(verifySession(`${header}.${body}.`, SECRET, 2)).rejects.toMatchObject({ code: 'session_invalid' });
  });

  it('refuses a token with missing claims', async () => {
    const header = b64urlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
    const body = b64urlEncode(new TextEncoder().encode(JSON.stringify({ sub: 'x' })));
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${header}.${body}`));
    const token = `${header}.${body}.${b64urlEncode(new Uint8Array(sig))}`;
    await expect(verifySession(token, SECRET, 2)).rejects.toMatchObject({ code: 'session_invalid' });
  });
  it('selects current and previous HS256 keys by kid and refuses a retired key', async () => {
    const previous = { kid: 'v1', secret: SECRET };
    const current = { kid: 'v2', secret: 'rotated-unit-test-secret-only-two' };
    const claims = { sub: 'account', sid: 'session', sv: 1 };
    const old = await signSession(claims, { current: previous }, 1000);
    const fresh = await signSession(claims, { current, previous }, 1000);
    await expect(verifySession(old.token, { current, previous }, 1001)).resolves.toMatchObject(claims);
    await expect(verifySession(fresh.token, { current, previous }, 1001)).resolves.toMatchObject(claims);
    await expect(verifySession(old.token, { current }, 1001)).rejects.toMatchObject({ code: 'session_invalid' });
  });

});
