import { describe, expect, it } from 'vitest';
import { applyCachePolicy, PRIVATE_CACHE } from '../src/cache';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { getFeed } from '../src/handlers/feed';
import { FEED_WINDOW_REQUESTS } from '../src/api-throttle';
import type { RequestContext } from '../src/request-context';
import type { Env } from '../src/env';

/** No proxy secret here: these tests call the Worker directly, as curl does. */
const env = {} as Env;

/**
 * The public feed: it may be cached, and it may not be hammered.
 *
 * Two defects, one route. `getFeed` asked for `public, max-age=300`, and the
 * Worker's wrapper overwrote every response with `private, no-store`, so a public
 * route that reads up to 4000 rows was cached nowhere and every landing-screen open
 * was a database query. And it was the only route that reads the database without a
 * session - no limiter at all.
 *
 * Now the route declares its policy in one marker header that the wrapper turns
 * into the real Cache-Control, and it takes a per-address window of its own.
 */
const live = PGlite ? describe : describe.skip;

async function feedDb(): Promise<PGliteLike> {
  const db = await migrated();
  await db.query(
    // scrape_date is not null in the baseline schema: a quote without the
    // moment it was scraped has no place in the table.
    `insert into cbe_t_bills (tenor, session_date, scrape_date, "yield")
     values (91, '2026-12-13', '2026-12-13T10:00:00Z', 25.13),
            (91, '2026-12-10', '2026-12-10T10:00:00Z', 25.0),
            (182, '2026-12-13', '2026-12-13T10:00:00Z', 24.4)`,
  );
  return db;
}

const ctxFor = (db: PGliteLike): RequestContext => ({ db: () => pgliteSql(db) }) as unknown as RequestContext;

describe('the feed keeps its public policy through the wrapper', () => {
  it('serves a cacheable answer, and still never a shared one on a private route', async () => {
    const feed = new Response('{}', { headers: { 'x-cache-policy': 'public, max-age=300' } });
    const afterFeed = applyCachePolicy(feed);
    expect(afterFeed.headers.get('cache-control')).toBe('public, max-age=300');
    expect(afterFeed.headers.get('pragma')).toBeNull();
    // The marker itself never reaches the client.
    expect(afterFeed.headers.get('x-cache-policy')).toBeNull();

    const privateRoute = applyCachePolicy(Response.json({ wallet: {} }));
    expect(privateRoute.headers.get('cache-control')).toBe(PRIVATE_CACHE);
    expect(privateRoute.headers.get('pragma')).toBe('no-cache');
  });

  it('a route cannot go public by accident: only the marker counts', () => {
    const stray = new Response('{}', { headers: { 'cache-control': 'public, max-age=600' } });
    expect(applyCachePolicy(stray).headers.get('cache-control')).toBe(PRIVATE_CACHE);
  });
});

live('the feed refuses a flood from one address', () => {
  it('answers the first sixty and refuses the sixty-first', async () => {
    const db = await feedDb();
    const ctx = ctxFor(db);
    const request = () =>
      apiRequest('/v1/feed', { method: 'GET', headers: { 'cf-connecting-ip': '203.0.113.9' } });

    for (let call = 1; call <= FEED_WINDOW_REQUESTS; call += 1) {
      const response = await getFeed(request(), env, ctx);
      expect(response.status).toBe(200);
    }
    await expect(getFeed(request(), env, ctx)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });

    // Another address is unaffected: the window is per caller, not global.
    const other = apiRequest('/v1/feed', { method: 'GET', headers: { 'cf-connecting-ip': '203.0.113.10' } });
    expect((await getFeed(other, env, ctx)).status).toBe(200);
    await db.close();
  });
});
