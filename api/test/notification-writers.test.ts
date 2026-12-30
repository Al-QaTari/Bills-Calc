import { describe, expect, it } from 'vitest';
import { migrated, PGlite } from './harness';

/**
 * 051: one row per event, from either writer.
 *
 * The Python fan-out runs on a schedule and can be re-run by hand, and the Worker
 * can retry a request. Without a key on the row, every retry writes a second copy
 * of the same event - so the key is the guarantee, and this is what holds it.
 */
const live = PGlite ? describe : describe.skip;
const A = '11111111-1111-4111-8111-111111111111';
const B = '11111111-1111-4111-8111-111111111112';

async function seed(db: Awaited<ReturnType<typeof migrated>>) {
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1, 'sub-a', 'a@example.com', 'أ', 'active', false, 1),
            ($2, 'sub-b', 'b@example.com', 'ب', 'active', false, 1)`,
    [A, B],
  );
}

const call = `select write_notification($1::uuid, $2, $3, $4, $5) as id`;

live('051 write_notification', () => {
  it('writes the row once and answers null the second time', async () => {
    const db = await migrated();
    await seed(db);
    const first = await db.query<{ id: string | null }>(call, [
      A, 'market', 'تغيّر في عائد السوق', 'أجل 91 يوم', 'market|abc',
    ]);
    expect(first.rows[0]?.id).toBeTruthy();
    const second = await db.query<{ id: string | null }>(call, [
      A, 'market', 'تغيّر في عائد السوق', 'أجل 91 يوم', 'market|abc',
    ]);
    expect(second.rows[0]?.id).toBeNull();
    const count = await db.query<{ n: number }>(
      `select count(*)::int as n from notifications where account_id = $1::uuid and dedupe_key = 'market|abc'`,
      [A],
    );
    expect(count.rows[0]?.n).toBe(1);
    await db.close();
  });

  it('a different event, or a different account, is a different row', async () => {
    const db = await migrated();
    await seed(db);
    await db.query(call, [A, 'market', 'عنوان', 'تفصيل', 'market|abc']);
    await db.query(call, [A, 'market', 'عنوان', 'تفصيل', 'market|def']);
    await db.query(call, [B, 'market', 'عنوان', 'تفصيل', 'market|abc']);
    const count = await db.query<{ n: number }>('select count(*)::int as n from notifications');
    expect(count.rows[0]?.n).toBe(3);
    await db.close();
  });

  it('refuses a category the table does not carry', async () => {
    const db = await migrated();
    await seed(db);
    await expect(
      db.query(call, [A, 'promo', 'عنوان', 'تفصيل', 'x']),
    ).rejects.toThrow(/unknown notification category/);
    await db.close();
  });

  it('leaves the older writers, which carry no key, untouched', async () => {
    const db = await migrated();
    await seed(db);
    // Two keyless rows for one account: the partial index must not treat them as
    // duplicates of each other.
    await db.query(
      `insert into notifications (account_id, category, title, subtitle)
       values ($1::uuid, 'account', 'أ', 'ب'), ($1::uuid, 'account', 'أ', 'ب')`,
      [A],
    );
    const count = await db.query<{ n: number }>(
      'select count(*)::int as n from notifications where account_id = $1::uuid',
      [A],
    );
    expect(count.rows[0]?.n).toBe(2);
    await db.close();
  });
});

/**
 * 065: the writer that takes the event's own date.
 *
 * `created_at` defaulted to now(), and the fan-out writes a row for every alert
 * still live on the run - an alert stays live until a newer session is posted for
 * its tenor. Four rows dated 30/12/2026 carried the 24 and 27 December yields
 * because of it. The five-argument writer stays as it is, so 052's callers and
 * 055's grants are untouched; the six-argument one takes the date.
 */
const callWithDate = `select write_notification($1::uuid, $2, $3, $4, $5, $6::timestamptz) as id`;

live('065 write_notification with the event date', () => {
  it('stores the date it is given, not now()', async () => {
    const db = await migrated();
    await seed(db);
    await db.query(callWithDate, [A, 'market', 'تغيّر', 'أجل 91 يوم', 'k|1', '2026-12-16T00:00:00Z']);
    const row = await db.query<{ day: string }>(
      `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day
         from notifications where account_id = $1::uuid and dedupe_key = 'k|1'`,
      [A],
    );
    expect(row.rows[0]!.day).toBe('2026-12-16');
  });

  it('a null date still means now(), so an older caller cannot write a timeless row', async () => {
    const db = await migrated();
    await seed(db);
    await db.query(callWithDate, [A, 'market', 'تغيّر', 'أجل 91 يوم', 'k|2', null]);
    const row = await db.query<{ fresh: boolean }>(
      `select created_at > now() - interval '1 minute' as fresh
         from notifications where account_id = $1::uuid and dedupe_key = 'k|2'`,
      [A],
    );
    expect(row.rows[0]!.fresh).toBe(true);
  });

  it('the five-argument writer still works, and both share one dedupe key', async () => {
    const db = await migrated();
    await seed(db);
    const first = await db.query<{ id: string | null }>(call, [A, 'market', 'تغيّر', 'أجل 91 يوم', 'k|3']);
    expect(first.rows[0]!.id).not.toBeNull();
    // The same event through the other writer is the same row: one index, one key.
    const second = await db.query<{ id: string | null }>(callWithDate, [
      A, 'market', 'تغيّر', 'أجل 91 يوم', 'k|3', '2026-12-16T00:00:00Z',
    ]);
    expect(second.rows[0]!.id).toBeNull();
    const count = await db.query<{ n: number }>(
      `select count(*)::int as n from notifications where account_id = $1::uuid and dedupe_key = 'k|3'`,
      [A],
    );
    expect(count.rows[0]!.n).toBe(1);
  });

  it('PUBLIC cannot execute it', async () => {
    const db = await migrated();
    const grant = await db.query<{ allowed: boolean }>(
      `select has_function_privilege('public', 'write_notification(uuid,text,text,text,text,timestamptz)', 'execute') as allowed`,
    );
    expect(grant.rows[0]!.allowed).toBe(false);
  });
});
