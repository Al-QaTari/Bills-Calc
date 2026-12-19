import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { getGate, postGate } from '../src/handlers/admin';
import { getSnapshot } from '../src/handlers/snapshot';
import { postLogout } from '../src/handlers/auth';
import { readGate } from '../src/gate';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * The switch that opens the customer surface (sql/039, src/gate.ts).
 *
 * What is proved here, against the real migrations and the real row-level
 * security, is the whole promise of the switch: it ships closed, it fails closed,
 * the admin is never locked out by it, closing it locks a customer out on their
 * very next request without touching their data, and opening it again lets them
 * back in on the session they already hold.
 *
 * The handlers are the production ones. Only Google's token verification is
 * absent: sessions are minted the way the Worker mints them after Google answers.
 */
const live = PGlite ? describe : describe.skip;

const SECRET = 'test-secret-not-the-real-one-0123456789';
const ADMIN = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const ADMIN_SESSION = 'aaaaaaaa-1111-4111-8111-111111111111';
const CUSTOMER_SESSION = 'bbbbbbbb-1111-4111-8111-111111111111';

const env = {
  SESSION_SECRET: SECRET,
  MULTI_ACCOUNT_ENABLED: '1',
  GOOGLE_CLIENT_ID: 'x',
  ALLOWED_ORIGINS: 'https://al-bills.test',
} as unknown as Env;

