import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import baseFeeSettingsSql from '../sql/013_fee_settings.sql?raw';
import saleColumnsSql from '../sql/046_fee_settings_sale.sql?raw';
import migration068 from '../sql/068_fee_settings_rate_correction.sql?raw';
import type { Sql } from '../src/db';
import { readFeeSettings } from '../src/fee-settings';

/**
 * 068: the 2026-12-29 fee row goes back to 2.5 per 100,000.
 *
 * NBE's line is «٢٫٥ في المية ألف» - 2.5 per 100,000, 0.0025% of the nominal.
 * 013 seeded that (.000025). 063 read the same line as 2.5 per 10,000 and wrote
 * 0.00025 on the 2026-12-29 row, and 064 made sure that row was there. Neither
 * file can be edited (both are pasted, and the drift job fails on a file that
 * changed after it was applied), so 068 carries the correction.
 */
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

/** An install as 063 and 064 left it: the 2026-12-29 row at ten times the rate. */
async function installAsOf064() {
  const db = new PGlite();
  await db.exec(`create or replace function app_is_admin() returns boolean language sql as $$ select true $$`);
  await db.exec(`create table if not exists tbill_purchases (id serial primary key)`);
  await db.exec(baseFeeSettingsSql);
  await db.exec(saleColumnsSql);
  // The rates he set himself on the fees screen ride along, so 068 can be checked
  // for leaving them alone.
  await db.exec(`insert into bill_fee_settings
      (effective_on, purchase_rate, redemption_rate, custody_annual_rate, purchase_cap, redemption_cap, sale_rate, sale_min, sale_max)
    values ('2026-12-29', 0.00025, 0.0011, 0.0003, 900, 800, 0.00025, 0, 1000)`);
  return db;
}

describe('the 2026-12-29 fee row after 068', () => {
  it('is at ten times the sheet rate before 068, which is the bug', async () => {
    const db = await installAsOf064();
    const active = await readFeeSettings(makeShim(db), '2026-12-29');
    expect(active.purchaseRate).toBeCloseTo(0.00025, 12);
    expect(active.saleRate).toBeCloseTo(0.00025, 12);
    await db.close();
  });

  it('puts the purchase rate and the sale commission back to 0.000025', async () => {
    const db = await installAsOf064();
    await db.exec(migration068);
    const active = await readFeeSettings(makeShim(db), '2026-12-29');
    expect(active.purchaseRate).toBeCloseTo(0.000025, 12);
    expect(active.saleRate).toBeCloseTo(0.000025, 12);
    await db.close();
  });

  it('leaves the rates and caps he set himself exactly as they were', async () => {
    const db = await installAsOf064();
    await db.exec(migration068);
    const active = await readFeeSettings(makeShim(db), '2026-12-29');
    expect(active.redemptionRate).toBeCloseTo(0.0011, 12);
    expect(active.custodyAnnualRate).toBeCloseTo(0.0003, 12);
    expect(active.purchaseCap).toBe(900);
    expect(active.redemptionCap).toBe(800);
    expect(active.saleMin).toBe(0);
    expect(active.saleMax).toBe(1000);
    await db.close();
  });

  it('keeps the 1900-01-01 row, which already says 0.000025', async () => {
    const db = await installAsOf064();
    await db.exec(migration068);
    const old = await readFeeSettings(makeShim(db), '2020-01-01');
    expect(old.purchaseRate).toBeCloseTo(0.000025, 12);
    const rows = await db.query<{ n: number }>(`select count(*)::int as n from bill_fee_settings`);
    expect(rows.rows[0]?.n).toBe(2);
    await db.close();
  });

  it('is safe to run twice', async () => {
    const db = await installAsOf064();
    await db.exec(migration068);
    await db.exec(migration068);
    const active = await readFeeSettings(makeShim(db), '2026-12-29');
    expect(active.purchaseRate).toBeCloseTo(0.000025, 12);
    const rows = await db.query<{ n: number }>(`select count(*)::int as n from bill_fee_settings`);
    expect(rows.rows[0]?.n).toBe(2);
    await db.close();
  });
});
