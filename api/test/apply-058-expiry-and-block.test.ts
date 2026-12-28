import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import expirySql from '../sql/058_expiry_alert_and_block.sql?raw';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { postBlock, postUnblock } from '../src/handlers/admin';
import { adminTelegramChat, expiryAlertText, expiringSubscriptions } from '../src/accounts';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * 058: two gaps the multi-customer audit found in the admin surface.
 *
 * 1. The expiry warning existed only for the customer. `warn_expiring_subscriptions`
 *    (023) writes an in-app notification to the customer's own account and skips the
 *    admin account on purpose, so he could lose a customer to a lapse without
 *    hearing about it. 058 gives the sweep a list of who is inside the window, once
 *    per customer per subscription period, and the Worker sends it to his chat.
 *
 * 2. `blocked` could only be set while rejecting a pending request, so a live
 *    customer could be suspended but never blocked.
 */
const here = dirname(fileURLToPath(import.meta.url));
const SNIPPET = join(here, '..', 'docs', 'operations', 'apply-058-neon.sql');
const MIGRATION = join(here, '..', 'sql', '058_expiry_alert_and_block.sql');
const checksumOf = (path: string): string =>
  createHash('sha256').update(readFileSync(path, 'utf8'), 'utf8').digest('hex');

const live = PGlite ? describe : describe.skip;

const ADMIN = 'abcdef01-1111-4111-8111-abcdef012345';
const DUE = 'abcdef02-2222-4222-8222-abcdef012345';
const LATER = 'abcdef03-3333-4333-8333-abcdef012345';
const LAPSED = 'abcdef04-4444-4444-8444-abcdef012345';
const SESSION = 'abcdef05-9999-4999-8999-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';

const env = { SESSION_SECRET: SECRET, MULTI_ACCOUNT_ENABLED: '1' } as unknown as Env;

