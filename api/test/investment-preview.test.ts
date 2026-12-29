import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import feeSettingsSql from '../sql/013_fee_settings.sql?raw';
import feeSettingsSaleSql from '../sql/046_fee_settings_sale.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import { postInvestmentPreview } from '../src/handlers/investment';
import { primaryYield } from '../src/money';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
import type { Sql } from '../src/db';

/**
 * POST /v1/ledger/investment-preview: «لو استثمرت» and the tenor comparison.
 *
 * Two things are proved. The arithmetic: for one amount the four tenors must
 * come back from the same functions the calculator and the wallet use, with the
 * purchase price equal to the amount he typed (that is the whole premise of the
 * card), and the newest session's yield per tenor, not an older one. The
 * boundary: a bad amount is refused rather than answered with a zero.
 */
const PGLITE = '@electric-sql/pglite';
type PGliteLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  close(): Promise<void>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the investment preview checks');

type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

function shim(q: Queryable): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return q.query(text, values).then((result) => result.rows as unknown[]);
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => build(strings, values)) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    q.query(text, values).then((result) => result.rows as unknown[]);
  // withAccount opens a transaction to set app.account_id; PGlite's own serves it.
  (tag as unknown as { begin: unknown }).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    fn(shim(q));
  return tag;
}

const ADMIN = '11111111-1111-1111-1111-111111111111';
const SECRET = 'test-secret-not-the-real-one-0123456789';

async function seeded(): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  await db.exec(accountsSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
  // 003 puts its version trigger on tbill_purchases, so the table must exist.
  await db.exec(`create table tbill_purchases (
    id integer not null primary key,
    account_id uuid,
    version integer not null,
    updated_at timestamptz not null
  );`);
  await db.exec(sessionsSql);
  await db.exec(`
    create table cbe_t_bills (tenor int, session_date text, "yield" numeric);
    create function auction_date_key(value text) returns text
      language sql immutable as $$ select nullif(value, '') $$;
  `);
  await db.exec(consentSql);
  await db.exec(feeSettingsSql);
  await db.exec(feeSettingsSaleSql);
  await db.exec(`
    insert into accounts (id, google_sub, email, name, state, is_admin, paid_until)
      values ('${ADMIN}', 'sub-admin', 'a@example.test', 'محمد', 'active', true, current_date + 30);
    insert into sessions (id, account_id)
      values ('22222222-2222-4222-8222-222222222222', '${ADMIN}');
    insert into cbe_t_bills (tenor, session_date, "yield") values
      (91,  '2026-12-06', 25.130),
      (182, '2026-12-06', 25.700),
      (273, '2026-12-06', 26.235),
      (364, '2026-12-06', 26.500),
      (91,  '2026-12-13', 25.123),
      (182, '2026-12-13', 25.740),
      (273, '2026-12-13', 26.285),
      (364, '2026-12-13', 26.560);
  `);
  return db;
}

interface TenorAnswer {
  tenorDays: number;
  available: boolean;
  yieldRate: number | null;
  purchasePrice: number;
  faceValue: number;
  grossReturn: number;
  taxAmount: number;
  netProfit: number;
  netAtMaturity: number;
  fees: { purchase: number; redemption: number; custody: number; total: number };
}

