import { ApiError } from './errors';
import { daysBetweenDates, dmy } from './format';
import { cairoToday } from './market';
import { withAccount, type Sql } from './db';
import { bumpSnapshots } from './snapshot-generation';
import type { Env } from './env';
import type { GoogleIdentity } from './google';

export type AccountState = 'pendingApproval' | 'active' | 'readOnly' | 'expired' | 'suspended' | 'blocked';

export interface Account {
  id: string;
  googleSub: string;
  email: string;
  name: string;
  state: AccountState;
  paidUntil: string | null;
  isAdmin: boolean;
  sessionVersion: number;
  telegramChatId: string | null;
  /** خ٠١: when the privacy notice was accepted, or null. */
  consentAt?: string | null;
  /**
   * When the account row was created - for a customer, the moment they asked for
   * an account. ISO-8601 in UTC, the same shape as every other timestamp the API
   * returns, and null only if an old row has no value.
   */
  createdAt?: string | null;
  /**
   * The account's own last sign-in, stamped on every successful Google sign-in
   * (recordSession) and on a code claim. ISO-8601 in UTC, null on a row that has
   * never been stamped. This is what «آخر دخول» shows: it is the customer's own
   * login, not somebody else's session. Optional so a hand-built Account in a
   * test does not have to carry it; every row read from the database does.
   */
  lastLoginAt?: string | null;
  /** Shared yield alerts (a new auction landed). Switchable. */
  notifyMarket: boolean;
  /** Maturity alerts about this account's own bills. Switchable. */
  notifyMaturity: boolean;
}

export interface AccountStore {
  findByGoogleSub(sub: string): Promise<Account | null>;
  getById(id: string): Promise<Account | null>;
  createFromGoogle(identity: GoogleIdentity, opts: { isAdmin: boolean }): Promise<Account>;
  recordConsent(accountId: string): Promise<string>;
  recordSession(accountId: string, sessionId: string, userAgent: string | null, deviceId?: string | null): Promise<void>;
  bumpSessionVersion(accountId: string): Promise<number>;
  /** Ends one device's session: the row is marked, and the token stops working. */
  revokeSession(accountId: string, sessionId: string): Promise<void>;
  /**
   * Brings one device's own session row back to life after a version bump, so the
   * device that asked to stay signed in keeps the row it already had instead of a
   * second one nobody holds a token for.
   */
  restampSession(accountId: string, sessionId: string, userAgent: string | null, deviceId?: string | null): Promise<void>;
  /** False once the session row is revoked or past the seven-day lifetime. */
  isSessionLive(accountId: string, sessionId: string): Promise<boolean>;
}

interface AccountRow {
  id: string;
  google_sub: string;
  email: string;
  name: string;
  state: AccountState;
  paid_until: string | null;
  is_admin: boolean;
  session_version: number;
  telegram_chat_id: string | null;
  consent_at: string | null;
  created_at: string | null;
  last_login_at: string | null;
  notify_market: boolean;
  notify_maturity: boolean;
}

function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    googleSub: row.google_sub,
    email: row.email,
    name: row.name,
    state: row.state,
    paidUntil: row.paid_until,
    isAdmin: row.is_admin,
    sessionVersion: Number(row.session_version),
    telegramChatId: row.telegram_chat_id,
    consentAt: row.consent_at ?? null,
    createdAt: row.created_at ?? null,
    lastLoginAt: row.last_login_at ?? null,
    // A row that predates 022 reads as "on", which is what it was receiving.
    notifyMarket: row.notify_market ?? true,
    notifyMaturity: row.notify_maturity ?? true,
  };
}

/**
 * One account row by id, on the connection or transaction it is given.
 *
 * Split out because two callers need it inside somebody else's transaction: the
 * admin reading a target account, and sign-in after the subject lookup has told
 * us the id. Opening a second transaction there would nest, and the account id
 * the inner one sets would leak into the outer one.
 */
export function selectAccountById(q: Sql, id: string) {
  return q<AccountRow[]>`
    select id, google_sub, email, name, state, paid_until::text as paid_until,
           is_admin, session_version, telegram_chat_id,
           consent_at::text as consent_at,
           to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
           to_char(last_login_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as last_login_at,
           notify_market, notify_maturity
    from accounts where id = ${id}::uuid limit 1`;
}

