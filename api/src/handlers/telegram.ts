import { ApiError } from '../errors';
import { json, readJsonOptional } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { postgresAccounts } from '../accounts';
import { sendTelegramMessage } from '../telegram';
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
  const result = await sendTelegramMessage(
    env,
    session.account.telegramChatId,
    'تنبيه تجريبي من حاسبة أذون الخزانة: قناة تيليجرام تعمل.',
  );
  return json({ ok: true, messageId: result.messageId });
}
