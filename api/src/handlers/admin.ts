import { withAccount, type Sql } from '../db';
import { ApiError } from '../errors';
import { json, readJson, readJsonOptional } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { GRACE_DAYS, postgresAccounts } from '../accounts';
import { assertGateOpen, brakeClosed, readGate, readGateInTransaction, writeGate } from '../gate';
import { sendAccountAlert } from '../telegram';
import {
  CODE_TTL_HOURS,
  assertCodeTtlHours,
  assertGrantDays,
  generateCode,
  hashCode,
  requireCodeSecret,
} from '../codes';
import { cairoStamp, daysLeft, dmy, hoursLeft, ISO_TIMESTAMP_SQL } from '../format';
import { requireAdmin, requireSession } from './auth';
import { bumpSnapshots } from './snapshot';

/**
 * Admin actions. He is the only admin, and every action that could create or
 * activate a second account goes through assertGateOpen, which reads the one
 * switch in app_settings (sql/039) and ships closed.
 */

/**
 * The id from the path, in one canonical form.
 *
 * Postgres accepts an upper-case uuid and hands it back lower-case, so every
 * comparison the Worker makes between a path id and a stored id has to happen on
 * the same case. Normalising here fixes all of them at once instead of leaving a
 * check that a capital letter walks straight past.
 */
/**
 * A calendar date that exists: the shape alone let 2026-02-31 through, and
 * Postgres then refused the cast and the caller saw a 500 for what is a typo in
 * a form (row 27).
 */
export function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const stamp = Date.UTC(year!, month! - 1, day!);
  const back = new Date(stamp);
  return (
    back.getUTCFullYear() === year && back.getUTCMonth() === month! - 1 && back.getUTCDate() === day
  );
}

function uuidParam(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  }
  return value.toLowerCase();
}

async function audit(tx: Sql, actor: string, action: string, target: string): Promise<void> {
  await tx`insert into admin_audit (actor_id, action, target_id) values (${actor}::uuid, ${action}, ${target}::uuid)`;
}

/** An action about the deployment rather than about one account: no target row. */
async function auditGlobal(tx: Sql, actor: string, action: string): Promise<void> {
  await tx`insert into admin_audit (actor_id, action) values (${actor}::uuid, ${action})`;
}

