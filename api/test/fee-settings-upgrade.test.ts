import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import baseFeeSettingsSql from '../sql/013_fee_settings.sql?raw';
import saleColumnsSql from '../sql/046_fee_settings_sale.sql?raw';
import correctionSql from '../sql/047_fee_settings_sale_correction.sql?raw';
import type { Sql } from '../src/db';
import { readFeeSettings } from '../src/fee-settings';
import { secondarySale } from '../src/money';

/**
 * The upgrade path, on a database that already has rows: the sale commission's
 * defaults changed after the first draft of the migration, so an install that
 * ran that draft would keep 0.05% and a 50 floor. The correction migration must
 * move exactly those untouched rows and nothing else.
 */
/** The same postgres.js stand-in the snapshot test uses. */
function makeShim(q: { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> }): Sql {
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
  return tag;
}

describe('upgrading an install that already has fee settings', () => {
  async function oldInstall(rows: string[]) {
    const db = new PGlite();
    // The policy in 013 calls app_is_admin(), which the real install defines.
    await db.exec(`create or replace function app_is_admin() returns boolean language sql as $$ select true $$`);
    // 013 ends by adding a column to the bills table, so it has to exist first.
    await db.exec(`create table if not exists tbill_purchases (id serial primary key)`);
    await db.exec(baseFeeSettingsSql);
    // The first draft of the sale columns: 0.05% with a 50 floor.
    await db.exec(`alter table bill_fee_settings
      add column if not exists sale_rate numeric not null default 0.0005,
      add column if not exists sale_min numeric not null default 50,
      add column if not exists sale_max numeric not null default 1000`);
    for (const row of rows) await db.exec(row);
    return db;
  }

  it('moves a row still holding the old default to the bank line', async () => {
    // 013 already seeds the 1900 row; the ALTER gives it the old draft's
    // defaults, which is exactly the row that must be corrected.
    const db = await oldInstall([
      `insert into bill_fee_settings (effective_on, purchase_rate, redemption_rate, custody_annual_rate, purchase_cap, redemption_cap)
       values ('2026-12-01', .00003, .001, .0002, 1000, 1000)`,
    ]);
    await db.exec(correctionSql);
    const active = await readFeeSettings(makeShim(db), '2026-12-20');
    expect(active.saleRate).toBeCloseTo(0.000025, 9);
    expect(active.saleMin).toBe(0);
    expect(active.saleMax).toBe(1000);

    // And the calculator prices the video's example from that row.
    const r = secondarySale(
      { faceValue: 100_000, originalYield: 25.24, originalTenorDays: 91, holdingDays: 40, secondaryYield: 25.24, taxRate: 20 },
      { saleRate: active.saleRate, saleMin: active.saleMin, saleMax: active.saleMax, custodyAnnualRate: active.custodyAnnualRate },
    );
    expect(r.saleFee).toBe(2.5);
    // Was 2,006.21 before the card started taking the purchase fee off; the 2.50 it
    // moves by is 0.0025% of the 100,000 nominal, the default when the settings
    // object names no purchase rate.
    expect(r.netProfit).toBeCloseTo(2_003.71, 2);
    await db.close();
  });

  it('leaves a rate he set himself alone', async () => {
    const db = await oldInstall([
      // An admin edited this one on the screen: 0.1% with a 100 floor.
      `insert into bill_fee_settings values ('2026-12-01', .000025, .001, .0002, 1000, 1000, .001, 100, 2000)`,
      `update bill_fee_settings set sale_rate = .001, sale_min = 100, sale_max = 2000 where effective_on = '1900-01-01'`,
    ]);
    await db.exec(correctionSql);
    const active = await readFeeSettings(makeShim(db), '2026-12-20');
    expect(active.saleRate).toBeCloseTo(0.001, 9);
    expect(active.saleMin).toBe(100);
    expect(active.saleMax).toBe(2000);
    await db.close();
  });

  it('does not rewrite the fee snapshot stored against a bill', async () => {
    const db = await oldInstall([]);
    await db.exec(`insert into tbill_purchases (applied_fee_settings)
      values ('{"effectiveOn":"2026-11-01","saleRate":0.0005,"saleMin":50,"saleMax":1000}')`);
    await db.exec(correctionSql);
    const row = await db.query<{ applied_fee_settings: { saleRate: number; saleMin: number } }>(
      `select applied_fee_settings from tbill_purchases limit 1`,
    );
    expect(row.rows[0]!.applied_fee_settings.saleRate).toBe(0.0005);
    expect(row.rows[0]!.applied_fee_settings.saleMin).toBe(50);
    await db.close();
  });
});
