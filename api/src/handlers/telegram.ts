import { ApiError } from '../errors';
import { json, readJsonOptional } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { postgresAccounts } from '../accounts';
import { withAccount } from '../db';
import { sendAccountAlert, sendTelegramMessage } from '../telegram';
import { hashLinkCode, requireCodeSecret } from '../codes';
import { requireAdmin, requireSession } from './auth';

/**
 * POST /v1/admin/telegram/send
 *
 * Sends one test message. With `{ "accountId": "..." }` it goes to that
 * account's linked chat; with no body it goes to the calling admin's own chat.
 * Admin only: this is the panel's button, not a customer feature.
 *
 * Every failure is its own sentence: not configured on the server, no linked
 * chat on the account, Telegram unreachable or refusing.
 */
export async function postTelegramSend(
  request: Request,
  env: Env,
  ctx: RequestContext,
): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);

  const body = await readJsonOptional<{ accountId?: unknown }>(request);
  let accountId = '';
  if (body.accountId !== undefined && body.accountId !== null) {
    if (typeof body.accountId !== 'string') {
      throw new ApiError(400, 'bad_account_id', 'معرّف الحساب غير صحيح.');
    }
    accountId = body.accountId.trim();
  }

  let chatId: string | null = session.account.telegramChatId;
  if (accountId !== '' && accountId !== session.account.id) {
    const target = await postgresAccounts(ctx.db()).getById(accountId);
    if (target === null) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
    chatId = target.telegramChatId;
  }

  const result = await sendTelegramMessage(
    env,
    chatId,
    'تنبيه تجريبي من حاسبة أذون الخزانة: قناة تيليجرام تعمل.',
  );

  return json({ ok: true, messageId: result.messageId });
}

/**
 * POST /v1/account/telegram/test: the signed-in account sends itself one test
 * message, so it can see that its own Telegram link works. Same sentences as the
 * admin test for each failure; nothing else leaves the server.
 */
export async function postTelegramSelfTest(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  // A test message the person asked for: kind 'account', so no preference stops it.
  const result = await sendAccountAlert(
    env,
    session.account,
    'account',
    'تنبيه تجريبي من حاسبة أذون الخزانة: قناة تيليجرام تعمل.',
  );
  return json({ ok: true, messageId: result.messageId });
}

/**
 * POST /v1/account/telegram/link
 *
 * Hands back a one-time code and the deep link that opens the bot with it. The
 * person presses Start in Telegram; the webhook below does the rest. The bot is
 * his existing one: this route reads its username from the environment and never
 * creates a second bot.
 */
export async function postTelegramLink(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const username = (env.TELEGRAM_BOT_USERNAME ?? '').trim().replace(/^@/, '');
  if (username === '') {
    throw new ApiError(
      503,
      'telegram_not_configured',
      'بوت تيليجرام غير مضبوط على الخادم بعد (TELEGRAM_BOT_USERNAME).',
    );
  }

  // Ten characters from the crypto source: short enough to type if the link does
  // not open, and about 48 bits, so guessing one is not a plan. What is stored is
  // the hash, never the code itself (sql/025).
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const code = Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 10);
  const hash = await hashLinkCode(code, requireCodeSecret(env));

  await withAccount(ctx.db(), session.account.id, async (tx) => {
    // One live code per account: a second request retires the first.
    await tx`update telegram_link_codes set used_at = now()
              where account_id = ${session.account.id}::uuid and used_at is null`;
    await tx`insert into telegram_link_codes (code_hash, account_id)
             values (${hash}, ${session.account.id}::uuid)`;
  });

  return json({
    code,
    deepLink: `https://t.me/${username}?start=${code}`,
    expiresInMinutes: 15,
    expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
  });
}

/**
 * POST /v1/telegram/webhook/:secret
 *
 * Telegram calls this. The secret in the path is compared with
 * TELEGRAM_WEBHOOK_SECRET; without a match the answer is 404, so a stranger
 * learns nothing. `/start <code>` links the chat to the account that asked for
 * that code, once, inside the fifteen minutes the code lives.
 */
/**
 * A secret compared without telling the caller how much of it was right.
 *
 * `!==` stops at the first different byte, which leaks the length of the shared
 * prefix to anyone who can time the answer. Every byte is compared here.
 */
