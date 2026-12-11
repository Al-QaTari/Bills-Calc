import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import { assemble } from '../src/handlers/snapshot';
import { postgresAccounts } from '../src/accounts';
import { insertCode } from '../src/codes';
import { insertBill, type NewBill } from '../src/bills';
import { mapDatabaseError } from '../src/errors';
import type { Account } from '../src/accounts';
import type { Sql } from '../src/db';

/**
 * These four checks run the real migrations and the real snapshot assembly
 * against a real Postgres engine, in wasm (PGlite). It is an optional install:
 *
 *     npm i --no-save @electric-sql/pglite && npx vitest run test/pglite.snapshot.test.ts
 *
 * Without it the file skips, so `npm test` stays green on a clean checkout. The
 * specifier is a variable on purpose: TypeScript must not try to resolve a module
 * that package.json does not list.
 */
const PGLITE = '@electric-sql/pglite';
type PGliteLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as
  | { PGlite: new () => PGliteLike }
  | null;
const PGlite = module_?.PGlite ?? null;
const live = PGlite ? describe : describe.skip;
if (!PGlite) console.log('pglite not installed: skipping the live-engine checks');

/** The real migrations, run against a real Postgres engine (PGlite, wasm). */
async function migrated(): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  await db.exec(accountsSql);
  await db.exec(sessionsSql);
  await db.exec(`
    create table cbe_t_bills (tenor int, session_date text, "yield" numeric);
    -- The real tbill_purchases, column for column, from information_schema on his
    -- Neon database. An integer id with no usable default, and fees_confirmed NOT
    -- NULL, are exactly what the insert used to miss.
    create table tbill_purchases (
      id integer not null primary key,
      created_on date not null,
      face_value double precision not null,
      yield_rate double precision not null,
      tenor_days integer not null,
      tax_rate double precision not null,
      purchase_price double precision not null,
      gross_return double precision not null,
      tax_amount double precision not null,
      issue_date date not null,
      maturity_date date not null,
      purchase_fee double precision,
      redemption_fee double precision,
      custody_fee double precision,
      fees_confirmed boolean not null,
      actual_purchase_debit_date date,
      actual_purchase_debit double precision,
      actual_credit_date date,
      actual_tax_debit double precision,
      actual_fees double precision,
      note varchar,
      sold_on date,
      sale_price double precision,
      sale_tax double precision,
      sale_net double precision,
      actual_proceeds double precision,
      alerted_on date,
      confirmed_fields varchar,
      alert_stage integer,
      version integer not null,
      account_id uuid,
      updated_at timestamptz not null
    );
    create function admin_client_stats()
    returns table (account_id uuid, bills int, nominal numeric)
    language sql as $$
      select account_id, count(*)::int, coalesce(sum(face_value), 0)
        from tbill_purchases group by 1
    $$;
  `);
  return db;
}

/** The smallest postgres.js stand-in: tagged templates and .unsafe, both parameterised. */
function shim(db: PGliteLike) {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return db.query(text, values).then((result) => result.rows as unknown[]);
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => build(strings, values)) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    db.query(text, values).then((result) => result.rows as unknown[]);
  return tag;
}

/**
 * A save exactly as the API performs it: inside a transaction, because the bill
 * number is allocated under a table lock and Postgres only allows that inside one.
 */
async function insertOne(db: PGliteLike, bill: NewBill): Promise<string> {
  return db.transaction(async (tx) =>
    insertBill(shim(tx as PGliteLike), bill),
  );
}

const ADMIN = '11111111-1111-1111-1111-111111111111';
const CLIENT = '33333333-3333-3333-3333-333333333333';
const UA = 'Flutter/3.24 (dart:io)';

