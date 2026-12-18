import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { __resetKeyCache, verifyGoogleIdToken } from '../src/google';
import { b64urlEncode } from '../src/session';

const CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
const NOW_MS = Date.UTC(2026, 11, 11, 9, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);

interface RsaPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  jwk: { kty: string; n: string; e: string };
}

async function newRsaPair(): Promise<RsaPair> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return { publicKey: pair.publicKey, privateKey: pair.privateKey, jwk: { kty: jwk.kty!, n: jwk.n!, e: jwk.e! } };
}

let keys: RsaPair;

function jwksBody(kid = 'key-1') {
  return JSON.stringify({
    keys: [{ kid, kty: keys.jwk.kty, n: keys.jwk.n, e: keys.jwk.e, alg: 'RS256', use: 'sig' }],
  });
}

function fakeFetch(body: string, status = 200): typeof fetch {
  return (async () => new Response(body, { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
}

async function token(overrides: Record<string, unknown> = {}, kid = 'key-1'): Promise<string> {
  const header = b64urlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })));
  const payload = b64urlEncode(new TextEncoder().encode(JSON.stringify({
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: 'google-sub-1',
    email: 'm@example.com',
    email_verified: true,
    name: 'محمد',
    iat: NOW_S - 30,
    exp: NOW_S + 3600,
    ...overrides,
  })));
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keys.privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${b64urlEncode(new Uint8Array(signature))}`;
}

beforeAll(async () => {
  keys = await newRsaPair();
});

beforeEach(() => __resetKeyCache());

describe('Google ID token', () => {
  it('accepts a valid token', async () => {
    const identity = await verifyGoogleIdToken(await token(), {
      clientId: CLIENT_ID,
      fetchImpl: fakeFetch(jwksBody()),
      now: () => NOW_MS,
    });
    expect(identity).toMatchObject({ sub: 'google-sub-1', email: 'm@example.com', name: 'محمد' });
  });

  it('rejects a token minted for another audience', async () => {
    await expect(
      verifyGoogleIdToken(await token({ aud: 'someone-else' }), {
        clientId: CLIENT_ID, fetchImpl: fakeFetch(jwksBody()), now: () => NOW_MS,
      }),
    ).rejects.toMatchObject({ code: 'google_token_wrong_audience' });
  });

  it('rejects an expired token', async () => {
    await expect(
      verifyGoogleIdToken(await token({ exp: NOW_S - 600 }), {
        clientId: CLIENT_ID, fetchImpl: fakeFetch(jwksBody()), now: () => NOW_MS,
      }),
    ).rejects.toMatchObject({ code: 'google_token_expired' });
  });

  it('rejects a token whose signature does not match', async () => {
    const good = await token();
    const [header, payload] = good.split('.');
    const other = await newRsaPair();
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      other.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    const forged = `${header}.${payload}.${b64urlEncode(new Uint8Array(signature))}`;
    await expect(
      verifyGoogleIdToken(forged, { clientId: CLIENT_ID, fetchImpl: fakeFetch(jwksBody()), now: () => NOW_MS }),
    ).rejects.toMatchObject({ code: 'google_token_invalid' });
  });

  it('rejects an unverified email', async () => {
    await expect(
      verifyGoogleIdToken(await token({ email_verified: false }), {
        clientId: CLIENT_ID, fetchImpl: fakeFetch(jwksBody()), now: () => NOW_MS,
      }),
    ).rejects.toMatchObject({ code: 'google_email_unverified' });
  });

  it('rejects an unknown key id', async () => {
    await expect(
      verifyGoogleIdToken(await token({}, 'rotated-key'), {
        clientId: CLIENT_ID, fetchImpl: fakeFetch(jwksBody()), now: () => NOW_MS,
      }),
    ).rejects.toMatchObject({ code: 'google_token_invalid' });
  });

  it('reports a key fetch failure as unavailable, not as a bad token', async () => {
    await expect(
      verifyGoogleIdToken(await token(), { clientId: CLIENT_ID, fetchImpl: fakeFetch('{}', 500), now: () => NOW_MS }),
    ).rejects.toMatchObject({ code: 'google_keys_unreachable' });
  });

  it('reuses cached keys across calls', async () => {
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response(jwksBody(), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const opts = { clientId: CLIENT_ID, fetchImpl: counting, now: () => NOW_MS };
    await verifyGoogleIdToken(await token(), opts);
    await verifyGoogleIdToken(await token(), opts);
    expect(calls).toBe(1);
  });

  /**
   * Report item 14: `nbf` was read by nobody, so a token minted with a start time
   * in the future was accepted as soon as it was signed. The five-minute skew is
   * the same one `iat` and `exp` already allow.
   */
  it('refuses a token that is not valid yet', async () => {
    const future = await token({ nbf: NOW_S + 600 });
    await expect(
      verifyGoogleIdToken(future, { clientId: CLIENT_ID, fetchImpl: fakeFetch(jwksBody()), now: () => NOW_MS }),
    ).rejects.toMatchObject({ code: 'google_token_invalid' });
  });

  it('accepts a token whose nbf has already passed, or that carries none', async () => {
    const opts = { clientId: CLIENT_ID, fetchImpl: fakeFetch(jwksBody()), now: () => NOW_MS };
    expect((await verifyGoogleIdToken(await token({ nbf: NOW_S - 60 }), opts)).sub).toBe('google-sub-1');
    expect((await verifyGoogleIdToken(await token(), opts)).sub).toBe('google-sub-1');
  });
});