/** The migration is applied by the harness; this seeds accounts around today. */
async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  // His own row carries the chat the alert goes to.
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until, telegram_chat_id, created_at) values
      ($1::uuid, 'sub-admin', 'me@example.com', 'محمد', 'active', true, 1, null, '  -100123  ', now() - interval '30 days'),
      ($2::uuid, 'sub-due', 'due@example.com', 'عميل', 'active', false, 1, current_date + 5, null, now() - interval '3 days'),
      ($3::uuid, 'sub-later', 'later@example.com', 'بعيد', 'active', false, 1, current_date + 40, null, now() - interval '2 days'),
      ($4::uuid, 'sub-lapsed', 'lapsed@example.com', 'منتهي', 'readOnly', false, 1, current_date - 60, null, now() - interval '1 day')`,
    [ADMIN, DUE, LATER, LAPSED],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ADMIN],
  );
  const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

async function row(db: PGliteLike, id: string) {
  const rows = await db.query<{ state: string; blocked: boolean; session_version: number }>(
    'select state, blocked, session_version from accounts where id = $1::uuid',
    [id],
  );
  return rows.rows[0]!;
}

live('058 and the admin surface', () => {
  it('the paste file is one transaction, with no psql-only syntax', () => {
    const text = readFileSync(SNIPPET, 'utf8');
    const lines = text.split('\n').map((line) => line.trim());
    expect(lines.filter((line) => /^begin;$/i.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^commit;$/i.test(line))).toHaveLength(1);
    expect(text.split('\n').some((line) => line.trim().startsWith('\\'))).toBe(false);
  });

  it('carries the checksum of the migration file it contains', () => {
    const text = readFileSync(SNIPPET, 'utf8');
    const recorded = (text.match(/expected constant text := '([0-9a-f]{64})'/) ?? [])[1];
    expect(recorded).toBe(checksumOf(MIGRATION));
  });

  it('lists the customer inside the window, and only him', async () => {
    const { db } = await seeded();
    const alerts = await expiringSubscriptions(pgliteSql(db), '2026-12-28');
    // DUE expires in 5 days: inside the 7-day window. LATER is 40 days out, LAPSED
    // is already read-only (023 only warns an active account), and the admin row is
    // never reported to himself.
    expect(alerts.map((alert) => alert.email)).toEqual(['due@example.com']);
    expect(alerts[0]!.daysLeft).toBe(5);
    await db.close();
  });

  it('reports a customer once per period, and again when the period changes', async () => {
    const { db } = await seeded();
    const sql = pgliteSql(db);
    const first = await expiringSubscriptions(sql, '2026-12-28');
    expect(first).toHaveLength(1);

    // The sweep marks only after the message went out. Until then it keeps coming back.
    expect(await expiringSubscriptions(sql, '2026-12-28')).toHaveLength(1);

    await db.query(`select mark_expiry_alerted($1::uuid, $2::date)`, [DUE, '2027-01-02']);
    expect(await expiringSubscriptions(sql, '2026-12-28')).toHaveLength(0);

    // He renews; the next period is a new period and is reported again.
    await db.query(`update accounts set paid_until = current_date + 3 where id = $1::uuid`, [DUE]);
    const again = await expiringSubscriptions(sql, '2026-12-28');
    expect(again).toHaveLength(1);
    expect(again[0]!.daysLeft).toBe(3);
    await db.close();
  });

  it('finds his chat without an account context, and answers null when there is none', async () => {
    const { db } = await seeded();
    expect(await adminTelegramChat(pgliteSql(db))).toBe('-100123');
    await db.query(`update accounts set telegram_chat_id = null where id = $1::uuid`, [ADMIN]);
    expect(await adminTelegramChat(pgliteSql(db))).toBeNull();
    await db.close();
  });

  it('says who, until when, and how long is left', async () => {
    const { db } = await seeded();
    const [alert] = await expiringSubscriptions(pgliteSql(db), '2026-12-28');
    const text = expiryAlertText(alert!);
    expect(text).toContain('due@example.com');
    expect(text).toContain('02/01/2027');
    expect(text).toContain('باقي 5 أيام');
    await db.close();
  });

  it('blocks a live customer, and the block ends his open sessions', async () => {
    const { db, ctx, token } = await seeded();
    const before = await row(db, DUE);
    expect(before.state).toBe('active');

    const answer = await postBlock(apiRequest(`/v1/admin/accounts/${DUE}/block`, { token, body: {} }), env, DUE, ctx);
    expect(answer.status).toBe(200);

    const after = await row(db, DUE);
    // The two things auth.ts reads on every sign-in, and the version bump that voids
    // the sessions already open.
    expect(after.state).toBe('blocked');
    expect(after.blocked).toBe(true);
    expect(after.session_version).toBe(before.session_version + 1);

    const sessions = await db.query<{ n: number }>(
      `select count(*)::int as n from sessions where account_id = $1::uuid and revoked_at is null`,
      [DUE],
    );
    expect(Number(sessions.rows[0]!.n)).toBe(0);
    await db.close();
  });

  it('refuses to block himself or his own admin row', async () => {
    const { db, ctx, token } = await seeded();
    await expect(
      postBlock(apiRequest(`/v1/admin/accounts/${ADMIN}/block`, { token, body: {} }), env, ADMIN, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'cannot_block_self' });
    await db.close();
  });

  it('unblocking puts the account back to what its date supports, never to active by default', async () => {
    const { db, ctx, token } = await seeded();
    await db.query(`update accounts set state = 'blocked', blocked = true where id = $1::uuid`, [DUE]);
    await db.query(`update accounts set state = 'blocked', blocked = true, paid_until = current_date - 5 where id = $1::uuid`, [LATER]);

    await postUnblock(apiRequest(`/v1/admin/accounts/${DUE}/unblock`, { token, body: {} }), env, DUE, ctx);
    await postUnblock(apiRequest(`/v1/admin/accounts/${LATER}/unblock`, { token, body: {} }), env, LATER, ctx);

    expect((await row(db, DUE)).state).toBe('active');
    expect((await row(db, LATER)).state).toBe('expired');
    expect((await row(db, DUE)).blocked).toBe(false);
    await db.close();
  });

  it('the grants are what the sweep needs, not a policy exemption', async () => {
    // The two functions the Worker calls are security definer on purpose: the sweep
    // has no account context, and the accounts policy is owner-only. A plain select
    // as the API role must still see nothing, or the exemption was unnecessary.
    const { db } = await seeded();
    const rows = await db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${DUE}', true)`);
      return tx.query<{ email: string }>('select email from accounts order by email');
    });
    expect(rows.rows.map((r) => r.email)).toEqual(['due@example.com']);
    await db.close();
  });
});