async function seeded() {
  const db = await migrated();
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, paid_until)
     values ($1::uuid, 'sub-admin', 'a@example.com', 'محمد', 'active', true, current_date + 21),
            ($2::uuid, 'sub-client', 'c@example.com', 'عميل', 'pendingApproval', false, current_date + 4)`,
    [ADMIN, CLIENT],
  );
  // Eight sign-ins from one device, which is the defect: eight rows, one phone.
  for (let index = 0; index < 8; index += 1) {
    await db.query(
      `insert into sessions (id, account_id, user_agent, created_at, last_seen_at)
       values (gen_random_uuid(), $1::uuid, $2, now() - ($3 || ' hours')::interval, now())`,
      [ADMIN, UA, String(index + 1)],
    );
  }
  await db.query(
    `insert into sessions (id, account_id, user_agent, created_at)
     values (gen_random_uuid(), $1::uuid, 'Mozilla/5.0 (Macintosh)', now() - interval '30 days')`,
    [ADMIN],
  );
  await db.query(
    `insert into access_codes (account_id, code_hash, expires_at)
     values ($1::uuid, 'hash', now() + interval '20 hours')`,
    [CLIENT],
  );
  await db.query(
    `insert into notifications (account_id, category, title, subtitle)
     values ($1::uuid, 'security', 'دخول جديد', 'من جهاز')`,
    [ADMIN],
  );
  await insertOne(db, newBill(500000));
  return db;
}

/** Today on the Cairo calendar, plus `days`, which is what `paid_until` holds. */
function cairoDayPlus(days: number): string {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const [year, month, day] = today.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** A bill exactly as POST /v1/ledger/bills builds one. */
function newBill(faceValue: number, overrides: Partial<NewBill> = {}): NewBill {
  return {
    accountId: ADMIN,
    createdOn: cairoDayPlus(0),
    faceValue,
    yieldRate: 25.13,
    tenorDays: 91,
    taxRate: 20,
    purchasePrice: faceValue * 0.941,
    grossReturn: faceValue * 0.0589,
    taxAmount: faceValue * 0.0118,
    issueDate: cairoDayPlus(0),
    maturityDate: cairoDayPlus(91),
    purchaseFee: 12.5,
    redemptionFee: 500,
    custodyFee: 24.93,
    note: null,
    ...overrides,
  };
}

function account(overrides: Partial<Account> = {}): Account {
  return {
    id: ADMIN, googleSub: 'sub-admin', email: 'a@example.com', name: 'محمد', state: 'active',
    paidUntil: cairoDayPlus(21), isAdmin: true, sessionVersion: 1, telegramChatId: null, ...overrides,
  };
}

live('the snapshot, against a real Postgres', () => {
  it('reports one device for eight sign-ins from one phone, and no dead rows', async () => {
    const db = await seeded();
    const sql = shim(db);
    const current = await db.query<{ id: string }>(
      `select id::text as id from sessions where account_id = $1::uuid order by created_at desc limit 1`,
      [ADMIN],
    );
    const body = (await assemble(sql, account(), { currentSessionId: current.rows[0]!.id })) as {
      notifications: Record<string, unknown>;
    };
    expect(body.notifications.devicesCount).toBe(1);
    expect(body.notifications.sessionsCount).toBe(8);
    expect(body.notifications.sessionLifetimeDays).toBe(7);
    // The previous sign-in, two hours ago, not the one that just arrived.
    expect(body.notifications.lastLoginAt).toBeTruthy();
    expect(body.notifications.lastLogin).toMatch(/\d/);
    await db.close();
  });

  it('counts the days left on a subscription and on a client code', async () => {
    const db = await seeded();
    const body = (await assemble(shim(db), account())) as {
      account: Record<string, unknown>;
      admin: { code: Record<string, unknown>; clients: Record<string, unknown>[] };
    };
    expect(body.account.paidDaysLeft).toBe(21);
    expect(body.admin.code.daysLeft).toBe(1);
    expect(body.admin.code.hoursLeft).toBe(20);
    const client = body.admin.clients.find((row) => row.accountId === CLIENT)!;
    // The client page shows who they are, so the email comes with the row.
    expect(client.email).toBe('c@example.com');
    expect(client.name).toBe('عميل');
    expect(client.paidDaysLeft).toBe(4);
    expect(client.codeDaysLeft).toBe(1);
    const admin = body.admin.clients.find((row) => row.accountId === ADMIN)!;
    expect(admin.codeDaysLeft).toBeNull();
    await db.close();
  });

  it('voids every row on a logout everywhere, so nothing is counted', async () => {
    const db = await seeded();
    const sql = shim(db);
    const version = await postgresAccounts(sql).bumpSessionVersion(ADMIN);
    expect(version).toBe(2);
    const revoked = await db.query<{ count: number }>(
      `select count(*)::int as count from sessions where account_id = $1::uuid and revoked_at is null`,
      [ADMIN],
    );
    expect(revoked.rows[0]!.count).toBe(0);
    const body = (await assemble(sql, account())) as { notifications: Record<string, unknown> };
    expect(body.notifications.devicesCount).toBe(0);
    expect(body.notifications.sessionsCount).toBe(0);
    await db.close();
  });

  it('prunes dead rows on the next sign-in, and keeps the live ones', async () => {
    const db = await seeded();
    const sql = shim(db);
    await postgresAccounts(sql).bumpSessionVersion(ADMIN);
    // Age the voided rows past the one-day grace so the prune has something to take.
    await db.query(`update sessions set created_at = now() - interval '2 days'`);
    await postgresAccounts(sql).recordSession(ADMIN, '44444444-4444-4444-4444-444444444444', UA);
    const left = await db.query<{ count: number }>(
      `select count(*)::int as count from sessions where account_id = $1::uuid`,
      [ADMIN],
    );
    // Only the sign-in that just happened survives.
    expect(left.rows[0]!.count).toBe(1);
    const body = (await assemble(sql, account())) as { notifications: Record<string, unknown> };
    expect(body.notifications.devicesCount).toBe(1);
    expect(body.notifications.sessionsCount).toBe(1);
    await db.close();
  });

  it('issues a code that expires exactly as long as it was asked to last', async () => {
    const db = await seeded();
    const sql = shim(db);
    const asTx = sql as unknown as Parameters<typeof insertCode>[0];

    // The screen's choices, plus the one-hour floor and the one-year ceiling.
    for (const ttlHours of [1, 24, 168, 720, 2160, 4320, 8760]) {
      const row = await insertCode(asTx, ADMIN, `hash-${ttlHours}`, ttlHours);
      const span = await db.query<{ hours: number }>(
        `select round(extract(epoch from ($2::timestamptz - $1::timestamptz)) / 3600)::int as hours
           from access_codes where id = $3::uuid`,
        [row.issuedAt, row.expiresAt, row.id],
      );
      expect(span.rows[0]!.hours).toBe(ttlHours);
    }

    // One active code per account: each issue revoked the one before it.
    const live = await db.query<{ count: number }>(
      `select count(*)::int as count from access_codes
        where account_id = $1::uuid and used_at is null and revoked_at is null`,
      [ADMIN],
    );
    expect(live.rows[0]!.count).toBe(1);
    const total = await db.query<{ count: number }>(
      `select count(*)::int as count from access_codes where account_id = $1::uuid`,
      [ADMIN],
    );
    expect(total.rows[0]!.count).toBe(7);
    await db.close();
  });

  it('gives the app every bill with a status, a version and the server numbers', async () => {
    const db = await seeded();
    const sql = shim(db);

    // One bill as it comes out of the ledger: held, nothing sold or credited.
    const before = (await assemble(sql, account())) as {
      wallet: { bills: Record<string, unknown>[]; billsCount: number; entries: unknown[] };
    };
    expect(before.wallet.billsCount).toBe(1);
    expect(before.wallet.bills).toHaveLength(1);
    expect(before.wallet.bills[0]).toMatchObject({
      status: 'open',
      version: 1,
      faceValue: 500000,
      tenorDays: 91,
      isHeld: true,
      saleNet: null,
      actualCreditDate: null,
    });
    expect(typeof before.wallet.bills[0]!.expectedNet).toBe('number');
    // Additive: the movements are still there.
    expect(before.wallet.entries.length).toBeGreaterThan(0);

    // The sale edit, exactly as PATCH writes it: values plus a version bump.
    await db.query(
      `update tbill_purchases
          set sold_on = current_date, sale_price = 480000, sale_tax = 900, sale_net = 4970,
              version = version + 1, updated_at = now()
        where account_id = $1::uuid`,
      [ADMIN],
    );

    const after = (await assemble(sql, account())) as { wallet: { bills: Record<string, unknown>[] } };
    expect(after.wallet.bills[0]).toMatchObject({
      status: 'sold',
      saleNet: 4970,
      version: 2,
      isHeld: false,
    });

    // And a bill credited at maturity reads as settled, not as a null field.
    const creditedId = await insertOne(db, newBill(250000));
    await db.query(
      `update tbill_purchases set actual_credit_date = current_date - 9, version = 4 where id = $1::int`,
      [Number(creditedId)],
    );
    const settled = (await assemble(sql, account())) as { wallet: { bills: Record<string, unknown>[] } };
    const credited = settled.wallet.bills.find((row) => row.faceValue === 250000)!;
    expect(credited).toMatchObject({ status: 'settled', version: 4, isHeld: false });
    await db.close();
  });

  it('saves a bill against the real column list, with a distinct id each time', async () => {
    const db = await seeded();

    const first = await insertOne(db, newBill(500000));
    const second = await insertOne(db, newBill(750000));
    expect(Number(second)).toBe(Number(first) + 1);

    const rows = await db.query<{ fees_confirmed: boolean; version: number }>(
      `select fees_confirmed, version from tbill_purchases where id = any($1::int[]) order by id`,
      [[Number(first), Number(second)]],
    );
    expect(rows.rows).toHaveLength(2);
    for (const row of rows.rows) {
      // Both NOT NULL columns the old insert never supplied.
      expect(row.fees_confirmed).toBe(false);
      expect(row.version).toBe(1);
    }
    await db.close();
  });

  it('names the column when the database refuses a row for a missing value', async () => {
    const db = await seeded();
    let caught: unknown = null;
    try {
      // Everything except fees_confirmed, which is NOT NULL.
      await db.query(
        `insert into tbill_purchases
           (id, account_id, created_on, face_value, yield_rate, tenor_days, tax_rate,
            purchase_price, gross_return, tax_amount, issue_date, maturity_date, version, updated_at)
         values (99, $1::uuid, current_date, 1000, 1, 91, 20, 900, 10, 2, current_date, current_date + 91, 1, now())`,
        [ADMIN],
      );
    } catch (error) {
      caught = error;
    }

    const mapped = mapDatabaseError(caught);
    expect(mapped).not.toBeNull();
    // Not the old generic internal error: the column is named.
    expect(mapped!.status).toBe(500);
    expect(mapped!.code).toBe('db_not_null');
    expect(mapped!.message).toContain('fees_confirmed');
    await db.close();
  });

  it('answers a duplicate bill number as a conflict, not a crash', async () => {
    const db = await seeded();
    let caught: unknown = null;
    try {
      await db.query(
        `insert into tbill_purchases
           (id, account_id, created_on, face_value, yield_rate, tenor_days, tax_rate,
            purchase_price, gross_return, tax_amount, issue_date, maturity_date,
            fees_confirmed, version, updated_at)
         values (1, $1::uuid, current_date, 1000, 1, 91, 20, 900, 10, 2, current_date, current_date + 91, false, 1, now())`,
        [ADMIN],
      );
    } catch (error) {
      caught = error;
    }

    const mapped = mapDatabaseError(caught);
    expect(mapped).not.toBeNull();
    expect(mapped!.status).toBe(409);
    expect(mapped!.code).toBe('db_conflict');
    await db.close();
  });
});
