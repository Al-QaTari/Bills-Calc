import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import migration069 from '../sql/069_stored_fees_rate_correction.sql?raw';

/**
 * 069: bills saved while the 2026-12-29 row carried ten times the sheet's rate get
 * their stored fees corrected - and nothing else does.
 *
 * The migration only reads the columns it touches (issue_date, face_value,
 * purchase_fee, sale_fee, fees_confirmed), so the table here is that shape rather
 * than the whole baseline. What is being proved is the rule: the bad formula's own
 * number and nothing else, on bills issued on or after the day the bad row took
 * effect, and never on a row he confirmed against the bank.
 */
async function install() {
  const db = new PGlite();
  await db.exec(`
    create table tbill_purchases (
      id serial primary key,
      account_id uuid not null default '00000000-0000-0000-0000-000000000001',
      issue_date date not null,
      face_value double precision not null,
      purchase_fee double precision,
      sale_fee double precision,
      fees_confirmed boolean not null default false
    );
  `);
  await db.exec(`
    insert into tbill_purchases (id, issue_date, face_value, purchase_fee, sale_fee, fees_confirmed) values
      (1, '2027-01-01',  500000,  125.00, null,   false),  -- the bad formula: 500,000 x 0.00025
      (2, '2027-01-01',  500000,  130.00, null,   false),  -- typed by hand from the statement
      (3, '2026-12-20',  500000,  125.00, null,   false),  -- issued before the bad row existed
      (4, '2027-01-01',  500000,  125.00, null,   true),   -- he confirmed it
      (5, '2027-01-02', 5300000, 1000.00, null,   false),  -- capped by the bad formula
      (6, '2027-01-02',  500000,   12.50,  125.00, false); -- a sale commission at the bad rate
  `);
  return db;
}

async function fees(db: PGlite) {
  const rows = await db.query<{ id: number; purchase_fee: number; sale_fee: number | null }>(
    'select id, purchase_fee, sale_fee from tbill_purchases order by id',
  );
  return rows.rows;
}

describe('069 corrects the stored fees the bad formula wrote', () => {
  it('leaves every row at the ten-times rate before it runs', async () => {
    const db = await install();
    const before = await fees(db);
    expect(before[0]?.purchase_fee).toBe(125);
    expect(before[4]?.purchase_fee).toBe(1000);
    await db.close();
  });

  it('brings a formula-written purchase fee down to the sheet rate', async () => {
    const db = await install();
    await db.exec(migration069);
    const after = await fees(db);
    expect(after[0]?.purchase_fee).toBe(12.5); // 500,000 x 0.000025
    expect(after[4]?.purchase_fee).toBe(132.5); // 5,300,000 x 0.000025, under the ceiling
    await db.close();
  });

  it('never touches a fee he typed himself', async () => {
    const db = await install();
    await db.exec(migration069);
    const after = await fees(db);
    expect(after[1]?.purchase_fee).toBe(130);
    await db.close();
  });

  it('never touches a bill issued before the bad row took effect', async () => {
    const db = await install();
    await db.exec(migration069);
    const after = await fees(db);
    expect(after[2]?.purchase_fee).toBe(125);
    await db.close();
  });

  it('never touches a row he confirmed against the bank', async () => {
    const db = await install();
    await db.exec(migration069);
    const after = await fees(db);
    expect(after[3]?.purchase_fee).toBe(125);
    await db.close();
  });

  it('corrects a stored sale commission written by the same formula', async () => {
    const db = await install();
    await db.exec(migration069);
    const after = await fees(db);
    expect(after[5]?.sale_fee).toBe(12.5);
    await db.close();
  });

  it('is safe to run twice', async () => {
    const db = await install();
    await db.exec(migration069);
    const once = await fees(db);
    await db.exec(migration069);
    const twice = await fees(db);
    expect(twice).toEqual(once);
    await db.close();
  });
});
