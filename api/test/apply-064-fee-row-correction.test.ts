import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import baseFeeSettingsSql from '../sql/013_fee_settings.sql?raw';
import saleColumnsSql from '../sql/046_fee_settings_sale.sql?raw';
import migration063 from '../sql/063_fee_settings_purchase_rate.sql?raw';
import migration064 from '../sql/064_fee_settings_2026_12_29_correction.sql?raw';
import type { Sql } from '../src/db';
import { readFeeSettings } from '../src/fee-settings';

/**
 * 064: the 2026-12-29 fee row is corrected even when it is already there.
 *
 * 063 inserted that row with `on conflict (effective_on) do nothing`, so a row
 * already sitting on 2026-12-29 kept the old rate and 063 reported success - the
 * purchase fee stayed 2.5 per 100,000 for exactly the installs that had touched the
 * fees screen first. 063's bytes cannot be edited (it has been pasted, and the drift
 * job fails on a file that changed after it was applied), so the correction is 064:
 * the same insert with an explicit update of the two rates it is about.
 */
/** The same postgres.js stand-in the snapshot and upgrade tests use. */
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

/** An install that has 013 and 046 applied and a row of its own on 2026-12-29. */
async function installWithARowAt2026_12_29() {
  const db = new PGlite();
  // 013's policy calls app_is_admin(), and it ends by altering the bills table.
  await db.exec(`create or replace function app_is_admin() returns boolean language sql as $$ select true $$`);
  await db.exec(`create table if not exists tbill_purchases (id serial primary key)`);
  await db.exec(baseFeeSettingsSql);
  await db.exec(saleColumnsSql);
  // The row the fees screen would have written before the migration ran: the old
  // purchase rate, and the redemption and custody rates he set himself.
  await db.exec(`insert into bill_fee_settings
      (effective_on, purchase_rate, redemption_rate, custody_annual_rate, purchase_cap, redemption_cap, sale_rate, sale_min, sale_max)
    values ('2026-12-29', 0.000025, 0.0011, 0.0003, 1000, 1000, 0.000025, 0, 1000)`);
  return db;
}

describe('the 2026-12-29 fee row', () => {
  it('063 leaves an existing row at the old rate, which is the bug', async () => {
    const db = await installWithARowAt2026_12_29();
    await db.exec(migration063);
    const active = await readFeeSettings(makeShim(db), '2026-12-29');
    expect(active.purchaseRate).toBeCloseTo(0.000025, 12);
    expect(active.saleRate).toBeCloseTo(0.000025, 12);
    await db.close();
  });

  it('064 moves that row to 2.5 per 10,000', async () => {
    const db = await installWithARowAt2026_12_29();
    await db.exec(migration063);
    await db.exec(migration064);
    const active = await readFeeSettings(makeShim(db), '2026-12-29');
    expect(active.purchaseRate).toBeCloseTo(0.00025, 12);
    expect(active.saleRate).toBeCloseTo(0.00025, 12);
    await db.close();
  });

  it('064 changes nothing else on the row', async () => {
    const db = await installWithARowAt2026_12_29();
    await db.exec(migration063);
    await db.exec(migration064);
    const active = await readFeeSettings(makeShim(db), '2026-12-29');
    // His own redemption and custody rates and caps stay what he set.
    expect(active.redemptionRate).toBeCloseTo(0.0011, 12);
    expect(active.custodyAnnualRate).toBeCloseTo(0.0003, 12);
    expect(active.purchaseCap).toBeCloseTo(1000, 12);
    expect(active.saleMin).toBeCloseTo(0, 12);
    expect(active.saleMax).toBeCloseTo(1000, 12);
    await db.close();
  });

  it('064 inserts the row when there is none, and keeps the 1900 row', async () => {
    const db = new PGlite();
    await db.exec(`create or replace function app_is_admin() returns boolean language sql as $$ select true $$`);
    await db.exec(`create table if not exists tbill_purchases (id serial primary key)`);
    await db.exec(baseFeeSettingsSql);
    await db.exec(saleColumnsSql);
    await db.exec(migration064);
    const active = await readFeeSettings(makeShim(db), '2026-12-29');
    expect(active.effectiveOn.slice(0, 10)).toBe('2026-12-29');
    expect(active.purchaseRate).toBeCloseTo(0.00025, 12);
    // A bill dated before it still prices at the rate it was recorded with.
    const before = await readFeeSettings(makeShim(db), '2026-12-28');
    expect(before.effectiveOn.slice(0, 10)).toBe('1900-01-01');
    await db.close();
  });

  it('re-running 064 is a no-op', async () => {
    const db = await installWithARowAt2026_12_29();
    await db.exec(migration064);
    await db.exec(migration064);
    const rows = await db.query<{ n: number }>(
      `select count(*)::int as n from bill_fee_settings where effective_on = date '2026-12-29'`,
    );
    expect(rows.rows[0]!.n).toBe(1);
    await db.close();
  });
});
