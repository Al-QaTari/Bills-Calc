import { ApiError } from './errors';
import { daysBetweenDates } from './format';
import { cairoToday } from './market';
import { withAccount, type Sql } from './db';
import type { Env } from './env';
import type { GoogleIdentity } from './google';

export type AccountState = 'pendingApproval' | 'active' | 'expired' | 'suspended' | 'blocked';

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
}

export interface AccountStore {
  findByGoogleSub(sub: string): Promise<Account | null>;
  getById(id: string): Promise<Account | null>;
  createFromGoogle(identity: GoogleIdentity, opts: { isAdmin: boolean }): Promise<Account>;
  recordConsent(accountId: string): Promise<string>;
  recordSession(accountId: string, sessionId: string, userAgent: string | null): Promise<void>;
  bumpSessionVersion(accountId: string): Promise<number>;
  /** Ends one device's session: the row is marked, and the token stops working. */
  revokeSession(accountId: string, sessionId: string): Promise<void>;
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
           consent_at::text as consent_at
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
                  consent_at::text as consent_at`);
      const row = rows[0];
      if (!row) throw new ApiError(500, 'account_create_failed', 'تعذّر إنشاء الحساب.');
      return toAccount(row);
    },
    async recordConsent(accountId) {
      const rows = await withAccount(sql, accountId, (tx) => tx<{ consent_at: string }[]>`
        update accounts set consent_at = coalesce(consent_at, now())
        where id = ${accountId}::uuid
        returning consent_at::text as consent_at`);
      const result = rows[0]?.consent_at;
      if (!result) throw new ApiError(500, 'consent_not_saved', 'تعذّر تسجيل الموافقة.');
      return result;
    },
    async recordSession(accountId, sessionId, userAgent) {
      // One transaction for the three statements: the session row, the login
      // stamp and the prune. Outside one they were three separate connections,
      // each without the account id the policy needs.
      await withAccount(sql, accountId, async (tx) => {
        await tx`
          insert into sessions (id, account_id, user_agent, last_seen_at)
          values (${sessionId}::uuid, ${accountId}::uuid, ${userAgent}, now())`;
        // The account carries the last login as well, so it survives pruning.
        await tx`update accounts set last_login_at = now() where id = ${accountId}::uuid`;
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
      await withAccount(sql, accountId, (tx) => tx`
        update sessions set revoked_at = now()
        where id = ${sessionId}::uuid and account_id = ${accountId}::uuid
          and revoked_at is null`);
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
 * THE GUARD. Phase 1: exactly one account, his.
 *
 * With MULTI_ACCOUNT_ENABLED unset (or "0"), the only identity that can ever get
 * an account is ADMIN_GOOGLE_SUB. Everyone else is refused here, server-side,
 * no matter what the client sends. This is what stops a second account existing
 * before the Python side filters by account_id.
 */
export function mayCreateAccount(env: Env, identity: GoogleIdentity): { allowed: boolean; isAdmin: boolean } {
  const adminSub = (env.ADMIN_GOOGLE_SUB ?? '').trim();
  if (adminSub && identity.sub === adminSub) return { allowed: true, isAdmin: true };
  if (env.MULTI_ACCOUNT_ENABLED === '1') return { allowed: true, isAdmin: false };
  return { allowed: false, isAdmin: false };
}

/** Used by every admin action that could create or activate a second account. */
export function assertMultiAccountEnabled(env: Env): void {
  if (env.MULTI_ACCOUNT_ENABLED !== '1') {
    throw new ApiError(
      403,
      'multi_account_disabled',
      'تعدد الحسابات متوقف حاليًا في هذا الإصدار.',
    );
  }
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
    state: account.state,
    // خ٠١: when he accepted the privacy notice, or null when he has not yet.
    // The app asks once and records the answer with the account.
    consentAt: account.consentAt ?? null,
  };
}
