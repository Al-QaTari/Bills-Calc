import { describe, expect, it, vi } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import generationSql from '../sql/049_snapshot_generation.sql?raw';
import { rightsFingerprint } from '../src/accounts';
import type { Account } from '../src/accounts';
import { getSnapshot } from '../src/handlers/snapshot';
import { snapshotKey } from '../src/redis';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * The cached snapshot must never restore rights the account has lost.
 *
 * The body carries the access block (`readWrite` / `readOnly`), so a copy built
 * before the Cairo midnight that ends a grace month would still say `readWrite`
 * after it. The cache key therefore carries the rights the body was built under:
 * the Cairo day, the effective state and the paid date. These checks pin that a
 * copy from before the cutoff is not reachable after it, and that the cache still
 * works for a copy taken under the current rights.
 */
const cacheGet = vi.fn();
vi.mock('../src/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/redis')>();
  return {
    ...actual,
    cacheGet: (...args: Parameters<typeof actual.cacheGet>) => cacheGet(...args),
    cacheSet: vi.fn(async () => undefined),
    cacheDelete: vi.fn(async () => undefined),
  };
});

const PGLITE = '@electric-sql/pglite';
type PGliteLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the snapshot cache checks');

type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

function makeShim(q: Queryable): Sql {
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return q.query(text, values).then((result) => result.rows as unknown[]);
  }) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    q.query(text, values).then((result) => result.rows as unknown[]);
  return tag;
}

function shim(db: PGliteLike): Sql {
  const tag = makeShim(db);
  (tag as unknown as Record<string, unknown>).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    db.transaction((tx: unknown) => fn(makeShim(tx as Queryable)));
  return tag;
}

const SECRET = 'test-secret-not-the-real-one-0123456789';
const USER = '22222222-2222-2222-2222-222222222222';
const SESSION = '88888888-8888-8888-8888-888888888888';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

const account = (over: Partial<Account>): Account => ({
  id: USER,
  googleSub: 'sub-user',
  email: 'u@example.com',
  name: 'مستخدم',
  state: 'active',
  paidUntil: null,
  isAdmin: false,
  sessionVersion: 1,
  telegramChatId: null,
  consentAt: null,
  notifyMarket: true,
  notifyMaturity: true,
  ...over,
});

describe('the key carries the rights the body was built under', () => {
  it('changes when the day, the state or the paid date changes', () => {
    const base = account({ paidUntil: '2026-12-01' });
    const today = rightsFingerprint(base, '2026-11-20');
    expect(rightsFingerprint(base, '2026-11-21')).not.toBe(today);
    expect(rightsFingerprint(account({ paidUntil: '2026-12-02' }), '2026-11-20')).not.toBe(today);
    expect(rightsFingerprint(account({ state: 'suspended', paidUntil: '2026-12-01' }), '2026-11-20')).not.toBe(today);
    // The day the grace month ends is the day the mode flips, and the key flips with it.
    // paid_until 2026-12-01 + 30 days = 2026-12-31: the last full-access day.
    const lastDay = rightsFingerprint(base, '2026-12-31');
    const firstReadOnlyDay = rightsFingerprint(base, '2027-01-01');
    expect(lastDay).toContain('active');
    expect(firstReadOnlyDay).toContain('readOnly');
    expect(lastDay).not.toBe(firstReadOnlyDay);
  });

  it('keeps two accounts on different keys', () => {
    expect(snapshotKey(USER, '2026-12-15|active|-', '0')).not.toBe(
      snapshotKey('other', '2026-12-15|active|-', '0'),
    );
  });

  it('keeps two generations of one account on different keys', () => {
    // Row 10: a copy published under the generation a reader started in can never
    // be found by a reader that started after the write that bumped it.
    expect(snapshotKey(USER, '2026-12-15|active|-', '4')).not.toBe(
      snapshotKey(USER, '2026-12-15|active|-', '5'),
    );
  });
});

live('a copy from before the cutoff is not served after it', () => {
  async function seeded(paidUntil: string) {
    const db = new PGlite!();
    await db.exec(accountsSql);
    await db.exec(consentSql);
    await db.exec(sessionsSql);
    await db.exec(apiThrottleSql);
    await db.exec(prefsSql);
    // 049: the generation counter the snapshot key is built from.
    await db.exec(generationSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, paid_until, session_version)
       values ($1::uuid, 'sub-user', 'u@example.com', 'مستخدم', 'active', false, $2::date, 1)`,
      [USER, paidUntil],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [SESSION, USER],
    );
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const { token } = await signSession({ sub: USER, sid: SESSION, sv: 1 }, SECRET);
    const request = new Request('https://api.example.com/v1/snapshot', {
      headers: { authorization: `Bearer ${token}` },
    });
    return { db, ctx, request };
  }

  it('never reads the entry built while the account still had full access', async () => {
    const t = await seeded('2020-01-01');
    const staleBody = JSON.stringify({
      account: { state: 'active', access: { mode: 'readWrite', reason: null, readOnlyFrom: '2020-01-31' } },
    });
    // Redis holds only the pre-cutoff copy, under the old key shape.
    cacheGet.mockImplementation(async (_env: unknown, key: string) =>
      key === `bills:snapshot:${USER}` ? staleBody : null,
    );
    // The stale copy is not found, so the request goes to the database; the tables
    // the snapshot needs are absent here, which is what proves it went there.
    await expect(getSnapshot(t.request, env, t.ctx)).rejects.toBeTruthy();
    const keys = cacheGet.mock.calls.map((call) => call[1] as string);
    expect(keys.every((key) => key !== `bills:snapshot:${USER}`)).toBe(true);
    expect(keys[0]).toContain(`${USER}:`);
    expect(keys[0]).toContain('readOnly');
    await t.db.close();
  });

  it('still serves a copy taken under the current rights', async () => {
    const t = await seeded('2020-01-01');
    const currentBody = { account: { state: 'readOnly', access: { mode: 'readOnly' } } };
    cacheGet.mockImplementation(async (_env: unknown, key: string) =>
      key.includes('readOnly') ? JSON.stringify(currentBody) : null,
    );
    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cache')).toBe('HIT');
    expect(await res.json()).toEqual(currentBody);
    await t.db.close();
  });
});
