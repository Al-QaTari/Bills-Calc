import { describe, expect, it } from 'vitest';
import { afterCommit, withAccount, type Sql } from '../src/db';
import { migrated, PGlite, pgliteSql } from './harness';

/**
 * Row 10: the snapshot cache was cleared inside the transaction that changed the
 * data, so it could be cleared and then refilled from the pre-commit rows by a
 * concurrent read - leaving a stale snapshot for its whole lifetime after a
 * successful commit. Work queued with afterCommit runs after the commit and is
 * dropped on a rollback, because nothing changed.
 */
const live = PGlite ? describe : describe.skip;
const ADMIN = '11111111-1111-4111-8111-111111111111';

live('afterCommit', () => {
  it('runs only after the transaction commits', async () => {
    const db = await migrated();
    const sql = pgliteSql(db) as unknown as Sql;
    const order: string[] = [];
    await withAccount(sql, ADMIN, async (tx) => {
      await tx.unsafe(`insert into accounts (id, google_sub, email, name, state, is_admin)
        values ($1, 'sub', 'a@example.com', 'a', 'active', true)`, [ADMIN]);
      afterCommit(tx, () => {
        order.push('after');
      });
      order.push('inside');
    });
    expect(order).toEqual(['inside', 'after']);
    await db.close();
  });

  it('drops the work when the transaction rolls back', async () => {
    const db = await migrated();
    const sql = pgliteSql(db) as unknown as Sql;
    const order: string[] = [];
    await expect(
      withAccount(sql, ADMIN, async (tx) => {
        afterCommit(tx, () => {
          order.push('after');
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(order).toEqual([]);
    await db.close();
  });
});
