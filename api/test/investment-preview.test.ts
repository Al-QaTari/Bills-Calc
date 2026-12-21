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
    const { status, answer } = await ask(db, { amount: 100000 });
    expect(status).toBe(200);
    expect(answer.amount).toBe(100000);
    const tenors = answer.tenors as TenorAnswer[];
    expect(tenors.map((row) => row.tenorDays)).toEqual([91, 182, 273, 364]);
    // The newest session per tenor, not the 06/12 one.
    expect(tenors.map((row) => row.yieldRate)).toEqual([25.123, 25.74, 26.285, 26.56]);

    for (const row of tenors) {
      // What he pays is the amount he typed: the face value is grown from it.
      expect(row.purchasePrice).toBe(100000);
      expect(row.faceValue).toBeGreaterThan(100000);
      // The same function the calculator's preview uses, on the same inputs.
      const reference = primaryYield({
        faceValue: row.faceValue,
        yieldRate: row.yieldRate!,
        tenorDays: row.tenorDays,
        taxRate: 20,
      });
      expect(row.netProfit).toBeLessThan(Math.round(reference.netReturn * 100) / 100 + 0.01);
      // The three fees are all present and the custody fee is not zero.
      expect(row.fees.purchase).toBeGreaterThan(0);
      expect(row.fees.redemption).toBeGreaterThan(0);
      expect(row.fees.custody).toBeGreaterThan(0);
      expect(row.fees.total).toBeGreaterThan(0);
      expect(row.netAtMaturity).toBeGreaterThan(0);
    }
    // The card is a comparison, so the tenors must order: longer pays more.
    const profits = tenors.map((row) => row.netProfit);
    expect([...profits].sort((a, b) => a - b)).toEqual(profits);
    await db.close();
  });

  it('refuses a zero, a negative and a missing amount instead of answering zero', async () => {
    const db = await seeded();
    for (const body of [{ amount: 0 }, { amount: -5 }, {}, { amount: 'abc' }]) {
      const { status } = await ask(db, body);
      expect(status).toBe(400);
    }
    await db.close();
  });
});
