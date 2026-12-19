import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike, type TxLike } from './harness';
import { postClaimCode } from '../src/handlers/auth';
import { hashCode } from '../src/codes';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * Item 5: two claims of the same code both succeeded.
 *
 * `postClaimCode` marked the code used with `update access_codes set used_at =
 * now() where id = $1`. Nothing in that statement says the row is still unused, so
 * two requests that both read the code before either wrote it both marked it used
 * and both activated the account: one code, two activations, and the code was
 * never really single-use.
 *
 * PGlite is one connection, so the two requests cannot literally interleave here.
 * Two checks instead, and together they are the guarantee:
 *   a. the statement itself - run the old form twice and the guarded form twice;
 *      the guard is what refuses the second claim;
 *   b. the handler's branch - a claim whose update matches no row must be refused
 *      as already used, and must not activate the account.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = '66666666-6666-4666-8666-666666666666';
const SESSION = '77777777-7777-4777-8777-777777777778';
const SESSION_SECRET = 'test-secret-not-the-real-one-0123456789';
const CODE_SECRET = 'separate-code-key-for-testing-only-012345';
const CODE = '123456';
const env = { SESSION_SECRET, SECRET_CODE: CODE_SECRET } as unknown as Env;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string; codeId: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-6', 'c@example.com', 'عميل', 'pendingApproval', false, 1)`,
    [ACCOUNT],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ACCOUNT],
  );
  const hash = await hashCode(CODE, ACCOUNT, CODE_SECRET);
  const inserted = await db.query<{ id: string }>(
    `insert into access_codes (account_id, code_hash, expires_at, grant_days)
     values ($1::uuid, $2, now() + interval '1 day', 30) returning id::text as id`,
    [ACCOUNT, hash],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SESSION_SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token, codeId: inserted.rows[0]!.id };
}

/** One statement, as `bills_api`, inside an account-scoped transaction. */
async function claimAsWorker(db: PGliteLike, statement: string, codeId: string): Promise<number> {
  return db.transaction(async (tx: TxLike) => {
    await tx.exec('set local role bills_api');
    await tx.exec(`select set_config('app.account_id', '${ACCOUNT}', true)`);
    const rows = await tx.query<{ id: string }>(statement, [codeId]);
    return rows.rows.length;
  });
}

live('a code is claimed once', () => {
  it('refuses the second claim at the statement level', async () => {
    const { db, codeId } = await seeded();

    // The old statement: no guard, so it matches the row every time.
    const old = `update access_codes set used_at = now() where id = $1::uuid returning id::text as id`;
    expect(await claimAsWorker(db, old, codeId)).toBe(1);
    expect(await claimAsWorker(db, old, codeId)).toBe(1);

    // The new one: the second claim matches nothing, which is what makes the
    // single-use promise true under concurrency.
    await db.query(`update access_codes set used_at = null where id = $1::uuid`, [codeId]);
    const guarded = `update access_codes set used_at = now()
                      where id = $1::uuid and used_at is null returning id::text as id`;
    expect(await claimAsWorker(db, guarded, codeId)).toBe(1);
    expect(await claimAsWorker(db, guarded, codeId)).toBe(0);
    await db.close();
  });

  it('refuses the claim and does not activate when another claim won the row', async () => {
    const { db, ctx, token } = await seeded();
    // A connection whose claim update matches nothing, exactly as it looks to the
    // request that lost the race.
    const losing = {
      db: () => {
        const sql = pgliteSql(db);
        const original = (sql as unknown as { begin: (fn: (tx: Sql) => Promise<unknown>) => Promise<unknown> }).begin;
        (sql as unknown as { begin: unknown }).begin = (fn: (tx: Sql) => Promise<unknown>) =>
          original.call(sql, async (tx: Sql) => {
            const unsafe = tx.unsafe as unknown as (text: string, values?: unknown[]) => Promise<unknown>;
            (tx as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
              /update access_codes set used_at/.test(text) ? Promise.resolve([]) : unsafe.call(tx, text, values);
            return fn(tx);
          });
        return sql;
      },
    } as unknown as RequestContext;

    await expect(
      postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: CODE } }), env, losing),
    ).rejects.toMatchObject({ status: 400, code: 'code_used' });

    const after = await db.query<{ state: string; used_at: string | null }>(
      `select a.state, c.used_at::text as used_at
         from accounts a join access_codes c on c.account_id = a.id
        where a.id = $1::uuid`,
      [ACCOUNT],
    );
    expect(after.rows[0]?.state).toBe('pendingApproval');
    expect(after.rows[0]?.used_at).toBeNull();
    await db.close();
  });
});
