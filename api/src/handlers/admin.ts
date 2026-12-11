import { ApiError } from '../errors';
import { json } from '../http';
import { db } from '../db';
import { requireSession } from './auth';
import type { Session, SessionDeps } from './auth';
import { assertMultiAccountEnabled } from '../accounts';
import { assertPending, postgresCodes } from '../codes_store';
import type { CodeStore } from '../codes';
import type { Sql } from '../db';
import type { Env } from '../env';

export interface AdminStore {
  reject(accountId: string): Promise<void>;
}

export function postgresAdmin(sql: Sql): AdminStore {
  return {
    async reject(accountId) {
      // Blocked, not deleted: the row is the record that this signup was
      // turned down, and the email stays blocked from signing up again.
      await sql`
        update accounts set state = 'blocked'
        where id = ${accountId}::uuid and state = 'pendingApproval'`;
    },
  };
}

export interface AdminDeps extends SessionDeps {
  codes?: CodeStore;
  admin?: AdminStore;
}

function requireAdmin(session: Session): void {
  if (!session.account.isAdmin) {
    throw new ApiError(403, 'not_admin', 'هذا الإجراء للإدارة فقط.');
  }
}

function accountId(value: string | undefined): string {
  const id = String(value ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    throw new ApiError(404, 'account_not_found', 'هذا الحساب غير موجود.');
  }
  return id;
}

/**
 * POST /v1/admin/requests/{accountId}/approve
 *
 * Approving a signup is the one admin action that can create a second active
 * account, so it is refused outright while MULTI_ACCOUNT_ENABLED is off. The
 * code is returned in clear exactly once: only its hash is stored.
 */
export async function approveRequest(
  request: Request,
  env: Env,
  id: string | undefined,
  deps: AdminDeps = {},
): Promise<Response> {
  const session = await requireSession(request, env, deps);
  requireAdmin(session);
  assertMultiAccountEnabled(env);

  const target = accountId(id);
  const account = await session.store.getById(target);
  if (!account) throw new ApiError(404, 'account_not_found', 'هذا الحساب غير موجود.');
  assertPending(account.state);

  const codes = deps.codes ?? postgresCodes(db(env));
  const issued = await codes.issue(target);
  return json({ ok: true, code: issued.code, expiresAt: issued.expiresAt });
}

/** POST /v1/admin/requests/{accountId}/reject */
export async function rejectRequest(
  request: Request,
  env: Env,
  id: string | undefined,
  deps: AdminDeps = {},
): Promise<Response> {
  const session = await requireSession(request, env, deps);
  requireAdmin(session);
  assertMultiAccountEnabled(env);

  const target = accountId(id);
  const account = await session.store.getById(target);
  if (!account) throw new ApiError(404, 'account_not_found', 'هذا الحساب غير موجود.');
  assertPending(account.state);

  await (deps.admin ?? postgresAdmin(db(env))).reject(target);
  return json({ ok: true });
}
