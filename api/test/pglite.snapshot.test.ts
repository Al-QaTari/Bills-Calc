import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import accountsSql from '../sql/001_accounts.sql?raw';
import phoneAlertTestSql from '../sql/060_phone_alert_test.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import notificationWritersSql from '../sql/052_notification_writers.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import marketDatesSql from '../sql/009_market_dates.sql?raw';
import trashSql from '../sql/014_bill_trash.sql?raw';
import trashPurgeSql from '../sql/021_purge_expired_trash.sql?raw';
import lastRunSql from '../sql/015_last_run.sql?raw';
import feeSettingsSql from '../sql/013_fee_settings.sql?raw';
import feeSettingsSaleSql from '../sql/046_fee_settings_sale.sql?raw';
import deletedBillsSql from '../sql/011_deleted_bill_exports.sql?raw';
import billSequenceSql from '../sql/010_bill_sequence.sql?raw';
import billIdsSql from '../sql/005_bill_ids.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import idempotencySql from '../sql/024_bill_idempotency.sql?raw';
import codeGrantDaysSql from '../sql/030_code_grant_days.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import deviceIdentitySql from '../sql/034_device_identity.sql?raw';
import { assemble, etagFor, getSnapshot, loadMarketRows } from '../src/handlers/snapshot';
import { postBill, postSecondaryPreview } from '../src/handlers/ledger';
import { postLogout } from '../src/handlers/auth';
import { postRefresh } from '../src/handlers/snapshot';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';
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
  await db.exec(phoneAlertTestSql);
  await db.exec(codeGrantDaysSql);
  await db.exec(apiThrottleSql);
  await db.exec(prefsSql);
    await db.exec(consentSql);
  await db.exec(notificationWritersSql);
  await db.exec(sessionsSql);
  await db.exec(deviceIdentitySql);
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
      -- 053: the sale commission, on the row. Read by the wallet's profit and by
      -- the export, so a hand-built table without it is not the real table.
      sale_fee double precision,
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
  // 005: the id allocator the insert now uses.
  await db.exec(billIdsSql);
  await db.exec(marketDatesSql);
  await db.exec(billSequenceSql);
  await db.exec(deletedBillsSql);
  await db.exec(feeSettingsSql);
  await db.exec(feeSettingsSaleSql);
  await db.exec(trashSql);
  await db.exec(trashPurgeSql);
  await db.exec(lastRunSql);
  // 024 adds the create key the insert now writes; the table above is the real
  // one without it, which is exactly the state his database was in.
  await db.exec(idempotencySql);
  // 039: the switch. No bills_api role exists in this schema, which 039 guards for.
  await db.exec(appSettingsSql);
  return db;
}

/** The smallest postgres.js stand-in: tagged templates and .unsafe, both parameterised. */
type Queryable = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

function makeShim(q: Queryable): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]) => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return q.query(text, values).then((result) => result.rows as unknown[]);
  };
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => build(strings, values)) as unknown as Sql;
  (tag as unknown as { unsafe: unknown }).unsafe = (text: string, values: unknown[] = []) =>
    q.query(text, values).then((result) => result.rows as unknown[]);
  return tag;
}