/** The same read, mapped. Runs on whatever connection or transaction it is given. */
export async function accountByIdIn(q: Sql, id: string): Promise<Account | null> {
  const rows = await selectAccountById(q, id);
  const row = rows[0];
  return row ? toAccount(row) : null;
}

export function postgresAccounts(sql: Sql): AccountStore {
  const one = (id: string): Promise<Account | null> =>
    withAccount(sql, id, (tx) => accountByIdIn(tx, id));

  return {
    async findByGoogleSub(sub) {
      // The subject is all sign-in has before it knows the account, so the id
      // comes from the one function allowed to look it up outside a scoped
      // transaction (016). The row itself is read under that account, so the
      // policy still decides what is visible.
      const found = await sql<{ id: string | null }[]>`
        select app_account_id_by_google_sub(${sub})::text as id`;
      const id = found[0]?.id ?? null;
      return id ? one(id) : null;
    },
    async getById(id) {
      return one(id);
    },
    async createFromGoogle(identity, opts) {
      // The id is ours before the insert: the policy checks the new row against
      // the account the transaction carries, so it has to be known first.
      const id = crypto.randomUUID();
      const rows = await withAccount(sql, id, (tx) => tx<AccountRow[]>`
        insert into accounts (id, google_sub, email, name, state, is_admin, consent_at)
        values (${id}::uuid, ${identity.sub}, ${identity.email}, ${identity.name},
                ${opts.isAdmin ? 'active' : 'pendingApproval'}, ${opts.isAdmin}, now())
        returning id, google_sub, email, name, state, paid_until::text as paid_until,
                  is_admin, session_version, telegram_chat_id,
                  consent_at::text as consent_at,
                  to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
                  to_char(last_login_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as last_login_at,
                  notify_market, notify_maturity`);
      const row = rows[0];
      if (!row) throw new ApiError(500, 'account_create_failed', 'تعذّر إنشاء الحساب.');
      return toAccount(row);
    },
    async recordConsent(accountId) {
      const rows = await withAccount(sql, accountId, async (tx) => {
        // The acceptance is in the snapshot, so the generation moves with the
        // write (sql/049) - in this transaction, not after it.
        await bumpSnapshots(tx, accountId);
        return tx<{ consent_at: string }[]>`
          update accounts set consent_at = coalesce(consent_at, now())
          where id = ${accountId}::uuid
          returning consent_at::text as consent_at`;
      });
      const result = rows[0]?.consent_at;
      if (!result) throw new ApiError(500, 'consent_not_saved', 'تعذّر تسجيل الموافقة.');
      return result;
    },
    async recordSession(accountId, sessionId, userAgent, deviceId = null) {
      // One transaction for the three statements: the session row, the login
      // stamp and the prune. Outside one they were three separate connections,
      // each without the account id the policy needs.
      await withAccount(sql, accountId, async (tx) => {
        // A sign-in moves the last-login stamp and the device list, both of which
        // the snapshot shows.
        await bumpSnapshots(tx, accountId);
        await tx`
          insert into sessions (id, account_id, user_agent, device_id, last_seen_at)
          values (${sessionId}::uuid, ${accountId}::uuid, ${userAgent}, ${deviceId}, now())`;
        // The account carries the last login as well, so it survives pruning.
        await tx`update accounts set last_login_at = now() where id = ${accountId}::uuid`;
        // Item 7(c): a row in the centre for every sign-in. His decision, 23
        // December: every login, not only a first one from a new device - a
        // session lasts seven days, so the noise is bounded by how often he
        // actually signs in, and "someone signed in" is the one thing a security
        // row is for. `dedupe_key` is the session id, so a retried sign-in cannot
        // write it twice (052).
        await tx`
          insert into notifications (account_id, category, title, subtitle, dedupe_key)
          values (
            ${accountId}::uuid,
            'security',
            'تسجيل دخول جديد',
            ${loginSubtitle(userAgent, deviceId)},
            ${`login:${sessionId}`}
          )
          on conflict (account_id, dedupe_key) where dedupe_key is not null do nothing`;
        // Prune, bounded and on a write: this account only, at most 500 rows, and
        // only rows that are already dead - past the session lifetime, or revoked
        // more than a day ago. No cron, no scheduled job.
        await tx`
          delete from sessions
           where id in (
             select id from sessions
              where account_id = ${accountId}::uuid
                and (created_at < now() - interval '7 days'
                     or (revoked_at is not null and created_at < now() - interval '1 day'))
              limit 500)`;
      });
    },
    async revokeSession(accountId: string, sessionId: string): Promise<void> {
      // In the account's scope: the sessions policy hides the row from an
      // unscoped update, so the statement would match nothing and report success.
      await withAccount(sql, accountId, async (tx) => {
        await bumpSnapshots(tx, accountId);
        await tx`
          update sessions set revoked_at = now()
          where id = ${sessionId}::uuid and account_id = ${accountId}::uuid
            and revoked_at is null`;
      });
    },
    async restampSession(accountId, sessionId, userAgent, deviceId = null) {
      // The version bump above revoked every row, this device's included. This
      // makes that one row live again - same id, fresh clock - so the token signed
      // at the new version has a row behind it and no extra row is created.
      await withAccount(sql, accountId, async (tx) => {
        await bumpSnapshots(tx, accountId);
        await tx`
          update sessions
             set revoked_at = null, created_at = now(), last_seen_at = now(),
                 user_agent = coalesce(${userAgent}, user_agent),
                 device_id = coalesce(${deviceId}, device_id)
           where id = ${sessionId}::uuid and account_id = ${accountId}::uuid`;
      });
    },
    async isSessionLive(accountId: string, sessionId: string): Promise<boolean> {
      // This is the read requireSession makes on every authenticated request.
      // Unscoped, the policy hides every row and the answer is always false, so
      // every token is refused as if it had been revoked.
      const rows = await withAccount(sql, accountId, (tx) => tx<{ id: string }[]>`
        select id::text as id from sessions
         where id = ${sessionId}::uuid and account_id = ${accountId}::uuid
           and revoked_at is null
           and created_at > now() - interval '7 days'`);
      return rows.length > 0;
    },
    async bumpSessionVersion(accountId) {
      return withAccount(sql, accountId, async (tx) => {
        await bumpSnapshots(tx, accountId);
        const rows = await tx<{ session_version: number }[]>`
          update accounts set session_version = session_version + 1
          where id = ${accountId}::uuid
          returning session_version`;
        // Every session row for this account is void the moment the version
        // moves: the tokens carry the old version and requireSession refuses
        // them. Mark the rows too, so the device list stops counting sign-ins
        // that cannot be used.
        await tx`
          update sessions set revoked_at = now()
          where account_id = ${accountId}::uuid and revoked_at is null`;
        return Number(rows[0]?.session_version ?? 0);
      });
    },
  };
}

