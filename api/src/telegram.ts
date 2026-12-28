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

/** The longest pause we will sit through before answering the caller. */
const RETRY_AFTER_MAX_SECONDS = 5;

interface TelegramBody {
  ok?: boolean;
  result?: { message_id?: number };
  parameters?: { retry_after?: number };
}

/** The pause Telegram asked for, in whole seconds, or null when it named none. */
function retryAfterSeconds(body: TelegramBody): number | null {
  const raw = body.parameters?.retry_after;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.ceil(raw) : null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

  const attempt = async (): Promise<{ response: Response; record: TelegramBody }> => {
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
    const record = (typeof body === 'object' && body !== null ? body : {}) as TelegramBody;
    return { response, record };
  };

  let { response, record } = await attempt();

  // 429 is not a broken bot: it is Telegram asking for a pause, and it says how
  // long. It used to be reported as the same 502 as a bad token, which told the
  // admin to check settings that were fine and dropped the message. One retry,
  // inside the wait Telegram named and inside a bound of our own, and nothing
  // else is retried.
  if (response.status === 429) {
    const wait = retryAfterSeconds(record);
    if (wait !== null && wait <= RETRY_AFTER_MAX_SECONDS) {
      await sleep(wait * 1000);
      ({ response, record } = await attempt());
    }
    if (response.status === 429) {
      logWorkerError('telegram_rate_limited');
      throw new ApiError(
        429,
        'telegram_rate_limited',
        'تيليجرام طلب الانتظار قبل إرسال رسالة أخرى. حاول بعد قليل.',
      );
    }
  }

  if (!response.ok || record.ok !== true) {
    // 401 and 403 are two different problems and used to read as one.
    // 401 is the bot's own credential - revoked, rotated or mistyped - and
    // only whoever runs the bot can fix it. 403 is the customer's side: they
    // blocked the bot or removed it from the chat, so nothing in the bot's
    // settings will change it. Everything else stays the generic rejection.
    if (response.status === 401) {
      logWorkerError('telegram_token_rejected');
      throw new ApiError(
        503,
        'telegram_token_rejected',
        'تعذّر إرسال الرسالة: رمز بوت تيليجرام غير صالح أو تم إلغاؤه. يرجى مراجعة إعدادات البوت.',
      );
    }
    if (response.status === 403) {
      logWorkerError('telegram_blocked');
      throw new ApiError(
        409,
        'telegram_blocked',
        'تعذّر إرسال الرسالة: أوقف المستخدم استقبال رسائل البوت أو أزاله من المحادثة، ويتعيّن عليه بدء المحادثة مع البوت من جديد.',
      );
    }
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