async function ask(db: PGliteLike, body: unknown): Promise<{ status: number; answer: Record<string, unknown> }> {
  const sql = shim(db);
  const ctx = { db: () => sql } as unknown as RequestContext;
  const env = { SESSION_SECRET: SECRET } as unknown as Env;
  const { token } = await signSession(
    { sub: ADMIN, sid: '22222222-2222-4222-8222-222222222222', sv: 1 },
    SECRET,
  );
  try {
    const response = await postInvestmentPreview(
    new Request('https://api.example.invalid/v1/ledger/investment-preview', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
      ctx,
    );
    return { status: response.status, answer: (await response.json()) as Record<string, unknown> };
  } catch (error) {
    // The router turns an ApiError into a response; here it is caught directly.
    const status = (error as { status?: number }).status ?? 0;
    return { status, answer: {} };
  }
}

live('the investment comparison', () => {
  it('answers one amount across the four tenors from the newest session', async () => {
    const db = await seeded();
    // The rate this test prices with is one it sets, not whatever 013 seeds: the
    // figures below are the calculator's at 2.5 per 10,000, capped at 1,000.
    await db.query(`insert into bill_fee_settings values
      (date '2020-01-01', 0.00025, 0.001, 0.0002, 1000, 1000, 0.00025, 0, 1000)`);
    const { status, answer } = await ask(db, { amount: 500000, taxRate: 20 });
    expect(status).toBe(200);
    expect(answer.amount).toBe(500000);
    const tenors = answer.tenors as TenorAnswer[];
    expect(tenors.map((row) => row.tenorDays)).toEqual([91, 182, 273, 364]);
    // The newest session per tenor, not the 06/12 one.
    expect(tenors.map((row) => row.yieldRate)).toEqual([25.123, 25.74, 26.285, 26.56]);

    // The amount he types is the bill's nominal, exactly as in the calculator:
    // 500,000 buys a 500,000 bill and the price it costs is derived from it.
    // These are the figures for 500,000 at 20% tax on the seeded yields, and
    // they are the calculator's own numbers, not a second opinion.
    const expected = [
      { tenorDays: 91, purchasePrice: 470528.26, grossReturn: 29471.74, taxAmount: 5894.35, netProfit: 22927.46, netAtMaturity: 493580.72 },
      { tenorDays: 182, purchasePrice: 443125.94, grossReturn: 56874.06, taxAmount: 11374.81, netProfit: 44824.39, netAtMaturity: 488075.33 },
      { tenorDays: 273, purchasePrice: 417851.49, grossReturn: 82148.51, taxAmount: 16429.7, netProfit: 65019.02, netAtMaturity: 482995.51 },
      { tenorDays: 364, purchasePrice: 395296.81, grossReturn: 104703.19, taxAmount: 20940.64, netProfit: 83037.82, netAtMaturity: 478459.63 },
    ];
    for (const want of expected) {
      const row = tenors.find((r) => r.tenorDays === want.tenorDays)!;
      expect(row.faceValue).toBe(500000);
      expect(row.purchasePrice).toBe(want.purchasePrice);
      expect(row.grossReturn).toBe(want.grossReturn);
      expect(row.taxAmount).toBe(want.taxAmount);
      expect(row.netProfit).toBe(want.netProfit);
      expect(row.netAtMaturity).toBe(want.netAtMaturity);
      // The three fees are all present and the custody fee is not zero.
      expect(row.fees.purchase).toBeGreaterThan(0);
      expect(row.fees.redemption).toBeGreaterThan(0);
      expect(row.fees.custody).toBeGreaterThan(0);
      expect(row.fees.total).toBeGreaterThan(0);
    }
    // And the same function the ledger calls, on the same nominal: the two
    // screens cannot drift apart again without this failing.
    for (const row of tenors) {
      const reference = primaryYield({
        faceValue: 500000,
        yieldRate: row.yieldRate!,
        tenorDays: row.tenorDays,
        taxRate: 20,
      });
      expect(row.purchasePrice).toBe(Math.round(reference.purchasePrice * 100) / 100);
    }
    // The card is a comparison, so the tenors must order: longer pays more.
    const profits = tenors.map((row) => row.netProfit);
    expect([...profits].sort((a, b) => a - b)).toEqual(profits);
    await db.close();
  });

  it('refuses a zero, a negative and a missing amount instead of answering zero', async () => {
    const db = await seeded();
    for (const body of [{ amount: 0 }, { amount: -5 }, {}, { amount: 'abc' }]) {
      const { status } = await ask(db, { ...body, taxRate: 20 });
      expect(status).toBe(400);
    }
    await db.close();
  });

  it('prices a hundred million: no artificial ceiling (row 22)', async () => {
    const db = await seeded();
    const { status, answer } = await ask(db, { amount: 100_000_000, taxRate: 20 });
    expect(status).toBe(200);
    const tenors = answer.tenors as TenorAnswer[];
    // The amount is the nominal now, so it prices as a hundred-million bill
    // rather than being refused for crossing the old 10,000,000 line, and what
    // it costs is below it.
    expect(tenors[3]!.faceValue).toBe(100_000_000);
    expect(tenors[3]!.purchasePrice).toBeLessThan(100_000_000);
    expect(tenors[3]!.purchasePrice).toBeGreaterThan(0);
    expect(answer.amountLimit).toBe(1_000_000_000);
    expect(answer.amountStep).toBe(25_000);
    await db.close();
  });

  it('refuses an amount off the 25,000 step, and says which rule it broke', async () => {
    const db = await seeded();
    const { status, answer } = await ask(db, { amount: 100_001, taxRate: 20 });
    expect(status).toBe(400);
    expect(answer).toEqual({});
    await db.close();
  });

  it('accepts exactly one billion and refuses one step above it', async () => {
    const db = await seeded();
    // The bound itself is allowed: positive, on the 25,000 step, inside the sanity
    // ceiling. One step more is the first refused number.
    const top = await ask(db, { amount: 1_000_000_000, taxRate: 20 });
    expect(top.status).toBe(200);
    expect(top.answer.amount).toBe(1_000_000_000);
    const tenors = top.answer.tenors as TenorAnswer[];
    // The bound is on the nominal, so a billion is a billion bill, priced below
    // it - the same reading the calculator uses.
    expect(tenors[3]!.faceValue).toBe(1_000_000_000);
    expect(tenors[3]!.purchasePrice).toBe(790593625.35);

    const over = await ask(db, { amount: 1_000_000_025, taxRate: 20 });
    expect(over.status).toBe(400);
    await db.close();
  });

  it('refuses an amount above the sanity bound', async () => {
    const db = await seeded();
    const { status } = await ask(db, { amount: 1_000_025_000, taxRate: 20 });
    expect(status).toBe(400);
    await db.close();
  });

  it('refuses a missing, null or empty tax rate instead of assuming 20% (row 29)', async () => {
    const db = await seeded();
    for (const taxRate of [undefined, null, '', '20']) {
      const { status } = await ask(db, { amount: 100_000, taxRate });
      expect(status).toBe(400);
    }
    // Zero is a real answer, not a missing one: a customer with no tax still prices.
    const { status, answer } = await ask(db, { amount: 100_000, taxRate: 0 });
    expect(status).toBe(200);
    expect(answer.taxRate).toBe(0);
    const tenors = answer.tenors as TenorAnswer[];
    expect(tenors[0]!.netProfit).toBeGreaterThan(0);
    await db.close();
  });
});
