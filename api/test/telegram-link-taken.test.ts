import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import isolationSql from '../sql/004_isolation_policies.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import devicesSql from '../sql/003_sessions_devices.sql?raw';
import linkSql from '../sql/017_telegram_link.sql?raw';
import linkHashSql from '../sql/025_telegram_code_hash.sql?raw';
import chatOwnerSql from '../sql/048_telegram_chat_owner.sql?raw';
import oneChatSql from '../sql/045_one_chat_per_account.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import { postTelegramLink, postTelegramWebhook } from '../src/handlers/telegram';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Row 44, the branch nothing covered: a chat that already belongs to somebody
 * else.
 *
 * Two ways to reach it, and both left the code spendable:
 *
 *   1. the ownership check inside the transaction sees the other account (048's
 *      SECURITY DEFINER function) and refuses;
 *   2. the check answers "free" - the other transaction committed in between -
 *      and the update hits the unique index on `accounts.telegram_chat_id`
 *      (045) with a 23505, which rolls the whole transaction back, the claim on
 *      the code included.
 *
 * The old code then burned the code on the bare connection, with no
 * `app.account_id` set. The policy on `telegram_link_codes` is owner-only, so
 * that update matched nothing: no error, no row, no burn. The code stayed valid
 * for its whole fifteen minutes, and Telegram retried the same update into the
 * same refusal for ever.
 *
 * These checks pin the code being spent in both branches, inside a transaction
 * that carries the account.
 */
const PGLITE = '@electric-sql/pglite';
type TxLike = { exec(sql: string): Promise<unknown>; query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };
type PGliteLike = TxLike & { transaction<T>(fn: (tx: TxLike) => Promise<T>): Promise<T>; close(): Promise<void> };
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as { PGlite: new () => PGliteLike } | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the telegram taken-chat checks');

const SECRET = 'test-session-secret';
const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CHAT = '4242';

function shim(db: PGliteLike) {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = '';
    strings.forEach((part, i) => { text += part; if (i < values.length) text += `$${i + 1}`; });
    return text;
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      return (await tx.query(build(strings, values), values)).rows;
    })) as unknown as Record<string, unknown>;
  const run = async (text: string, values: unknown[] = []) =>
    db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      return (await tx.query(text, values)).rows;
    });
  tag.unsafe = (text: string, values: unknown[] = []) => run(text, values);
  tag.begin = (fn: (tx: unknown) => Promise<unknown>) =>
    db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      const inner = ((strings: TemplateStringsArray, ...values: unknown[]) =>
        tx.query(build(strings, values), values).then((r) => r.rows)) as unknown as Record<string, unknown>;
      inner.unsafe = (text: string, values: unknown[] = []) => tx.query(text, values).then((r) => r.rows);
      return fn(inner);
    });
  return tag;
}

async function seeded(): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  await db.exec(accountsSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
  await db.exec(consentSql);
  await db.exec(devicesSql);
  await db.exec(`
    create role bills_api;
    grant usage on schema public to bills_api;
    grant select, insert, update, delete on accounts to bills_api;
    grant select, insert, update, delete on sessions to bills_api;
    grant select, insert, update, delete on access_codes to bills_api;
    grant select, insert, update, delete on notifications to bills_api;
    grant select, insert, update, delete on api_throttle to bills_api;
  `);
  await db.exec(isolationSql);
  await db.exec(linkSql);
  await db.exec(linkHashSql);
  await db.exec(chatOwnerSql);
  await db.exec(oneChatSql);
  await db.exec(`insert into accounts (id, google_sub, email, name, state, is_admin, telegram_chat_id)
                 values ('${OWNER}', 'sub-1', 'a@example.test', 'A', 'active', true, null),
                        ('${OTHER}', 'sub-2', 'b@example.test', 'B', 'active', false, '${CHAT}');
                 insert into sessions (id, account_id)
                 values ('33333333-3333-4333-8333-333333333333', '${OWNER}');`);
  return db;
}

