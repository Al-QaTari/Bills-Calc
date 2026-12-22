import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import isolationSql from '../sql/004_isolation_policies.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import devicesSql from '../sql/003_sessions_devices.sql?raw';
import linkSql from '../sql/017_telegram_link.sql?raw';
import linkHashSql from '../sql/025_telegram_code_hash.sql?raw';
import chatOwnerSql from '../sql/048_telegram_chat_owner.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import { postTelegramLink, postTelegramWebhook } from '../src/handlers/telegram';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Linking a Telegram chat without a developer: the app asks for a code, the
 * person presses Start, the webhook records the chat on that account.
 */
const PGLITE = '@electric-sql/pglite';
type TxLike = { exec(sql: string): Promise<unknown>; query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };
type PGliteLike = TxLike & { transaction<T>(fn: (tx: TxLike) => Promise<T>): Promise<T>; close(): Promise<void> };
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as { PGlite: new () => PGliteLike } | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the telegram link checks');

const SECRET = 'test-session-secret';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';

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
  // 025 turns the stored code into a hash; the route writes that column now.
  await db.exec(linkHashSql);
    await db.exec(chatOwnerSql);
  await db.exec(`insert into accounts (id, google_sub, email, name, state, is_admin)
                 values ('${ACCOUNT}', 'sub-1', 'a@example.test', 'A', 'active', true);
                 insert into sessions (id, account_id)
                 values ('22222222-2222-4222-8222-222222222222', '${ACCOUNT}');`);
  return db;
}

live('linking a chat', () => {
  it('issues a code and links the chat the webhook reports', async () => {
    const db = await seeded();
    const ctx = { db: () => shim(db) } as unknown as RequestContext;
    // SECRET_CODE is what the link code is hashed under now (sql/025): without it
    // the route answers 503 rather than storing a code in clear text.
    const env = { SESSION_SECRET: SECRET, SECRET_CODE: 'separate-code-key-for-testing-only-012345', TELEGRAM_BOT_USERNAME: 'bills_calc_bot', TELEGRAM_WEBHOOK_SECRET: 'hook' } as unknown as Env;
    const { token } = await signSession({ sub: ACCOUNT, sid: '22222222-2222-4222-8222-222222222222', sv: 1 }, SECRET);
    const auth = { authorization: `Bearer ${token}` };

    const issued = await postTelegramLink(new Request('https://x/v1/account/telegram/link', { method: 'POST', headers: auth }), env, ctx);
    expect(issued.status).toBe(200);
    const body = (await issued.json()) as { code: string; deepLink: string };
    expect(body.deepLink.startsWith('https://t.me/bills_calc_bot?start=')).toBe(true);

    // A stranger's secret reaches nothing. The secret is the header value now
    // (row 43): the path form is only a transitional fallback.
    const refused = await postTelegramWebhook(
      new Request('https://x/v1/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong' }, body: JSON.stringify({ message: { text: `/start ${body.code}`, chat: { id: 42 } } }) }),
      env, 'wrong', ctx,
    ).catch((error: unknown) => error as { status?: number });
    expect((refused as { status?: number }).status).toBe(404);

    const hooked = await postTelegramWebhook(
      new Request('https://x/v1/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook' }, body: JSON.stringify({ message: { text: `/start ${body.code}`, chat: { id: 42 } } }) }),
      env, 'hook', ctx,
    );
    expect(hooked.status).toBe(200);
    const row = await db.query<{ telegram_chat_id: string | null }>('select telegram_chat_id from accounts where id = $1', [ACCOUNT]);
    expect(row.rows[0]?.telegram_chat_id).toBe('42');

    // The code is spent: a second Start changes nothing.
    await postTelegramWebhook(
      new Request('https://x/v1/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook' }, body: JSON.stringify({ message: { text: `/start ${body.code}`, chat: { id: 99 } } }) }),
      env, 'hook', ctx,
    );
    const again = await db.query<{ telegram_chat_id: string | null }>('select telegram_chat_id from accounts where id = $1', [ACCOUNT]);
    expect(again.rows[0]?.telegram_chat_id).toBe('42');
    await db.close();
  });
});
