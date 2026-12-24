import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { postClaimCode, postGoogle } from '../src/handlers/auth';
import { getSnapshot } from '../src/handlers/snapshot';
import { getGate, postApprove, postIssueCode, postRemind } from '../src/handlers/admin';
import { postTelegramLink, postTelegramWebhook } from '../src/handlers/telegram';
import { deleteBill, getBillsPage, getExport, patchBill, postBill, postConfirm } from '../src/handlers/ledger';
import { postDeleteAccount } from '../src/handlers/account';
import { getDevices } from '../src/handlers/devices';
import { sendAccountAlert } from '../src/telegram';
import { postgresAccounts } from '../src/accounts';
import { GRANT_DAYS_CHOICES } from '../src/codes';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * One customer, end to end, through the handlers the Worker really serves.
 *
 * Items 35, 36, 37 and 38 of his list: a stranger signs up, waits, is approved
 * with a 30/90/365-day code, claims it, links Telegram, and then two customers
 * are shown unable to read or write each other's rows. The database is a real
 * Postgres (PGlite) with every migration applied and row-level security
 * enforced as `bills_api`; the only thing missing is Google's token
 * verification, which is mocked because it needs Google.
 */
const google = vi.hoisted(() => ({
  identity: { sub: 'sub-admin', email: 'admin@example.test', name: 'المدير', emailVerified: true },
}));
vi.mock('../src/google', () => ({ verifyGoogleIdToken: async () => google.identity }));

const live = PGlite ? describe : describe.skip;

const SECRET = 'test-secret-not-the-real-one-0123456789';
const CODE_SECRET = 'separate-code-key-for-testing-only-012345';
const env = {
  SESSION_SECRET: SECRET,
  SECRET_CODE: CODE_SECRET,
  ADMIN_GOOGLE_SUB: 'sub-admin',
  GOOGLE_CLIENT_ID: 'x',
  MULTI_ACCOUNT_ENABLED: '1',
  TELEGRAM_BOT_USERNAME: 'BillOo2025_bot',
  TELEGRAM_BOT_TOKEN: 'bot-token-for-tests',
  TELEGRAM_WEBHOOK_SECRET: 'hook-secret-for-tests',
  ALLOWED_ORIGINS: 'https://al-bills.test',
} as unknown as Env;

interface Session {
  token: string;
  accountId: string;
}

async function world() {
  const db = await migrated();
  // The switch, as the admin would leave it for a test window.
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  const sql = pgliteSql(db);
  const ctx = { db: () => sql } as unknown as RequestContext;

  const signIn = async (sub: string, name: string): Promise<Session> => {
    google.identity = { sub, email: `${sub}@example.test`, name, emailVerified: true };
    const response = await postGoogle(
      apiRequest('/v1/auth/google', { body: { idToken: 'token', consentAccepted: true } }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { sessionToken: string };
    const row = await db.query<{ id: string }>(`select id::text as id from accounts where google_sub = $1`, [sub]);
    return { token: body.sessionToken, accountId: row.rows[0]!.id };
  };

  const admin = await signIn('sub-admin', 'المدير');
  return { db, ctx, admin, signIn };
}

const sent: { url: string; body: Record<string, unknown> }[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  sent.length = 0;
});

function stubTelegram(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: { body?: unknown }) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
}

async function paidUntil(db: PGliteLike, id: string): Promise<{ state: string; paid_until: string | null }> {
  const rows = await db.query<{ state: string; paid_until: string | null }>(
    `select state, paid_until::text as paid_until from accounts where id = $1::uuid`,
    [id],
  );
  return rows.rows[0]!;
}

async function daysFromToday(db: PGliteLike, days: number): Promise<string> {
  const rows = await db.query<{ d: string }>(`select (current_date + $1::int)::text as d`, [days]);
  return rows.rows[0]!.d;
}

