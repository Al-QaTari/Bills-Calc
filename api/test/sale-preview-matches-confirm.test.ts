import { describe, expect, it } from 'vitest';
import { migrated, PGlite, apiRequest, pgliteSql } from './harness';
import { patchBill, postSecondaryPreview } from '../src/handlers/ledger';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Auditor item A: the preview proposed a sale net its own endpoint refused.
 *
 * `sale_net` is cash - the price minus the tax on the profit - which is what
 * sql/028 defines and what the PATCH route validates (price - tax, within 0.01).
 * The preview subtracted the sale fee and the custody fee as well, so on a 500,000
 * bill it proposed 39.90 less than the route would accept, and the wallet (which
 * already deducts the fees from the cash figure) would have counted them twice.
 */
const live = PGlite ? describe : describe.skip;
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const SESSION = '33333333-3333-4333-8333-333333333333';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET, ADMIN_GOOGLE_SUB: 'sub' } as unknown as Env;

async function seeded() {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub', 'a@example.com', 'أ', 'active', true, 1)`,
    [ACCOUNT],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'test')`,
    [SESSION, ACCOUNT],
  );
  await db.query(
    `insert into tbill_purchases
       (id, account_id, created_on, face_value, yield_rate, tenor_days, tax_rate,
        purchase_price, gross_return, tax_amount, issue_date, maturity_date,
        fees_confirmed, version, updated_at)
     values (1, $1::uuid, current_date, 500000, 25.13, 91, 20, 470500, 29450, 5890,
        current_date, current_date + 91, false, 1, now())`,
    [ACCOUNT],
  );
  const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
  const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
  return { db, ctx, token };
}

live('the secondary preview and the confirm route agree on sale_net', () => {
  it('proposes cash (price - tax) that the PATCH route accepts, with no fee netted twice', async () => {
    const t = await seeded();
    const preview = await postSecondaryPreview(
      apiRequest('/v1/ledger/secondary-preview', {
        token: t.token,
        body: {
          faceValue: 500_000,
          originalYield: 25.13,
          originalTenorDays: 91,
          holdingDays: 30,
          secondaryYield: 24.5,
          taxRate: 20,
        },
      }),
      env,
      t.ctx,
    );
    const answer = (await preview.json()) as {
      salePrice: number;
      taxAmount: number;
      saleFee: number;
      custodyFee: number;
      saleNet: number;
    };
    // Cash, and only cash.
    expect(answer.saleNet).toBe(Math.round((answer.salePrice - answer.taxAmount) * 100) / 100);
    expect(answer.saleNet).not.toBe(
      Math.round((answer.salePrice - answer.taxAmount - answer.saleFee - answer.custodyFee) * 100) / 100,
    );

    // The route that records the sale accepts exactly what the preview proposed.
    const patched = await patchBill(
      apiRequest('/v1/ledger/bills/1', {
        method: 'PATCH',
        token: t.token,
        body: {
          version: 1,
          soldOn: new Date().toISOString().slice(0, 10),
          salePrice: answer.salePrice,
          saleTax: answer.taxAmount,
          saleNet: answer.saleNet,
        },
      }),
      env,
      '1',
      t.ctx,
    );
    expect(patched.status).toBe(200);
    await t.db.close();
  });
});