async function issueCode(
  env: Env,
  accountId: string,
  actorId: string,
  action: string,
  ctx: RequestContext,
  grantDays: number,
  ttlHours: number = CODE_TTL_HOURS,
): Promise<{ code: string; ttlHours: number; grantDays: number; expiresAt: string }> {
  const code = generateCode();
  const hash = await hashCode(code, accountId, requireCodeSecret(env));
  const row = await withAccount(ctx.db(), actorId, async (tx) => {
    // Serialize reissue per target. The account lock survives until commit,
    // so a second click cannot leave two valid codes.
    //
    // The lock comes first and the snapshot bump second, in this order and in
    // every other admin path: reject, suspend, resume and the subscription edit
    // all lock the accounts row before they bump. Bumping first here meant two
    // admin calls on one account took the same two locks in opposite orders and
    // deadlocked (40P01), which the Worker surfaces as a 500.
    const target = await tx`select id from accounts where id = ${accountId}::uuid for update`;
    if (target.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
    // The code, its expiry and the client's state are all in the admin's snapshot,
    // and the customer's own snapshot carries the state the grant produces. Both
    // copies are retired here, in the transaction that made the change.
    await bumpSnapshots(tx, accountId, actorId);
    const rows = await tx.unsafe<{ id: string; expires_at: string }[]>(
      `select id, expires_at from issue_code_for($1::uuid, $2, $3::int, $4::int)`,
      [accountId, hash, ttlHours, grantDays],
    );
    const inserted = rows[0];
    if (!inserted) throw new ApiError(500, 'code_issue_failed', 'تعذّر إصدار الكود.');
    await audit(tx, actorId, action, accountId);
    return { expiresAt: inserted.expires_at };
  });
  return { code, ttlHours, grantDays, expiresAt: row.expiresAt };
}

/**
 * What the admin screen gets back after issuing a code: the expiry it actually
 * used, already counted down, so the screen shows "صالح حتى … ويتبقى N يوم"
 * without doing date arithmetic on the client.
 */
function codeIssuedBody(
  accountId: string,
  issued: { code: string; ttlHours: number; grantDays: number; expiresAt: string },
) {
  return json({
    accountId,
    code: issued.code,
    ttlHours: issued.ttlHours,
    grantDays: issued.grantDays,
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
  await assertGateOpen(ctx.db(), env);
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

  // Approving issues the first code, and that code carries the grant: an account
  // never becomes active without a paid_until. The length is his choice, so it is
  // read from the body and refused when it is missing rather than assumed. The
  // code's own lifetime is one hour and is not a field any more; a body that still
  // carries `ttlHours` is read and ignored, so an older app keeps working.
  const body = await readJsonOptional<{ grantDays?: unknown; ttlHours?: unknown }>(request);
  const grantDays = assertGrantDays(body.grantDays);
  const ttlHours = assertCodeTtlHours(body.ttlHours);
  const issued = await issueCode(env, accountId, session.account.id, 'request_approved', ctx, grantDays, ttlHours);
  return codeIssuedBody(accountId, issued);
}

/** POST /v1/admin/requests/{id}/reject */
export async function postReject(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);

  const changed = await withAccount(ctx.db(), session.account.id, async (tx) => {
    const rows = await tx.unsafe<{ id: string }[]>(
      `update accounts
          set state_before_block = state, state = 'blocked', blocked = true
        where id = $1::uuid and state = 'pendingApproval'
        returning id::text as id`,
      [accountId],
    );
    if (rows.length > 0) {
      await audit(tx, session.account.id, 'request_rejected', accountId);
      await bumpSnapshots(tx, accountId, session.account.id);
    }
    return rows.length > 0;
  });
  if (!changed) throw new ApiError(404, 'request_not_found', 'لا يوجد طلب بهذا الرقم.');
  return json({ ok: true });
}

/**
 * POST /v1/admin/accounts/{id}/code: reissue a code (the old one dies).
 *
 * Body: `{"grantDays": 90}`, the subscription length, required. A code lives one
 * hour - his decision, 24 December - so there is no lifetime field any more; an
 * older app that still sends `ttlHours` is read and ignored rather than refused.
 */
export async function postIssueCode(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  await assertGateOpen(ctx.db(), env);
  const accountId = uuidParam(id);

  let body: { ttlHours?: unknown; grantDays?: unknown } = {};
  // No Content-Length reaches a Worker that has a body: read the body itself.
  {
    body = await readJson<{ ttlHours?: unknown; grantDays?: unknown }>(request);
  }
  const ttlHours = assertCodeTtlHours(body.ttlHours);
  const grantDays = assertGrantDays(body.grantDays);

  const issued = await issueCode(env, accountId, session.account.id, 'code_reissued', ctx, grantDays, ttlHours);
  return codeIssuedBody(accountId, issued);
}

/** POST /v1/admin/accounts/{id}/suspend */
export async function postSuspend(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);
  // Both sides are lower-case now (uuidParam), so a capitalised id in the path
  // can no longer be used to suspend the account making the call.
  if (accountId === session.account.id) {
    throw new ApiError(400, 'cannot_suspend_self', 'لا يمكن إيقاف حسابك أنت.');
  }

  const rows = await withAccount(ctx.db(), session.account.id, async (tx) => {
    // The state it interrupted is kept, the way a block keeps its own (062): resume
    // then has something to restore instead of guessing from `paid_until`. A second
    // suspend on an already suspended row must not overwrite the original state
    // with 'suspended', so that case keeps what is already recorded.
    const updated = await tx.unsafe<{ id: string }[]>(
      `update accounts
          set state = 'suspended',
              state_before_suspend = case
                when state = 'suspended' then state_before_suspend
                else state
              end,
              session_version = session_version + 1
        where id = $1::uuid and state <> 'blocked'
        returning id::text as id`,
      [accountId],
    );
    // Same rule as a logout everywhere: the version bump voids every token, so the
    // rows are marked void too and the device list stops counting them.
    if (updated.length > 0) {
      // A narrow security-definer function, not a policy exemption: the suspend
        // route needs to void one named account's sessions, and nothing else in
        // the Worker needs to see them (sql/027).
        await tx.unsafe(`select revoke_account_sessions($1::uuid)`, [accountId]);
    }
    if (updated.length > 0) {
      await audit(tx, session.account.id, 'account_suspended', accountId);
      // The customer's state and the admin's client list both changed.
      await bumpSnapshots(tx, accountId, session.account.id);
    }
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
  // Resuming puts a customer back to work, so it is an activation path like
  // approving and issuing a code: refused while the customer surface is closed.
  if (accountId !== session.account.id) await assertGateOpen(ctx.db(), env);

  const rows = await withAccount(ctx.db(), session.account.id, async (tx) => {
    // What the suspension interrupted, when it was recorded (066). The date rule is
    // the fallback for a row suspended before that column existed, and it now reads
    // the same way `effectiveState` does: no date at all is a signup that was never
    // approved, so it comes back pending rather than active, and a customer inside
    // the grace month comes back active - writing 'expired' there is what read as
    // read-only and threw the rest of the grace away.
    const updated = await tx.unsafe<{ id: string }[]>(
      `update accounts
          set state = coalesce(
                        state_before_suspend,
                        case
                          when paid_until is null then 'pendingApproval'
                          when paid_until + $2::int >= current_date then 'active'
                          else 'expired'
                        end
                      ),
              state_before_suspend = null
        where id = $1::uuid and state = 'suspended'
        returning id::text as id`,
      [accountId, GRACE_DAYS],
    );
    if (updated.length > 0) {
      await audit(tx, session.account.id, 'account_resumed', accountId);
      await bumpSnapshots(tx, accountId, session.account.id);
    }
    return updated;
  });
  if (rows.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود أو ليس موقوفًا.');
  return json({ ok: true });
}

/**
 * POST /v1/admin/accounts/{id}/block: the permanent one.
 *
 * Until now `blocked` could only be set while rejecting a pending request, so a
 * customer who was already inside could be suspended and resumed but never blocked.
 * Suspend is the reversible hold; this is the one that also refuses the account at
 * sign-in (auth.ts, the state check) and keeps the email from signing up again.
 *
 * The version bump and the session revoke are the same pair the suspend route uses:
 * the block has to end the sessions that are already open, not wait for them to
 * expire.
 */
export async function postBlock(
  request: Request,
  env: Env,
  id: string,
  ctx: RequestContext,
): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);
  if (accountId === session.account.id) {
    throw new ApiError(400, 'cannot_block_self', 'لا يمكن حظر حسابك أنت.');
  }

  const rows = await withAccount(ctx.db(), session.account.id, async (tx) => {
    const updated = await tx.unsafe<{ id: string }[]>(
      `update accounts
          set state_before_block = state,
              state = 'blocked',
              blocked = true,
              session_version = session_version + 1
        where id = $1::uuid and is_admin = false and state <> 'blocked'
        returning id::text as id`,
      [accountId],
    );
    if (updated.length > 0) {
      await tx.unsafe(`select revoke_account_sessions($1::uuid)`, [accountId]);
      await audit(tx, session.account.id, 'account_blocked', accountId);
      await bumpSnapshots(tx, accountId, session.account.id);
    }
    return updated;
  });
  if (rows.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود أو محظور بالفعل.');
  return json({ ok: true });
}

/**
 * POST /v1/admin/accounts/{id}/unblock: undo a block.
 *
 * It exists because blocking is otherwise a decision he cannot take back without
 * editing the database by hand, and a mis-tap would cost a paying customer his
 * account for good. It does not weaken the block: only the admin can call it, it is
 * audited, and it asks the gate the same question every other activation path asks.
 *
 * It restores the state the block interrupted (sql/062) rather than guessing from
 * the date: a rejected request goes back to the waiting list, a suspended customer
 * comes back suspended, and a customer inside the grace month keeps the rest of it.
 * Only a row blocked before 062 has nothing recorded, and for that one the fallback
 * is the date - 'active', and the grace month decides - or the waiting list when the
 * row carries no date at all, because a row with no date was never approved.
 */
export async function postUnblock(
  request: Request,
  env: Env,
  id: string,
  ctx: RequestContext,
): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);
  // Unblocking can put an account back into the app, so it is an activation path
  // and it asks the gate the same question every other one asks. His own row is
  // exempt for the same reason it is exempt everywhere: it cannot be blocked.
  if (accountId !== session.account.id) await assertGateOpen(ctx.db(), env);

  const rows = await withAccount(ctx.db(), session.account.id, async (tx) => {
    const updated = await tx.unsafe<{ id: string }[]>(
      `update accounts
          set blocked = false,
              state = coalesce(
                        state_before_block,
                        case when paid_until is null then 'pendingApproval' else 'active' end
                      ),
              state_before_block = null
        where id = $1::uuid and state = 'blocked'
        returning id::text as id`,
      [accountId],
    );
    if (updated.length > 0) {
      await audit(tx, session.account.id, 'account_unblocked', accountId);
      await bumpSnapshots(tx, accountId, session.account.id);
    }
    return updated;
  });
  if (rows.length === 0) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود أو ليس محظورًا.');
  return json({ ok: true });
}

/** PATCH /v1/admin/accounts/{id}/subscription */
export async function patchSubscription(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);
  // Re-dating an account is an activation path, so it goes through the same guard
  // as every other one. His own row is not a second account: without that
  // exemption the guard would lock him out of his own subscription date.
  if (accountId !== session.account.id) await assertGateOpen(ctx.db(), env);
  const body = await readJson<{ paidUntil?: string | null }>(request);

  // Clearing a customer's date would leave an active account with nothing to
  // lapse, which effectiveState now reads as read-only - but the honest answer is
  // to refuse the edit rather than leave a row that cannot be reasoned about
  // (row 42). His own row keeps its null: that is how the operator is exempt.
  if ((body.paidUntil === null || body.paidUntil === undefined) && accountId !== session.account.id) {
    throw new ApiError(400, 'invalid_input', 'تاريخ الاشتراك مطلوب لحساب عميل.');
  }

  let paidUntil: string | null = null;
  if (body.paidUntil !== null && body.paidUntil !== undefined) {
    if (typeof body.paidUntil !== 'string' || !isRealDate(body.paidUntil)) {
      throw new ApiError(400, 'invalid_input', 'تاريخ الاشتراك غير صالح.');
    }
    paidUntil = body.paidUntil;
  }

  const rows = await withAccount(ctx.db(), session.account.id, async (tx) => {
    // 036: the renewal log records who moved the date and by how much, and the
    // reason says this was an admin edit rather than a code claim.
    await tx.unsafe(`select set_config('app.subscription_reason', 'admin_patch', true)`);
    const updated = await tx.unsafe<{ id: string }[]>(
      `update accounts
          set paid_until = $2::date,
              state = case
                        when state = 'blocked' then 'blocked'
                        when state = 'suspended' then 'suspended'
                        -- A pending account is activated by claiming its code,
                        -- never by an edit to its date. Without this line a date
                        -- alone turned an unapproved request into a live account,
                        -- which is the whole point of the guard above.
                        when state = 'pendingApproval' then 'pendingApproval'
                        when $2::date is null or $2::date >= current_date then 'active'
                        else 'expired'
                      end
        where id = $1::uuid
        returning id::text as id`,
      [accountId, paidUntil],
    );
    if (updated.length > 0) {
      await audit(tx, session.account.id, 'subscription_updated', accountId);
      await bumpSnapshots(tx, accountId, session.account.id);
      // 037: the customer is told, in the app, that his subscription was extended.
      // Security definer, because this transaction belongs to the admin and the
      // notifications policy is owner-only.
      await tx.unsafe(`select notify_subscription_extended_once($1::uuid, $2::date)`, [accountId, paidUntil]);
    }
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
/**
 * What the purge is about to remove, table by table.
 *
 * Read through `purge_account_counts` (sql/067) and not with a plain select: the
 * transaction below carries the ADMIN's app.account_id, and seven of these nine
 * tables no longer give the admin an exemption in their policy (002, 011, 015, 026,
 * 027). Counting them here returned zero for every row the cascade was about to
 * delete, so the panel said a purge removed nothing while it removed everything.
 * The function is security definer and sees the rows the policies hide from the
 * admin, which is what a report of what the admin just deleted needs.
 */
async function purgeCounts(tx: Sql, accountId: string): Promise<Record<string, number>> {
  // Asked in its own statement, on purpose. A `case when to_regprocedure(...) is
  // null ... else purge_account_counts(...)` does not work: Postgres resolves the
  // function name when the statement is parsed, before the case is evaluated, so on
  // a database that has not run 067 yet the whole purge threw "function
  // purge_account_counts(uuid) does not exist" and deleted nothing.
  const present = await tx.unsafe<{ present: boolean }[]>(
    `select to_regprocedure('purge_account_counts(uuid)') is not null as present`,
  );
  if (present[0]?.present !== true) return {};
  const rows = await tx.unsafe<{ counts: Record<string, number> | null }[]>(
    `select purge_account_counts($1::uuid) as counts`,
    [accountId],
  );
  return rows[0]?.counts ?? {};
}

/**
 * POST /v1/admin/accounts/{id}/purge: delete a customer and everything he owns.
 *
 * One transaction, no undo. The admin types the account's display name and the
 * name has to match exactly, character for character, before anything is deleted:
 * this is the one action in the panel that cannot be taken back, and a mis-tap on
 * a row must not be enough to end a customer's ledger.
 *
 * The owner's own account is refused here and not only in the screen - the screen
 * can be bypassed with a request, this cannot. The audit row is written with no
 * target_id, because that column is a foreign key to the row being deleted and
 * would vanish with it; the id stays in the action text so the deletion is still
 * answerable later.
 */
export async function postPurgeAccount(
  request: Request,
  env: Env,
  id: string,
  ctx: RequestContext,
): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const accountId = uuidParam(id);
  if (accountId === session.account.id) {
    throw new ApiError(400, 'cannot_delete_self', 'لا يمكن حذف حسابك أنت.');
  }

  const body = await readJson<{ confirm?: string }>(request);
  const typed = (body?.confirm ?? '').trim();

  const result = await withAccount(ctx.db(), session.account.id, async (tx) => {
    const rows = await tx.unsafe<{ name: string; is_admin: boolean }[]>(
      `select name, is_admin from accounts where id = $1::uuid for update`,
      [accountId],
    );
    const target = rows[0];
    if (!target) return null;
    if (target.is_admin) {
      throw new ApiError(400, 'cannot_delete_admin', 'حساب المدير لا يُحذف.');
    }
    if (typed !== target.name.trim()) {
      throw new ApiError(400, 'confirm_name_mismatch', 'اكتب اسم الحساب كما هو بالضبط.');
    }
    const removed = await purgeCounts(tx, accountId);
    await tx.unsafe(
      `insert into admin_audit (actor_id, action, target_id) values ($1::uuid, $2, null)`,
      [session.account.id, `account_purged:${accountId}`],
    );
    await tx.unsafe(`delete from accounts where id = $1::uuid and is_admin = false`, [accountId]);
    return { name: target.name, removed };
  });

  if (!result) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  return json({ ok: true, name: result.name, removed: result.removed });
}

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
  let sent: { sent: boolean; messageId: number | null };
  try {
    sent = await sendAccountAlert(env, target, 'account', text);
  } catch (error) {
    // Item 7(d): a reminder that could not be delivered is a problem on that
    // account, so it leaves a row for the admin to see - once a day, however many
    // times he presses the button.
    if (error instanceof ApiError) {
      const key = `remind-problem:${target.id}:${new Date().toISOString().slice(0, 10)}`;
      try {
        await ctx.db().unsafe(
          `select write_notification($1::uuid, 'account', $2, $3, $4)`,
          [target.id, 'تعذّر إرسال تذكير تيليجرام', error.message, key],
        );
      } catch {
        /* the row is a note, not the answer */
      }
    }
    throw error;
  }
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

/**
 * GET /v1/admin/gate: the customer surface switch, what moved it, and who it
 * would lock out. Admin only.
 *
 * `open` is the truth the API will act on next, not what a row happens to say:
 * a brake in the deployment, a missing row and an unreadable table all answer
 * `open: false` with the reason in `source`.
 */
export async function getGate(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const gate = await readGate(ctx.db(), env);

  const rows = await withAccount(
    ctx.db(),
    session.account.id,
    (tx) =>
      tx.unsafe<{ customers: number; active: number; pending: number }[]>(
        `select (count(*) filter (where not is_admin))::int as customers,
                (count(*) filter (where not is_admin and state = 'active'))::int as active,
                (count(*) filter (where not is_admin and state = 'pendingApproval'))::int as pending
           from accounts`,
      ),
    { retry: true },
  );
  const counts = rows[0] ?? { customers: 0, active: 0, pending: 0 };

  return json({
    open: gate.open,
    source: gate.source,
    updatedAt: gate.updatedAt,
    updatedBy: gate.updatedBy,
    brake: brakeClosed(env),
    customers: Number(counts.customers),
    activeCustomers: Number(counts.active),
    pendingRequests: Number(counts.pending),
    effect: gate.open
      ? 'الحسابات الإضافية مفتوحة: كل حساب موافق عليه وله جلسة صالحة يقدر يشتغل.'
      : 'الحسابات الإضافية مقفولة: مفيش حساب غير حسابك يقدر يدخل أو يكمّل.',
  });
}

/**
 * POST /v1/admin/gate: open or close the customer surface. `{"open": true}` or
 * `{"open": false}`, nothing else.
 *
 * This is the switch, in one call, and it is reversible in the other one: the
 * database row moves, every request after it reads the new value, and no deploy
 * is involved either way. Closing it locks customers out on their next request
 * and touches none of their data; opening it lets them back in with the session
 * they already hold, unless its seven days ran out while the surface was shut.
 *
 * The audit row says who moved it and when, because "the customers stopped
 * working" is a question that must have an answer.
 */
export async function postGate(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const body = await readJson<{ open?: unknown }>(request);
  if (typeof body.open !== 'boolean') {
    throw new ApiError(400, 'invalid_input', 'حدّد الحالة المطلوبة: open: true أو open: false.');
  }
  const open: boolean = body.open;

  const next = await withAccount(ctx.db(), session.account.id, async (tx) => {
    await writeGate(tx, env, open, session.account.id);
    await auditGlobal(tx, session.account.id, open ? 'gate_opened' : 'gate_closed');
    // The admin's snapshot carries the flag the panel draws from, so a copy cached
    // before the flip would keep showing the old state for its twenty seconds. The
    // bump retires every copy built before this point, including one a concurrent
    // read is about to store - and it runs after the commit, never before it.
    await bumpSnapshots(tx, session.account.id);
    return readGateInTransaction(tx, env);
  });

  return json({
    open: next.open,
    source: next.source,
    updatedAt: next.updatedAt,
    updatedBy: next.updatedBy,
    brake: brakeClosed(env),
  });
}
