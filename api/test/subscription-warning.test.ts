import { describe, expect, it } from 'vitest';
import { migrated, PGlite } from './harness';

/**
 * 029: the subscription warning went to any account whose period was close to
 * ending, whatever its state - including one that had been read-only for months
 * and had already been told. It is for the account that is still active.
 */
const live = PGlite ? describe : describe.skip;

live('029: only an active account is warned about its subscription', () => {
  it('writes one notice, for the active account', async () => {
    const db = await migrated();
    await db.query(
      `insert into accounts (id, google_sub, email, name, state, is_admin, session_version, paid_until)
       values
         ('11111111-1111-4111-8111-111111111101','sub-a','a@example.com','نشط','active',false,1, current_date + 2),
         ('11111111-1111-4111-8111-111111111102','sub-b','b@example.com','قراءة','readOnly',false,1, current_date + 2)`,
    );
    const before = await db.query<{ n: number }>('select count(*)::int as n from notifications');
    expect(Number(before.rows[0]?.n ?? 0)).toBe(0);

    await db.query(`select warn_expiring_subscriptions(current_date, 7)`);

    const rows = await db.query<{ account_id: string; title: string }>(
      'select account_id::text as account_id, title from notifications',
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.account_id).toBe('11111111-1111-4111-8111-111111111101');
    await db.close();
  });
});
