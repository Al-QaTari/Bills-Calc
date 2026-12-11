import { withAccount } from '../db';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { assertMultiAccountEnabled } from '../accounts';
import { CODE_TTL_HOURS, generateCode, hashCode } from '../codes';
import { requireSession, type Session } from './auth';

/**
 * Admin actions. He is the only admin, and every action that could create or
 * activate a second account goes through assertMultiAccountEnabled, which is
 * refused until MULTI_ACCOUNT_ENABLED is "1".
 */

function requireAdmin(session: Session): void {
  if (!session.account.isAdmin) {
    throw new ApiError(403, 'not_admin', 'هذا الإجراء للمدير فقط.');
  }
}

function uuidParam(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  }
  return value;
}

async function issueCode(
  env: Env,
  accountId: string,
  ctx: RequestContext,
): Promise<{ code: string; expiresAt: string }> {
  const code = generateCode();
  const hash = await hashCode(code, accountId, env.SESSION_SECRET);
  const result = await withAccount(ctx.db(), accountId, async (tx) => {
    await tx.unsafe(
      `update access_codes set revoked_at = now()
        where account_id = $1::uuid and used_at is null and revoked_at is null`,
      [accountId],
    );
    const rows = await tx.unsafe<{ expires_at: string }[]>(
      `insert into access_codes (account_id, code_hash, expires_at)
       values ($1::uuid, $2, now() + ($3 || ' hours')::interval)
       returning expires_at::text as expires_at`,
      [accountId, hash, String(CODE_TTL_HOURS)],
    );
    const row = rows[0];
    if (!row) throw new ApiError(500, 'code_issue_failed', 'تعذّر إصدار الكود.');
    return row;
  });
  return { code, expiresAt: result.expires_at };
}

/** POST /v1/admin/requests/{id}/approve: approve a pending signup and issue its code. */
export async function postApprove(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  assertMultiAccountEnabled(env);
  const accountId = uuidParam(id);

  const state = await withAccount(ctx.db(), accountId, async (tx) => {
    const rows = await tx.unsafe<{ state: string }[]>(
      `select state from accounts where id = $1::uuid`,
      [accountId],
    );
    return rows[0]?.state ?? null;
  });
  if (state === null) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  if (state !== 'pendingApproval') {
    throw new ApiError(409, 'not_pending', 'هذا الحساب ليس في قائمة الانتظار.');
  }

  const issued = await issueCode(env, accountId, ctx);
  return json({ accountId, code: issued.code, expiresAt: issued.expiresAt });
}

/** POST /v1/admin/requests/{id}/reject */
export async function postReject(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);

  const changed = await withAccount(ctx.db(), accountId, async (tx) => {
    const rows = await tx.unsafe<{ id: string }[]>(
      `update accounts set state = 'blocked', blocked = true
        where id = $1::uuid and state = 'pendingApproval'
        returning id::text as id`,
      [accountId],
    );
    return rows.length > 0;
  });
  if (!changed) throw new ApiError(404, 'request_not_found', 'لا يوجد طلب بهذا الرقم.');
  return json({ ok: true });
}

/** POST /v1/admin/accounts/{id}/code: reissue a code (the old one dies). */
export async function postIssueCode(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  assertMultiAccountEnabled(env);
  const accountId = uuidParam(id);
  const issued = await issueCode(env, accountId, ctx);
  return json({ accountId, code: issued.code, expiresAt: issued.expiresAt });
}

/** POST /v1/admin/accounts/{id}/suspend */
export async function postSuspend(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);
  if (accountId === session.account.id) {
    throw new ApiError(400, 'cannot_suspend_self', 'لا يمكن إيقاف حسابك أنت.');
  }

  const rows = await withAccount(ctx.db(), accountId, async (tx) =>
    tx.unsafe<{ id: string }[]>(
      `update accounts
          set state = 'suspended', session_version = session_version + 1
        where id = $1::uuid and state <> 'blocked'
        returning id::text as id`,
      [accountId],
    ),
  );
  if (rows.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  return json({ ok: true });
}

/** POST /v1/admin/accounts/{id}/resume */
export async function postResume(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);

  const rows = await withAccount(ctx.db(), accountId, async (tx) =>
    tx.unsafe<{ id: string }[]>(
      `update accounts
          set state = case when paid_until is null or paid_until >= current_date then 'active' else 'expired' end
        where id = $1::uuid and state = 'suspended'
        returning id::text as id`,
      [accountId],
    ),
  );
  if (rows.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود أو ليس موقوفًا.');
  return json({ ok: true });
}

/** PATCH /v1/admin/accounts/{id}/subscription */
export async function patchSubscription(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);
  const body = await readJson<{ paidUntil?: string | null }>(request);

  let paidUntil: string | null = null;
  if (body.paidUntil !== null && body.paidUntil !== undefined) {
    if (typeof body.paidUntil !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.paidUntil)) {
      throw new ApiError(400, 'invalid_input', 'تاريخ الاشتراك غير صالح.');
    }
    paidUntil = body.paidUntil;
  }

  const rows = await withAccount(ctx.db(), accountId, async (tx) =>
    tx.unsafe<{ id: string }[]>(
      `update accounts
          set paid_until = $2::date,
              state = case
                        when state = 'blocked' then 'blocked'
                        when state = 'suspended' then 'suspended'
                        when $2::date is null or $2::date >= current_date then 'active'
                        else 'expired'
                      end
        where id = $1::uuid
        returning id::text as id`,
      [accountId, paidUntil],
    ),
  );
  if (rows.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  return json({ ok: true, paidUntil });
}

/** POST /v1/admin/accounts/{id}/remind: Telegram reminder, phase 2. */
export async function postRemind(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  uuidParam(id);
  throw new ApiError(501, 'not_implemented', 'تنبيهات تيليجرام لم تُبنَ بعد.');
}

/**
 * GET /v1/admin/db: which database role the Worker is actually using, and
 * whether row-level security is really on for it.
 *
 * This exists because the isolation guarantee depends on the connection string
 * belonging to `bills_api` and not to the table owner, and that is not something
 * to take on trust from a dashboard field. Read-only, admin only, no customer data.
 */
export async function getDbDiagnostics(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);

  const rows = await withAccount(ctx.db(), session.account.id, async (tx) =>
    tx.unsafe<
      {
        role: string;
        session_role: string;
        row_security: string;
        rls_enabled: boolean | null;
        rls_forced: boolean | null;
        visible_bills: number;
        accounts: number;
      }[]
    >(
      `select current_user as role,
              session_user as session_role,
              current_setting('row_security') as row_security,
              (select relrowsecurity from pg_class where relname = 'tbill_purchases') as rls_enabled,
              (select relforcerowsecurity from pg_class where relname = 'tbill_purchases') as rls_forced,
              (select count(*)::int from tbill_purchases) as visible_bills,
              (select count(*)::int from accounts) as accounts`,
    ),
  );

  const row = rows[0];
  if (!row) throw new ApiError(500, 'db_probe_failed', 'تعذّر قراءة حالة القاعدة.');
  return json({
    role: row.role,
    sessionRole: row.session_role,
    rowSecurity: row.row_security,
    rlsEnabled: row.rls_enabled,
    rlsForced: row.rls_forced,
    visibleBills: row.visible_bills,
    accounts: row.accounts,
    isolationEnforced: row.role === 'bills_api' && row.rls_enabled === true,
  });
}