function sameSecret(given: string, expected: string): boolean {
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let index = 0; index < given.length; index += 1) {
    diff |= given.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return diff === 0;
}

export async function postTelegramWebhook(
  request: Request,
  env: Env,
  secret: string,
  ctx: RequestContext,
): Promise<Response> {
  // Telegram's own mechanism first: with `secret_token` set on the webhook, every
  // update carries it in this header, so the secret stops travelling in the URL
  // and in every log that records one. The path secret stays as the fallback for
  // the webhook that is registered today, so this deploy breaks nothing.
  const expected = (env.TELEGRAM_WEBHOOK_SECRET ?? '').trim();
  const fromHeader = (request.headers.get('x-telegram-bot-api-secret-token') ?? '').trim();
  // The header is the only place the secret belongs: a secret in the URL ends up
  // in every access log, every proxy trace and every screenshot of the webhook
  // registration (row 43).
  //
  // The path form stays accepted only while TELEGRAM_ALLOW_PATH_SECRET is "1",
  // which is the transitional state: re-register the webhook with secret_token
  // (scripts/register_telegram_webhook.mjs), confirm one update arrives with the
  // header, then remove that variable. Without it the path is not a credential.
  const pathAllowed = (env.TELEGRAM_ALLOW_PATH_SECRET ?? '').trim() === '1';
  const matched =
    sameSecret(fromHeader, expected) || (pathAllowed && sameSecret(secret, expected));
  if (expected === '' || !matched) {
    throw new ApiError(404, 'not_found', 'غير موجود.');
  }

  const update = await readJsonOptional<{
    message?: { text?: string; chat?: { id?: number | string } };
  }>(request);
  const text = update.message?.text ?? '';
  const chatId = update.message?.chat?.id;
  if (chatId === undefined || chatId === null) return json({ ok: true });

  const match = /^\/start(?:@\w+)?\s+(\S+)$/.exec(text.trim());
  if (!match) return json({ ok: true });
  const code = match[1] ?? '';

  // The code is only ever stored as a hash, so what the person typed is hashed
  // here with the same secret and the same shape (sql/025).
  const hash = await hashLinkCode(code, requireCodeSecret(env));
  const found = await ctx.db().unsafe<{ id: string | null }[]>(
    `select app_account_id_by_telegram_code($1)::text as id`,
    [hash],
  );
  const accountId = found[0]?.id ?? null;
  if (accountId === null) return json({ ok: true });

  await withAccount(ctx.db(), accountId, async (tx) => {
    // The claim is the first statement and it is a claim: `used_at is null` in
    // the WHERE means two updates racing on one code cannot both win, so a code
    // is spent once (row 44). Before this the update matched whatever was there
    // and a second delivery of the same update linked the chat again.
    const claimed = await tx.unsafe<{ id: string }[]>(
      // returning code_hash, not id: 017 created the table with `code` as its
      // key and 025 added code_hash, so there is no id column to return. What
      // the claim needs is only "did this update touch a row".
      `update telegram_link_codes set used_at = now()
        where code_hash = $1 and used_at is null
        returning code_hash`,
      [hash],
    );
    if (claimed.length === 0) return;
    // 040: the guard on `accounts` refuses a telegram_chat_id change from anyone
    // but the admin unless the transaction says it is linking. That is what this
    // flag is: the code above was proved to belong to this account, and the chat
    // id it came from is the only column that may move.
    await tx`select set_config('app.telegram_link', 'on', true)`;
    // One chat belongs to one account: 045 makes the database say so, and this
    // answers as a conflict instead of stealing the chat from whoever has it.
    const taken = await tx.unsafe<{ id: string }[]>(
      `select id::text as id from accounts
        where telegram_chat_id = $1 and id <> $2::uuid limit 1`,
      [String(chatId), accountId],
    );
    if (taken.length > 0) {
      throw new ApiError(409, 'chat_already_linked', 'هذه المحادثة مربوطة بحساب آخر.');
    }
    await tx`update accounts set telegram_chat_id = ${String(chatId)}
              where id = ${accountId}::uuid`;
  });

  return json({ ok: true });
}
