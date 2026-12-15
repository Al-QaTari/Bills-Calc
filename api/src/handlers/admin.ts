import { withAccount, type Sql } from '../db';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { assertMultiAccountEnabled, postgresAccounts } from '../accounts';
import { sendAccountAlert } from '../telegram';
import { CODE_TTL_HOURS, assertCodeTtlHours, generateCode, hashCode, insertCode, requireCodeSecret } from '../codes';
import { cairoStamp, daysLeft, dmy, hoursLeft, ISO_TIMESTAMP_SQL } from '../format';
import { requireAdmin, requireSession } from './auth';

/**
 * Admin actions. He is the only admin, and every action that could create or
 * activate a second account goes through assertMultiAccountEnabled, which is
 * refused until MULTI_ACCOUNT_ENABLED is "1".
 */

function uuidParam(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  }
  return value;
}

async function audit(tx: Sql, actor: string, action: string, target: string): Promise<void> {
  await tx`insert into admin_audit (actor_id, action, target_id) values (${actor}::uuid, ${action}, ${target}::uuid)`;
}

async function issueCode(
  env: Env,
  accountId: string,
  actorId: string,
  action: string,
  ctx: RequestContext,
  ttlHours: number = CODE_TTL_HOURS,
): Promise<{ code: string; ttlHours: number; expiresAt: string }> {
  const code = generateCode();
  const hash = await hashCode(code, accountId, requireCodeSecret(env));
  const row = await withAccount(ctx.db(), actorId, async (tx) => {
    // Serialize reissue per target. The account lock survives until commit,
    // so a second click cannot leave two valid codes.
    const target = await tx`select id from accounts where id = ${accountId}::uuid for update`;
    if (target.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
    const inserted = await insertCode(tx, accountId, hash, ttlHours);
    await audit(tx, actorId, action, accountId);
    return inserted;
  });
  return { code, ttlHours, expiresAt: row.expiresAt };
}

/**
 * What the admin screen gets back after issuing a code: the expiry it actually
 * used, already counted down, so the screen shows "صالح حتى … ويتبقى N يوم"
 * without doing date arithmetic on the client.
 */
function codeIssuedBody(accountId: string, issued: { code: string; ttlHours: number; expiresAt: string }) {
  return json({
    accountId,
    code: issued.code,
    ttlHours: issued.ttlHours,
    expiresAt: issued.expiresAt,
    daysLeft: daysLeft(issued.expiresAt),
    hoursLeft: hoursLeft(issued.expiresAt),
    validUntil: cairoStamp(issued.expiresAt),
  });
}

/** POST /v1/admin/requests/{id}/approve: approve a pending signup and issue its code. */
export async function postApprove(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  assertMultiAccountEnabled(env);
  const accountId = uuidParam(id);

  const state = await withAccount(ctx.db(), session.account.id, async (tx) => {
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

  // Approving issues the default lifetime; the admin can reissue with a longer one.
  const issued = await issueCode(env, accountId, session.account.id, 'request_approved', ctx);
  return codeIssuedBody(accountId, issued);
}

/** POST /v1/admin/requests/{id}/reject */
export async function postReject(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);

  const changed = await withAccount(ctx.db(), session.account.id, async (tx) => {
    const rows = await tx.unsafe<{ id: string }[]>(
      `update accounts set state = 'blocked', blocked = true
        where id = $1::uuid and state = 'pendingApproval'
        returning id::text as id`,
      [accountId],
    );
    if (rows.length > 0) await audit(tx, session.account.id, 'request_rejected', accountId);
    return rows.length > 0;
  });
  if (!changed) throw new ApiError(404, 'request_not_found', 'لا يوجد طلب بهذا الرقم.');
  return json({ ok: true });
}

/**
 * POST /v1/admin/accounts/{id}/code: reissue a code (the old one dies).
 *
 * Body: `{"ttlHours": 168}`, optional. The unit is hours everywhere; the screen's
 * 1 day, 1 week, 1 month, 3 months, 6 months and 1 year are 24, 168, 720, 2160,
 * 4320 and 8760. Omitted means the default 24. Anything under 1 hour or over a
 * year is refused here with an Arabic error.
 */
export async function postIssueCode(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  assertMultiAccountEnabled(env);
  const accountId = uuidParam(id);

  let body: { ttlHours?: unknown } = {};
  // No Content-Length reaches a Worker that has a body: read the body itself.
  {
    body = await readJson<{ ttlHours?: unknown }>(request);
  }
  const ttlHours = assertCodeTtlHours(body.ttlHours);

  const issued = await issueCode(env, accountId, session.account.id, 'code_reissued', ctx, ttlHours);
  return codeIssuedBody(accountId, issued);
}

/** POST /v1/admin/accounts/{id}/suspend */
export async function postSuspend(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);
  if (accountId === session.account.id) {
    throw new ApiError(400, 'cannot_suspend_self', 'لا يمكن إيقاف حسابك أنت.');
  }

  const rows = await withAccount(ctx.db(), session.account.id, async (tx) => {
    const updated = await tx.unsafe<{ id: string }[]>(
      `update accounts
          set state = 'suspended', session_version = session_version + 1
        where id = $1::uuid and state <> 'blocked'
        returning id::text as id`,
      [accountId],
    );
    // Same rule as a logout everywhere: the version bump voids every token, so the
    // rows are marked void too and the device list stops counting them.
    if (updated.length > 0) {
      await tx.unsafe(
        `update sessions set revoked_at = now()
          where account_id = $1::uuid and revoked_at is null`,
        [accountId],
      );
    }
    if (updated.length > 0) await audit(tx, session.account.id, 'account_suspended', accountId);
    return updated;
  });
  if (rows.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  return json({ ok: true });
}

/** POST /v1/admin/accounts/{id}/resume */
export async function postResume(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);

  const rows = await withAccount(ctx.db(), session.account.id, async (tx) => {
    const updated = await tx.unsafe<{ id: string }[]>(
      `update accounts
          set state = case when paid_until is null or paid_until >= current_date then 'active' else 'expired' end
        where id = $1::uuid and state = 'suspended'
        returning id::text as id`,
      [accountId],
    );
    if (updated.length > 0) await audit(tx, session.account.id, 'account_resumed', accountId);
    return updated;
  });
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

  const rows = await withAccount(ctx.db(), session.account.id, async (tx) => {
    const updated = await tx.unsafe<{ id: string }[]>(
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
    );
    if (updated.length > 0) await audit(tx, session.account.id, 'subscription_updated', accountId);
    return updated;
  });
  if (rows.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  return json({ ok: true, paidUntil });
}

/**
 * POST /v1/admin/accounts/{id}/remind: a Telegram reminder to that account about
 * its subscription date. The text is built here from the stored date. An account
 * with no linked chat, or a server with no bot token, answers with its own
 * sentence (409 and 503); nothing is sent in either case.
 */
export async function postRemind(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);
  const target = await postgresAccounts(ctx.db()).getById(accountId);
  if (target === null) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  const text = target.paidUntil
    ? `تذكير من حاسبة أذون الخزانة: ينتهي اشتراكك بتاريخ ${dmy(target.paidUntil)}.`
    : 'تذكير من حاسبة أذون الخزانة: لا يوجد تاريخ اشتراك مسجّل لحسابك.';
  // kind 'account': a renewal reminder is never suppressed by a customer's alert
  // preferences, and it goes through the same guarded send as every other message.
  const sent = await sendAccountAlert(env, target, 'account', text);
  return json({ ok: true, messageId: sent.messageId });
}

/**
 * GET /v1/admin/audit?limit=50&before=<id>: the audit trail, read back.
 *
 * sql/012 made the table write-only: every admin action inserted a row and no
 * grant, policy or route could read one. A log nobody can read is not a trail.
 * This returns the newest rows first, with the actor and the target resolved to
 * their emails so a row says who did what to whom without a second call.
 *
 * `before` is the `id` of the last row of the previous page, and the answer
 * carries `nextBefore` (null at the end), so paging never uses an offset that
 * shifts when a new action lands mid-read. Admin only, enforced twice: here and
 * by the read policy in sql/020.
 */
export async function getAuditLog(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);

  const url = new URL(request.url);
  const rawLimit = Number(url.searchParams.get('limit') ?? '50');
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;
  const beforeRaw = url.searchParams.get('before');
  let before: string | null = null;
  if (beforeRaw !== null && beforeRaw !== '') {
    if (!/^\d{1,18}$/.test(beforeRaw)) {
      throw new ApiError(400, 'invalid_input', 'قيمة before غير صالحة.');
    }
    before = beforeRaw;
  }

  const rows = await withAccount(
    ctx.db(),
    session.account.id,
    (tx) =>
      tx.unsafe<
        {
          id: string;
          action: string;
          happened_at: string;
          actor_id: string;
          actor_email: string;
          target_id: string | null;
          target_email: string | null;
        }[]
      >(
        `select a.id::text as id,
                a.action,
                ${ISO_TIMESTAMP_SQL('a.happened_at')} as happened_at,
                a.actor_id::text as actor_id,
                actor.email as actor_email,
                a.target_id::text as target_id,
                target.email as target_email
           from admin_audit a
           join accounts actor on actor.id = a.actor_id
           left join accounts target on target.id = a.target_id
          where ($1::bigint is null or a.id < $1::bigint)
          order by a.id desc
          limit $2`,
        [before, limit],
      ),
    { retry: true },
  );

  const last = rows[rows.length - 1];
  return json({
    rows: rows.map((row) => ({
      id: row.id,
      action: row.action,
      happenedAt: row.happened_at,
      actorId: row.actor_id,
      actorEmail: row.actor_email,
      targetId: row.target_id,
      targetEmail: row.target_email,
    })),
    // The id to send back as `before`; null means this was the last page.
    nextBefore: rows.length === limit && last ? last.id : null,
  });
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
        sessions_revoked_at: number;
      }[]
    >(
      `select current_user as role,
              session_user as session_role,
              current_setting('row_security') as row_security,
              (select relrowsecurity from pg_class where relname = 'tbill_purchases') as rls_enabled,
              (select relforcerowsecurity from pg_class where relname = 'tbill_purchases') as rls_forced,
              (select count(*)::int from tbill_purchases where deleted_at is null) as visible_bills,
              (select count(*)::int from accounts) as accounts,
              -- Whether migration 003 has run: without this column the snapshot's
              -- session query fails, so it is worth one field to check.
              (select count(*)::int from information_schema.columns
                where table_schema = 'public' and table_name = 'sessions'
                  and column_name = 'revoked_at') as sessions_revoked_at`,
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
    sessionsRevokedAt: Number(row.sessions_revoked_at) > 0,
    isolationEnforced: row.role === 'bills_api' && row.rls_enabled === true,
  });
}
