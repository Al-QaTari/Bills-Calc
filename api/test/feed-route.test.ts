import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import { getFeed } from '../src/handlers/feed';
import type { RequestContext } from '../src/request-context';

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

/** The same shape postgres.js exposes, over PGlite. */
function shim(db: PGliteLike): { unsafe: (text: string) => Promise<unknown[]> } {
  return {
    unsafe: async (text: string) => (await db.query(text)).rows,
  };
}

async function seeded(): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  await db.exec(accountsSql);
  await db.exec(`
    create table cbe_t_bills (tenor int, session_date text, "yield" numeric);
    create function auction_date_key(value text) returns text
      language sql immutable as $$ select nullif(value, '') $$;
    insert into cbe_t_bills (tenor, session_date, "yield") values
      (91,  '2026-12-06', 25.130),
      (182, '2026-12-06', 25.700),
      (273, '2026-12-06', 26.235),
      (364, '2026-12-06', 26.500),
      (91,  '2026-12-13', 25.123),
      (182, '2026-12-13', 25.740),
      (273, '2026-12-13', 26.285),
      (364, '2026-12-13', 26.560);
    insert into accounts (google_sub, email, name) values ('sub-secret', 'a@example.test', 'A');
  `);
  return db;
}

live('the public feed', () => {
  it('reports the newest session and the same yields the snapshot reads', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const response = await getFeed(new Request('https://api.example.invalid/v1/feed'), ctx);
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

  it('carries no account, bill or session data', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const response = await getFeed(new Request('https://api.example.invalid/v1/feed'), ctx);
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
