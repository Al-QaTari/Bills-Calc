import { describe, expect, it } from 'vitest';
import { migrated, PGlite } from './harness';

/**
 * 049: `admin_client_stats()` joined the trash in and counted every row it found.
 * The admin console then showed a client's bills and nominal as if the deleted
 * ones were still held. The join filter moves to the join, so a client whose
 * bills are all in the trash stays in the list with zero, instead of vanishing.
 */
const live = PGlite ? describe : describe.skip;

const A = '11111111-1111-4111-8111-111111111101';
const B = '11111111-1111-4111-8111-111111111102';

const billRow = `(id, created_on, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
  gross_return, tax_amount, issue_date, maturity_date, fees_confirmed, version,
  updated_at, account_id, deleted_at)`;

async function seed(db: Awaited<ReturnType<typeof migrated>>) {
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, created_at)
     values ($1, 'sub-a', 'a@example.com', 'أ', 'active', false, 1, now()),
            ($2, 'sub-b', 'b@example.com', 'ب', 'active', false, 1, now())`,
    [A, B],
  );
  // Two live bills for A and one in the trash; B has one live and one trashed.
  await db.query(
    `insert into tbill_purchases ${billRow} values
      (1, current_date, 500000, 25, 91, 20, 470500, 29450, 5890, current_date, current_date + 91, false, 1, now(), $1, null),
      (2, current_date, 300000, 25, 91, 20, 282300, 17700, 3540, current_date, current_date + 91, false, 1, now(), $1, null),
      (3, current_date, 900000, 25, 91, 20, 846900, 53100, 10620, current_date, current_date + 91, false, 1, now(), $1, now()),
      (4, current_date, 100000, 25, 91, 20, 94100, 5900, 1180, current_date, current_date + 91, false, 1, now(), $2, now()),
      (5, current_date, 200000, 25, 91, 20, 188200, 11800, 2360, current_date, current_date + 91, false, 1, now(), $2, now())`,
    [A, B],
  );
}

type StatRow = { account_id: string; bills: number; nominal: number };

live('049 admin_client_stats counts live bills only', () => {
  it('leaves the trash out of the count and the nominal', async () => {
    const db = await migrated();
    await seed(db);
    const { rows } = await db.query<StatRow>(
      'select account_id::text as account_id, bills, nominal::float8 as nominal from admin_client_stats()',
    );
    const byId = new Map(rows.map((row) => [row.account_id, row]));
    expect(byId.get(A)).toMatchObject({ bills: 2 });
    expect(Number(byId.get(A)?.nominal)).toBe(800000);
    expect(byId.get(B)).toMatchObject({ bills: 0 });
    expect(Number(byId.get(B)?.nominal)).toBe(0);
    await db.close();
  });

  it('keeps a client whose every bill is in the trash, at zero', async () => {
    const db = await migrated();
    await seed(db);
    const { rows } = await db.query<StatRow>(
      'select account_id::text as account_id, bills, nominal::float8 as nominal from admin_client_stats() where account_id = $1::uuid',
      [B],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.bills).toBe(0);
    await db.close();
  });
});
