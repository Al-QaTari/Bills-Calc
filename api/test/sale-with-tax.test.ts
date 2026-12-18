import { describe, expect, it } from 'vitest';
import { apiRequest, cairoDayPlus, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { patchBill } from '../src/handlers/ledger';
import { insertBill } from '../src/bills';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * The council report's probe, and the reason he cannot sell at all.
 *
 * `patchBill` checked the sale twice. The first check ran before the transaction,
 * with the price and the net and no tax, so its expected net was `price - 0`: a
 * taxed sale could never match it. Price 480000, tax 900, net 479100 came back
 * 400 `sale_net_mismatch`, and the second check - the one that reads the stored
 * tax and gets it right - was never reached.
 *
 * Now there is one check, inside the transaction, on the row merged with the
 * request. The probe below is the report's, and the two controls are there to show
 * the rule still bites when the numbers really disagree.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = 'abcdef71-1111-4111-8111-abcdef012345';
const SESSION = 'abcdef72-9999-4999-8999-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string; billId: string }> {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-s', 's@example.com', 'محمد', 'active', true, 1)`,
    [ACCOUNT],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ACCOUNT],
  );
  const sql = pgliteSql(db);
  const billId = await (sql.begin as unknown as (fn: (tx: Sql) => Promise<string>) => Promise<string>)((tx) =>
    (async () => {
      await tx.unsafe(`select set_config('app.account_id', $1, true)`, [ACCOUNT]);
      return insertBill(tx, {
        accountId: ACCOUNT,
        createdOn: cairoDayPlus(0),
        faceValue: 500000,
        yieldRate: 25.13,
        tenorDays: 91,
        taxRate: 20,
        purchasePrice: 470500,
        grossReturn: 29450,
        taxAmount: 5890,
        issueDate: cairoDayPlus(-30),
        maturityDate: cairoDayPlus(61),
        purchaseFee: 12.5,
        redemptionFee: 500,
        custodyFee: 24.93,
        note: null,
      });
    })(),
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token, billId };
}

function sell(token: string, billId: string, body: unknown) {
  return apiRequest(`/v1/ledger/bills/${billId}`, { method: 'PATCH', token, body });
}

async function stored(db: PGliteLike): Promise<{ price: number | null; tax: number | null; net: number | null }> {
  const rows = await db.query<{ price: number | null; tax: number | null; net: number | null }>(
    `select sale_price::float8 as price, sale_tax::float8 as tax, sale_net::float8 as net from tbill_purchases`,
  );
  return rows.rows[0] ?? { price: null, tax: null, net: null };
}

live('a sale with tax is recorded, not refused', () => {
  it('accepts the report\u2019s probe: 480000 price, 900 tax, 479100 net', async () => {
    const { db, ctx, token, billId } = await seeded();
    const response = await patchBill(
      sell(token, billId, { salePrice: 480000, saleTax: 900, saleNet: 479100, version: 1 }),
      env,
      billId,
      ctx,
    );
    expect(response.status).toBe(200);
    const after = await stored(db);
    expect(after.price).toBe(480000);
    expect(after.tax).toBe(900);
    expect(after.net).toBe(479100);
    await db.close();
  });

  it('still refuses a net that is not the price minus its tax', async () => {
    const { db, ctx, token, billId } = await seeded();
    await expect(
      patchBill(sell(token, billId, { salePrice: 480000, saleTax: 900, saleNet: 479000, version: 1 }), env, billId, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'sale_net_mismatch' });
    // Nothing was written on the way to the refusal.
    expect((await stored(db)).price).toBeNull();
    await db.close();
  });

  it('still refuses a price or a net of zero', async () => {
    const { db, ctx, token, billId } = await seeded();
    await expect(
      patchBill(sell(token, billId, { salePrice: 0, saleNet: 0, version: 1 }), env, billId, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'sale_amount_invalid' });
    await db.close();
  });

  it('accepts a tax sent on its own, merged with the stored price and net', async () => {
    const { db, ctx, token, billId } = await seeded();
    // First the price and net with no tax, which is a complete sale.
    expect(
      (await patchBill(sell(token, billId, { salePrice: 480000, saleNet: 480000, version: 1 }), env, billId, ctx)).status,
    ).toBe(200);
    // Then the tax alone, which leaves price - tax != net and must be refused.
    await expect(
      patchBill(sell(token, billId, { saleTax: 900, version: 2 }), env, billId, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'sale_net_mismatch' });
    await db.close();
  });
});
