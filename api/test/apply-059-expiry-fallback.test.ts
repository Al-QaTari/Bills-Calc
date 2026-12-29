import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import expirySql from '../sql/058_expiry_alert_and_block.sql?raw';
import fallbackSql from '../sql/059_expiry_alert_fallback.sql?raw';
import { migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { expiringSubscriptions, notifyAdminExpiry } from '../src/accounts';

/**
 * 059: a warning with nowhere to go still has to arrive.
 *
 * 058 sends him a Telegram and marks the period. With no `telegram_chat_id` on the
 * admin account there was nothing to send to, the period stayed unreported, and the
 * warning did not exist anywhere - the exact shape of silence this project keeps
 * removing. The fallback writes him an in-app row and marks the period with it.
 */
const here = dirname(fileURLToPath(import.meta.url));
const SNIPPET = join(here, '..', 'docs', 'operations', 'apply-059-neon.sql');
const MIGRATION = join(here, '..', 'sql', '059_expiry_alert_fallback.sql');
const checksumOf = (path: string): string =>
  createHash('sha256').update(readFileSync(path, 'utf8'), 'utf8').digest('hex');

const live = PGlite ? describe : describe.skip;
const ADMIN = 'abcdef01-1111-4111-8111-abcdef012345';

/** The day the database thinks it is; the seed is relative to it, so must be this. */
async function todayOf(db: PGliteLike): Promise<string> {
  const rows = await db.query<{ today: string }>('select current_date::text as today');
  return rows.rows[0]!.today;
}
const DUE = 'abcdef02-2222-4222-8222-abcdef012345';

async function seeded(): Promise<PGliteLike> {
  const db = await migrated();
  // The harness applies 058 and 059 already; the accounts come after, because a
  // notice needs a customer to be about.
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until, telegram_chat_id, created_at) values
      ($1::uuid, 'sub-admin', 'me@example.com', 'محمد', 'active', true, 1, null, null, now() - interval '30 days'),
      ($2::uuid, 'sub-due', 'due@example.com', 'عميل', 'active', false, 1, current_date + 4, null, now() - interval '3 days')`,
    [ADMIN, DUE],
  );
  return db;
}

live('059 and the fallback', () => {
  it('the paste file is one transaction and carries the checksum', () => {
    const text = readFileSync(SNIPPET, 'utf8');
    const lines = text.split('\n').map((line) => line.trim());
    expect(lines.filter((line) => /^begin;$/i.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^commit;$/i.test(line))).toHaveLength(1);
    const recorded = (text.match(/expected constant text := '([0-9a-f]{64})'/) ?? [])[1];
    expect(recorded).toBe(checksumOf(MIGRATION));
  });

  it('writes him a notice with the customer, the date and the days left', async () => {
    const db = await seeded();
    const sql = pgliteSql(db);
    const [alert] = await expiringSubscriptions(sql, await todayOf(db));
    expect(alert?.email).toBe('due@example.com');

    const written = await notifyAdminExpiry(sql, alert!);
    expect(written).toBe(1);

    const rows = await db.query<{ account_id: string; title: string; subtitle: string }>(
      `select account_id::text as account_id, title, subtitle from notifications where category = 'account'`,
    );
    expect(rows.rows).toHaveLength(1);
    // Addressed to him, not to the customer whose subscription it is about.
    expect(rows.rows[0]!.account_id).toBe(ADMIN);
    expect(rows.rows[0]!.subtitle).toContain('due@example.com');
    expect(rows.rows[0]!.subtitle).toContain('باقي 4 يوم');
    await db.close();
  });

  it('reports the period once: the row is the report', async () => {
    const db = await seeded();
    const sql = pgliteSql(db);
    const [alert] = await expiringSubscriptions(sql, await todayOf(db));
    await notifyAdminExpiry(sql, alert!);

    // Same sweep again: the period is marked, so nothing is listed and nothing is
    // written a second time.
    expect(await expiringSubscriptions(sql, await todayOf(db))).toHaveLength(0);
    const rows = await db.query<{ n: number }>(`select count(*)::int as n from notifications`);
    expect(Number(rows.rows[0]!.n)).toBe(1);
    await db.close();
  });

  it('goes to every admin account, so a replaced admin row still hears it', async () => {
    const db = await seeded();
    const sql = pgliteSql(db);
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, created_at)
       values ('abcdef09-9999-4999-8999-abcdef012345', 'sub-admin2', 'second@example.com', 'محمد', 'active', true, 1, now())`,
    );
    const [alert] = await expiringSubscriptions(sql, await todayOf(db));
    const written = await notifyAdminExpiry(sql, alert!);
    expect(written).toBe(2);
    await db.close();
  });
});
