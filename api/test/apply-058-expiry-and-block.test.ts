import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import expirySql from '../sql/058_expiry_alert_and_block.sql?raw';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { postBlock, postReject, postUnblock } from '../src/handlers/admin';
import { adminTelegramChat, effectiveState, expiryAlertText, expiringSubscriptions } from '../src/accounts';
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

/**
 * The day the database thinks it is.
 *
 * These tests used to pass a fixed '2026-12-28' while seeding `current_date + 5`,
 * so every assertion drifted by a day per day and the file went red on its own a
 * week later without a line of product code changing. Reading current_date from the
 * database keeps both sides on the same day for ever, and the assertions still say
 * exactly what they said: five days left, this date, this sentence.
 */
async function todayOf(db: PGliteLike): Promise<string> {
  const rows = await db.query<{ today: string }>('select current_date::text as today');
  return rows.rows[0]!.today;
}

/** A date in the app's own format: «02/01/2027». */
function dmy(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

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
    const alerts = await expiringSubscriptions(pgliteSql(db), await todayOf(db));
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
    const today = await todayOf(db);
    const first = await expiringSubscriptions(sql, today);
    expect(first).toHaveLength(1);

    // The sweep marks only after the message went out. Until then it keeps coming back.
    expect(await expiringSubscriptions(sql, today)).toHaveLength(1);

    // The period is the date the subscription runs to, read from the row rather
    // than typed: a fixed date here was the second half of the drift.
    const due = await db.query<{ paid_until: string }>(
      `select paid_until::text as paid_until from accounts where id = $1::uuid`,
      [DUE],
    );
    await db.query(`select mark_expiry_alerted($1::uuid, $2::date)`, [DUE, due.rows[0]!.paid_until]);
    expect(await expiringSubscriptions(sql, today)).toHaveLength(0);

    // He renews; the next period is a new period and is reported again.
    await db.query(`update accounts set paid_until = current_date + 3 where id = $1::uuid`, [DUE]);
    const again = await expiringSubscriptions(sql, today);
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
    const today = await todayOf(db);
    const [alert] = await expiringSubscriptions(pgliteSql(db), today);
    const text = expiryAlertText(alert!);
    expect(text).toContain('due@example.com');
    // Five days from the database's own today, so the date in the sentence moves
    // with the calendar and the assertion still means "the day it runs out".
    const due = await db.query<{ paid_until: string }>(
      `select paid_until::text as paid_until from accounts where id = $1::uuid`,
      [DUE],
    );
    expect(text).toContain(dmy(due.rows[0]!.paid_until));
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

  it('unblocking restores the state the block interrupted', async () => {
    // 062: the block used to overwrite `state` and lose what it interrupted, so
    // unblocking guessed from the date. These are the three rows that guess got
    // wrong: a rejected request, a suspended customer, and one inside the grace.
    const { db, ctx, token } = await seeded();
    const PENDING = 'abcdef06-6666-4666-8666-abcdef012345';
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until, created_at)
       values ($1::uuid, 'sub-pending', 'new@example.com', 'جديد', 'pendingApproval', false, 1, null, now())`,
      [PENDING],
    );
    // Rejected through the route, so the recorded state is the route's own doing.
    await postReject(
      apiRequest(`/v1/admin/accounts/${PENDING}/reject`, { token, body: {} }),
      env,
      PENDING,
      ctx,
    );
    const recorded = await db.query<{ state: string; state_before_block: string | null }>(
      `select state, state_before_block from accounts where id = $1::uuid`,
      [PENDING],
    );
    expect(recorded.rows[0]!.state).toBe('blocked');
    expect(recorded.rows[0]!.state_before_block).toBe('pendingApproval');

    // A customer the admin suspended, then blocked: the suspension is what comes back.
    await db.query(`update accounts set state_before_block = 'suspended', state = 'blocked', blocked = true where id = $1::uuid`, [DUE]);
    // A customer whose date passed five days ago: still inside the grace month.
    await db.query(
      `update accounts set state_before_block = 'active', state = 'blocked', blocked = true, paid_until = current_date - 5 where id = $1::uuid`,
      [LATER],
    );

    for (const id of [PENDING, DUE, LATER]) {
      const answer = await postUnblock(apiRequest(`/v1/admin/accounts/${id}/unblock`, { token, body: {} }), env, id, ctx);
      expect(answer.status).toBe(200);
    }

    expect((await row(db, PENDING)).state).toBe('pendingApproval');
    expect((await row(db, DUE)).state).toBe('suspended');
    const grace = await row(db, LATER);
    // 'active' on the row with the date five days gone: the grace month is what
    // decides, so he keeps the twenty-five days he had instead of going to expired.
    expect(grace.state).toBe('active');
    const paidUntil = (
      await db.query<{ paid_until: string }>(
        `select paid_until::text as paid_until from accounts where id = $1::uuid`,
        [LATER],
      )
    ).rows[0]!.paid_until;
    const account = { state: grace.state, isAdmin: false, paidUntil } as unknown as Parameters<typeof effectiveState>[0];
    expect(effectiveState(account)).toBe('active');
    // Past the grace month it is read-only, which is what the grace is for.
    expect(effectiveState({ ...account, paidUntil: '2020-01-01' } as typeof account)).toBe('readOnly');
    expect((await row(db, DUE)).blocked).toBe(false);
    // And the column is cleared, so the next block records its own interruption.
    const cleared = await db.query<{ state_before_block: string | null }>(
      `select state_before_block from accounts where id = $1::uuid`,
      [DUE],
    );
    expect(cleared.rows[0]!.state_before_block).toBeNull();
    await db.close();
  });

  it('unblocking asks the gate, like every other activation path', async () => {
    const { db, ctx, token } = await seeded();
    await db.query(`update accounts set state_before_block = 'active', state = 'blocked', blocked = true where id = $1::uuid`, [DUE]);
    // An unblock puts the account back inside the app, so it is refused while the
    // operator's switch is shut.
    await db.query(`update app_settings set value = '0' where key = 'multi_account_enabled'`);
    await expect(
      postUnblock(apiRequest(`/v1/admin/accounts/${DUE}/unblock`, { token, body: {} }), env, DUE, ctx),
    ).rejects.toMatchObject({ status: 403, code: 'multi_account_disabled' });
    expect((await row(db, DUE)).state).toBe('blocked');

    await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
    await postUnblock(apiRequest(`/v1/admin/accounts/${DUE}/unblock`, { token, body: {} }), env, DUE, ctx);
    expect((await row(db, DUE)).state).toBe('active');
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
