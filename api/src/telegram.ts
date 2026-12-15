import { logWorkerError } from './logging';
import type { Env } from './env';
import { ApiError } from './errors';
import type { Account } from './accounts';

/**
 * Sending one Telegram message.
 *
 * One function on purpose: the admin panel's test send uses it today, and the
 * automatic "a new auction landed" alert will use it when that ships. It is the
 * only place that knows the Bot API's shape.
 *
 * Nothing secret or personal leaves here: the bot token is never logged, the
 * chat id is never returned to a client, and responses or errors from Telegram
 * are not copied into the Worker log.
 */

const TELEGRAM_API = 'https://api.telegram.org';
const TIMEOUT_MS = 10_000;

export interface TelegramSendResult {
  messageId: number | null;
}

export async function sendTelegramMessage(
  env: Env,
  chatId: string | null | undefined,
  text: string,
): Promise<TelegramSendResult> {
  const token = (env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (token === '') {
    throw new ApiError(503, 'telegram_not_configured', 'إرسال تيليجرام غير مُهيّأ على الخادم بعد.');
  }
  const target = (chatId ?? '').trim();
  if (target === '') {
    throw new ApiError(409, 'telegram_not_linked', 'لا يوجد حساب تيليجرام مرتبط بهذا الحساب.');
  }

  let response: Response;
  try {
    response = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: target,
        text,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // Timeout, DNS, TLS, a body that never arrives: all one answer for the app.
    logWorkerError('telegram_unreachable');
    throw new ApiError(502, 'telegram_unreachable', 'تعذّر الوصول إلى تيليجرام. حاول مرة أخرى.');
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  const record = (typeof body === 'object' && body !== null ? body : {}) as {
    ok?: boolean;
    result?: { message_id?: number };
  };

  if (!response.ok || record.ok !== true) {
    logWorkerError('telegram_rejected');
    throw new ApiError(502, 'telegram_rejected', 'رفض تيليجرام الرسالة. تحقّق من إعدادات البوت.');
  }

  const messageId = typeof record.result?.message_id === 'number' ? record.result.message_id : null;
  return { messageId };
}

/** The four categories a notification can carry, same words as the notifications table. */
export type AlertKind = 'market' | 'maturity' | 'account' | 'security';

/**
 * May this message reach this account?
 *
 * `market` and `maturity` are the two the customer chooses in the app (sql/022).
 * `account` and `security` always go: a new sign-in, a suspension or a renewal
 * reminder is how the person knows something happened to their own account, and
 * there is no switch for them anywhere.
 */
export function alertAllowed(account: Account, kind: AlertKind): boolean {
  if (kind === 'market') return account.notifyMarket;
  if (kind === 'maturity') return account.notifyMaturity;
  return true;
}

/**
 * The only way an account-targeted message leaves the Worker.
 *
 * The preference is checked here rather than at each caller, so a sender added
 * later cannot forget it: with the switch off, nothing is sent, nothing is
 * logged as sent, and the answer says why. A message with no linked chat still
 * raises the same 409 as before; a switched-off kind is a quiet, honest skip, not
 * an error the customer has to see.
 */
export async function sendAccountAlert(
  env: Env,
  account: Account,
  kind: AlertKind,
  text: string,
): Promise<{ sent: boolean; messageId: number | null; skipped?: 'preference' }> {
  if (!alertAllowed(account, kind)) {
    return { sent: false, messageId: null, skipped: 'preference' };
  }
  const result = await sendTelegramMessage(env, account.telegramChatId, text);
  return { sent: true, messageId: result.messageId };
}
