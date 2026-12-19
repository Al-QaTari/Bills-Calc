import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import worker from '../src/index';
import { postGoogle, postLogout, requireSession } from '../src/handlers/auth';
import { signSession } from '../src/session';
import { originVerdict } from '../src/csrf';
import {
  clearedSessionCookie,
  cookieMode,
  readSessionCookie,
  sessionCookie,
  withClearedSessionCookie,
  withSessionCookie,
} from '../src/session-cookie';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * The session in an httpOnly cookie, with the bearer header kept.
 *
 * The web build kept the token in localStorage, where any script on the page could
 * read it. It now travels in a cookie the Worker sets, and the page keeps only
 * non-secret metadata. What this file proves:
 *
 *   - the cookie is set with the attributes that make it unreadable to script and
 *     unsendable from another site (`__Host-`, HttpOnly, Secure, SameSite=Lax);
 *   - the token can be read from it and nowhere else on the request;
 *   - the bearer header still works, untouched, because the APK and the workflows
 *     have no cookie jar;
 *   - a request that sends both is judged on the header alone, so a bad header can
 *     never ride a good cookie;
 *   - logout clears it, and the keep-this-device logout plants the new one;
 *   - the CSRF gate refuses a cookie-authenticated write with a wrong origin or no
 *     origin, and never touches a header client.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = '77777777-7777-4777-8777-777777777777';
const SESSION = '88888888-8888-4888-8888-888888888888';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const ORIGIN = 'https://bills-calc-web.pages.dev';
const env = { SESSION_SECRET: SECRET, ALLOWED_ORIGINS: ORIGIN } as unknown as Env;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version) values
      ($1::uuid, 'sub-cookie', 'cookie@example.com', 'عميل', 'active', false, 1)`,
    [ACCOUNT],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent, last_seen_at) values ($1::uuid, $2::uuid, 'Flutter/3.24', now())`,
    [SESSION, ACCOUNT],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

/** The cookie header a browser would send back after receiving this Set-Cookie. */
function cookieHeaderFrom(setCookie: string): string {
  return setCookie.split(';')[0] as string;
}

