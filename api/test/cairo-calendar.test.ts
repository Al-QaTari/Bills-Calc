import { describe, expect, it } from 'vitest';
import { CAIRO, cairoDayPlus, migrated, PGlite } from './harness';

/**
 * Seven tests were red for two hours every night, and the suite was green the rest
 * of the day.
 *
 * The tests took their expected date from JavaScript (`new Date()`, which is UTC in
 * this container) while the database wrote `current_date`, which is the database's
 * own timezone - UTC on PGlite and on Neon. Cairo is two hours ahead, so between
 * midnight and 02:00 Cairo the database's date is already tomorrow while UTC's is
 * still yesterday: `expected '2027-03-23' to be '2027-03-24'`. The two files the
 * audit named, `code-grant-days` and `customer-journey`, now read their dates from
 * the database itself, so they cannot disagree with the row they check.
 *
 * What was left was every test that used `cairoDayPlus()`: it computes a Cairo date
 * in JavaScript, and nothing made the database agree with it. The harness now opens
 * every session on `Africa/Cairo` (harness.ts), which is the calendar the product
 * documents - CONTRACT.md: every date the app sees is a Cairo date - and this file
 * is the guard: if that pin is ever dropped, these two tests fail at any hour,
 * rather than the suite failing at midnight for reasons nobody can reproduce.
 */
const live = PGlite ? describe : describe.skip;

live('the tests and the database share one calendar', () => {
  it('the database today is the Cairo today the helpers compute', async () => {
    const db = await migrated();
    const row = await db.query<{ tz: string; today: string }>(
      `select current_setting('TimeZone') as tz, current_date::text as today`,
    );
    expect(row.rows[0]?.tz).toBe(CAIRO);
    expect(row.rows[0]?.today).toBe(cairoDayPlus(0));

    // The arithmetic every one of those tests does: today, plus a term.
    const later = await db.query<{ d: string }>(`select (current_date + 90)::text as d`);
    expect(later.rows[0]?.d).toBe(cairoDayPlus(90));
    await db.close();
  });

  it('half past midnight in Cairo is still the same date, and in UTC it is not', async () => {
    const db = await migrated();
    // A fixed instant, so this does not depend on when the suite runs. Read on the
    // Cairo calendar it is the 24th; read in UTC it is the 23rd. That is the whole
    // off-by-one, reproduced without waiting for midnight.
    const cairo = await db.query<{ d: string }>(
      `select (timestamptz '2026-12-24 00:30:00+02')::date::text as d`,
    );
    expect(cairo.rows[0]?.d).toBe('2026-12-24');

    await db.exec(`set timezone = 'UTC'`);
    const utc = await db.query<{ d: string }>(
      `select (timestamptz '2026-12-24 00:30:00+02')::date::text as d`,
    );
    expect(utc.rows[0]?.d).toBe('2026-12-23');
    await db.close();
  });

  it('a row the database stamps and the date a test expects are the same day', async () => {
    // The shape of the original failure: a date the database writes, compared with
    // a date the test computed. One source, one answer.
    const db = await migrated();
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until)
       values ('11111111-1111-4111-8111-111111111111', 'sub-tz', 'tz@example.com', 'محمد', 'active', true, 1,
               current_date + 90)`,
    );
    const row = await db.query<{ paid: string }>(
      `select paid_until::text as paid from accounts where google_sub = 'sub-tz'`,
    );
    expect(row.rows[0]?.paid).toBe(cairoDayPlus(90));
    await db.close();
  });
});
