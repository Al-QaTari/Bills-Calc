import accountsSql from '../sql/001_accounts.sql?raw';
import ledgerMultiAccountSql from '../sql/002_ledger_multi_account.sql?raw';
import sessionsSql from '../sql/003_sessions_devices.sql?raw';
import isolationSql from '../sql/004_isolation_policies.sql?raw';
import billIdsSql from '../sql/005_bill_ids.sql?raw';
import authThrottleSql from '../sql/006_auth_throttle.sql?raw';
import consentSql from '../sql/008_consent.sql?raw';
import marketDatesSql from '../sql/009_market_dates.sql?raw';
import billSequenceSql from '../sql/010_bill_sequence.sql?raw';
import deletedBillsSql from '../sql/011_deleted_bill_exports.sql?raw';
import adminAuditSql from '../sql/012_admin_audit.sql?raw';
import feeSettingsSql from '../sql/013_fee_settings.sql?raw';
import billTrashSql from '../sql/014_bill_trash.sql?raw';
import lastRunSql from '../sql/015_last_run.sql?raw';
import authLookupSql from '../sql/016_auth_lookup.sql?raw';
import telegramLinkSql from '../sql/017_telegram_link.sql?raw';
import telegramCodeHashSql from '../sql/025_telegram_code_hash.sql?raw';
import narrowPoliciesSql from '../sql/026_narrow_free_policies.sql?raw';
import narrowSessionCodeSql from '../sql/027_narrow_session_code_policies.sql?raw';
import expireSql from '../sql/018_expire_lapsed_subscriptions.sql?raw';
import apiThrottleSql from '../sql/019_api_throttle.sql?raw';
import auditReadSql from '../sql/020_admin_audit_read.sql?raw';
import trashPurgeSql from '../sql/021_purge_expired_trash.sql?raw';
import prefsSql from '../sql/022_notification_prefs.sql?raw';
import readOnlySql from '../sql/023_read_only_and_warning.sql?raw';
import idempotencySql from '../sql/024_bill_idempotency.sql?raw';
import codeGrantDaysSql from '../sql/030_code_grant_days.sql?raw';
import accountsPolicyNarrowSql from '../sql/033_accounts_policy_narrow.sql?raw';
import deviceIdentitySql from '../sql/034_device_identity.sql?raw';
import subscriptionLogSql from '../sql/036_subscription_log.sql?raw';
import renewalNoticeSql from '../sql/037_renewal_notice.sql?raw';
import sessionVersionBumpSql from '../sql/038_session_version_bump.sql?raw';
import appSettingsSql from '../sql/039_multi_account_switch.sql?raw';
import telegramLinkCustomerSql from '../sql/040_telegram_link_customer.sql?raw';
import type { Sql } from '../src/db';

/**
 * A local database that behaves like the real one.
 *
 * PGlite is Postgres in wasm, so the migrations run for real and row-level
 * security is enforced for real - which is the whole point: the defects these
 * tests guard against were invisible to every fake, because a fake has no
 * policies and no role. Every statement the Worker would run here runs as
 * `bills_api` inside a transaction (`set local role`), exactly like
 * src/db.ts:withAccount and the bare statements around it.
 *
 * `tbill_purchases` is created by hand, column for column, because it predates
 * the API and has no migration in this directory; the rest is the real files in
 * sql/, in order, including 024.
 */
const PGLITE = '@electric-sql/pglite';

export type TxLike = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

export type PGliteLike = TxLike & {
  transaction<T>(fn: (tx: TxLike) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

type PGliteModule = { PGlite: new () => PGliteLike };
const module_ = (await import(/* @vite-ignore */ PGLITE).catch(() => null)) as PGliteModule | null;

export const PGlite = module_?.PGlite ?? null;
if (!PGlite) console.log('pglite not installed: skipping the live-database checks');

/** The real tbill_purchases, as it exists in the Neon database. */
const TBillPurchases = `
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
  create table cbe_t_bills (tenor int, session_date text, "yield" numeric);
`;

/** Every migration, in the order the repository applies them. */
export async function migrated(): Promise<PGliteLike> {
  if (!PGlite) throw new Error('pglite is not installed');
  const db = new PGlite();
  await db.exec(accountsSql);
  await db.exec(TBillPurchases);
  // The role has to exist before 002, which grants to it by name.
  await db.exec('create role bills_api; grant usage on schema public to bills_api;');
  await db.exec(ledgerMultiAccountSql);
  await db.exec(sessionsSql);
  await db.exec(isolationSql);
  for (const file of [
    billIdsSql, authThrottleSql, consentSql, marketDatesSql, billSequenceSql,
    deletedBillsSql, adminAuditSql, feeSettingsSql, billTrashSql, lastRunSql,
    authLookupSql, telegramLinkSql, expireSql, apiThrottleSql, auditReadSql,
    trashPurgeSql, prefsSql, readOnlySql, idempotencySql, telegramCodeHashSql, narrowPoliciesSql, narrowSessionCodeSql,
    codeGrantDaysSql, accountsPolicyNarrowSql, deviceIdentitySql, subscriptionLogSql, renewalNoticeSql,
    sessionVersionBumpSql, appSettingsSql, telegramLinkCustomerSql,
  ]) {
    await db.exec(file);
  }
  // The Worker's role, as the console grants it: the tables it may touch, and
  // nothing more. Rows are still governed by the policies in 002 and 004.
  await db.exec(`
    grant select, insert, update, delete on all tables in schema public to bills_api;
    grant usage, select on all sequences in schema public to bills_api;
    grant execute on all functions in schema public to bills_api;
  `);
  return db;
}

/**
 * The postgres.js surface the Worker uses, with every statement running as
 * `bills_api` inside a transaction - the same way the real client runs under the
 * policies.
 */
export function pgliteSql(db: PGliteLike, options: { onStatement?: (text: string) => void } = {}): Sql {
  const build = (strings: TemplateStringsArray, values: unknown[]): string => {
    let text = strings[0] ?? '';
    values.forEach((value, index) => {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    });
    return text;
  };
  const run = async (tx: TxLike, text: string, values: unknown[]): Promise<unknown> => {
    options.onStatement?.(text);
    return (await tx.query(text, values)).rows;
  };
  const asRole = <T>(fn: (tx: TxLike) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.exec('set local role bills_api');
      return fn(tx);
    });
  const scoped = (tx: TxLike) => {
    const tag = (strings: TemplateStringsArray, ...values: unknown[]) =>
      run(tx, build(strings, values), values);
    const mutable = tag as unknown as Record<string, unknown>;
    mutable.unsafe = (text: string, values: unknown[] = []) => run(tx, text, values);
    return tag as unknown as Sql;
  };
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    asRole((tx) => run(tx, build(strings, values), values))) as unknown as Sql;
  const mutable = sql as unknown as Record<string, unknown>;
  mutable.begin = (fn: (tx: Sql) => Promise<unknown>) => asRole((tx) => fn(scoped(tx)));
  mutable.unsafe = (text: string, values: unknown[] = []) => asRole((tx) => run(tx, text, values));
  return sql;
}

/** A request the app would send. */
export function apiRequest(
  path: string,
  init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cf-connecting-ip': '198.51.100.4',
    ...(init.headers ?? {}),
  };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  return new Request(`https://api.example.com${path}`, {
    method: init.method ?? 'POST',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/** Today on the Cairo calendar, plus `days`. */
export function cairoDayPlus(days: number): string {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
