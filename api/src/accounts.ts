import { ApiError } from './errors';
import type { Sql } from './db';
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
}

export interface AccountStore {
  findByGoogleSub(sub: string): Promise<Account | null>;
  getById(id: string): Promise<Account | null>;
  createFromGoogle(identity: GoogleIdentity, opts: { isAdmin: boolean }): Promise<Account>;
  recordSession(accountId: string, sessionId: string, userAgent: string | null): Promise<void>;
  bumpSessionVersion(accountId: string): Promise<number>;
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
  };
}

export function postgresAccounts(sql: Sql): AccountStore {
  return {
    async findByGoogleSub(sub) {
      const rows = await sql<AccountRow[]>`
        select id, google_sub, email, name, state, paid_until::text as paid_until,
               is_admin, session_version, telegram_chat_id
        from accounts where google_sub = ${sub} limit 1`;
      const row = rows[0];
      return row ? toAccount(row) : null;
    },
    async getById(id) {
      const rows = await sql<AccountRow[]>`
        select id, google_sub, email, name, state, paid_until::text as paid_until,
               is_admin, session_version, telegram_chat_id
        from accounts where id = ${id} limit 1`;
      const row = rows[0];
      return row ? toAccount(row) : null;
    },
    async createFromGoogle(identity, opts) {
      const rows = await sql<AccountRow[]>`
        insert into accounts (google_sub, email, name, state, is_admin)
        values (${identity.sub}, ${identity.email}, ${identity.name},
                ${opts.isAdmin ? 'active' : 'pendingApproval'}, ${opts.isAdmin})
        returning id, google_sub, email, name, state, paid_until::text as paid_until,
                  is_admin, session_version, telegram_chat_id`;
      const row = rows[0];
      if (!row) throw new ApiError(500, 'account_create_failed', 'تعذّر إنشاء الحساب.');
      return toAccount(row);
    },
    async recordSession(accountId, sessionId, userAgent) {
      await sql`
        insert into sessions (id, account_id, user_agent, last_seen_at)
        values (${sessionId}::uuid, ${accountId}::uuid, ${userAgent}, now())`;
    },
    async bumpSessionVersion(accountId) {
      const rows = await sql<{ session_version: number }[]>`
        update accounts set session_version = session_version + 1
        where id = ${accountId}::uuid
        returning session_version`;
      return Number(rows[0]?.session_version ?? 0);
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
    state: account.state,
  };
}
