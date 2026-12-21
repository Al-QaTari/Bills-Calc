import { describe, expect, it } from 'vitest';
import { apiRequest, cairoDayPlus, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { postBill } from '../src/handlers/ledger';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * The server half of "a double tap writes two bills".
 *
 * `postBill` had nothing to tell a repeated request from a new one, and its cap
 * was a `count(*)` followed by an insert with nothing between them. Both are one
 * defect from the customer's side: the same tap twice, and the wallet holds two
 * identical bills - or a wallet one bill past its ceiling.
 *
 * What is checked here:
 *   1. the same key twice inserts one row and answers with the same bill id;
 *   2. a caller with no key keeps the old behaviour exactly (two rows), because
 *      the Python side and older builds send none;
 *   3. two different keys are two bills, which is the point of a key;
 *   4. the account row is locked before the cap is counted, which is what stops
 *      two requests from both reading 19999 (PGlite has one connection, so the
 *      interleaving itself cannot be staged here - the order of the statements is
 *      the thing that can be, and it is what the fix is);
 *   5. at the ceiling the create is still refused.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = '11111111-1111-4111-8111-111111111112';
const SESSION = '22222222-2222-4222-8222-222222222223';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

const BODY = {
  faceValue: 300000,
  yieldRate: 25.13,
  tenorDays: 91,
  taxRate: 20,
  issueDate: cairoDayPlus(0),
};

async function seeded(statements: string[] = []): Promise<{
  db: PGliteLike;
  ctx: RequestContext;
  token: string;
}> {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-1', 'a@example.com', 'محمد', 'active', true, 1)`,
    [ACCOUNT],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, ACCOUNT],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: SESSION, sv: 1 }, SECRET);
  const ctx = {
    db: () => pgliteSql(db, { onStatement: (text) => statements.push(text) }),
  } as unknown as RequestContext;
  return { db, ctx, token };
}

async function billCount(db: PGliteLike): Promise<number> {
  const rows = await db.query<{ n: number }>(
    'select count(*)::int as n from tbill_purchases where account_id = $1::uuid',
    [ACCOUNT],
  );
  return Number(rows.rows[0]?.n ?? -1);
}

function create(token: string, headers: Record<string, string> = {}) {
  return apiRequest('/v1/ledger/bills', { token, body: BODY, headers });
}

live('a repeated create writes one bill', () => {
  it('collapses two calls that carry the same key', async () => {
    const { db, ctx, token } = await seeded();
    const key = { 'idempotency-key': 'create-7f3a' };

    const first = await postBill(create(token, key), env, ctx);
    const firstBody = (await first.json()) as { bill: { id: string } };
    const second = await postBill(create(token, key), env, ctx);
    const secondBody = (await second.json()) as { bill: { id: string } };

    expect(first.status).toBe(201);
    // Same answer, same id, and one row: before the fix this was two.
    expect(second.status).toBe(201);
    expect(secondBody.bill.id).toBe(firstBody.bill.id);
    expect(await billCount(db)).toBe(1);
    await db.close();
  });

  it('answers a retry with the stored bill even when the body changed', async () => {
    // ٢٥: the replay branch recomputed from the body that just arrived, so a retry
    // that changed the face value came back 201 with numbers no stored row held.
    const { db, ctx, token } = await seeded();
    const key = { 'idempotency-key': 'create-retry-changed' };

    const first = await postBill(create(token, key), env, ctx);
    const firstBody = (await first.json()) as { bill: { id: string; faceValue: number; purchasePrice: number } };

    const changed = { ...BODY, faceValue: 900000, yieldRate: 19.5 };
    const second = await postBill(
      apiRequest('/v1/ledger/bills', { token, body: changed, headers: key }),
      env,
      ctx,
    );
    const secondBody = (await second.json()) as { bill: { id: string; faceValue: number; purchasePrice: number } };

    expect(second.status).toBe(201);
    expect(secondBody.bill.id).toBe(firstBody.bill.id);
    // The stored bill, not the one the retry described.
    expect(secondBody.bill.faceValue).toBe(firstBody.bill.faceValue);
    expect(secondBody.bill.purchasePrice).toBe(firstBody.bill.purchasePrice);
    expect(await billCount(db)).toBe(1);
    await db.close();
  });

  it('keeps two bills for two keys, and for a caller that sends none', async () => {
    const { db, ctx, token } = await seeded();
    await postBill(create(token, { 'idempotency-key': 'k-1' }), env, ctx);
    await postBill(create(token, { 'idempotency-key': 'k-2' }), env, ctx);
    expect(await billCount(db)).toBe(2);

    await postBill(create(token), env, ctx);
    await postBill(create(token), env, ctx);
    expect(await billCount(db)).toBe(4);
    await db.close();
  });

  it('takes the key from the body too, and refuses an absurd one', async () => {
    const { db, ctx, token } = await seeded();
    const body = { ...BODY, idempotencyKey: 'from-body' };
    await postBill(apiRequest('/v1/ledger/bills', { token, body }), env, ctx);
    await postBill(apiRequest('/v1/ledger/bills', { token, body }), env, ctx);
    expect(await billCount(db)).toBe(1);

    await expect(
      postBill(
        apiRequest('/v1/ledger/bills', { token, body: { ...BODY, idempotencyKey: 'x'.repeat(101) } }),
        env,
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'idempotency_key_invalid' });
    await db.close();
  });

  it('locks the account before it counts the cap', async () => {
    const statements: string[] = [];
    const { db, ctx, token } = await seeded(statements);
    await postBill(create(token), env, ctx);
    const lock = statements.findIndex((text) => /from accounts where id = \$1::uuid for update/.test(text));
    const count = statements.findIndex((text) => /select count\(\*\)::int as n from tbill_purchases/.test(text));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(count).toBeGreaterThan(lock);
    await db.close();
  });

  it('refuses a create at the ceiling', async () => {
    const { db, ctx, token } = await seeded();
    // The real ceiling is 20000; fill the wallet to it in one statement.
    await db.query(
      `insert into tbill_purchases
         (id, created_on, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
          gross_return, tax_amount, issue_date, maturity_date, fees_confirmed, version,
          updated_at, account_id)
       select g, current_date, 1000, 25, 91, 20, 941, 58.9, 11.8, current_date,
              current_date + 91, false, 1, now(), $1::uuid
         from generate_series(1, 20000) as g`,
      [ACCOUNT],
    );
    await expect(postBill(create(token), env, ctx)).rejects.toMatchObject({
      status: 400,
      code: 'too_many_bills',
    });
    expect(await billCount(db)).toBe(20000);
    await db.close();
  });
});
