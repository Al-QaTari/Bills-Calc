import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql } from './harness';
import { getExport } from '../src/handlers/ledger';
import { signSession, sessionKeys } from '../src/session';
import type { RequestContext } from '../src/request-context';
import type { Env } from '../src/env';

/**
 * Item 11: an empty ledger used to export a file with nothing but a header row.
 * Opened in Excel or Numbers that is a spreadsheet with no data in it, which reads
 * as a broken export rather than as "you have no bills". The API now answers with
 * a sentence, and the app shows it as a message.
 */
const live = PGlite ? describe : describe.skip;

const CLIENT = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';

const env = {
  SESSION_SECRET: 'test-secret-test-secret-test-secret',
  ADMIN_GOOGLE_SUB: 'sub-admin',
} as unknown as Env;

const billRow = `(id, created_on, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
  gross_return, tax_amount, issue_date, maturity_date, fees_confirmed, version,
  updated_at, account_id, deleted_at)`;

async function setup(options: { bills?: boolean } = {}) {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1, 'sub-client', 'c@example.com', 'client', 'active', false, 1)`,
    [CLIENT],
  );
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1, $2, 'test')`,
    [SESSION, CLIENT],
  );
  if (options.bills) {
    await db.query(
      `insert into tbill_purchases ${billRow} values
        (1, current_date, 500000, 25, 91, 20, 470500, 29450, 5890, current_date, current_date + 91, false, 1, now(), $1, null)`,
      [CLIENT],
    );
  }
  const { token } = await signSession({ sub: CLIENT, sid: SESSION, sv: 1 }, sessionKeys(env));
  const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
  return { db, token, ctx };
}

live('item 11 empty export', () => {
  it('answers a sentence, not a header-only file, for both formats', async () => {
    const { db, token, ctx } = await setup();
    for (const format of ['csv', 'xlsx']) {
      await expect(
        getExport(apiRequest(`/v1/ledger/export?format=${format}`, { method: 'GET', token }), env, ctx),
      ).rejects.toMatchObject({ status: 409, code: 'nothing_to_export' });
    }
    await db.close();
  });

  it('still exports a ledger that has one bill', async () => {
    const { db, token, ctx } = await setup({ bills: true });
    const response = await getExport(
      apiRequest('/v1/ledger/export?format=csv', { method: 'GET', token }),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text.trim().split('\n')).toHaveLength(2);
    await db.close();
  });
});