/**
 * The stored half of the expiry rule: sql/018's function, called by the daily cron.
 *
 * Returns how many accounts it moved. The date is passed in rather than read as
 * the database's `current_date`, because the rule is the Cairo calendar and the
 * database's own day is UTC.
 */
export async function expireLapsedSubscriptions(sql: Sql, today: string): Promise<number> {
  const rows = await sql.unsafe<{ moved: number }[]>(
    'select expire_lapsed_subscriptions($1::date, $2::int) as moved',
    [today, GRACE_DAYS],
  );
  return Number(rows[0]?.moved ?? 0);
}

/**
 * The in-app warning: one notification row per subscription period, written when
 * the date is inside the window. Nothing is sent to Telegram - his decision.
 * Returns how many customers were warned.
 */
export async function warnExpiringSubscriptions(sql: Sql, today: string): Promise<number> {
  const rows = await sql.unsafe<{ warned: number }[]>(
    'select warn_expiring_subscriptions($1::date, $2::int) as warned',
    [today, WARN_DAYS],
  );
  return Number(rows[0]?.warned ?? 0);
}

/**
 * THE GUARD. Is this identity allowed to have an account at all?
 *
 * Two callers: the sign-in path, which asks before creating a row, and nothing
 * else. The admin is always allowed - he is the one identity that exists with
 * the customer surface closed. Anyone else needs the gate open (src/gate.ts),
 * which is one row in app_settings and ships closed.
 *
 * This function stays pure on purpose: the gate is read once by the caller and
 * passed in, so there is one answer per request rather than two that could
 * disagree inside the same handler.
 */
export function mayCreateAccount(
  env: Env,
  identity: GoogleIdentity,
  gateOpen: boolean,
): { allowed: boolean; isAdmin: boolean } {
  const adminSub = (env.ADMIN_GOOGLE_SUB ?? '').trim();
  if (adminSub && identity.sub === adminSub) return { allowed: true, isAdmin: true };
  // A deployment with no admin configured serves nobody. An open gate on a
  // deployment nobody can administer would create customers with no one to
  // approve, renew or suspend them, and the old guard refused it too.
  if (adminSub === '') return { allowed: false, isAdmin: false };
  if (gateOpen) return { allowed: true, isAdmin: false };
  return { allowed: false, isAdmin: false };
}

