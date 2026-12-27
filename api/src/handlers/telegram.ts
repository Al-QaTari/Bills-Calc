import { ApiError } from '../errors';
import { logWorkerError } from '../logging';
import { json, readJsonOptional } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { postgresAccounts } from '../accounts';
import { withAccount } from '../db';
import { sendAccountAlert, sendTelegramMessage } from '../telegram';
import { hashLinkCode, requireCodeSecret } from '../codes';
import { requireAdmin, requireSession } from './auth';
import { bumpSnapshots } from './snapshot';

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
  try {
    const result = await sendAccountAlert(
      env,
      session.account,
      'account',
      'تنبيه تجريبي من حاسبة أذون الخزانة: قناة تيليجرام تعمل.',
    );
    return json({ ok: true, messageId: result.messageId });
  } catch (error) {
    // Item 7(d): the failure is also a row in the centre, for the account whose
    // link is broken - the one person who can do something about it. Deduped per
    // day, so ten taps in a row leave one row, not ten.
    if (error instanceof ApiError) {
      await noteTelegramProblem(ctx, session.account.id, error.message);
    }
    throw error;
  }
}

/**
 * One row a day per account about a broken Telegram link, written by the
 * security-definer function so it works whichever role the Worker is on.
 */
async function noteTelegramProblem(ctx: RequestContext, accountId: string, message: string): Promise<void> {
  const key = `telegram-problem:${accountId}:${new Date().toISOString().slice(0, 10)}`;
  try {
    await ctx.db().unsafe(
      `select write_notification($1::uuid, 'account', $2, $3, $4)`,
      [accountId, 'مشكلة في تنبيهات تيليجرام', message, key],
    );
  } catch {
    // A missing row is not a reason to change the answer the caller gets: the
    // error they asked about is already on its way.
  }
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
/**
 * Row 43: the end of the transitional path secret.
 *
 * `TELEGRAM_ALLOW_PATH_SECRET=1` exists only so the deploy that moved the secret
 * into Telegram's header does not break the webhook registered before it. A
 * transitional switch with no end date is a permanent one, so this one has an end
 * date: after it the flag is inert and the path is not a credential, whatever the
 * environment says. The sequence that retires it:
 *
 *   1. node scripts/register_telegram_webhook.mjs https://<worker>/v1/telegram/webhook
 *      (registers the bare path with secret_token, prints what it registered);
 *   2. link one account from the app and confirm the log shows no
 *      telegram_path_secret_used line (the header arrived, not the URL);
 *   3. remove TELEGRAM_ALLOW_PATH_SECRET from the Worker (`wrangler secret delete`
 *      or the dashboard) and deploy.
 *
 * From this date the third step is done by the clock even if nobody does it.
 */
export const PATH_SECRET_END = '2027-02-01T00:00:00Z';

export function pathSecretAccepted(env: Env, now: Date = new Date()): boolean {
  if ((env.TELEGRAM_ALLOW_PATH_SECRET ?? '').trim() !== '1') return false;
  return now.getTime() < Date.parse(PATH_SECRET_END);
}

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
  const headerMatch = sameSecret(fromHeader, expected);
  const pathMatch = pathSecretAccepted(env) && sameSecret(secret, expected);
  if (expected === '' || !(headerMatch || pathMatch)) {
    throw new ApiError(404, 'not_found', 'غير موجود.');
  }
  if (pathMatch && !headerMatch) {
    // Row 43: while the transitional flag is on, every update that still arrives
    // with the secret in the URL says so in the log. The sequence ends by itself on
    // PATH_SECRET_END, so the flag cannot become a permanent way to keep the secret
    // in every access log.
    logWorkerError('telegram_path_secret_used');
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

  let outcome: 'linked' | 'taken' = 'linked';
  let failure: unknown = null;
  try {
    await withAccount(ctx.db(), accountId, async (tx) => {
      // The claim is the first statement and it is a claim: `used_at is null` in
      // the WHERE means two updates racing on one code cannot both win, so a code
      // is spent once (row 44). Before this the update matched whatever was there
      // and a second delivery of the same update linked the chat again.
      //
      // The fifteen minutes are re-checked HERE, not only in the lookup above:
      // the lookup answered a moment ago, and a code that expires between the two
      // statements must not still link (row 44).
      const claimed = await tx.unsafe<{ id: string }[]>(
        // returning code_hash, not id: 017 created the table with `code` as its
        // key and 025 added code_hash, so there is no id column to return. What
        // the claim needs is only "did this update touch a row".
        `update telegram_link_codes set used_at = now()
          where code_hash = $1 and used_at is null
            and created_at > now() - interval '15 minutes'
          returning code_hash`,
        [hash],
      );
      if (claimed.length === 0) return;
      // 040: the guard on `accounts` refuses a telegram_chat_id change from anyone
      // but the admin unless the transaction says it is linking. That is what this
      // flag is: the code above was proved to belong to this account, and the chat
      // id it came from is the only column that may move.
      await tx`select set_config('app.telegram_link', 'on', true)`;
      // One chat belongs to one account (045). The question is asked through 048's
      // SECURITY DEFINER function, because the plain select under this account's
      // row-level security cannot see the other account's row: it answered "free"
      // and the update then hit the unique index with a 23505, which rolled the
      // transaction back - the code was never consumed and Telegram retried for
      // ever (row 44).
      const owner = await tx.unsafe<{ id: string | null }[]>(
        `select app_telegram_chat_owner($1)::text as id`,
        [String(chatId)],
      );
      const ownerId = owner[0]?.id ?? null;
      if (ownerId !== null && ownerId !== accountId) {
        outcome = 'taken';
        return;
      }
      await tx`update accounts set telegram_chat_id = ${String(chatId)}
                where id = ${accountId}::uuid`;
      // The chat id is half of what the snapshot's notifications block says about
      // this account, and this write never retired the cached copy.
      await bumpSnapshots(tx, accountId);
    });
  } catch (error) {
    // A race can still reach the unique index between the check and the update.
    // That is the same answer, not a failure to retry: the code is spent below and
    // the chat is told.
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== '23505') throw error;
    failure = error;
    outcome = 'taken';
  }

  if (outcome === 'taken') {
    // The code is spent in a transaction of its own, because the one that refused
    // the link is gone.
    //
    // It used to be spent on the bare connection, with no account set - and that
    // is the defect: the policy on telegram_link_codes is owner-only, so an update
    // with no `app.account_id` matches nothing, changes nothing and reports
    // nothing. The code stayed valid for the whole fifteen minutes, and every
    // retry from Telegram walked into the same refusal. Spending it inside
    // `withAccount` is what makes the claim real.
    //
    // The ownership question is asked again here, through 048's SECURITY DEFINER
    // function: a 23505 is the unique index on `accounts.telegram_chat_id`, and if
    // the function says the chat is free (or already this account's) then the
    // conflict came from somewhere else and must not be reported as "taken".
    const settled = await withAccount(
      ctx.db(),
      accountId,
      async (tx) => {
        const held = await tx.unsafe<{ id: string | null }[]>(
          `select app_telegram_chat_owner($1)::text as id`,
          [String(chatId)],
        );
        const ownerId = held[0]?.id ?? null;
        if (ownerId !== null && ownerId !== accountId) {
          await tx.unsafe(
            `update telegram_link_codes set used_at = now() where code_hash = $1 and used_at is null`,
            [hash],
          );
          return { taken: true, ownerId };
        }
        if (ownerId === accountId) {
          // The chat is this account's already, so the index refused a write that
          // changed nothing. The code has served its purpose either way.
          await tx.unsafe(
            `update telegram_link_codes set used_at = now() where code_hash = $1 and used_at is null`,
            [hash],
          );
          return { taken: false, ownerId };
        }
        return { taken: false, ownerId };
      },
      // Setting `used_at` twice is the same as once, so a connection that dropped
      // before the commit can be replayed.
      { retry: true },
    );

    if (!settled.taken) {
      if (settled.ownerId === accountId) return json({ ok: true });
      // Not a taken chat: this was a real failure and the code stays usable for
      // the next delivery.
      throw failure;
    }

    try {
      await sendTelegramMessage(
        env,
        String(chatId),
        'هذه المحادثة مربوطة بحساب آخر في حاسبة أذون الخزانة. افتح التطبيق بالحساب الآخر وافصل المحادثة منه، ثم اطلب كودًا جديدًا.',
      );
    } catch {
      // Telling the chat is a courtesy; the link is already refused.
    }
  }

  return json({ ok: true });
}

