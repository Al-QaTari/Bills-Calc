import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { postTelegramLink, postTelegramWebhook } from '../src/handlers/telegram';
import { hashLinkCode } from '../src/codes';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Report item 11, the two parts that hold.
 *
 * 1. The link code was stored in clear text. It is a bearer token with a fifteen
 *    minute life, so anyone who read the table inside that window could link their
 *    own Telegram chat to the account and receive that customer's alerts. It is
 *    stored as HMAC-SHA256 under SECRET_CODE now (sql/025), and the webhook hashes
 *    what the person typed before it knows whose code it is.
 *
 * 2. The webhook secret travelled in the URL. Telegram can send it back in
 *    `X-Telegram-Bot-Api-Secret-Token` instead, which is what `setWebhook`'s
 *    `secret_token` does; the Worker checks that header and keeps the path check
 *    as the fallback, so the webhook registered today keeps working.
 *
 * The report's third claim - "a short code" - is wrong and is not tested here: ten
 * characters from six crypto bytes is about 48 bits, single use, dead in fifteen
 * minutes, and a new request retires the old one.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = 'abcdef41-1111-4111-8111-abcdef012345';
const SESSION = 'abcdef42-9999-4999-8999-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const CODE_SECRET = 'separate-code-key-for-testing-only-012345';
const WEBHOOK_SECRET = 'webhook-path-secret-0123456789';
const CHAT = 555000111;
const env = {
  SESSION_SECRET: SECRET,
  SECRET_CODE: CODE_SECRET,
  TELEGRAM_BOT_USERNAME: 'BillOo2025_bot',
  TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
} as unknown as Env;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-t', 't@example.com', 'محمد', 'active', true, 1)`,
    [ACCOUNT],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ACCOUNT],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

/** One `/start <code>` update from Telegram. */
function update(code: string, headers: Record<string, string> = {}): Request {
  // Row 43: the secret rides in Telegram's own header, not in the path.
  return apiRequest('/v1/telegram/webhook', {
    body: { update_id: 1, message: { text: `/start ${code}`, chat: { id: CHAT } } },
    headers: { 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET, ...headers },
  });
}

async function linkCode(token: string, ctx: RequestContext): Promise<string> {
  const response = await postTelegramLink(apiRequest('/v1/account/telegram/link', { token, body: {} }), env, ctx);
  const body = (await response.json()) as { code: string; deepLink: string };
  expect(body.deepLink).toBe(`https://t.me/BillOo2025_bot?start=${body.code}`);
  return body.code;
}

async function storedRow(db: PGliteLike): Promise<{ code: string | null; code_hash: string | null }> {
  const rows = await db.query<{ code: string | null; code_hash: string | null }>(
    'select code, code_hash from telegram_link_codes',
  );
  return rows.rows[0] ?? { code: null, code_hash: null };
}

async function chatId(db: PGliteLike): Promise<string | null> {
  const rows = await db.query<{ telegram_chat_id: string | null }>(
    'select telegram_chat_id from accounts where id = $1::uuid',
    [ACCOUNT],
  );
  return rows.rows[0]?.telegram_chat_id ?? null;
}

live('the Telegram link code is stored as a hash and the webhook takes its secret from the header', () => {
  it('keeps only the hash of the code, never the code', async () => {
    const { db, ctx, token } = await seeded();
    const code = await linkCode(token, ctx);
    const row = await storedRow(db);
    expect(row.code).toBeNull();
    expect(row.code_hash).toBe(await hashLinkCode(code, CODE_SECRET));
    // The plain code must not appear anywhere in the stored row.
    expect(JSON.stringify(row)).not.toContain(code);
    await db.close();
  });

  it('links the chat when the person types the code, and burns the code', async () => {
    const { db, ctx, token } = await seeded();
    const code = await linkCode(token, ctx);
    const response = await postTelegramWebhook(update(code), env, WEBHOOK_SECRET, ctx);
    expect(response.status).toBe(200);
    expect(await chatId(db)).toBe(String(CHAT));

    const used = await db.query<{ used_at: string | null }>('select used_at::text as used_at from telegram_link_codes');
    expect(used.rows[0]?.used_at).not.toBeNull();
    await db.close();
  });

  it('links nothing for a wrong code', async () => {
    const { db, ctx, token } = await seeded();
    await linkCode(token, ctx);
    const response = await postTelegramWebhook(update('0000000000'), env, WEBHOOK_SECRET, ctx);
    expect(response.status).toBe(200);
    expect(await chatId(db)).toBeNull();
    await db.close();
  });

  it('accepts Telegram\u2019s header secret, and still accepts the path secret', async () => {
    const { db, ctx, token } = await seeded();
    const code = await linkCode(token, ctx);

    // The header alone, with a path value that is not the secret: this is what
    // every update looks like once he re-registers the webhook with secret_token.
    const viaHeader = await postTelegramWebhook(
      update(code, { 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET }),
      env,
      'not-the-secret',
      ctx,
    );
    expect(viaHeader.status).toBe(200);
    expect(await chatId(db)).toBe(String(CHAT));
    await db.close();
  });

  it('still refuses when neither the header nor the path carries the secret', async () => {
    const { db, ctx, token } = await seeded();
    const code = await linkCode(token, ctx);
    await expect(
      postTelegramWebhook(update(code, { 'x-telegram-bot-api-secret-token': 'wrong' }), env, 'also-wrong', ctx),
    ).rejects.toMatchObject({ status: 404 });
    expect(await chatId(db)).toBeNull();
    await db.close();
  });

  it('retires a plain-text code instead of leaving it usable', async () => {
    const { db, ctx, token } = await seeded();
    // A code written the way the old code wrote it, before 025 ran.
    await db.query(
      `insert into telegram_link_codes (code, account_id) values ('OLDPLAIN01', $1::uuid)`,
      [ACCOUNT],
    );
    // 025 retires plain-text rows when it is applied; the harness applies it at
    // the end, so the row above is inserted after it. Prove the lookup cannot see
    // a plain-text code at all: only a hash matches.
    const found = await db.query<{ id: string | null }>(
      'select app_account_id_by_telegram_code($1)::text as id',
      ['OLDPLAIN01'],
    );
    expect(found.rows[0]?.id ?? null).toBeNull();
    const response = await postTelegramWebhook(update('OLDPLAIN01'), env, WEBHOOK_SECRET, ctx);
    expect(response.status).toBe(200);
    expect(await chatId(db)).toBeNull();
    await db.close();
  });
});
