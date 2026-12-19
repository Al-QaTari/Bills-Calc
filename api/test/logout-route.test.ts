import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import { postLogout, requireSession } from '../src/handlers/auth';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * أ٠٣ على المسار نفسه: a sign-out on one device must end that device's session
 * immediately, and requireSession - the gate every route uses - must refuse the
 * token afterwards. Before this, postLogout returned ok and touched nothing, so
 * a copied token kept working for its full seven days.
 *
 * Runs on a real Postgres engine in wasm (PGlite), the same way the snapshot
 * checks do; without that optional install the file skips.
 */
const PGLITE = '@electric-sql/pglite';
type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };
type PGliteLike = Queryable & {
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the logout route check');

function shim(db: Queryable): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return db.query(text, values).then((result) => result.rows as unknown[]);
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => build(strings, values)) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    db.query(text, values).then((result) => result.rows as unknown[]);
  (tag as unknown as { begin: unknown }).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    (db as unknown as PGliteLike).transaction((tx) => fn(shim(tx as Queryable)));
  return tag;
}

const SECRET = 'test-secret-not-the-real-one-0123456789';
const ACCOUNT = '11111111-1111-1111-1111-111111111111';
const SESSION = '99999999-9999-9999-9999-999999999999';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

live('a sign-out ends the session on the route itself', () => {
  it('refuses the same token after postLogout', async () => {
    const db = new PGlite!();
    await db.exec(accountsSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
    await db.exec(consentSql);
    await db.exec(sessionsSql);
  await db.exec(appSettingsSql);
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-1', 'a@example.com', 'مستخدم', 'active', false, 1)`,
      [ACCOUNT],
    );
    await db.query(
      `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
      [SESSION, ACCOUNT],
    );
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
    const auth = { authorization: `Bearer ${token}` };

    // The token works while the session row is live.
    const before = await requireSession(new Request('https://api.example.com/v1/me', { headers: auth }), env, ctx);
    expect(before.claims.sid).toBe(SESSION);

    // Signing out on that device revokes the row, not just the client's copy.
    const out = await postLogout(new Request('https://api.example.com/v1/auth/logout', { method: 'POST', headers: auth }), env, ctx);
    expect(out.status).toBe(200);
    const rows = await db.query<{ revoked_at: string | null }>(
      `select revoked_at::text as revoked_at from sessions where id = $1::uuid`,
      [SESSION],
    );
    expect(rows.rows[0]?.revoked_at).not.toBeNull();

    // And the same token is refused by the gate every route uses.
    await expect(
      requireSession(new Request('https://api.example.com/v1/me', { headers: auth }), env, ctx),
    ).rejects.toMatchObject({ status: 401, code: 'session_revoked' });
    await db.close();
  });
});
