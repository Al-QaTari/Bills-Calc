import { ApiError } from './errors';
import type { Sql } from './db';
import { CODE_TTL_HOURS, MAX_ATTEMPTS, hashCode, randomCode } from './codes';
import type { ClaimResult, CodeStore, IssuedCode } from './codes';

interface CodeRow {
  id: string;
  code_hash: string;
  expires_at: Date;
  used_at: Date | null;
  attempts: number;
}

export function postgresCodes(sql: Sql): CodeStore {
  return {
    async issue(accountId): Promise<IssuedCode> {
      const code = randomCode();
      const hash = await hashCode(accountId, code);
      // One live code per account: the previous one stops working at once.
      await sql`
        update access_codes set used_at = now()
        where account_id = ${accountId}::uuid and used_at is null`;
      const rows = await sql<{ expires_at: Date }[]>`
        insert into access_codes (account_id, code_hash, expires_at)
        values (${accountId}::uuid, ${hash}, now() + ${`${CODE_TTL_HOURS} hours`}::interval)
        returning expires_at`;
      const expiresAt = rows[0]?.expires_at ?? new Date();
      return { code, expiresAt: expiresAt.toISOString() };
    },

    async claim(accountId, code): Promise<ClaimResult> {
      const hash = await hashCode(accountId, code);
      const rows = await sql<CodeRow[]>`
        select id, code_hash, expires_at, used_at, attempts
        from access_codes
        where account_id = ${accountId}::uuid
        order by issued_at desc
        limit 1`;
      const row = rows[0];
      if (!row) return 'invalid';
      if (row.used_at) return 'used';
      if (new Date(row.expires_at).getTime() <= Date.now()) return 'expired';
      if (Number(row.attempts) >= MAX_ATTEMPTS) return 'too_many';
      if (row.code_hash !== hash) {
        await sql`update access_codes set attempts = attempts + 1 where id = ${row.id}::uuid`;
        return 'invalid';
      }
      const updated = await sql`
        update access_codes set used_at = now()
        where id = ${row.id}::uuid and used_at is null
        returning id`;
      return updated.length > 0 ? 'ok' : 'used';
    },

    async activate(accountId) {
      await sql`
        update accounts set state = 'active'
        where id = ${accountId}::uuid and state = 'pendingApproval'`;
    },
  };
}

/** Everything the code endpoints need from the account row. */
export interface PendingAccountStore {
  getById(id: string): Promise<{ id: string; state: string } | null>;
  reject(id: string): Promise<void>;
}

export function assertPending(state: string): void {
  if (state !== 'pendingApproval') {
    throw new ApiError(409, 'account_not_pending', 'الحساب مش في انتظار الموافقة.');
  }
}