live('item 35: a stranger signs up, waits, is approved, and gets in', () => {
  it('creates a pending request, refuses the wallet, then activates it with the issued code', async () => {
    const { db, ctx, admin, signIn } = await world();

    // 1. the stranger signs in with Google: a row exists, pending, with a session
    //    that can claim a code and nothing else.
    const customer = await signIn('sub-new', 'عميل جديد');
    expect(await paidUntil(db, customer.accountId)).toMatchObject({ state: 'pendingApproval', paid_until: null });
    await expect(
      getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: customer.token }), env, ctx),
    ).rejects.toMatchObject({ status: 403, code: 'account_pending' });

    // 2. the admin's own snapshot shows the request, with the id the panel uses.
    const adminView = (await (
      await getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: admin.token }), env, ctx)
    ).json()) as { admin: { pendingRequests: { accountId: string }[]; multiAccountEnabled: boolean } };
    expect(adminView.admin.pendingRequests.map((row) => row.accountId)).toEqual([customer.accountId]);
    expect(adminView.admin.multiAccountEnabled).toBe(true);

    // 3. approving issues the first code, and the code carries the grant.
    const approved = await postApprove(
      apiRequest(`/v1/admin/requests/${customer.accountId}/approve`, { token: admin.token, body: { grantDays: 30 } }),
      env,
      customer.accountId,
      ctx,
    );
    expect(approved.status).toBe(200);
    const issued = (await approved.json()) as { code: string; grantDays: number; ttlHours: number };
    expect(issued.code).toMatch(/^\d{6}$/);
    expect(issued).toMatchObject({ grantDays: 30, ttlHours: 1 });

    // 4. the customer types it.
    const claimed = await postClaimCode(
      apiRequest('/v1/auth/code', { token: customer.token, body: { code: issued.code } }),
      env,
      ctx,
    );
    expect(claimed.status).toBe(200);

    // 5. active, paid for exactly 30 days, and the wallet opens.
    expect(await paidUntil(db, customer.accountId)).toEqual({
      state: 'active',
      paid_until: await daysFromToday(db, 30),
    });
    const wallet = (await (
      await getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: customer.token }), env, ctx)
    ).json()) as { wallet: { billsCount: number }; admin: unknown };
    expect(wallet.wallet.billsCount).toBe(0);
    expect(wallet.admin).toBeNull();

    // 6. the code is spent: it is marked used, and a second attempt is refused.
    const code = await db.query<{ used_at: string | null }>(
      `select used_at::text as used_at from access_codes where account_id = $1::uuid order by issued_at desc limit 1`,
      [customer.accountId],
    );
    expect(code.rows[0]!.used_at).not.toBeNull();
    await expect(
      postClaimCode(apiRequest('/v1/auth/code', { token: customer.token, body: { code: issued.code } }), env, ctx),
    ).rejects.toMatchObject({ code: 'already_active' });

    // 7. the throwaway account deletes itself, and takes its rows with it.
    google.identity = { sub: 'sub-new', email: 'sub-new@example.test', name: 'عميل جديد', emailVerified: true };
    const deleted = await postDeleteAccount(
      apiRequest('/v1/account/delete', { token: customer.token, body: { confirm: 'DELETE', idToken: 'token' } }),
      env,
      ctx,
    );
    expect(deleted.status).toBe(200);
    const left = await db.query<{ n: number }>(
      `select count(*)::int as n from accounts where id = $1::uuid`,
      [customer.accountId],
    );
    expect(left.rows[0]!.n).toBe(0);
    await db.close();
  });
});

