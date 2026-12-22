import { afterEach, describe, expect, it, vi } from 'vitest';
import { PATH_SECRET_END, pathSecretAccepted, postTelegramWebhook } from '../src/handlers/telegram';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Row 43: the transitional path secret has an end date.
 *
 * The webhook now takes its secret from Telegram's own header. The path form is
 * still accepted while TELEGRAM_ALLOW_PATH_SECRET is "1", which is what lets the
 * deploy land without breaking the registration that is live - but a switch with
 * no end is a permanent one, so this one stops working on PATH_SECRET_END and says
 * so in the log while it is still in use.
 */
const SECRET = 'webhook-secret-for-the-test-0123456789';
const env = (over: Partial<Env> = {}): Env =>
  ({ TELEGRAM_WEBHOOK_SECRET: SECRET, ...over }) as unknown as Env;

function webhook(secretInPath: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://api.example.com/v1/telegram/webhook/${secretInPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: '{}',
  });
}

const ctx = { db: () => ({ unsafe: async () => [] }) } as unknown as RequestContext;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('row 43: the webhook secret', () => {
  it('accepts the header form whatever the flag says', async () => {
    const res = await postTelegramWebhook(
      webhook('anything', { 'x-telegram-bot-api-secret-token': SECRET }),
      env(),
      'anything',
      ctx,
    );
    expect(res.status).toBe(200);
  });

  it('accepts the path form only while the flag is on and the date has not passed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    expect(pathSecretAccepted(env({ TELEGRAM_ALLOW_PATH_SECRET: '1' }))).toBe(true);
    const res = await postTelegramWebhook(webhook(SECRET), env({ TELEGRAM_ALLOW_PATH_SECRET: '1' }), SECRET, ctx);
    expect(res.status).toBe(200);
  });

  it('stops accepting the path once the end date passes, flag or no flag', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(PATH_SECRET_END));
    expect(pathSecretAccepted(env({ TELEGRAM_ALLOW_PATH_SECRET: '1' }))).toBe(false);
    await expect(
      postTelegramWebhook(webhook(SECRET), env({ TELEGRAM_ALLOW_PATH_SECRET: '1' }), SECRET, ctx),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('refuses the path with no flag at all, and any wrong secret', async () => {
    await expect(postTelegramWebhook(webhook(SECRET), env(), SECRET, ctx)).rejects.toMatchObject({ status: 404 });
    await expect(
      postTelegramWebhook(webhook('wrong'), env({ TELEGRAM_ALLOW_PATH_SECRET: '1' }), 'wrong', ctx),
    ).rejects.toMatchObject({ status: 404 });
    // No secret configured on the Worker is a 404 too, never an open door.
    await expect(
      postTelegramWebhook(webhook(''), env({ TELEGRAM_WEBHOOK_SECRET: '' }), '', ctx),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('says in the log when the path form is what let an update in', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    await postTelegramWebhook(webhook(SECRET), env({ TELEGRAM_ALLOW_PATH_SECRET: '1' }), SECRET, ctx);
    expect(logged.mock.calls.map((call) => call[0])).toContain('telegram_path_secret_used');
  });
});
