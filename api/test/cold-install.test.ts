import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MIGRATION_FILES, PGlite, migrated } from './harness';

/**
 * A cold install: every file in api/sql, in order, on an empty database.
 *
 * This is the check that was missing, and its absence hid a real hole. Nothing in
 * api/sql ever created `tbill_purchases`, `cbe_t_bills` or the `bills_api` role:
 * the first two were created at runtime by the Python app, the role by hand in the
 * Neon console. His database has all three, so every migration passed there while a
 * fresh environment could not be built at all - 002 stopped at `relation
 * "tbill_purchases" does not exist`, and 026 and 027 at `role "bills_api" does not
 * exist`. 000_baseline_schema.sql creates them, guarded, so a cold install reaches
 * the end and his database sees a no-op.
 *
 * The test drives the directory rather than a fixed list, so a migration added later
 * that assumes something nobody creates fails here instead of in a restore.
 */
const live = PGlite ? describe : describe.skip;

const sqlDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'sql');
const files = readdirSync(sqlDir)
  .filter((name) => name.endsWith('.sql'))
  .sort();

describe('a cold install', () => {
  it('applies every migration on an empty database with nothing failing', async () => {
    const db = new PGlite!();
    const failed: string[] = [];
    for (const name of files) {
      const sql = readFileSync(join(sqlDir, name), 'utf8');
      try {
        await db.exec(sql);
      } catch (e) {
        failed.push(`${name}: ${String((e as Error).message).split('\n')[0]}`);
        try {
          await db.exec('rollback');
        } catch {
          // The failure is already recorded; a rollback error changes nothing.
        }
      }
    }
    const created = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_class
        where relnamespace = 'public'::regnamespace and relkind = 'r'
          and relname in ('tbill_purchases', 'cbe_t_bills')`,
    );
    const role = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_roles where rolname = 'bills_api'`,
    );
    await db.close();

    expect(failed).toEqual([]);
    expect(Number(created.rows[0]!.n)).toBe(2);
    expect(Number(role.rows[0]!.n)).toBe(1);
  });

  it('is a no-op when the tables and the role are already there', async () => {
    const db = new PGlite!();
    const baseline = readFileSync(join(sqlDir, '000_baseline_schema.sql'), 'utf8');
    await db.exec(baseline);
    await db.exec(
      `insert into tbill_purchases (id, created_on, face_value, yield_rate, tenor_days, tax_rate,
         purchase_price, gross_return, tax_amount, issue_date, maturity_date)
       values (1, '2026-11-01', 500000, 22.5, 364, 20, 470384.12, 29615.88, 5923.18, '2026-03-12', '2027-03-11')`,
    );
    const before = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.columns
        where table_schema = 'public' and table_name = 'tbill_purchases'`,
    );
    // Running it again must neither throw nor change the shape of the table.
    await db.exec(baseline);
    const after = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.columns
        where table_schema = 'public' and table_name = 'tbill_purchases'`,
    );
    const kept = await db.query<{ n: number }>(`select count(*)::int as n from tbill_purchases`);
    await db.close();

    expect(Number(after.rows[0]!.n)).toBe(Number(before.rows[0]!.n));
    expect(Number(kept.rows[0]!.n)).toBe(1);
  });
});


/**
 * The harness every other test in this directory uses.
 *
 * It used to keep its own list of migrations, and that list had drifted: seven
 * files - 000, 028, 029, 031, 032, 035 and 041 - were never applied, so the whole
 * suite ran against a schema the real database does not have. Nothing failed,
 * because no test asked for what those files create. These two do.
 */
describe('the harness schema', () => {
  it('applies the directory, not a hand-kept list', () => {
    expect(MIGRATION_FILES).toEqual(files);
  });

  it('has the objects the last migrations create', async () => {
    if (!PGlite) throw new Error('pglite is not installed');
    const db = await migrated();
    const fns = await db.query<{ name: string }>(
      `select proname as name from pg_proc
        where proname in ('alert_recipients', 'purge_auth_throttle', 'purge_expired_bill_exports')
        order by proname`,
    );
    const notNull = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.columns
        where table_name = 'tbill_purchases' and column_name = 'account_id'
          and is_nullable = 'NO'`,
    );
    const roles = await db.query<{ name: string }>(
      `select rolname as name from pg_roles
        where rolname in ('bills_api', 'bills_py') order by rolname`,
    );
    const pyGrant = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.role_table_grants
        where grantee = 'bills_py' and table_name = 'cbe_t_bills' and privilege_type = 'SELECT'`,
    );
    await db.close();
    expect(fns.rows.map((r) => r.name)).toEqual([
      'alert_recipients',
      'purge_auth_throttle',
      'purge_expired_bill_exports',
    ]);
    expect(Number(notNull.rows[0]!.n)).toBe(1);
    expect(roles.rows.map((r) => r.name)).toEqual(['bills_api', 'bills_py']);
    expect(Number(pyGrant.rows[0]!.n)).toBe(1);
  });
});