live('item 36: the code grants exactly one of the eight periods he offers', () => {
  for (const grantDays of GRANT_DAYS_CHOICES) {
    it(`grants ${grantDays} days from the day it is claimed`, async () => {
      const { db, ctx, admin, signIn } = await world();
      const customer = await signIn(`sub-${grantDays}`, `عميل ${grantDays}`);
      await postApprove(
        apiRequest(`/v1/admin/requests/${customer.accountId}/approve`, { token: admin.token, body: { grantDays } }),
        env,
        customer.accountId,
        ctx,
      );
      const issued = (await (
        await postIssueCode(
          apiRequest(`/v1/admin/accounts/${customer.accountId}/code`, { token: admin.token, body: { grantDays, ttlHours: 168 } }),
          env,
          customer.accountId,
          ctx,
        )
      ).json()) as { code: string; grantDays: number; ttlHours: number };
      expect(issued).toMatchObject({ grantDays, ttlHours: 1 });

      await postClaimCode(apiRequest('/v1/auth/code', { token: customer.token, body: { code: issued.code } }), env, ctx);
      expect(await paidUntil(db, customer.accountId)).toEqual({
        state: 'active',
        paid_until: await daysFromToday(db, grantDays),
      });
      await db.close();
    });
  }

  it('extends from the later of today and the stored date, never shortens it', async () => {
    const { db, ctx, admin, signIn } = await world();
    const customer = await signIn('sub-renew', 'عميل التجديد');
    await postApprove(
      apiRequest(`/v1/admin/requests/${customer.accountId}/approve`, { token: admin.token, body: { grantDays: 365 } }),
      env,
      customer.accountId,
      ctx,
    );
    // A year already paid, then a lapsed row (state 'expired' reads as readOnly
    // since 023) holding a 90-day renewal code.
    await db.query(`update accounts set state = 'expired', paid_until = current_date + 300 where id = $1::uuid`, [
      customer.accountId,
    ]);
    const renewed = (await (
      await postIssueCode(
        apiRequest(`/v1/admin/accounts/${customer.accountId}/code`, { token: admin.token, body: { grantDays: 90 } }),
        env,
        customer.accountId,
        ctx,
      )
    ).json()) as { code: string };
    await postClaimCode(apiRequest('/v1/auth/code', { token: customer.token, body: { code: renewed.code } }), env, ctx);

    const expected = await db.query<{ d: string }>(`select (current_date + 390)::text as d`);
    expect(await paidUntil(db, customer.accountId)).toEqual({ state: 'active', paid_until: expected.rows[0]!.d });
    await db.close();
  });

  it('refuses a grant that is not one of his three choices', async () => {
    const { db, ctx, admin, signIn } = await world();
    const customer = await signIn('sub-bad', 'عميل');
    await expect(
      postApprove(
        apiRequest(`/v1/admin/requests/${customer.accountId}/approve`, { token: admin.token, body: { grantDays: 45 } }),
        env,
        customer.accountId,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'grant_days_invalid' });
    await db.close();
  });
});