function shim(db: PGliteLike) {
  const tag = makeShim(db);
  // The account-scoped writes run inside a transaction; PGlite's own serves it.
  (tag as unknown as Record<string, unknown>).begin = (fn: (tx: Sql) => Promise<unknown>) =>
    db.transaction((tx: unknown) => fn(makeShim(tx as Queryable)));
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
const SECRET = 'test-secret-not-the-real-one-0123456789';
const CLIENT = '33333333-3333-3333-3333-333333333333';
const UA = 'Flutter/3.24 (dart:io)';

async function seeded() {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, paid_until, last_login_at)
     values ($1::uuid, 'sub-admin', 'a@example.com', 'محمد', 'active', true, $3::date, '2026-12-11T09:00:00Z'),
            ($2::uuid, 'sub-client', 'c@example.com', 'عميل', 'pendingApproval', false, $4::date, null)`,
    // Cairo days, not the database's current_date: at 00:30 Cairo the UTC date
    // is still yesterday, and the count-down then reads one day short.
    [ADMIN, CLIENT, cairoDayPlus(21), cairoDayPlus(4)],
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
    paidUntil: cairoDayPlus(21), isAdmin: true, sessionVersion: 1, telegramChatId: null,
    notifyMarket: true, notifyMaturity: true, lastLoginAt: '2026-12-11T09:00:00Z', ...overrides,
  };
}

live('the snapshot, against a real Postgres', () => {
  it('selects dated fees and records the exact rates used for a new bill', async () => {
    const db = await seeded();
    try {
      const { readFeeSettings, calculateFeeSettings } = await import('../src/fee-settings');
      // Both rows this test compares are written here: the rate a bill is priced
      // with comes from the table, and the seed's own value is not the subject.
      await db.exec(`insert into bill_fee_settings values ('2026-01-01', .00025, .001, .0002, 1000, 1000, .00025, 0, 1000)`);
      await db.exec(`insert into bill_fee_settings values ('2026-12-10', .00005, .002, .0001, 100, 100, .0005, 50, 1000)`);
      const original = await readFeeSettings(shim(db), '2026-12-09');
      const changed = await readFeeSettings(shim(db), '2026-12-10');
      expect(calculateFeeSettings(500000, 91, original).purchase).toBe(125);
      expect(calculateFeeSettings(500000, 91, changed).purchase).toBe(25);
      const saved = await insertOne(db, { ...newBill(500000), feeSettings: changed });
      const row = await db.query<{ effective: string }>(`select applied_fee_settings->>'effectiveOn' as effective from tbill_purchases where id = $1`, [saved]);
      expect(row.rows[0]?.effective).toBe('2026-12-10');
    } finally { await db.close(); }
  });
  it('does not reuse a bill number after a deletion or migration re-run', async () => {
    const db = await migrated();
    try {
      const next = async () => Number((await db.query<{ id: number }>('select next_bill_id() as id')).rows[0]?.id);
      const first = await next();
      await db.exec('delete from tbill_purchases');
      await db.exec(billSequenceSql);
      expect(await next()).toBeGreaterThan(first);
    } finally { await db.close(); }
  });
  it('bounds series to 13 per tenor, orders both date formats, and preserves the full historical count', async () => {
    const db = await migrated();
    try {
      await db.exec(`insert into cbe_t_bills
        select t, to_char(date '2026-10-01' + n, case when n % 2 = 0 then 'DD/MM/YYYY' else 'YYYY-MM-DD' end), 24
        from generate_series(1, 20) n cross join unnest(array[91,182,273,364]) t`);
      const market = await loadMarketRows(shim(db));
      expect(market.total).toBe(80);
      expect(market.history).toHaveLength(80);
      expect(market.recent).toHaveLength(52);
      expect(market.recent.filter((row) => row.tenor === 91).map((row) => row.sessionDate)).toEqual([
        '21/10/2026', '2026-10-20', '19/10/2026', '2026-10-18', '17/10/2026', '2026-10-16',
        '15/10/2026', '2026-10-14', '13/10/2026', '2026-10-12', '11/10/2026', '2026-10-10', '09/10/2026',
      ]);
    } finally { await db.close(); }
  });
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
    // The account's own last sign-in, not another session's: eight rows exist
    // here, and the old rule would have answered with the second-newest of them.
    expect(body.notifications.lastLoginAt).toBe('2026-12-11T09:00:00Z');
    expect(body.notifications.lastLogin).toMatch(/\d/);
    // «جرّب الآن» is a first-run confirmation (sql/060): never tested on this
    // account, so the app still offers it, and the field is null not absent.
    expect(body.notifications.phoneAlertTestedAt).toBeNull();
    await db.close();
  });

  it('takes «آخر دخول» from the account row, and it moves when the account is stamped', async () => {
    const db = await seeded();
    const sql = shim(db);
    const current = await db.query<{ id: string }>(
      `select id::text as id from sessions where account_id = $1::uuid order by created_at desc limit 1`,
      [ADMIN],
    );
    const read = async () => {
      // Read the row again each time, the way requireSession does: the stamp
      // lives on the account, not on the snapshot's input.
      const row = (await postgresAccounts(sql).getById(ADMIN))!;
      const body = (await assemble(sql, row, { currentSessionId: current.rows[0]!.id })) as {
        notifications: Record<string, unknown>;
      };
      return body.notifications.lastLoginAt;
    };
    expect(await read()).toBe('2026-12-11T09:00:00Z');
    // A new sign-in stamps the account row. The session rows are untouched here,
    // which is the point: the value follows the account, not the session list.
    await db.query(`update accounts set last_login_at = '2026-12-19T14:05:00Z' where id = $1::uuid`, [ADMIN]);
    expect(await read()).toBe('2026-12-19T14:05:00Z');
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

  it('says when a code was last issued and used, so a spent code is not «never issued»', async () => {
    const db = await seeded();
    // A client who redeemed a code: nothing is live any more. That is the account
    // whose card used to read «لم يُصدر لهذا العميل كود بعد» - true of no live
    // code, false of the client, and the sentence his customer saw after a
    // successful sign-in.
    await db.query(
      `update access_codes
          set used_at = now() - interval '1 hour',
              expires_at = now() - interval '1 hour',
              grant_days = 90
        where account_id = $1::uuid`,
      [CLIENT],
    );
    const body = (await assemble(shim(db), account())) as {
      admin: { clients: Record<string, unknown>[] };
    };
    const client = body.admin.clients.find((row) => row.accountId === CLIENT)!;
    expect(client.codeExpiresAt).toBeNull();
    expect(client.codeDaysLeft).toBeNull();
    expect(client.lastCodeIssuedAt).toMatch(/Z$/);
    expect(client.lastCodeUsedAt).toMatch(/Z$/);
    const codes = client.codes as Record<string, unknown>[];
    expect(codes).toHaveLength(1);
    expect(codes[0]).toMatchObject({ grantDays: 90 });
    expect(codes[0]!.usedAt).toEqual(expect.any(String));
    expect(codes[0]!.expiresAt).toEqual(expect.any(String));
    // A client who has genuinely never had one still reads as never.
    const admin = body.admin.clients.find((row) => row.accountId === ADMIN)!;
    expect(admin.codes).toEqual([]);
    expect(admin.lastCodeIssuedAt).toBeNull();
    expect(admin.lastCodeUsedAt).toBeNull();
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
      const row = await insertCode(asTx, ADMIN, `hash-${ttlHours}`, ttlHours, 30);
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
    // ف٠١: the snapshot carries no movements; the log is its own page.
    expect(before.wallet.entries).toEqual([]);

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
    // Settled needs the credit date and the actual tax, both confirmed - the
    // website's rule, so one row cannot be settled here and open there.
    const creditedId = await insertOne(db, newBill(250000));
    await db.query(
      `update tbill_purchases
          set actual_credit_date = current_date - 9, actual_tax_debit = 3000,
              confirmed_fields = 'credit_date,tax', version = 4
        where id = $1::int`,
      [Number(creditedId)],
    );
    const settled = (await assemble(sql, account())) as { wallet: { bills: Record<string, unknown>[] } };
    const credited = settled.wallet.bills.find((row) => row.faceValue === 250000)!;
    expect(credited).toMatchObject({ status: 'settled', version: 4, isHeld: false });
    await db.close();
  });

  it('smoke: a session reads the snapshot, adds a bill, signs out, and the token dies', async () => {
    // تس٠٣ (القرار خ٦): the whole sequence on one database, in the order the app
    // does it. The Google step cannot be driven here, so the session is minted
    // the way the Worker mints it after Google answers.
    const db = await seeded();
    const sql = shim(db);
    const ctx = { db: () => sql } as unknown as RequestContext;
    const env = { SESSION_SECRET: SECRET, ALLOWED_ORIGINS: 'https://al-qatari.github.io' } as unknown as Env;
    // A real session row, so the sign-out has something to revoke.
    const session = await db.query<{ id: string }>(
      `select id::text as id from sessions where account_id = $1::uuid order by created_at desc limit 1`,
      [ADMIN],
    );
    const sid = session.rows[0]!.id;
    const { token } = await signSession({ sub: ADMIN, sid, sv: 1 }, SECRET);
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    const preview = await postSecondaryPreview(new Request('https://api.example.invalid/v1/ledger/secondary-preview', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ faceValue: 100000, originalYield: 25, originalTenorDays: 364, holdingDays: 90, secondaryYield: 23, taxRate: 20 }),
    }), env, ctx);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ remainingDays: 274, saleNet: expect.any(Number) });

    const { getDevices, deleteDevice } = await import('../src/handlers/devices');
    const deviceResponse = await getDevices(new Request('https://api.example.invalid/v1/account/devices', { headers: auth }), env, ctx);
    const devices = (await deviceResponse.json() as { devices: { id: string; deviceId: string; current: boolean }[] }).devices;
    expect(devices.some((device) => device.id === sid && device.current)).toBe(true);
    // The path takes the device key, never a session id.
    const other = devices.find((device) => !device.current);
    if (other) {
      expect((await deleteDevice(new Request('https://api.example.invalid/v1/account/devices', { headers: auth }), env, ctx, other.deviceId)).status).toBe(200);
    }

    // 1. the snapshot
    const first = await getSnapshot(new Request('https://api.example.com/v1/snapshot', { headers: auth }), env, ctx);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { wallet: { billsCount: number } };
    if (process.env.BILLS_CONTRACT_OUT) writeFileSync(process.env.BILLS_CONTRACT_OUT, JSON.stringify(firstBody));
    expect(firstBody.wallet.billsCount).toBe(1);

    // 2. add a bill
    const created = await postBill(
      new Request('https://api.example.com/v1/ledger/bills', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ faceValue: 300000, yieldRate: 25.13, tenorDays: 91, taxRate: 20, issueDate: cairoDayPlus(0) }),
      }),
      env,
      ctx,
    );
    expect(created.status).toBe(201);

    // 3. the snapshot shows it
    const second = await getSnapshot(new Request('https://api.example.com/v1/snapshot', { headers: auth }), env, ctx);
    const secondBody = (await second.json()) as { wallet: { billsCount: number } };
    expect(secondBody.wallet.billsCount).toBe(2);

    // 4. sign out
    const out = await postLogout(new Request('https://api.example.com/v1/auth/logout', { method: 'POST', headers: auth }), env, ctx);
    expect(out.status).toBe(200);

    // 5. the same token is refused
    await expect(
      getSnapshot(new Request('https://api.example.com/v1/snapshot', { headers: auth }), env, ctx),
    ).rejects.toMatchObject({ status: 401, code: 'session_revoked' });
    await db.close();
  });

  it('gives the same freshness and the same validator twice when nothing changed', async () => {
    // ف٠٢: dataUpdatedAt used to be `new Date()`, so two reads of an unchanged
    // account produced two different bodies and the ETag never matched.
    const db = await seeded();
    const sql = shim(db);
    const first = (await assemble(sql, account())) as { dataUpdatedAt: string };
    const second = (await assemble(sql, account())) as { dataUpdatedAt: string };
    expect(second.dataUpdatedAt).toBe(first.dataUpdatedAt);
    expect(await etagFor(ADMIN, second)).toBe(await etagFor(ADMIN, first));
    // And a real change moves it. The timestamps are second-precision, so the
    // change is nudged an hour forward rather than written in the same second.
    await db.query(`update tbill_purchases set updated_at = now() + interval '1 hour'`);
    const third = (await assemble(sql, account())) as { dataUpdatedAt: string };
    expect(third.dataUpdatedAt).not.toBe(first.dataUpdatedAt);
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
    // A stable code, and the column kept out of the answer (row 56).
    expect(mapped!.status).toBe(500);
    expect(mapped!.code).toBe('db_not_null');
    expect(mapped!.message).not.toContain('fees_confirmed');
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
         values ((select min(id) from tbill_purchases), $1::uuid, current_date, 1000, 1, 91, 20, 900, 10, 2, current_date, current_date + 91, false, 1, now())`,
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

live('the 30-day trash', () => {
  it('hides a deleted bill, restores it, and purges only what is past 30 days', async () => {
    const db = await seeded();
    try {
      const sql = shim(db);
      const ctx = { db: () => sql } as unknown as RequestContext;
      // A live session, explicitly. `limit 1` with no filter picked whichever row the
      // planner returned, and seeded() inserts eight sign-ins plus one thirty days
      // old - so this test failed whenever it got the old one, which is most of the
      // time when it runs alone. The flake was the query, not the clock.
      const session = await db.query<{ id: string }>(
        `select id::text as id from sessions
          where account_id = $1::uuid and revoked_at is null
            and created_at > now() - interval '7 days'
          order by created_at desc limit 1`,
        [ADMIN],
      );
      const { token } = await signSession({ sub: ADMIN, sid: session.rows[0]!.id, sv: 1 }, SECRET);
      const env2 = { SESSION_SECRET: SECRET, ALLOWED_ORIGINS: 'https://example.invalid' } as unknown as Env;
      const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const { getTrash, postRestoreBill, purgeExpiredTrash, deleteBill } = await import('../src/handlers/ledger');
      const billId = await insertOne(db, newBill(100000));
      const removed = await deleteBill(new Request(`https://api.example.invalid/v1/ledger/bills/${billId}?version=1`, { method: 'DELETE', headers: auth }), env2, billId, ctx);
      expect(removed.status).toBe(200);
      const trash = await (await getTrash(new Request('https://api.example.invalid/v1/ledger/trash', { headers: auth }), env2, ctx)).json() as { bills: { id: string; daysLeft: number }[] };
      expect(trash.bills.map(b => b.id)).toEqual([billId]);
      expect(trash.bills[0]!.daysLeft).toBe(30);
      const live = await db.query(`select id from tbill_purchases where id = $1 and deleted_at is null`, [Number(billId)]);
      expect(live.rows).toHaveLength(0);
      expect((await postRestoreBill(new Request(`https://api.example.invalid/v1/ledger/trash/${billId}/restore`, { method: 'POST', headers: auth }), env2, billId, ctx)).status).toBe(200);
      expect((await db.query(`select id from tbill_purchases where id = $1 and deleted_at is null`, [Number(billId)])).rows).toHaveLength(1);
      await db.query(`update tbill_purchases set deleted_at = now() - interval '31 days' where id = $1`, [Number(billId)]);
      expect(await purgeExpiredTrash(sql)).toBeGreaterThanOrEqual(1);
      expect((await db.query(`select id from tbill_purchases where id = $1`, [Number(billId)])).rows).toHaveLength(0);
    } finally { await db.close(); }
  });
});

live('the last calculation survives on the server (ب٦)', () => {
  it('is empty before any run, then holds the latest run in the snapshot', async () => {
    const db = await seeded();
    try {
      const { postSecondaryPreview } = await import('../src/handlers/ledger');
      const SESSION = '99999999-9999-9999-9999-999999999999';
      const env = { SESSION_SECRET: SECRET, SECRET_CODE: 'separate-code-key-for-testing-only-012345', MULTI_ACCOUNT_ENABLED: '1' } as unknown as Env;
      await db.query(`insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`, [SESSION, ADMIN]);
      const ctx = { db: () => shim(db) } as unknown as RequestContext;
      const { token } = await signSession({ sub: ADMIN, sid: SESSION, sv: 1 }, SECRET);
      const before = (await (await getSnapshot(new Request('https://api.example.invalid/v1/snapshot', { headers: { authorization: `Bearer ${token}` } }), env, ctx)).json()) as { lastRun: unknown };
      expect(before.lastRun).toBeNull();
      const request = new Request('https://api.example.invalid/v1/ledger/secondary-preview', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ faceValue: 100000, originalYield: 25, originalTenorDays: 364, holdingDays: 90, secondaryYield: 23, taxRate: 20 }),
      });
      expect((await postSecondaryPreview(request, env, ctx)).status).toBe(200);
      const after = (await (await getSnapshot(new Request('https://api.example.invalid/v1/snapshot', { headers: { authorization: `Bearer ${token}` } }), env, ctx)).json()) as { lastRun: { kind: string; inputs: { holdingDays: number }; ranAtText: string } };
      expect(after.lastRun.kind).toBe('secondary');
      expect(after.lastRun.inputs.holdingDays).toBe(90);
      expect(after.lastRun.ranAtText).toMatch(/\d{2}\/\d{2}\/\d{4}/);
    } finally { await db.close(); }
  });
});

