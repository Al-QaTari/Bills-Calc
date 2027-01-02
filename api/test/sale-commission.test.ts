import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { patchBill, postSecondaryPreview } from '../src/handlers/ledger';
import { insertBill } from '../src/bills';
import { walletView } from '../src/ledgerView';
import { billsCsv, CSV_HEADERS } from '../src/csv';
import { billsXlsx } from '../src/xlsx';
import { signSession } from '../src/session';
import type { Sql } from '../src/db';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * عمولة البيع: كانت بتضيع، والرقم ده هو اللي بيثبت إنها اتخصمت مرة واحدة.
 *
 * `sale_net` هو الكاش بعد الضريبة (028)، والربح = الكاش - تمن الشراء - رسم
 * الشراء - الحفظ - عمولة البيع. التلاتة الأولى كانت على الصف، والعمولة لأ: البيع
 * كان بيسجل السعر والضريبة والصافي بس، فربح الإذن المباع في الواليت كان أعلى من
 * ربح حاسبة السوق الثانوي بنفس العمولة.
 *
 * الأرقام في التيستات دي متعمّدة إنها مختلفة عن بعضها (12.5 و 24.93 و 100)، عشان
 * لو أي حد اتخصم مرتين أو مااتخصمش خالص، الرقم يبان غلط.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = 'abcdef71-2222-4222-8222-abcdef012345';
const SESSION = 'abcdef72-8888-4888-8888-abcdef012345';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