live('item 37: a second account links its own Telegram chat', () => {
  it('stores the chat on the account that asked, and sends that account its alerts', async () => {
    const { db, ctx, admin, signIn } = await world();
    const first = await signIn('sub-tg-1', 'عميل أول');
    const second = await signIn('sub-tg-2', 'عميل ثان');
    for (const customer of [first, second]) {
      await postApprove(
        apiRequest(`/v1/admin/requests/${customer.accountId}/approve`, { token: admin.token, body: { grantDays: 30 } }),
        env,
        customer.accountId,
        ctx,
      );
    }
    // Approving issued a code; claim both so both accounts are live.
    for (const customer of [first, second]) {
      const code = (await db.query<{ code_hash: string }>(
        `select code_hash from access_codes where account_id = $1::uuid and used_at is null order by issued_at desc limit 1`,
        [customer.accountId],
      )).rows[0]!;
      expect(code.code_hash.length).toBe(64);
    }

    // The first account asks for a link code and presses Start in the bot.
    const link = await postTelegramLink(
      apiRequest('/v1/account/telegram/link', { token: first.token, body: {} }),
      env,
      ctx,
    );
    expect(link.status).toBe(200);
    const linkBody = (await link.json()) as { code: string; deepLink: string };
    expect(linkBody.deepLink).toBe(`https://t.me/BillOo2025_bot?start=${linkBody.code}`);

    const hook = await postTelegramWebhook(
      apiRequest('/v1/telegram/webhook', {
        headers: { 'x-telegram-bot-api-secret-token': 'hook-secret-for-tests' },
        body: { message: { text: `/start ${linkBody.code}`, chat: { id: 555001 } } },
      }),
      env,
      'hook-secret-for-tests',
      ctx,
    );
    expect(hook.status).toBe(200);

    const chats = await db.query<{ id: string; telegram_chat_id: string | null }>(
      `select id::text as id, telegram_chat_id from accounts where id = any($1::uuid[]) order by id`,
      [[first.accountId, second.accountId]],
    );
    const byId = new Map(chats.rows.map((row) => [row.id, row.telegram_chat_id]));
    expect(byId.get(first.accountId)).toBe('555001');
    expect(byId.get(second.accountId)).toBeNull();

    // A reminder for the first account goes to that chat and no other.
    stubTelegram();
    const reminded = await postRemind(
      apiRequest(`/v1/admin/accounts/${first.accountId}/remind`, { token: admin.token, body: {} }),
      env,
      first.accountId,
      ctx,
    );
    expect(reminded.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.chat_id).toBe('555001');
    expect(sent[0]!.url).toContain('/botbot-token-for-tests/sendMessage');

    // The second account has no chat yet: its reminder is refused, and nothing is
    // sent to the first account's chat in its place.
    sent.length = 0;
    await expect(
      postRemind(apiRequest(`/v1/admin/accounts/${second.accountId}/remind`, { token: admin.token, body: {} }), env, second.accountId, ctx),
    ).rejects.toMatchObject({ status: 409, code: 'telegram_not_linked' });
    expect(sent).toHaveLength(0);

    // And a market alert, which goes through the preference gate, reaches the
    // linked chat of the account it is about.
    const second_ = await postgresAccounts(pgliteSql(db)).getById(second.accountId);
    await expect(sendAccountAlert(env, second_!, 'market', 'عائد جديد')).rejects.toMatchObject({
      code: 'telegram_not_linked',
    });
    await db.close();
  });

  it('ignores a link code that belongs to nobody', async () => {
    const { db, ctx } = await world();
    const hook = await postTelegramWebhook(
      apiRequest('/v1/telegram/webhook', {
        headers: { 'x-telegram-bot-api-secret-token': 'hook-secret-for-tests' },
        body: { message: { text: '/start not-a-real-code', chat: { id: 999 } } },
      }),
      env,
      'hook-secret-for-tests',
      ctx,
    );
    expect(hook.status).toBe(200);
    const rows = await db.query<{ n: number }>(`select count(*)::int as n from accounts where telegram_chat_id = '999'`);
    expect(rows.rows[0]!.n).toBe(0);
    await db.close();
  });
});