/**
 * The grace month: how long an account keeps FULL access after `paid_until`.
 *
 * His decision, 15 Dec: a lapsed customer keeps seeing their own data and loses
 * only the ability to change it, and the change happens after a grace month. The
 * number lives here, in the Worker, because it is a product rule and not a
 * per-customer setting; nothing is stored per account. Set it to 0 and read-only
 * starts the day `paid_until` passes.
 */
export const GRACE_DAYS = 30;

/** How long before the date the customer is warned, inside the app. */
export const WARN_DAYS = 7;

/** "2026-12-14" + 30 -> "2027-01-13", on the calendar, no timezone involved. */
export function addDaysIso(iso: string, days: number): string {
  const [year, month, day] = iso.split('-').map(Number);
  const stamp = Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1) + days * 86_400_000;
  return new Date(stamp).toISOString().slice(0, 10);
}

/**
 * The state the guard and the app should act on.
 *
 * CONTRACT.md promises that an account whose `paidUntil` has passed lapses. Since
 * 023 the lapse is not a lock: the account keeps full access until
 * `paidUntil + GRACE_DAYS`, and after that it is `readOnly` - it may read
 * everything it owns and change nothing in the ledger.
 *
 * `expired` is the pre-023 value. It is read as `readOnly` so a row that has not
 * been migrated yet behaves like the rule it is meant to express, not like a lock.
 *
 * His own account is never lapsed by date: it is created with no `paid_until` at
 * all, and an operator locked out of his own app is the one mistake to avoid.
 */
export function effectiveState(account: Account, today: string = cairoToday()): AccountState {
  if (account.state === 'expired') return 'readOnly';
  if (account.state !== 'active' || account.isAdmin) return account.state;
  // A customer with no paid date has been granted nothing, so there is nothing
  // to lapse: before this it answered `active` forever and an account created
  // without a date (an old row, a hand edit in the console) never expired
  // (row 42). Read-only, not blocked: he keeps seeing what is his.
  if (!account.paidUntil) return 'readOnly';
  return addDaysIso(account.paidUntil, GRACE_DAYS) < today ? 'readOnly' : account.state;
}

/** True when the account may read but not write. */
export function isReadOnly(account: Account, today: string = cairoToday()): boolean {
  return effectiveState(account, today) === 'readOnly';
}

/**
 * The access block of the snapshot: what the app renders, kept apart from
 * `writesEnabled`, which answers a different question (is the data source stale
 * or paused, so nothing may be written right now whatever the subscription says).
 */
export function accessBlock(account: Account, today: string = cairoToday()) {
  const state = effectiveState(account, today);
  const readOnly = state === 'readOnly';
  return {
    mode: readOnly ? ('readOnly' as const) : ('readWrite' as const),
    // Why writes are refused, when they are. 'subscription' is the only reason
    // the account itself can carry; a stale data source is `writesEnabled`.
    reason: readOnly ? ('subscription' as const) : null,
    // The first day the account is read-only: the day after the grace month, so
    // it is the same date the guard and the sweep switch on. Null when there is
    // no paid date (his account) or the account is already read-only.
    readOnlyFrom:
      !readOnly && !account.isAdmin && account.paidUntil
        ? addDaysIso(account.paidUntil, GRACE_DAYS + 1)
        : null,
  };
}

/**
 * The rights a cached snapshot was built under, as a key fragment.
 *
 * Everything the snapshot says about what the account may do is decided by these
 * three values, so a cache entry that carries different ones must not be reused.
 * The Cairo day is in it for the case that matters: the grace month ends at
 * midnight, and a copy taken at 23:59 must not answer at 00:01.
 */
export function rightsFingerprint(account: Account, today: string = cairoToday()): string {
  return `${today}|${effectiveState(account, today)}|${account.paidUntil ?? '-'}`;
}

