import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PGlite, isolated, migrated } from './harness';

/**
 * 056: the grants that make switching the site's role a working site rather than a
 * quiet one.
 *
 * Two failures are what this file exists to prevent, and they are different in kind.
 *
 * The loud one: without the grant, the admin panel's full update cannot write the
 * market table, and `cbe_t_bills` answers "permission denied" at the save.
 *
 * The quiet one: `ledger.py` reads the live fee row inside a `try`, and on any
 * failure it logs a warning and returns `FEE_SETTINGS_FALLBACK`. So a missing grant
 * on `bill_fee_settings` does not break a screen - it makes every calculator card and
 * every ledger row show fees that are not the ones in the database. The test
 * therefore does not stop at "the privilege exists": it connects as `bills_py`, runs
 * the exact statement the site runs, and asserts it comes back with the row 013
 * seeds, not with nothing and not with an error.
 */
const here = dirname(fileURLToPath(import.meta.url));
const SNIPPET = join(here, '..', 'docs', 'operations', 'apply-056-neon.sql');
const MIGRATION = join(here, '..', 'sql', '056_python_role_fees_and_market.sql');

const checksumOf = (path: string): string =>
  createHash('sha256').update(readFileSync(path, 'utf8'), 'utf8').digest('hex');

/** The statement `ledger.py` fee_settings_for runs, verbatim. */
const FEE_QUERY = `select purchase_rate, redemption_rate, custody_annual_rate, purchase_cap, redemption_cap
                     from bill_fee_settings
                    where effective_on <= date '2026-12-28'
                    order by effective_on desc
                    limit 1`;

const live = PGlite ? describe : describe.skip;

live('056 and the site role', () => {
  it('the paste file is one transaction, with no psql-only syntax', () => {
    const text = readFileSync(SNIPPET, 'utf8');
    const lines = text.split('\n').map((line) => line.trim());
    expect(lines.filter((line) => /^begin;$/i.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^commit;$/i.test(line))).toHaveLength(1);
    expect(text.split('\n').some((line) => line.trim().startsWith('\\'))).toBe(false);
  });

  it('carries the checksum of the migration file it contains', () => {
    const text = readFileSync(SNIPPET, 'utf8');
    const recorded = (text.match(/expected constant text := '([0-9a-f]{64})'/) ?? [])[1];
    expect(recorded).toBe(checksumOf(MIGRATION));
  });

  it('a bills_py connection reads the real fee row, not the fallback', async () => {
    const db = await migrated();
    // The row this test reads is a row it writes. What the grant makes readable is
    // the table, not whatever 013 happens to seed: a seed that changes legitimately
    // (063 moves the rate for bills priced from 2026-12-29) must not fail a test
    // about the grant, and a test that asserted the seed would prove nothing about
    // the read. These four rates are unlike the seed's on purpose.
    await db.exec(`insert into bill_fee_settings values
      (date '2026-12-01', 0.0003, 0.0013, 0.0004, 900, 800, 0.0002, 0, 1000)`);
    await db.exec('set role bills_py');
    try {
      const rows = await db.query<{
        purchase_rate: string;
        redemption_rate: string;
        custody_annual_rate: string;
        purchase_cap: string;
        redemption_cap: string;
      }>(FEE_QUERY);

      // Empty means the policy or the grant is missing, and in production that is
      // the silent case: the site would fall back to its constants and show fees
      // nobody set.
      expect(rows.rows).toHaveLength(1);
      const row = rows.rows[0]!;
      expect(Number(row.purchase_rate)).toBeCloseTo(0.0003, 9);
      expect(Number(row.redemption_rate)).toBeCloseTo(0.0013, 9);
      expect(Number(row.custody_annual_rate)).toBeCloseTo(0.0004, 9);
      expect(Number(row.purchase_cap)).toBe(900);
      expect(Number(row.redemption_cap)).toBe(800);
    } finally {
      await db.exec('reset role');
    }
  });

  it('a bills_py connection writes the market table', async () => {
    const db = await migrated();
    await db.exec('set role bills_py');
    try {
      await db.exec(`insert into cbe_t_bills (tenor, "yield", session_date, scrape_date)
                     values (91, 24.96, '28/12/2026', now())`);
      const rows = await db.query<{ n: number }>(
        `select count(*)::int as n from cbe_t_bills where session_date = '28/12/2026'`,
      );
      expect(rows.rows[0]?.n).toBe(1);
    } finally {
      await db.exec('reset role');
    }
  });

  it('a bills_py connection reads the settings row the fan-out falls back to', async () => {
    const db = await migrated();
    await db.exec('set role bills_py');
    try {
      const rows = await db.query<{ value: string }>(
        `select value from app_settings where key = 'multi_account_enabled'`,
      );
      // 039 seeds '0'. Zero rows would mean the grant landed without its policy.
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.value).toBe('0');
    } finally {
      await db.exec('reset role');
    }
  });

  it('the grant is what makes the fee read work', async () => {
    // Its own cluster, because this one takes the grant away. If the read still
    // succeeded without it, the test above would prove nothing.
    const db = await isolated();
    await db.exec('revoke select on bill_fee_settings from bills_py');
    await db.exec('set role bills_py');
    try {
      await expect(db.query(FEE_QUERY)).rejects.toThrow(/permission denied/i);
    } finally {
      await db.exec('reset role');
      await db.close();
    }
  });
});