function env(): Env {
  return {
    SESSION_SECRET: SECRET,
    SECRET_CODE: 'separate-code-key-for-testing-only-012345',
    TELEGRAM_BOT_USERNAME: 'bills_calc_bot',
    TELEGRAM_WEBHOOK_SECRET: 'hook',
  } as unknown as Env;
}

async function codeFor(db: PGliteLike, ctx: RequestContext): Promise<string> {
  const { token } = await signSession(
    { sub: OWNER, sid: '33333333-3333-4333-8333-333333333333', sv: 1 },
    SECRET,
  );
  const issued = await postTelegramLink(
    new Request('https://x/v1/account/telegram/link', { method: 'POST', headers: { authorization: `Bearer ${token}` } }),
    env(),
    ctx,
  );
  expect(issued.status).toBe(200);
  return ((await issued.json()) as { code: string }).code;
}

function start(code: string, chat: string): Request {
  return new Request('https://x/v1/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook' },
    body: JSON.stringify({ message: { text: `/start ${code}`, chat: { id: Number(chat) } } }),
  });
}

async function codes(db: PGliteLike) {
  return (
    await db.query<{ code_hash: string; used_at: string | null }>(
      'select code_hash, used_at from telegram_link_codes order by created_at desc',
    )
  ).rows;
}

async function chatOf(db: PGliteLike, id: string) {
  const row = await db.query<{ telegram_chat_id: string | null }>(
    'select telegram_chat_id from accounts where id = $1',
    [id],
  );
  return row.rows[0]?.telegram_chat_id ?? null;
}

live('a chat that belongs to another account', () => {
  it('spends the code when the ownership check sees the other account', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const code = await codeFor(db, ctx);

    const answer = await postTelegramWebhook(start(code, CHAT), env(), 'hook', ctx);
    expect(answer.status).toBe(200);

    // Nobody moved, and the code is spent - by the claim, inside the transaction
    // that then refused the link.
    expect(await chatOf(db, OWNER)).toBeNull();
    expect(await chatOf(db, OTHER)).toBe(CHAT);
    const rows = await codes(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.used_at).not.toBeNull();

    // A second delivery of the same Start links nothing either.
    await postTelegramWebhook(start(code, CHAT), env(), 'hook', ctx);
    expect(await chatOf(db, OWNER)).toBeNull();
    await db.close();
  });

  it('spends the code when the race reaches the unique index with a 23505', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;

    // The race, reproduced without threads: the ownership question answers "free"
    // the first time it is asked - the other account's link commits between the
    // check and the update - and the real answer afterwards. The update then hits
    // the unique index, which is what rolled the transaction back and left the
    // code unspent.
    // A sequence, not a table: `nextval` is not undone by the rollback this test
    // is about, so the first answer stays spent.
    await db.exec(`
      create sequence probe_calls;
      create or replace function app_telegram_chat_owner(chat_id text)
      returns uuid language plpgsql security definer set search_path = public, pg_temp as $fn$
      begin
        if nextval('probe_calls') = 1 then return null; end if;
        return '${OTHER}'::uuid;
      end $fn$;
      grant execute on function app_telegram_chat_owner(text) to bills_api;
    `);

    const code = await codeFor(db, ctx);
    const answer = await postTelegramWebhook(start(code, CHAT), env(), 'hook', ctx);
    expect(answer.status).toBe(200);

    // The point of the fix: the code is spent even though the transaction that
    // tried to link it was rolled back by the index.
    const rows = await codes(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.used_at).not.toBeNull();
    expect(await chatOf(db, OWNER)).toBeNull();
    expect(await chatOf(db, OTHER)).toBe(CHAT);

    // And it stays spent: a replay cannot link the chat to this account later.
    await postTelegramWebhook(start(code, CHAT), env(), 'hook', ctx);
    expect(await chatOf(db, OWNER)).toBeNull();
    await db.close();
  });

  it('still links when the chat is free', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    const code = await codeFor(db, ctx);

    const answer = await postTelegramWebhook(start(code, '777'), env(), 'hook', ctx);
    expect(answer.status).toBe(200);
    expect(await chatOf(db, OWNER)).toBe('777');
    const rows = await codes(db);
    expect(rows[0]?.used_at).not.toBeNull();
    await db.close();
  });
});
