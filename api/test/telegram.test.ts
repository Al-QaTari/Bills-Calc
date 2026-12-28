import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { sendTelegramMessage } from '../src/telegram';

const env = (over: Partial<Env> = {}): Env =>
  ({ TELEGRAM_BOT_TOKEN: 'bot-token', ...over }) as Env;

const reply = (body: unknown, init: ResponseInit = { status: 200 }) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), init);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sending one Telegram message', () => {
  it('sends to the linked chat and returns the message id', async () => {
    const fetchMock = vi.fn(async () => reply({ ok: true, result: { message_id: 42 } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await sendTelegramMessage(env(), '123456', 'نص');

    expect(result).toEqual({ messageId: 42 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.telegram.org/botbot-token/sendMessage');
    expect(JSON.parse(String(init.body))).toMatchObject({ chat_id: '123456', text: 'نص' });
  });

  it('refuses with 503 when the bot token is not set', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(sendTelegramMessage(env({ TELEGRAM_BOT_TOKEN: '' }), '123456', 'نص')).rejects.toMatchObject({
      status: 503,
      code: 'telegram_not_configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses with 409 when the account has no linked chat', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(sendTelegramMessage(env(), null, 'نص')).rejects.toMatchObject({
      status: 409,
      code: 'telegram_not_linked',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 502 when Telegram rejects the message, and keeps the reason out of the error', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply({ ok: false, description: 'Bad Request: chat not found' }, { status: 400 })),
    );

    const error = await sendTelegramMessage(env(), '123456', 'نص').catch((e: unknown) => e as { status: number; code: string; message: string });

    expect(error).toMatchObject({ status: 502, code: 'telegram_rejected' });
    expect((error as { message: string }).message).not.toContain('chat not found');
    expect(logged).toHaveBeenCalled();
  });

  it('says the bot token is the problem on a 401, and keeps the reason out', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply({ ok: false, description: 'Unauthorized' }, { status: 401 })),
    );

    const error = await sendTelegramMessage(env(), '123456', 'نص').catch(
      (e: unknown) => e as { status: number; code: string; message: string },
    );

    expect(error).toMatchObject({ status: 503, code: 'telegram_token_rejected' });
    expect((error as { message: string }).message).toContain('رمز بوت تيليجرام');
    // This one is the bot's own credential, so pointing at the bot settings is
    // the right instruction - it is the 403 that must not say that.
    expect((error as { message: string }).message).toContain('إعدادات البوت');
    expect((error as { message: string }).message).not.toContain('Unauthorized');
    expect(logged).toHaveBeenCalled();
  });

  it('says the customer blocked the bot on a 403, not that the bot is misconfigured', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply({ ok: false, description: 'Forbidden: bot was blocked by the user' }, { status: 403 }),
      ),
    );

    const error = await sendTelegramMessage(env(), '123456', 'نص').catch(
      (e: unknown) => e as { status: number; code: string; message: string },
    );

    expect(error).toMatchObject({ status: 409, code: 'telegram_blocked' });
    expect((error as { message: string }).message).toContain('أوقف المستخدم استقبال رسائل البوت');
    expect((error as { message: string }).message).not.toContain('إعدادات البوت');
    expect(logged).toHaveBeenCalled();
  });

  it('answers 502 when Telegram answers with something that is not JSON', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>gateway</html>', { status: 200 })));

    await expect(sendTelegramMessage(env(), '123456', 'نص')).rejects.toMatchObject({
      status: 502,
      code: 'telegram_rejected',
    });
  });

  it('answers 502 when the request times out', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      }),
    );

    await expect(sendTelegramMessage(env(), '123456', 'نص')).rejects.toMatchObject({
      status: 502,
      code: 'telegram_unreachable',
    });
  });
});

/**
 * Item C: a 429 with parameters.retry_after is Telegram asking for a pause, not
 * a broken bot. It used to be the same 502 as a bad token, and the message was
 * dropped without ever trying again.
 */
describe('when Telegram asks for a pause', () => {
  it('waits what Telegram named and sends once more', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        reply(
          { ok: false, error_code: 429, parameters: { retry_after: 1 } },
          { status: 429 },
        ),
      )
      .mockResolvedValueOnce(reply({ ok: true, result: { message_id: 7 } }));
    vi.stubGlobal('fetch', fetchMock);

    const pending = sendTelegramMessage(env(), '123456', 'نص');
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toEqual({ messageId: 7 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('answers 429, not 502, when the wait is still being asked for', async () => {
    const fetchMock = vi.fn(async () =>
      reply({ ok: false, error_code: 429, parameters: { retry_after: 30 } }, { status: 429 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendTelegramMessage(env(), '123456', 'نص')).rejects.toMatchObject({
      status: 429,
      code: 'telegram_rate_limited',
    });
    // 30 seconds is longer than we will sit through, so no retry is made.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry any other rejection', async () => {
    const fetchMock = vi.fn(async () =>
      reply({ ok: false, description: 'chat not found' }, { status: 400 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendTelegramMessage(env(), '123456', 'نص')).rejects.toMatchObject({
      status: 502,
      code: 'telegram_rejected',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