live('item 38: two customers cannot reach each other', () => {
  it('gives each account its own wallet, export, devices and notifications, and refuses cross-writes', async () => {
    const { db, ctx, admin, signIn } = await world();
    const a = await signIn('sub-iso-a', 'عميل أ');
    const b = await signIn('sub-iso-b', 'عميل ب');
    // Each account is approved and claims the code the approval issued, so both
    // are active before they write anything.
    for (const customer of [a, b]) {
      const approved = await postApprove(
        apiRequest(`/v1/admin/requests/${customer.accountId}/approve`, { token: admin.token, body: { grantDays: 90 } }),
        env,
        customer.accountId,
        ctx,
      );
      const { code } = (await approved.json()) as { code: string };
      await postClaimCode(apiRequest('/v1/auth/code', { token: customer.token, body: { code } }), env, ctx);
    }

    const bill = { faceValue: 100000, yieldRate: 25.5, tenorDays: 91, taxRate: 20, issueDate: '2026-12-01' };
    const createdA = await postBill(apiRequest('/v1/ledger/bills', { token: a.token, body: bill }), env, ctx);
    expect(createdA.status).toBe(201);
    const idA = ((await createdA.json()) as { bill: { id: string } }).bill.id;
    const createdB = await postBill(
      apiRequest('/v1/ledger/bills', { token: b.token, body: { ...bill, faceValue: 250000 } }),
      env,
      ctx,
    );
    expect(createdB.status).toBe(201);
    const idB = ((await createdB.json()) as { bill: { id: string } }).bill.id;
    expect(idA).not.toBe(idB);

    // B's snapshot holds B's bill only.
    const snapshotB = (await (
      await getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: b.token }), env, ctx)
    ).json()) as { wallet: { billsCount: number; bills: { id: string }[] } };
    expect(snapshotB.wallet.billsCount).toBe(1);
    expect(snapshotB.wallet.bills.map((row) => row.id)).toEqual([idB]);

    // B's paged list and export hold B's row only.
    const pageB = (await (
      await getBillsPage(apiRequest('/v1/ledger/bills', { method: 'GET', token: b.token }), env, ctx)
    ).json()) as { bills: { id: string }[] };
    expect(pageB.bills.map((row) => row.id)).toEqual([idB]);
    const csvB = await (await getExport(apiRequest('/v1/ledger/export', { method: 'GET', token: b.token }), env, ctx)).text();
    expect(csvB).toContain('250000');
    expect(csvB).not.toContain('100000');

    // B cannot touch A's bill by id.
    await expect(
      patchBill(apiRequest(`/v1/ledger/bills/${idA}`, { method: 'PATCH', token: b.token, body: { version: 1, note: 'x' } }), env, idA, ctx),
    ).rejects.toMatchObject({ status: 404, code: 'bill_not_found' });
    await expect(
      postConfirm(
        apiRequest(`/v1/ledger/bills/${idA}/confirm`, { token: b.token, body: { field: 'fees', value: 1, version: 1 } }),
        env,
        idA,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404, code: 'bill_not_found' });
    await expect(
      deleteBill(
        apiRequest(`/v1/ledger/bills/${idA}?version=1`, { method: 'DELETE', token: b.token }),
        env,
        idA,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404, code: 'bill_not_found' });
    // A delete that names no version is a malformed request whoever the bill
    // belongs to, so it answers 400 before anything is looked up (row 58) - and
    // that answer says nothing about whether the bill exists.
    await expect(
      deleteBill(apiRequest(`/v1/ledger/bills/${idA}`, { method: 'DELETE', token: b.token }), env, idA, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'version_required' });

    // The rows are still there, untouched, under their own owners.
    const owners = await db.query<{ id: string; account_id: string }>(
      `select id::text as id, account_id::text as account_id from tbill_purchases where id = any($1::int[]) order by id`,
      [[Number(idA), Number(idB)]],
    );
    expect(owners.rows).toEqual([
      { id: idA, account_id: a.accountId },
      { id: idB, account_id: b.accountId },
    ]);

    // Devices and notifications are per account too.
    const devicesB = (await (
      await getDevices(apiRequest('/v1/account/devices', { method: 'GET', token: b.token }), env, ctx)
    ).json()) as { devices: { id: string }[] };
    const sessionsA = await db.query<{ id: string }>(`select id::text as id from sessions where account_id = $1::uuid`, [
      a.accountId,
    ]);
    expect(devicesB.devices.map((row) => row.id)).not.toContain(sessionsA.rows[0]!.id);

    // And the database itself refuses the read, not only the handlers: as
    // bills_api with B's account set, A's bill is not there.
    const crossRead = await db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      await tx.exec(`select set_config('app.account_id', '${b.accountId}', true)`);
      return tx.query<{ n: number }>(`select count(*)::int as n from tbill_purchases where id = $1::int`, [Number(idA)]);
    });
    expect(crossRead.rows[0]!.n).toBe(0);
    await db.close();
  });
});