export function accountSummary(account: Account): Record<string, unknown> {
  return {
    name: account.name,
    email: account.email,
    isAdmin: account.isAdmin,
    paidUntil: account.paidUntil,
    // Whole days left on the subscription, counted on the Cairo calendar, because
    // `paid_until` is a date: today is 0, tomorrow is 1, none is null. The app
    // shows it without having to do date arithmetic on a timestamp.
    paidDaysLeft: account.paidUntil ? daysBetweenDates(cairoToday(), account.paidUntil) : null,
    // The same state the guard uses, so /me, the snapshot and a refused data
    // call never disagree about whether the subscription is over.
    state: effectiveState(account),
    access: accessBlock(account),
    // خ٠١: when he accepted the privacy notice, or null when he has not yet.
    // The app asks once and records the answer with the account.
    consentAt: account.consentAt ?? null,
    // When the account was requested, so the app's waiting screen has a real date
    // to show instead of dropping the line. Additive: an older build ignores it.
    requestedAt: account.createdAt ?? null,
  };
}

/**
 * The line under «تسجيل دخول جديد».
 *
 * A user-agent string is long and mostly noise; the row needs enough to recognise
 * the device and nothing that reads like a fingerprint. Trimmed, and the device id
 * is named only by its last four characters.
 */
function loginSubtitle(userAgent: string | null, deviceId: string | null): string {
  const agent = (userAgent ?? '').trim();
  const device = agent.length === 0 ? 'جهاز غير معروف' : agent.slice(0, 80);
  const tail = (deviceId ?? '').trim();
  return tail.length > 4 ? `${device} · ${tail.slice(-4)}` : device;
}

export interface ExpiringSubscription {
  accountId: string;
  email: string;
  paidUntil: string;
  daysLeft: number;
}

/**
 * 058: the customers inside the warning window whose current period has not been
 * reported to him yet.
 *
 * The customer's own warning is `warnExpiringSubscriptions` below, and it writes an
 * in-app notification. This is the other half: the same window, the same period
 * dedupe, but addressed to him and delivered on Telegram by the daily sweep.
 */
export async function expiringSubscriptions(
  sql: Sql,
  today: string,
  warnDays: number = WARN_DAYS,
): Promise<ExpiringSubscription[]> {
  const rows = await sql.unsafe<
    { account_id: string; email: string; paid_until: string; days_left: number }[]
  >(
    `select account_id::text as account_id, email, paid_until::text as paid_until, days_left
       from expiring_subscriptions($1::date, $2::int)`,
    [today, warnDays],
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    email: row.email,
    paidUntil: row.paid_until,
    daysLeft: Number(row.days_left),
  }));
}

/** 058: record the period that was reported, after the message went out. */
export async function markExpiryAlerted(sql: Sql, accountId: string, paidUntil: string): Promise<void> {
  await sql.unsafe('select mark_expiry_alerted($1::uuid, $2::date)', [accountId, paidUntil]);
}

/**
 * 058: his own Telegram chat.
 *
 * A security-definer function, because the sweep has no account context: the
 * accounts policy is owner-only, so a plain select here would return nothing and the
 * alert would silently never send.
 */
export async function adminTelegramChat(sql: Sql): Promise<string | null> {
  const rows = await sql.unsafe<{ chat: string | null }[]>('select admin_telegram_chat() as chat');
  const chat = (rows[0]?.chat ?? '').trim();
  return chat === '' ? null : chat;
}

/** What he reads on Telegram: who, until when, how long is left, and what follows. */
export function expiryAlertText(alert: ExpiringSubscription): string {
  const days = alert.daysLeft;
  const left =
    days <= 0
      ? 'ينتهي اليوم'
      : `باقي ${days} ${days === 1 ? 'يوم' : days === 2 ? 'يومان' : 'أيام'}`;
  return (
    `اشتراك العميل ${alert.email} ينتهي بتاريخ ${dmy(alert.paidUntil)}، ${left}. ` +
    'بعد فترة السماح (شهر) يصبح حسابه للقراءة فقط حتى التجديد.'
  );
}

/**
 * 059: the same warning, written where he will see it when there is no chat to send
 * it to.
 *
 * The function marks the period itself: writing the row IS the report, so a second
 * sweep does not repeat it. Returns how many notices were written - one per admin
 * account, which is one today.
 */
export async function notifyAdminExpiry(
  sql: Sql,
  alert: ExpiringSubscription,
): Promise<number> {
  const rows = await sql.unsafe<{ written: number }[]>(
    'select admin_expiry_notice($1::uuid, $2::date, $3::int) as written',
    [alert.accountId, alert.paidUntil, alert.daysLeft],
  );
  return Number(rows[0]?.written ?? 0);
}
