import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql } from './harness';
import { deleteTrashedBill } from '../src/handlers/ledger';
import { signSession, sessionKeys } from '../src/session';
import type { RequestContext } from '../src/request-context';
import type { Env } from '../src/env';

/**
 * 050 + the DELETE route: «حذف نهائي» from the trash.
 *
 * The trash screen had no way to empty itself: a bill that was deleted stayed in
 * `tbill_purchases` with `deleted_at` set until the nightly 30-day sweep. The
 * function only matches rows that are already in the trash, so the same call can
 * never remove a live bill or one belonging to another account.
 */
const live = PGlite ? describe : describe.skip;

const ADMIN = '11111111-1111-4111-8111-111111111111';
const CLIENT = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';

const env = {
  SESSION_SECRET: 'test-secret-test-secret-test-secret',
  ADMIN_GOOGLE_SUB: 'sub-admin',
} as unknown as Env;

const billRow = `(id, created_on, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
  gross_return, tax_amount, issue_date, maturity_date, fees_confirmed, version,
  updated_at, account_id, deleted_at)`;

async function setup() {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1, 'sub-admin', 'a@example.com', 'admin', 'active', true, 1),
            ($2, 'sub-client', 'c@example.com', 'client', 'active', false, 1)`,
    [ADMIN, CLIENT],
  );
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  // A paid customer: an account with no paid date is read-only (row 42), and this
  // route is a write.
  await db.query(`update accounts set paid_until = current_date + 300 where id = $1::uuid`, [CLIENT]);
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1, $2, 'test')`,
    [SESSION, CLIENT],
  );
  await db.query(
    `insert into tbill_purchases ${billRow} values
      (1, current_date, 500000, 25, 91, 20, 470500, 29450, 5890, current_date, current_date + 91, false, 1, now(), $1, now()),
      (2, current_date, 300000, 25, 91, 20, 282300, 17700, 3540, current_date, current_date + 91, false, 1, now(), $1, null),
      (3, current_date, 100000, 25, 91, 20, 94100, 5900, 1180, current_date, current_date + 91, false, 1, now(), $2, now())`,
    [CLIENT, ADMIN],
  );
  const { token } = await signSession(
    { sub: CLIENT, sid: SESSION, sv: 1 },
    sessionKeys(env),
  );
  const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
  return { db, token, ctx };
}

live('050 delete a trashed bill for good', () => {
  it('removes the trashed bill and returns the new snapshot', async () => {
    const { db, token, ctx } = await setup();
    const response = await deleteTrashedBill(
      apiRequest('/v1/ledger/trash/1', { method: 'DELETE', token }),
      env,
      '1',
      ctx,
    );
    expect(response.status).toBe(200);
    const body = await response.json() as { snapshot: { wallet: { billsCount: number } } };
    expect(body.snapshot.wallet.billsCount).toBe(1);
    const left = await db.query<{ id: number }>('select id from tbill_purchases order by id');
    expect(left.rows.map((row) => row.id)).toEqual([2, 3]);
    await db.close();
  });

  it('refuses a live bill and leaves it alone', async () => {
    const { db, token, ctx } = await setup();
    await expect(
      deleteTrashedBill(apiRequest('/v1/ledger/trash/2', { method: 'DELETE', token }), env, '2', ctx),
    ).rejects.toMatchObject({ status: 404, code: 'bill_not_found' });
    const still = await db.query<{ n: number }>(
      'select count(*)::int as n from tbill_purchases where id = 2',
    );
    expect(still.rows[0]?.n).toBe(1);
    await db.close();
  });

  it("refuses another account's trashed bill", async () => {
    const { db, token, ctx } = await setup();
    await expect(
      deleteTrashedBill(apiRequest('/v1/ledger/trash/3', { method: 'DELETE', token }), env, '3', ctx),
    ).rejects.toMatchObject({ status: 404, code: 'bill_not_found' });
    const still = await db.query<{ n: number }>(
      'select count(*)::int as n from tbill_purchases where id = 3',
    );
    expect(still.rows[0]?.n).toBe(1);
    await db.close();
  });

  it('refuses a malformed id before it reaches SQL', async () => {
    const { db, token, ctx } = await setup();
    await expect(
      deleteTrashedBill(apiRequest('/v1/ledger/trash/abc', { method: 'DELETE', token }), env, 'abc', ctx),
    ).rejects.toMatchObject({ status: 404, code: 'bill_not_found' });
    await db.close();
  });
});
