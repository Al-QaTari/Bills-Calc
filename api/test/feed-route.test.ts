import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import { getFeed } from '../src/handlers/feed';
import type { RequestContext } from '../src/request-context';
import type { Env } from '../src/env';

/** No proxy secret here: these tests call the Worker directly, as curl does. */
const env = {} as Env;

/**
 * GET /v1/feed: the public market feed the sign-in screen reads.
 *
 * Two things are being proved here. First, the numbers: the route must report
 * the same session and the same yields the authenticated snapshot reads from
 * the same table, so the circles on the landing page and the market screen
 * after sign-in cannot disagree. Second, the boundary: nothing about an
 * account, a bill or a session may reach a route that needs no sign-in.
 */
const PGLITE = '@electric-sql/pglite';
type TxLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};
type PGliteLike = TxLike & {
  transaction<T>(fn: (tx: TxLike) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the public feed checks');

/**
 * The same shape postgres.js exposes, over PGlite - parameters included, because
 * the route now counts its caller in the throttle table before it reads a row.
 */
function shim(db: PGliteLike): { unsafe: (text: string, values?: unknown[]) => Promise<unknown[]> } {
  return {
    unsafe: async (text: string, values: unknown[] = []) => (await db.query(text, values)).rows,
  };
}

async function seeded(): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  await db.exec(accountsSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
  await db.exec(`
    create table cbe_t_bills (tenor int, session_date text, "yield" numeric);
    -- The real 009 function, not a stand-in: it is what turns both source
    -- formats into one ISO key, and the production rows are not all ISO.
    create function auction_date_key(input text) returns text
      language sql immutable strict parallel safe as $$
      select case
        when btrim(input) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then btrim(input)
        when btrim(input) ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$' then
          substr(btrim(input), 7, 4) || '-' || substr(btrim(input), 4, 2) || '-' || substr(btrim(input), 1, 2)
        else null end
    $$;
    insert into cbe_t_bills (tenor, session_date, "yield") values
      -- The real calendar: 91 and 273 day bills auction on Sunday, 182 and 364
      -- on Thursday. 2026-12-06 and 2026-12-13 are Sundays, 2026-12-03 and
      -- 2026-12-10 the Thursdays before them.
      (91,  '2026-12-06', 25.130),
      (273, '2026-12-06', 26.235),
      (182, '2026-12-03', 25.720),
      (364, '2026-12-03', 26.510),
      (91,  '2026-12-13', 25.123),
      (273, '2026-12-13', 26.285),
      (182, '2026-12-10', 25.740),
      (364, '2026-12-10', 26.560),
      -- The shape that answered 500 in production: the same sessions, stored
      -- the way the source writes them, day first.
      (91,  '13/12/2026', 25.123),
      (273, '13/12/2026', 26.285),
      -- And one row nobody can read: it must be dropped, not fatal.
      (182, 'not a date', 25.700);
    insert into accounts (google_sub, email, name) values ('sub-secret', 'a@example.test', 'A');
  `);
  return db;
}

live('the public feed', () => {
  it('reads day-first rows and a junk row without failing', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const response = await getFeed(new Request('https://api.example.invalid/v1/feed'), env, ctx);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    // Every date the answer carries is ISO, whatever the row held.
    expect(body['data_as_of']).toBe('2026-12-13');
    const next = body['next_auction'] as { date: string };
    expect(next.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const sessions = body['sessions'] as { date: string }[];
    for (const session of sessions) expect(session.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const tenors = body['tenors'] as { days: number; latest: { session: string } | null }[];
    const byDays = new Map(tenors.map((t) => [t.days, t]));
    expect(byDays.get(91)?.latest?.session).toBe('2026-12-13');
    expect(byDays.get(273)?.latest?.session).toBe('2026-12-13');
    // The junk row is dropped, and the tenor it claimed still reads its last
    // real session rather than the unreadable one.
    expect(byDays.get(182)?.latest?.session).toBe('2026-12-10');
    // And the feed is the one response that stays cacheable.
    expect(response.headers.get('cache-control')).toContain('max-age=300');
    await db.close();
  });

  it('reports the newest session and the same yields the snapshot reads', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const response = await getFeed(new Request('https://api.example.invalid/v1/feed'), env, ctx);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;

    expect(body['schema']).toBe(1);
    expect(body['data_as_of']).toBe('2026-12-13');
    const tenors = body['tenors'] as { days: number; latest: { session: string; yield: number } }[];
    const byDays = new Map(tenors.map((t) => [t.days, t]));
    expect(byDays.get(91)?.latest.session).toBe('2026-12-13');
    expect(byDays.get(91)?.latest.yield).toBe(25.123);
    expect(byDays.get(273)?.latest.yield).toBe(26.285);

    const sessions = body['sessions'] as { date: string; yields: Record<string, number> }[];
    expect(sessions[0]?.date).toBe('2026-12-13');
    expect(sessions[0]?.yields['91']).toBe(25.123);
    await db.close();
  });

  it('the next auction is the first auction day after the last session, not the same weekday', async () => {
    // His live card said الخميس 17/12/2026 and the route said Sunday 20/12.
    // 2026-12-13 is a Sunday, so the next auction day in {Sunday, Thursday} is
    // Thursday the 17th. Walking to the same weekday as the last session could
    // only ever produce the 20th.
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const response = await getFeed(new Request('https://api.example.invalid/v1/feed'), env, ctx);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body['data_as_of']).toBe('2026-12-13');
    const next = body['next_auction'] as { date: string; day: string };
    expect(next.date).toBe('2026-12-17');
    expect(next.day).toBe('thursday');
    // Both auction days come from the data, so the two Thursday tenors say
    // thursday and the two Sunday tenors say sunday.
    const tenors = body['tenors'] as { days: number; auction_day: string }[];
    const byDays = new Map(tenors.map((t) => [t.days, t]));
    expect(byDays.get(91)?.auction_day).toBe('sunday');
    expect(byDays.get(273)?.auction_day).toBe('sunday');
    expect(byDays.get(182)?.auction_day).toBe('thursday');
    expect(byDays.get(364)?.auction_day).toBe('thursday');
    await db.close();
  });

  it('carries no account, bill or session data', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const response = await getFeed(new Request('https://api.example.invalid/v1/feed'), env, ctx);
    const text = await response.text();
    // The seeded account's subject and email must not be reachable from here.
    expect(text).not.toContain('sub-secret');
    expect(text).not.toContain('a@example.test');
    for (const forbidden of ['account', 'google_sub', 'email', 'wallet', 'bill', 'session_token']) {
      expect(text.toLowerCase()).not.toContain(forbidden);
    }
    expect(response.headers.get('cache-control')).toContain('max-age');
    await db.close();
  });
});