async function seeded(options: { gate?: '0' | '1' } = {}) {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-admin', 'admin@example.test', 'المدير', 'active', true, 1)`,
    [ADMIN],
  );
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, paid_until, is_admin, session_version)
     values ($1::uuid, 'sub-customer', 'c@example.test', 'عميل', 'active', current_date + 90, false, 1)`,
    [CUSTOMER],
  );
  await db.query(`insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`, [
    ADMIN_SESSION,
    ADMIN,
  ]);
  await db.query(`insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`, [
    CUSTOMER_SESSION,
    CUSTOMER,
  ]);
  // Something of the customer's that must survive every flip: a notification.
  await db.query(
    `insert into notifications (account_id, category, title, subtitle)
     values ($1::uuid, 'security', 'تسجيل دخول جديد', 'من جهاز جديد')`,
    [CUSTOMER],
  );
  if (options.gate !== undefined) {
    await db.query(`update app_settings set value = $1 where key = 'multi_account_enabled'`, [options.gate]);
  }
  const sql = pgliteSql(db);
  const ctx = { db: () => sql } as unknown as RequestContext;
  const admin = await signSession({ sub: ADMIN, sid: ADMIN_SESSION, sv: 1 }, SECRET);
  const customer = await signSession({ sub: CUSTOMER, sid: CUSTOMER_SESSION, sv: 1 }, SECRET);
  return { db, ctx, adminToken: admin.token, customerToken: customer.token, sql };
}

async function customerData(db: PGliteLike): Promise<{ notifications: number; state: string }> {
  const rows = await db.query<{ notifications: number; state: string }>(
    `select (select count(*)::int from notifications where account_id = $1::uuid) as notifications,
            (select state from accounts where id = $1::uuid) as state`,
    [CUSTOMER],
  );
  return rows.rows[0]!;
}

live('the switch ships closed', () => {
  it('reads closed on a freshly migrated database, and says the row decided it', async () => {
    const { db, sql } = await seeded();
    const gate = await readGate(sql, env);
    expect(gate).toEqual({ open: false, source: 'row', updatedAt: expect.any(String), updatedBy: null });
    await db.close();
  });

  it('fails closed when the row is missing', async () => {
    const { db, sql } = await seeded();
    await db.query(`delete from app_settings where key = 'multi_account_enabled'`);
    expect((await readGate(sql, env)).source).toBe('missing');
    expect((await readGate(sql, env)).open).toBe(false);
    await db.close();
  });

  it('fails closed when the table itself is missing', async () => {
    // The Worker deployed before its migration: this must be a closed gate, not
    // a 500 on every request.
    const { db, sql } = await seeded();
    await db.exec('drop table app_settings');
    const gate = await readGate(sql, env);
    expect(gate.open).toBe(false);
    expect(gate.source).toBe('unreadable');
    await db.close();
  });

  it('obeys the deployment brake even when the row says open', async () => {
    const { db, sql } = await seeded({ gate: '1' });
    const braked = { ...env, MULTI_ACCOUNT_ENABLED: '0' } as Env;
    expect(await readGate(sql, braked)).toMatchObject({ open: false, source: 'brake' });
    expect(await readGate(sql, env)).toMatchObject({ open: true, source: 'row' });
    await db.close();
  });
});

live('closed means closed', () => {
  it('refuses a customer on the next request, and never refuses the admin', async () => {
    const { db, ctx, adminToken, customerToken } = await seeded({ gate: '0' });

    await expect(
      getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: customerToken }), env, ctx),
    ).rejects.toMatchObject({ status: 403, code: 'multi_account_disabled' });

    const adminResponse = await getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: adminToken }), env, ctx);
    expect(adminResponse.status).toBe(200);
    await db.close();
  });

  it('still lets a locked-out customer end the session they hold', async () => {
    const { db, ctx, customerToken } = await seeded({ gate: '0' });
    const out = await postLogout(
      apiRequest('/v1/auth/logout', { token: customerToken, body: {} }),
      env,
      ctx,
    );
    expect(out.status).toBe(200);
    const rows = await db.query<{ revoked_at: string | null }>(
      `select revoked_at::text as revoked_at from sessions where id = $1::uuid`,
      [CUSTOMER_SESSION],
    );
    expect(rows.rows[0]!.revoked_at).not.toBeNull();
    await db.close();
  });
});

live('the admin moves the switch', () => {
  it('opens it in one call, audits it, and the customer gets straight back in', async () => {
    const { db, ctx, adminToken, customerToken } = await seeded({ gate: '0' });
    // The same token that was refused a moment ago.
    await expect(
      getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: customerToken }), env, ctx),
    ).rejects.toMatchObject({ code: 'multi_account_disabled' });

    const opened = await postGate(
      apiRequest('/v1/admin/gate', { token: adminToken, body: { open: true } }),
      env,
      ctx,
    );
    expect(opened.status).toBe(200);
    expect(await opened.json()).toMatchObject({ open: true, source: 'row', updatedBy: ADMIN });

    const snapshot = await getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: customerToken }), env, ctx);
    expect(snapshot.status).toBe(200);

    const audit = await db.query<{ action: string; target_id: string | null }>(
      `select action, target_id::text as target_id from admin_audit order by id desc limit 1`,
    );
    expect(audit.rows[0]).toEqual({ action: 'gate_opened', target_id: null });
    await db.close();
  });

  it('closes it in one call and locks the customer out without touching a row of their data', async () => {
    const { db, ctx, adminToken, customerToken } = await seeded({ gate: '1' });
    expect((await getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: customerToken }), env, ctx)).status).toBe(200);
    const before = await customerData(db);

    const closed = await postGate(
      apiRequest('/v1/admin/gate', { token: adminToken, body: { open: false } }),
      env,
      ctx,
    );
    expect(closed.status).toBe(200);

    await expect(
      getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: customerToken }), env, ctx),
    ).rejects.toMatchObject({ status: 403, code: 'multi_account_disabled' });
    expect(await customerData(db)).toEqual(before);
    expect((await getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: adminToken }), env, ctx)).status).toBe(200);

    const audit = await db.query<{ action: string }>(`select action from admin_audit order by id desc limit 1`);
    expect(audit.rows[0]!.action).toBe('gate_closed');
    await db.close();
  });

  it('refuses the switch to a customer, and refuses a body that is not true or false', async () => {
    const { db, ctx, adminToken, customerToken } = await seeded({ gate: '0' });

    await expect(
      postGate(apiRequest('/v1/admin/gate', { token: customerToken, body: { open: true } }), env, ctx),
    ).rejects.toMatchObject({ status: 403, code: 'multi_account_disabled' });

    await expect(
      postGate(apiRequest('/v1/admin/gate', { token: adminToken, body: { open: 'yes' } }), env, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_input' });
    await db.close();
  });

  it('refuses to pretend when the deployment brake is shut, and leaves the row alone', async () => {
    const { db, ctx, adminToken } = await seeded({ gate: '0' });
    const braked = { ...env, MULTI_ACCOUNT_ENABLED: '0' } as Env;

    await expect(
      postGate(apiRequest('/v1/admin/gate', { token: adminToken, body: { open: true } }), braked, ctx),
    ).rejects.toMatchObject({ status: 409, code: 'gate_brake_closed' });

    const row = await db.query<{ value: string }>(`select value from app_settings where key = 'multi_account_enabled'`);
    expect(row.rows[0]!.value).toBe('0');
    await db.close();
  });

  it('tells the admin what the switch would lock out', async () => {
    const { db, ctx, adminToken } = await seeded({ gate: '1' });
    const response = await getGate(apiRequest('/v1/admin/gate', { method: 'GET', token: adminToken }), env, ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      open: true,
      source: 'row',
      brake: false,
      customers: 1,
      activeCustomers: 1,
      pendingRequests: 0,
    });
    await db.close();
  });
});