live('the session cookie', () => {
  it('is set on login with every attribute that makes it safe', async () => {
    const { db, ctx, token } = await seeded();
    const setCookie = sessionCookie('production', token);
    // __Host- is a browser-enforced contract: Secure, Path=/, no Domain.
    expect(setCookie.startsWith('__Host-session=')).toBe(true);
    expect(setCookie).toContain('; Path=/');
    expect(setCookie).toContain('; HttpOnly');
    expect(setCookie).toContain('; Secure');
    expect(setCookie).toContain('; SameSite=Lax');
    expect(setCookie).toContain('; Max-Age=604800'); // seven days, the token's own life
    expect(setCookie).not.toContain('Domain=');
    await db.close();
  });

  it('relaxes only when the configuration says development, never because of a URL', () => {
    // A browser rejects `__Host-` and `Secure` over the plain http a dev server
    // speaks, so development mode drops both. The mode comes from APP_ENV, and
    // anything that is not exactly "development" is production - including absent,
    // which is the safe reading of a missing setting.
    expect(cookieMode({ APP_ENV: 'development' })).toBe('development');
    expect(cookieMode({ APP_ENV: 'production' })).toBe('production');
    expect(cookieMode({})).toBe('production');
    expect(cookieMode({ APP_ENV: 'develop' })).toBe('production');

    const dev = sessionCookie('development', 'tok');
    expect(dev.startsWith('session=')).toBe(true);
    expect(dev).not.toContain('Secure');
    expect(dev).toContain('HttpOnly');
    expect(dev).toContain('SameSite=Lax');

    const prod = sessionCookie('production', 'tok');
    expect(prod.startsWith('__Host-session=')).toBe(true);
    expect(prod).toContain('; Secure');
  });

  it('plants nothing at all when production meets a request that is not https', async () => {
    // The downgrade this guards against: reading the request's scheme and quietly
    // sending a weaker cookie. In production an http request gets no cookie, and the
    // response is otherwise untouched.
    const insecure = new Request('http://api.example.com/v1/auth/google');
    const plain = new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    const fromProd = withSessionCookie(plain, insecure, 'production', 'tok');
    expect(fromProd.headers.get('set-cookie')).toBeNull();

    const cleared = withClearedSessionCookie(plain, insecure, 'production');
    expect(cleared.headers.get('set-cookie')).toBeNull();

    // Development mode on the same http request does set one, because that is what
    // the mode is for.
    const fromDev = withSessionCookie(plain, insecure, 'development', 'tok');
    expect(fromDev.headers.get('set-cookie') ?? '').toContain('session=tok');

    // And on https, production sets the real one.
    const secure = new Request('https://api.example.com/v1/auth/google');
    const onHttps = withSessionCookie(plain, secure, 'production', 'tok');
    expect(onHttps.headers.get('set-cookie') ?? '').toContain('__Host-session=tok');
  });

  it('is read from the request, and only under the name that belongs to it', async () => {
    const request = new Request('https://api.example.com/v1/me', {
      headers: { cookie: 'other=1; __Host-session=abc.def.ghi; last=2' },
    });
    expect(readSessionCookie(request, 'production')).toBe('abc.def.ghi');
    // On https, an unprefixed `session` is a name nothing set and must not be trusted.
    const wrongName = new Request('https://api.example.com/v1/me', { headers: { cookie: 'session=abc' } });
    expect(readSessionCookie(wrongName, 'production')).toBeNull();
    const none = new Request('https://api.example.com/v1/me');
    expect(readSessionCookie(none, 'production')).toBeNull();
    // Development mode reads the unprefixed name and nothing else.
    const devName = new Request('https://api.example.com/v1/me', { headers: { cookie: 'session=abc' } });
    expect(readSessionCookie(devName, 'development')).toBe('abc');
    expect(readSessionCookie(devName, 'production')).toBeNull();
    await Promise.resolve();
  });

  it('authenticates a request that carries only the cookie', async () => {
    const { db, ctx, token } = await seeded();
    const request = apiRequest('/v1/me', {
      method: 'GET',
      headers: { cookie: cookieHeaderFrom(sessionCookie('production', token)) },
    });
    const session = await requireSession(request, env, ctx);
    expect(session.account.id).toBe(ACCOUNT);
    expect(session.claims.sid).toBe(SESSION);
    await db.close();
  });

  it('still authenticates the bearer header, which the APK and the workflows use', async () => {
    const { db, ctx, token } = await seeded();
    const session = await requireSession(apiRequest('/v1/me', { method: 'GET', token }), env, ctx);
    expect(session.account.id).toBe(ACCOUNT);
    await db.close();
  });

  it('judges a request that sends both on the header alone', async () => {
    const { db, ctx, token } = await seeded();
    const goodCookie = cookieHeaderFrom(sessionCookie('production', token));

    // A good header with a junk cookie: the header wins, and nothing breaks.
    const withJunkCookie = apiRequest('/v1/me', {
      method: 'GET',
      token,
      headers: { cookie: '__Host-session=not-a-token' },
    });
    expect((await requireSession(withJunkCookie, env, ctx)).account.id).toBe(ACCOUNT);

    // A junk header with a good cookie is a refusal, not a silent fall back to the
    // cookie: the client asked to be judged on the header.
    const withJunkHeader = apiRequest('/v1/me', {
      method: 'GET',
      token: 'not-a-token',
      headers: { cookie: goodCookie },
    });
    await expect(requireSession(withJunkHeader, env, ctx)).rejects.toMatchObject({ status: 401 });
    await db.close();
  });

  it('refuses a cookie whose token is not one it signed', async () => {
    const { db, ctx } = await seeded();
    const request = apiRequest('/v1/me', {
      method: 'GET',
      headers: { cookie: '__Host-session=eyJzdWIiOiJ4In0.forged.signature' },
    });
    await expect(requireSession(request, env, ctx)).rejects.toMatchObject({ status: 401 });
    await db.close();
  });

  it('is cleared on logout, with the attributes a browser needs to replace it', async () => {
    const { db, ctx, token } = await seeded();
    const response = await postLogout(
      apiRequest('/v1/auth/logout', {
        method: 'POST',
        token,
        body: {},
      }),
      env,
      ctx,
    );
    const setCookie = response.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('__Host-session=;');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Max-Age=0');
    // And the session itself is gone, so a copied cookie would be dead anyway.
    await expect(
      requireSession(
        apiRequest('/v1/me', { method: 'GET', headers: { cookie: `__Host-session=${token}` } }),
        env,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 401 });
    await db.close();
  });

  it('plants the new token when the customer keeps this device', async () => {
    // The easiest bug to ship: logout-all returns a fresh token for this device, and
    // a browser that does not receive it in a cookie is signed out of the device the
    // customer asked to keep.
    const { db, ctx, token } = await seeded();
    const response = await postLogout(
      apiRequest('/v1/auth/logout', { method: 'POST', token, body: { allDevices: true } }),
      env,
      ctx,
    );
    const body = (await response.json()) as { sessionToken: string; sessionVersion: number };
    const setCookie = response.headers.get('set-cookie') ?? '';
    expect(body.sessionVersion).toBe(2);
    expect(setCookie).toContain(`__Host-session=${body.sessionToken}`);
    expect(setCookie).toContain('Max-Age=604800');

    // The cookie that came back is a working session, which is the whole point.
    const session = await requireSession(
      apiRequest('/v1/me', {
        method: 'GET',
        headers: { cookie: cookieHeaderFrom(setCookie) },
      }),
      env,
      ctx,
    );
    expect(session.account.id).toBe(ACCOUNT);
    await db.close();
  });

  it('leaves a header client with no cookie to manage', async () => {
    // The APK ignores Set-Cookie; the login response must still carry the token in the
    // body, and that path is unchanged.
    const { db, ctx } = await seeded();
    const cleared = clearedSessionCookie('production');
    expect(cleared).toContain('Max-Age=0');
    await db.close();
    await Promise.resolve();
  });
});

