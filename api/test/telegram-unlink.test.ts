import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { deleteTelegramLink } from '../src/handlers/telegram';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * The wrong Telegram account was a one-way door.
 *
 * The app could link a chat and send a test message, and the API had no route to
 * unlink one, so a customer who linked the wrong Telegram account kept receiving
 * another person's alerts until an admin edited the row by hand. The button needs
 * a route: this is it.
 *
 * The chat id is a privileged column (038/040): the handler says its transaction
 * may move it with `app.telegram_link`, the same flag the webhook sets once it has
 * proved a one-time code. Here the session is the proof.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = '77777777-7777-4777-8777-777777777777';
const OTHER = '88888888-8888-4888-8888-888888888888';
const SID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

async function seeded(linked = true): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, telegram_chat_id)
     values
      ($1::uuid, 'sub-7', 'u@example.com', 'عميل', 'active', false, 1, $3),
      ($2::uuid, 'sub-8', 'o@example.com', 'آخر', 'active', false, 1, '999999')`,
    [ACCOUNT, OTHER, linked ? '123456' : null],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent, last_seen_at) values ($1::uuid, $2::uuid, 'Flutter/3.24', now())`,
    [SID, ACCOUNT],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: SID, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

const chatOf = async (db: PGliteLike, id: string): Promise<string | null> => {
  const rows = await db.query<{ telegram_chat_id: string | null }>(
    `select telegram_chat_id from accounts where id = $1::uuid`,
    [id],
  );
  return rows.rows[0]?.telegram_chat_id ?? null;
};

live('unlinking the Telegram chat', () => {
  it('clears this account chat and says it moved', async () => {
    const { db, ctx, token } = await seeded();
    const response = await deleteTelegramLink(
      apiRequest('/v1/account/telegram/link', { token, method: 'DELETE' }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, unlinked: true });
    expect(await chatOf(db, ACCOUNT)).toBeNull();
    await db.close();
  });

  it('leaves the other account alone', async () => {
    const { db, ctx, token } = await seeded();
    await deleteTelegramLink(apiRequest('/v1/account/telegram/link', { token, method: 'DELETE' }), env, ctx);
    expect(await chatOf(db, OTHER)).toBe('999999');
    await db.close();
  });

  it('answers ok when there was nothing linked, and says nothing moved', async () => {
    const { db, ctx, token } = await seeded(false);
    const response = await deleteTelegramLink(
      apiRequest('/v1/account/telegram/link', { token, method: 'DELETE' }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, unlinked: false });
    await db.close();
  });

  it('refuses without a session', async () => {
    const { db, ctx } = await seeded();
    await expect(
      deleteTelegramLink(apiRequest('/v1/account/telegram/link', { method: 'DELETE' }), env, ctx),
    ).rejects.toMatchObject({ status: 401 });
    expect(await chatOf(db, ACCOUNT)).toBe('123456');
    await db.close();
  });

  it('moves the chat id and nothing else', async () => {
    const { db, ctx, token } = await seeded();
    const before = await db.query<{ state: string; session_version: number; is_admin: boolean }>(
      `select state, session_version, is_admin from accounts where id = $1::uuid`,
      [ACCOUNT],
    );
    await deleteTelegramLink(apiRequest('/v1/account/telegram/link', { token, method: 'DELETE' }), env, ctx);
    const after = await db.query<{ state: string; session_version: number; is_admin: boolean }>(
      `select state, session_version, is_admin from accounts where id = $1::uuid`,
      [ACCOUNT],
    );
    // Unlinking is not a suspension, a sign-out or a promotion: only the chat id
    // moved, so the account keeps working with its alerts parked.
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect(await chatOf(db, ACCOUNT)).toBeNull();
    await db.close();
  });
});
