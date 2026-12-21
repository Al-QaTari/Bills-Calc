import { describe, expect, it } from 'vitest';
import { apiRequest, cairoDayPlus, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { patchBill, postConfirm } from '../src/handlers/ledger';
import { insertBill } from '../src/bills';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * Report item 18: "confirming an amount accepts null and repeats fields that are
 * already confirmed".
 *
 * True on dfe221a. `postConfirm` read its value through the optional parsers, so
 * `{"field":"purchase_debit","value":null}` wrote NULL over the figure the customer
 * had just confirmed from the bank statement - and marked the field confirmed
 * anyway. The confirmed list was plain concatenation, so confirming the same field
 * twice stored it twice and the column grew with every tap.
 *
 * Now: a missing value is refused with its own code and nothing is written, and the
 * list holds each field once, in the order it was first confirmed.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = 'abcdef21-1111-4111-8111-abcdef012345';
const SESSION = 'abcdef22-9999-4999-8999-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string; billId: string }> {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-c', 'c@example.com', 'عميل', 'active', true, 1)`,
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
        issueDate: cairoDayPlus(0),
        maturityDate: cairoDayPlus(91),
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

async function stored(db: PGliteLike): Promise<{ confirmed: string | null; debit: number | null }> {
  const rows = await db.query<{ confirmed: string | null; debit: number | null }>(
    'select confirmed_fields as confirmed, actual_purchase_debit as debit from tbill_purchases',
  );
  return rows.rows[0] ?? { confirmed: null, debit: null };
}

function confirm(token: string, billId: string, body: unknown) {
  return apiRequest(`/v1/ledger/bills/${billId}/confirm`, { token, body });
}

live('a confirmed amount is a real amount, recorded once', () => {
  it('refuses a missing value and writes nothing', async () => {
    const { db, ctx, token, billId } = await seeded();
    await expect(
      postConfirm(confirm(token, billId, { field: 'purchase_debit', value: null, version: 1 }), env, billId, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'confirm_value_required' });
    const after = await stored(db);
    expect(after.debit).toBeNull();
    expect(after.confirmed).toBeNull();
    await db.close();
  });

  it('lists a field once however many times it is confirmed', async () => {
    const { db, ctx, token, billId } = await seeded();
    await postConfirm(confirm(token, billId, { field: 'purchase_debit', value: 470400, version: 1 }), env, billId, ctx);
    expect((await stored(db)).confirmed).toBe('purchase_debit');

    // The same field again, on the version the first call produced.
    await postConfirm(confirm(token, billId, { field: 'purchase_debit', value: 470400, version: 2 }), env, billId, ctx);
    const after = await stored(db);
    expect(after.confirmed).toBe('purchase_debit');
    expect(after.debit).toBe(470400);

    // A second field is added, and the first keeps its place.
    await postConfirm(confirm(token, billId, { field: 'fees', value: 24.93, version: 3 }), env, billId, ctx);
    expect((await stored(db)).confirmed).toBe('purchase_debit,fees');
    await db.close();
  });
});


live('٢٨: a statement figure has a sign and a ceiling', () => {
  it('refuses a negative tax', async () => {
    const { db, ctx, token, billId } = await seeded();
    await expect(
      postConfirm(confirm(token, billId, { field: 'tax', value: -100, version: 1 }), env, billId, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'statement_amount_invalid' });
    await db.close();
  });

  it('refuses proceeds larger than the bill itself', async () => {
    const { db, ctx, token, billId } = await seeded();
    await expect(
      postConfirm(confirm(token, billId, { field: 'proceeds', value: 600000, version: 1 }), env, billId, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'statement_amount_invalid' });
    await db.close();
  });

  it('refuses a zero purchase debit, and takes a real one', async () => {
    const { db, ctx, token, billId } = await seeded();
    await expect(
      postConfirm(confirm(token, billId, { field: 'purchase_debit', value: 0, version: 1 }), env, billId, ctx),
    ).rejects.toMatchObject({ status: 400, code: 'statement_amount_invalid' });
    const ok = await postConfirm(
      confirm(token, billId, { field: 'purchase_debit', value: 470400, version: 1 }),
      env,
      billId,
      ctx,
    );
    expect(ok.status).toBe(200);
    await db.close();
  });

  it('refuses the same figures when they arrive as a patch', async () => {
    const { db, ctx, token, billId } = await seeded();
    await expect(
      patchBill(
        apiRequest(`/v1/ledger/bills/${billId}`, { method: 'PATCH', token, body: { actualFees: -5, version: 1 } }),
        env,
        billId,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'statement_amount_invalid' });
    await expect(
      patchBill(
        apiRequest(`/v1/ledger/bills/${billId}`, { method: 'PATCH', token, body: { actualProceeds: 900000, version: 1 } }),
        env,
        billId,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'statement_amount_invalid' });
    const ok = await patchBill(
      apiRequest(`/v1/ledger/bills/${billId}`, { method: 'PATCH', token, body: { actualFees: 24.93, version: 1 } }),
      env,
      billId,
      ctx,
    );
    expect(ok.status).toBe(200);
    await db.close();
  });
});