/**
 * DELETE /v1/account/telegram/link
 *
 * Unlinks this account's Telegram chat. A customer who linked the wrong Telegram
 * account had no way back: the app could link a chat and send a test message,
 * never unlink, so the wrong chat kept receiving his alerts until an admin
 * changed the row by hand.
 *
 * The chat id is the only column that moves. 040's guard lets a customer's own
 * transaction change it when the transaction says it may (`app.telegram_link`),
 * which is the flag the webhook sets after proving a one-time code; here the
 * proof is the session, and the value written is NULL.
 *
 * Nothing is deleted and nothing else changes: the alerts simply have no chat to
 * go to until he links again. The snapshot is bumped because its notifications
 * block carries the chat id.
 */
export async function deleteTelegramLink(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const unlinked = await withAccount(ctx.db(), session.account.id, async (tx) => {
    await tx`select set_config('app.telegram_link', 'on', true)`;
    const rows = await tx.unsafe<{ id: string }[]>(
      `update accounts set telegram_chat_id = null
        where id = $1::uuid and telegram_chat_id is not null
        returning id::text as id`,
      [session.account.id],
    );
    if (rows.length === 0) return false;
    await bumpSnapshots(tx, session.account.id);
    return true;
  });
  // Not an error when there was nothing to unlink: the caller asked for the chat
  // to be gone, and it is. The body says whether anything moved.
  return json({ ok: true, unlinked });
}
