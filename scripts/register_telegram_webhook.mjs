#!/usr/bin/env node
/**
 * Registers the Telegram webhook so the secret travels in Telegram's own header
 * instead of the URL (row 43).
 *
 * Telegram's `setWebhook` takes `secret_token`; once it is set, every update
 * carries `X-Telegram-Bot-Api-Secret-Token`. With that in place the secret no
 * longer sits in the webhook URL - and a URL is copied into access logs, proxy
 * traces and screenshots of this screen.
 *
 * Usage (the token is the bot token from BotFather, the secret is the same value
 * the Worker has in TELEGRAM_WEBHOOK_SECRET):
 *
 *   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... \
 *     node scripts/register_telegram_webhook.mjs https://<worker-host>/v1/telegram/webhook
 *
 * The secret must be 1-256 characters of A-Z, a-z, 0-9, underscore and hyphen:
 * Telegram refuses anything else, so it is checked here first with the same rule.
 *
 * `--show` prints the registration that is live now (and the URL it uses, with
 * the path segment masked) without changing anything.
 */

const [, , url, ...rest] = process.argv;
const show = rest.includes('--show');
const token = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
const secret = (process.env.TELEGRAM_WEBHOOK_SECRET ?? '').trim();

if (!token) {
  console.error('TELEGRAM_BOT_TOKEN is required (the bot token from BotFather).');
  process.exit(2);
}

function masked(value) {
  try {
    const parsed = new URL(value);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length > 2) parts[parts.length - 1] = '***';
    parsed.pathname = '/' + parts.join('/');
    return parsed.toString();
  } catch {
    return value;
  }
}

async function call(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json };
}

if (show) {
  const { status, json } = await call('getWebhookInfo');
  if (!json.ok) {
    console.error(`getWebhookInfo failed (${status}): ${json.description ?? 'unknown'}`);
    process.exit(1);
  }
  const info = json.result ?? {};
  // getWebhookInfo does not report whether secret_token is set, so what it does
  // say is printed as it comes: if updates are being refused for a wrong secret
  // Telegram puts that in last_error_message, and that is the signal to look at.
  console.log(`url:             ${masked(String(info.url ?? ''))}`);
  console.log(`pending updates: ${info.pending_update_count ?? 0}`);
  console.log(`last error:      ${info.last_error_message ?? 'none'}`);
  console.log(`allowed updates: ${(info.allowed_updates ?? []).join(',') || 'all'}`);
  process.exit(0);
}

if (!url || !/^https:\/\//.test(url)) {
  console.error('Usage: node scripts/register_telegram_webhook.mjs https://<host>/v1/telegram/webhook [--show]');
  process.exit(2);
}
if (!secret) {
  console.error('TELEGRAM_WEBHOOK_SECRET is required: it becomes the secret_token Telegram sends back in the header.');
  process.exit(2);
}
if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
  console.error('Telegram accepts only A-Z a-z 0-9 _ - in secret_token (1-256 characters).');
  process.exit(2);
}
if (new URL(url).pathname.replace(/\/+$/, '').endsWith(secret)) {
  console.error('The URL still ends with the secret. Register the bare path; the secret belongs in the header only.');
  process.exit(2);
}

const { status, json } = await call('setWebhook', {
  url,
  secret_token: secret,
  allowed_updates: ['message'],
  drop_pending_updates: false,
});
if (!json.ok) {
  console.error(`setWebhook failed (${status}): ${json.description ?? 'unknown'}`);
  process.exit(1);
}
console.log(`registered: ${masked(url)} with secret_token (header form).`);
console.log('Now send the bot one message and confirm the Worker accepts it, then remove TELEGRAM_ALLOW_PATH_SECRET.');
