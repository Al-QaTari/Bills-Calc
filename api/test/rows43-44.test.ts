import { describe, expect, it } from 'vitest';
import { migrated, PGlite } from './harness';
import { postTelegramWebhook } from '../src/handlers/telegram';
import { apiRequest, pgliteSql } from './harness';
import type { RequestContext } from '../src/request-context';
import type { Env } from '../src/env';

/**
 * Row 43: the webhook secret belonged in the header, and the path form is only a
 * transitional credential. Row 44: a link code is spent once, and a chat belongs
 * to one account - the database says so now.
 */
const live = PGlite ? describe : describe.skip;
const SECRET = 'hook-secret';
const ADMIN = '11111111-1111-4111-8111-111111111111';

live('row 43: the webhook secret', () => {
  it('accepts the header, and refuses the path once the transitional flag is gone', async () => {
    const db = await migrated();
    const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
    const env = { TELEGRAM_WEBHOOK_SECRET: SECRET } as unknown as Env;
    const body = JSON.stringify({ message: { text: 'hello', chat: { id: 1 } } });

    const viaHeader = await postTelegramWebhook(
      new Request('https://api.example.com/v1/telegram/hook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
        body,
      }),
      env,
      'anything',
      ctx,
    );
    expect(viaHeader.status).toBe(200);

    await expect(
      postTelegramWebhook(
        new Request('https://api.example.com/v1/telegram/hook', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }),
        env,
        SECRET,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404 });

    // The transitional flag is what keeps today's registered webhook working.
    await expect(
      postTelegramWebhook(
        new Request('https://api.example.com/v1/telegram/hook', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }),
        { ...env, TELEGRAM_ALLOW_PATH_SECRET: '1' } as unknown as Env,
        SECRET,
        ctx,
      ),
    ).resolves.toBeDefined();
    await db.close();
  });
});

live('row 44: one chat per account', () => {
  it('the database refuses a second account on the same chat', async () => {
    const db = await migrated();
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, telegram_chat_id)
       values ($1, 'a', 'a@example.com', 'a', 'active', true, '555'),
              ('22222222-2222-4222-8222-222222222222', 'b', 'b@example.com', 'b', 'active', false, null)`,
      [ADMIN],
    );
    await expect(
      db.query(`update accounts set telegram_chat_id = '555' where id = '22222222-2222-4222-8222-222222222222'`),
    ).rejects.toThrow(/accounts_telegram_chat_id_key|duplicate key/);
    await db.close();
  });

  it('a link code is spent once, even when the same update arrives twice', async () => {
    const db = await migrated();
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin)
       values ($1, 'a', 'a@example.com', 'a', 'active', true)`,
      [ADMIN],
    );
    await db.query(
      `insert into telegram_link_codes (code, account_id) values ('hash-1', $1)`,
      [ADMIN],
    );
    const claim = `update telegram_link_codes set used_at = now()
                    where code = 'hash-1' and used_at is null returning code`;
    const first = await db.query<{ code: string }>(claim);
    const second = await db.query<{ code: string }>(claim);
    expect(first.rows).toHaveLength(1);
    expect(second.rows).toHaveLength(0);
    await db.close();
  });
});
