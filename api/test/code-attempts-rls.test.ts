import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { postClaimCode } from '../src/handlers/auth';
import { hashCode } from '../src/codes';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Item 1: the failed-attempt counter did nothing.
 *
 * `postClaimCode` recorded a wrong guess with an `update access_codes ... where id
 * = $1` on the bare connection. `access_codes` is under row-level security (004),
 * `app.account_id` is only set inside `withAccount`, so that statement matched no
 * row, changed nothing and raised nothing: `attempts` stayed at zero, the fifth
 * wrong guess never burned the code, and a six-digit code could be guessed until
 * it was right.
 *
 * The old test beside this one (attempt-counter) passed on the broken code because
 * it never turned the policies on. This one runs as `bills_api` with 004 applied,
 * which is the only way the defect is visible at all.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const SESSION = '77777777-7777-4777-8777-777777777777';
const SESSION_SECRET = 'test-secret-not-the-real-one-0123456789';
const CODE_SECRET = 'separate-code-key-for-testing-only-012345';
const CODE = '123456';
const env = {
  SESSION_SECRET,
  SECRET_CODE: CODE_SECRET,
} as unknown as Env;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-3', 'c@example.com', 'عميل', 'pendingApproval', false, 1)`,
    [ACCOUNT],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ACCOUNT],
  );
  const hash = await hashCode(CODE, ACCOUNT, CODE_SECRET);
  await db.query(
    `insert into access_codes (account_id, code_hash, expires_at, grant_days)
     values ($1::uuid, $2, now() + interval '1 day', 30)`,
    [ACCOUNT, hash],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SESSION_SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

async function attempts(db: PGliteLike): Promise<number> {
  const rows = await db.query<{ attempts: number }>(
    'select attempts from access_codes where account_id = $1::uuid',
    [ACCOUNT],
  );
  return Number(rows.rows[0]?.attempts ?? -1);
}

async function state(db: PGliteLike): Promise<string> {
  const rows = await db.query<{ state: string }>('select state from accounts where id = $1::uuid', [ACCOUNT]);
  return rows.rows[0]?.state ?? 'missing';
}

live('the wrong-guess counter is written where the policies allow it', () => {
  it('counts each wrong guess, so the fifth burns the code', async () => {
    const { db, ctx, token } = await seeded();
    for (let guess = 1; guess <= 5; guess += 1) {
      await expect(
        postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: '999999' } }), env, ctx),
      ).rejects.toMatchObject({ status: 400 });
      // The row the Worker could not see: it has to move, guess by guess.
      expect(await attempts(db)).toBe(guess);
    }
    expect(await state(db)).toBe('pendingApproval');
    await db.close();
  });

  it('refuses the right code once the five attempts are spent', async () => {
    const { db, ctx, token } = await seeded();
    for (let guess = 1; guess <= 5; guess += 1) {
      await expect(
        postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: '999999' } }), env, ctx),
      ).rejects.toMatchObject({ status: 400 });
    }
    // Before the fix this call activated the account: the counter never moved,
    // so the code still looked untouched and the correct guess was accepted.
    await expect(
      postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: CODE } }), env, ctx),
    ).rejects.toMatchObject({ status: 429, code: 'too_many_attempts' });
    expect(await state(db)).toBe('pendingApproval');
    expect(await attempts(db)).toBe(5);
    await db.close();
  });

  it('says so instead of answering when the counter cannot be written', async () => {
    const { db, ctx, token } = await seeded();
    // A connection whose counter write lands nowhere: the old code logged this
    // and carried on, which is how a free guess looked exactly like a counted one.
    const broken = {
      db: () => {
        const sql = pgliteSql(db);
        const original = (sql as unknown as { begin: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> })
          .begin;
        (sql as unknown as { begin: unknown }).begin = (fn: (tx: unknown) => Promise<unknown>) =>
          original.call(sql, async (tx: unknown) => {
            const scoped = tx as { unsafe: (text: string, values?: unknown[]) => Promise<unknown> };
            const unsafe = scoped.unsafe;
            scoped.unsafe = (text: string, values: unknown[] = []) =>
              /update access_codes set attempts/.test(text) ? Promise.resolve([]) : unsafe.call(scoped, text, values);
            return fn(tx);
          });
        return sql;
      },
    } as unknown as RequestContext;

    await expect(
      postClaimCode(apiRequest('/v1/auth/code', { token, body: { code: '999999' } }), env, broken),
    ).rejects.toMatchObject({ status: 503, code: 'code_attempt_not_counted' });
    expect(await attempts(db)).toBe(0);
    await db.close();
  });
});
