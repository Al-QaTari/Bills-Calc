import { describe, expect, it } from 'vitest';
import { migrated, PGlite } from './harness';

/**
 * Row 16: set_app_setting wrote with no account context when the caller was the
 * Worker's role, so a bare statement could move the customer gate as nobody.
 * Row 17: deleting an account cascaded into admin_audit and erased the record of
 * what was done to it.
 */
const live = PGlite ? describe : describe.skip;
const ADMIN = '11111111-1111-4111-8111-111111111111';
const CLIENT = '22222222-2222-4222-8222-222222222222';

async function seed(db: Awaited<ReturnType<typeof migrated>>) {
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin)
     values ($1, 'sub-a', 'a@example.com', 'admin', 'active', true),
            ($2, 'sub-c', 'c@example.com', 'client', 'active', false)`,
    [ADMIN, CLIENT],
  );
}

live('row 16: the gate moves only inside an admin transaction', () => {
  it('refuses bills_api with no account context', async () => {
    const db = await migrated();
    await seed(db);
    // The Worker connects AS bills_api, so the test has to become that role for the
    // session, not just switch current_user inside a transaction: `set role` leaves
    // session_user as the login role, which is the owner here.
    await expect(
      db.transaction(async (tx) => {
        await tx.exec('set session authorization bills_api');
        await tx.query(`select set_app_setting('multi_account_enabled', '1', null)`);
      }),
    ).rejects.toThrow(/account_context_missing/);
    const value = await db.query<{ value: string }>(
      `select value from app_settings where key = 'multi_account_enabled'`,
    );
    expect(value.rows[0]?.value).toBe('0');
    await db.close();
  });

  it('still refuses a non-admin with a context, and still allows the admin', async () => {
    const db = await migrated();
    await seed(db);
    await expect(
      db.transaction(async (tx) => {
        await tx.exec('set local role bills_api');
        await tx.query(`select set_config('app.account_id', $1, true)`, [CLIENT]);
        await tx.query(`select set_app_setting('multi_account_enabled', '1', null)`);
      }),
    ).rejects.toThrow(/not_admin/);

    await db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      await tx.query(`select set_config('app.account_id', $1, true)`, [ADMIN]);
      await tx.query(`select set_app_setting('multi_account_enabled', '1', $1)`, [ADMIN]);
    });
    const value = await db.query<{ value: string }>(
      `select value from app_settings where key = 'multi_account_enabled'`,
    );
    expect(value.rows[0]?.value).toBe('1');
    await db.close();
  });
});

live('row 17: the audit trail outlives the account it names', () => {
  it('keeps the rows and clears the ids when the account is deleted', async () => {
    const db = await migrated();
    await seed(db);
    await db.query(
      `insert into admin_audit (actor_id, action, target_id)
       values ($1, 'suspend', $2), ($1, 'note', null)`,
      [ADMIN, CLIENT],
    );
    await db.query(`delete from accounts where id = $1`, [CLIENT]);
    const rows = await db.query<{ actor_id: string | null; target_id: string | null; action: string }>(
      `select actor_id, target_id, action from admin_audit order by id`,
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.map((r) => r.action)).toEqual(['suspend', 'note']);
    expect(rows.rows[0]?.target_id).toBeNull();
    expect(rows.rows[0]?.actor_id).toBe(ADMIN);

    await db.query(`delete from accounts where id = $1`, [ADMIN]);
    const after = await db.query<{ actor_id: string | null }>(`select actor_id from admin_audit`);
    expect(after.rows).toHaveLength(2);
    expect(after.rows.every((r) => r.actor_id === null)).toBe(true);
    await db.close();
  });
});