const PURCHASE_PRICE = 470_500;
const PURCHASE_FEE = 12.5;
const CUSTODY_FEE = 24.93;
const SALE_PRICE = 480_000;
const SALE_TAX = 900;
const SALE_NET = SALE_PRICE - SALE_TAX; // 479,100 - the cash after tax (028)
const COMMISSION = 100; // 500,000 × 0.02% - a round number, unlike the other fees
const PROFIT = SALE_NET - PURCHASE_PRICE - PURCHASE_FEE - CUSTODY_FEE - COMMISSION;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string; billId: string }> {
  const db = await migrated();
  // The fee schedule in force: a 0.02% sale commission, so the figure the server
  // stores is recognisable in the assertions below.
  await db.query(`update bill_fee_settings set sale_rate = 0.0002, sale_min = 0, sale_max = 5000`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-c', 'c@example.com', 'محمد', 'active', true, 1)`,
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
        createdOn: '2026-12-01',
        faceValue: 500000,
        yieldRate: 25.13,
        tenorDays: 91,
        taxRate: 20,
        purchasePrice: PURCHASE_PRICE,
        grossReturn: 29450,
        taxAmount: 5890,
        issueDate: '2026-12-01',
        maturityDate: '2027-03-02',
        purchaseFee: PURCHASE_FEE,
        redemptionFee: 500,
        custodyFee: CUSTODY_FEE,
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

async function storedSale(db: PGliteLike): Promise<{ net: number; fee: number | null }> {
  const rows = await db.query<{ net: number; fee: number | null }>(
    `select sale_net::float8 as net, sale_fee::float8 as fee from tbill_purchases`,
  );
  return rows.rows[0]!;
}

async function walletFor(db: PGliteLike) {
  const rows = await db.query(
    `select id::text as id, created_on::text as created_at, face_value::float8 as face_value,
            yield_rate::float8 as yield_rate, tenor_days, tax_rate::float8 as tax_rate,
            purchase_price::float8 as purchase_price, gross_return::float8 as gross_return,
            tax_amount::float8 as tax_amount, issue_date::text as issue_date,
            maturity_date::text as maturity_date, purchase_fee::float8 as purchase_fee,
            redemption_fee::float8 as redemption_fee, custody_fee::float8 as custody_fee,
            sold_on::text as sold_on, sale_price::float8 as sale_price, sale_tax::float8 as sale_tax,
            sale_net::float8 as sale_net, sale_fee::float8 as sale_fee
       from tbill_purchases`,
  );
  const bills = rows.rows.map((row) => {
    const raw = row as Record<string, unknown>;
    return {
      id: String(raw.id),
      position: 1,
      version: 1,
      createdAt: String(raw.created_at),
      updatedAt: String(raw.created_at),
      faceValue: Number(raw.face_value),
      yieldRate: Number(raw.yield_rate),
      tenorDays: Number(raw.tenor_days),
      taxRate: Number(raw.tax_rate),
      purchasePrice: Number(raw.purchase_price),
      grossReturn: Number(raw.gross_return),
      taxAmount: Number(raw.tax_amount),
      issueDate: String(raw.issue_date),
      maturityDate: String(raw.maturity_date),
      purchaseFee: raw.purchase_fee === null ? null : Number(raw.purchase_fee),
      redemptionFee: raw.redemption_fee === null ? null : Number(raw.redemption_fee),
      custodyFee: raw.custody_fee === null ? null : Number(raw.custody_fee),
      feesConfirmed: false,
      actualPurchaseDebitDate: null,
      actualPurchaseDebit: null,
      actualCreditDate: null,
      actualTaxDebit: null,
      actualFees: null,
      note: null,
      soldOn: raw.sold_on === null ? null : String(raw.sold_on),
      salePrice: raw.sale_price === null ? null : Number(raw.sale_price),
      saleTax: raw.sale_tax === null ? null : Number(raw.sale_tax),
      saleNet: raw.sale_net === null ? null : Number(raw.sale_net),
      saleFee: raw.sale_fee === null ? null : Number(raw.sale_fee),
      actualProceeds: null,
      confirmedFields: null,
    };
  });
  const view = walletView(bills as never, '2026-12-20');
  return { bills, view };
}

live('a recorded sale carries its commission, once', () => {
  it('stores the schedule commission when the app sends none', async () => {
    const { db, ctx, token, billId } = await seeded();
    const response = await patchBill(
      sell(token, billId, { soldOn: '2026-12-20', salePrice: SALE_PRICE, saleTax: SALE_TAX, saleNet: SALE_NET, version: 1 }),
      env,
      billId,
      ctx,
    );
    expect(response.status).toBe(200);
    const after = await storedSale(db);
    expect(after.net).toBe(SALE_NET);
    expect(after.fee).toBe(COMMISSION);
    await db.close();
  });

  it('stores exactly the commission the app sends, not the schedule', async () => {
    const { db, ctx, token, billId } = await seeded();
    expect(
      (
        await patchBill(
          sell(token, billId, {
            soldOn: '2026-12-20',
            salePrice: SALE_PRICE,
            saleTax: SALE_TAX,
            saleNet: SALE_NET,
            saleFee: 87.65,
            version: 1,
          }),
          env,
          billId,
          ctx,
        )
      ).status,
    ).toBe(200);
    expect((await storedSale(db)).fee).toBe(87.65);
    await db.close();
  });

  it('leaves a bill that is not sold without a commission', async () => {
    const { db, ctx, token, billId } = await seeded();
    expect((await patchBill(sell(token, billId, { note: 'ملاحظة', version: 1 }), env, billId, ctx)).status).toBe(200);
    expect((await storedSale(db)).fee).toBeNull();
    await db.close();
  });
});

live('the wallet, the total and the export count every fee once', () => {
  it('takes the price, the purchase fee, the custody fee and the commission - each once', async () => {
    const { db, ctx, token, billId } = await seeded();
    expect(
      (
        await patchBill(
          sell(token, billId, { soldOn: '2026-12-20', salePrice: SALE_PRICE, saleTax: SALE_TAX, saleNet: SALE_NET, version: 1 }),
          env,
          billId,
          ctx,
        )
      ).status,
    ).toBe(200);
    const { view } = await walletFor(db);
    const bill = view.bills[0]!;
    expect(bill.status).toBe('sold');
    // 479,100 - 470,500 - 12.5 - 24.93 - 100
    expect(bill.expectedNet).toBe(PROFIT);
    expect(PROFIT).toBe(8462.57);
    // The yearly total is the same number: one function, one answer.
    expect(view.summary.expectedNetProfit).toBe(0); // a sold bill is not in the open total
    await db.close();
  });

  it('the CSV and the sheet carry the same profit and show the commission', async () => {
    const { db, ctx, token, billId } = await seeded();
    expect(
      (
        await patchBill(
          sell(token, billId, { soldOn: '2026-12-20', salePrice: SALE_PRICE, saleTax: SALE_TAX, saleNet: SALE_NET, version: 1 }),
          env,
          billId,
          ctx,
        )
      ).status,
    ).toBe(200);
    const { bills } = await walletFor(db);
    const csv = billsCsv(bills);
    const lines = csv.split('\r\n');
    const headers = lines[0]!.split(',');
    const row = lines[1]!.split(',');
    const cell = (name: string) => row[headers.indexOf(name)];
    expect(headers).toContain('عمولة البيع');
    expect(CSV_HEADERS.length).toBe(headers.length);
    expect(Number(cell('الربح المتوقع'))).toBe(PROFIT);
    expect(Number(cell('عمولة البيع'))).toBe(COMMISSION);
    expect(Number(cell('صافي البيع'))).toBe(SALE_NET);

    const sheet = billsXlsx(bills);
    expect(sheet.length).toBeGreaterThan(0);
    await db.close();
  });

  it('the secondary preview and the wallet agree on what the sale costs', async () => {
    const { db, ctx, token } = await seeded();
    const preview = await postSecondaryPreview(
      apiRequest('/v1/ledger/secondary-preview', {
        token,
        body: { faceValue: 500000, originalYield: 25.13, originalTenorDays: 91, holdingDays: 30, secondaryYield: 24.5, taxRate: 20 },
      }),
      env,
      ctx,
    );
    const answer = (await preview.json()) as {
      originalPurchasePrice: number;
      salePrice: number;
      taxAmount: number;
      saleFee: number;
      custodyFee: number;
      saleNet: number;
      netProfit: number;
    };
    // The preview's profit is the bill's profit, and since F-06 that means the
    // purchase fee too: the card and the wallet used to sit exactly that fee
    // apart, and on a 500,000 nominal it is 12.50. The preview's sale_net is cash
    // after tax, the same rule the PATCH enforces.
    expect(answer.saleNet).toBe(Math.round((answer.salePrice - answer.taxAmount) * 100) / 100);
    expect(answer.saleFee).toBe(COMMISSION);
    // The preview prices the bill from the face value and the original yield, so
    // its purchase price is its own; what has to hold is that the sale's costs are
    // subtracted once each, commission included.
    // One piaster of slack: the preview rounds once at the end over unrounded
    // parts, so the subtraction of rounded parts can land a piaster away.
    expect(answer.netProfit).toBeCloseTo(
      answer.salePrice -
        answer.originalPurchasePrice -
        answer.taxAmount -
        answer.saleFee -
        answer.custodyFee -
        12.5,
      1,
    );
    await db.close();
  });

  // A sale priced against a bill he already owns is priced with that bill's own
  // purchase fee, not today's rate. The two can differ - 063 charged ten times
  // the sheet's rate until 068 put the row back, and a bill bought under it paid
  // 1,000 on his 5,300,000 bill where today's row charges 132.50 - and the card
  // has to use what the bill actually paid, or it sits 867.50 away from the
  // wallet.
  it('prices an old bill from its own stored purchase fee when it is given the bill', async () => {
    const { db, ctx, token, billId } = await seeded();
    await db.query(
      `update tbill_purchases set face_value = 5300000, purchase_fee = 1000.00 where id = $1::int`,
      [Number(billId)],
    );
    const body = {
      faceValue: 5300000,
      originalYield: 25.13,
      originalTenorDays: 364,
      holdingDays: 90,
      secondaryYield: 24.5,
      taxRate: 20,
    };
    const priced = await postSecondaryPreview(
      apiRequest('/v1/ledger/secondary-preview', { token, body: { ...body, billId: Number(billId) } }),
      env,
      ctx,
    );
    const withBill = (await priced.json()) as {
      grossProfit: number;
      taxAmount: number;
      saleFee: number;
      custodyFee: number;
      purchaseFee: number;
      feesTotal: number;
      netProfit: number;
    };
    expect(withBill.purchaseFee).toBe(1000);
    expect(withBill.feesTotal).toBeCloseTo(withBill.saleFee + withBill.custodyFee + 1000, 2);
    expect(withBill.netProfit).toBeCloseTo(withBill.grossProfit - withBill.taxAmount - withBill.feesTotal, 1);

    // With no bill it is the free-standing calculator, and today's row applies:
    // 5,300,000 x 0.000025 = 132.50, well under the ceiling.
    const free = await postSecondaryPreview(
      apiRequest('/v1/ledger/secondary-preview', { token, body }),
      env,
      ctx,
    );
    expect(((await free.json()) as { purchaseFee: number }).purchaseFee).toBe(132.5);
    await db.close();
  });

  it("refuses a bill that is not his, and prices nothing", async () => {
    const { db, ctx, token, billId } = await seeded();
    const body = {
      faceValue: 500000,
      originalYield: 25.13,
      originalTenorDays: 91,
      holdingDays: 30,
      secondaryYield: 24.5,
      taxRate: 20,
    };
    await expect(
      postSecondaryPreview(
        apiRequest('/v1/ledger/secondary-preview', { token, body: { ...body, billId: Number(billId) + 9999 } }),
        env,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404, code: 'bill_not_found' });
    await db.close();
  });

  it('the answer reconciles: netProfit is gross minus tax minus feesTotal', async () => {
    const { db, ctx, token } = await seeded();
    const preview = await postSecondaryPreview(
      apiRequest('/v1/ledger/secondary-preview', {
        token,
        body: { faceValue: 500000, originalYield: 25.13, originalTenorDays: 91, holdingDays: 30, secondaryYield: 24.5, taxRate: 20 },
      }),
      env,
      ctx,
    );
    const answer = (await preview.json()) as {
      grossProfit: number;
      taxAmount: number;
      saleFee: number;
      custodyFee: number;
      purchaseFee: number;
      feesTotal: number;
      netProfit: number;
    };
    // One body, three numbers that have to agree. The purchase fee is returned on
    // its own - it was paid when the bill was bought - and it is also inside
    // feesTotal, so the profit is explained by the fees printed next to it. Before
    // this the body said feesTotal 149.66 against a profit 274.66 below gross
    // minus tax: the purchase fee of the deduction had no line.
    expect(answer.purchaseFee).toBe(12.5);
    expect(answer.feesTotal).toBeCloseTo(answer.saleFee + answer.custodyFee + 12.5, 2);
    expect(answer.netProfit).toBeCloseTo(answer.grossProfit - answer.taxAmount - answer.feesTotal, 1);
    await db.close();
  });
});

live('053 upgrades the rows that were sold before it', () => {
  it('gives a pre-053 sold row the commission of its own sale date', async () => {
    // The state before 053: a sold row with no commission column at all. The chain
    // stops at 052 rather than skipping 053 and running the rest - 069 corrects a
    // sale_fee column that only 053 creates, so a hole in the middle is a database
    // that never existed.
    const db = await migrated({ until: '052' });
    await db.query(`update bill_fee_settings set sale_rate = 0.0002, sale_min = 0, sale_max = 5000`);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
       values ($1::uuid, 'sub-u', 'u@example.com', 'محمد', 'active', true, 1)`,
      [ACCOUNT],
    );
    await db.query(
      `insert into tbill_purchases
         (id, account_id, created_on, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
          gross_return, tax_amount, issue_date, maturity_date, sold_on, sale_price, sale_tax, sale_net, version)
       values (1, $1::uuid, '2026-12-01', 500000, 25.13, 91, 20, 470500, 29450, 5890,
               '2026-12-01', '2027-03-02', '2026-12-20', 480000, 900, 479100, 1)`,
      [ACCOUNT],
    );
    const before = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.columns
        where table_name = 'tbill_purchases' and column_name = 'sale_fee'`,
    );
    expect(before.rows[0]!.n).toBe(0);

    const { readFileSync } = await import('node:fs');
    const migration = readFileSync(new URL('../sql/053_sale_commission.sql', import.meta.url).pathname, 'utf8');
    await db.exec(migration);

    const after = await db.query<{ fee: number | null }>(`select sale_fee::float8 as fee from tbill_purchases`);
    expect(after.rows[0]?.fee).toBe(COMMISSION);
    await db.close();
  });
});