/**
 * A Worker deployed ahead of a migration must not blank the screens.
 *
 * `notificationsBlock` reads accounts.phone_alert_test_ok_at, which sql/060 adds.
 * The read was wrapped in a bare try/catch, and inside the request's transaction a
 * failed statement aborts the whole transaction (25P02) - so the catch saved
 * nothing: the notifications, the sessions and the rest of the snapshot all failed
 * with it, and the app showed an empty account page over a first-run stamp. The
 * savepoint is what keeps the transaction usable, and only a missing column is
 * forgiven.
 */
live('a column a later migration adds', () => {
  it('a snapshot and a refresh survive the column being absent', async () => {
    const db = await seeded();
    const sql = shim(db);
    const ctx = { db: () => sql } as unknown as RequestContext;
    const env = { SESSION_SECRET: SECRET, ALLOWED_ORIGINS: 'https://al-qatari.github.io' } as unknown as Env;
    const session = await db.query<{ id: string }>(
      `select id::text as id from sessions where account_id = $1::uuid order by created_at desc limit 1`,
      [ADMIN],
    );
    const sid = session.rows[0]!.id;
    const { token } = await signSession({ sub: ADMIN, sid, sv: 1 }, SECRET);
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    // The database the Worker is talking to before sql/060 is pasted.
    await db.exec('alter table accounts drop column if exists phone_alert_test_ok_at');

    const snapshot = await getSnapshot(new Request('https://api.example.com/v1/snapshot', { headers: auth }), env, ctx);
    expect(snapshot.status).toBe(200);
    const body = (await snapshot.json()) as {
      notifications: { phoneAlertTestedAt: string | null; items: unknown[] };
    };
    // The missing column reads as «لم يُجرَّب بعد» - the same answer as a row that
    // never proved it - and nothing else in the snapshot is lost with it.
    expect(body.notifications.phoneAlertTestedAt).toBeNull();
    expect(Array.isArray(body.notifications.items)).toBe(true);

    const refreshed = await postRefresh(new Request('https://api.example.com/v1/snapshot/refresh', { method: 'POST', headers: auth }), env, ctx);
    expect(refreshed.status).toBe(200);

    await db.close();
  });
});