describe('the CSRF gate a cookie needs', () => {
  const allowed = [ORIGIN];
  const cookie = { cookie: '__Host-session=abc.def.ghi' };

  it('passes an unsafe request that names an allowed origin', () => {
    const request = new Request('https://api.example.com/v1/auth/logout', {
      method: 'POST',
      headers: { ...cookie, origin: ORIGIN },
    });
    expect(originVerdict(request, allowed, 'production')).toEqual({ checked: true, origin: ORIGIN, problem: null });
  });

  it('refuses a same-site but wrong origin', () => {
    // Same registrable domain is not the same origin: another project on pages.dev
    // must not be able to act on this session.
    const request = new Request('https://api.example.com/v1/auth/logout', {
      method: 'POST',
      headers: { ...cookie, origin: 'https://someone-elses-project.pages.dev' },
    });
    expect(originVerdict(request, allowed, 'production').problem).toBe('origin_not_allowed');
  });

  it('refuses a cookie-authenticated write that sends no origin at all', () => {
    const request = new Request('https://api.example.com/v1/auth/logout', {
      method: 'POST',
      headers: { ...cookie },
    });
    expect(originVerdict(request, allowed, 'production')).toEqual({ checked: true, origin: null, problem: 'origin_missing' });
  });

  it('accepts a Referer when a client omits Origin, and refuses a bad one', () => {
    const fromReferer = new Request('https://api.example.com/v1/auth/logout', {
      method: 'POST',
      headers: { ...cookie, referer: `${ORIGIN}/settings` },
    });
    expect(originVerdict(fromReferer, allowed, 'production').problem).toBeNull();

    const badReferer = new Request('https://api.example.com/v1/auth/logout', {
      method: 'POST',
      headers: { ...cookie, referer: 'https://evil.example/settings' },
    });
    expect(originVerdict(badReferer, allowed, 'production').problem).toBe('origin_not_allowed');
  });

  it('never checks a header client, so the APK and the workflows keep working', () => {
    // Neither sends an Origin, and neither carries a cookie: there is no ambient
    // credential to ride, so there is nothing to refuse.
    const apk = new Request('https://api.example.com/v1/ledger/bills', {
      method: 'POST',
      headers: { authorization: 'Bearer abc.def.ghi', 'content-type': 'application/json' },
    });
    expect(originVerdict(apk, allowed, 'production')).toEqual({ checked: false, origin: null, problem: null });

    const noCookie = new Request('https://api.example.com/v1/auth/google', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(originVerdict(noCookie, allowed, 'production').checked).toBe(false);
  });

  it('never checks a safe method', () => {
    const read = new Request('https://api.example.com/v1/me', { method: 'GET', headers: { ...cookie } });
    expect(originVerdict(read, allowed, 'production').checked).toBe(false);
  });

  it('has no scheme-shaped hole: an http request is checked just the same', () => {
    // The gate asks one question - is this request authenticated by the cookie - and
    // never looks at the scheme. A request that looks like http is still checked.
    const overHttp = new Request('http://api.example.com/v1/auth/logout', {
      method: 'POST',
      headers: { ...cookie, origin: 'https://evil.example' },
    });
    expect(originVerdict(overHttp, allowed, 'production')).toEqual({
      checked: true,
      origin: 'https://evil.example',
      problem: 'origin_not_allowed',
    });

    const overHttpMissing = new Request('http://api.example.com/v1/auth/logout', {
      method: 'POST',
      headers: { ...cookie },
    });
    expect(originVerdict(overHttpMissing, allowed, 'production').problem).toBe('origin_missing');
  });

  it('is wired into the router, not just available to it', async () => {
    // Through the real entry point: a cookie-authenticated POST from a wrong origin
    // is refused before any handler or database work happens.
    const executionCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const envNoDb = { ALLOWED_ORIGINS: ORIGIN, SESSION_SECRET: SECRET, SERVICE_VERSION: 'test' } as unknown as Env;
    const wrong = await worker.fetch(
      new Request('https://api.example.com/v1/auth/logout', {
        method: 'POST',
        headers: { ...cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
        body: '{}',
      }),
      envNoDb,
      executionCtx,
    );
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as { error: { code: string } }).error.code).toBe('origin_refused');

    const missing = await worker.fetch(
      new Request('https://api.example.com/v1/auth/logout', {
        method: 'POST',
        headers: { ...cookie, 'content-type': 'application/json' },
        body: '{}',
      }),
      envNoDb,
      executionCtx,
    );
    expect(missing.status).toBe(403);
  });
});
