import { withAccount } from '../db';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { requireReadable, requireSession } from './auth';
import { verifyGoogleIdToken } from '../google';
import { cacheBumpGeneration } from '../redis';

/**
 * POST /v1/account/consent: خ٠١ — the owner accepted the privacy notice.
 *
 * The first acceptance wins: a second call keeps the original time, so the
 * record says when he agreed, not when the app last asked.
 */
export async function postConsent(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const body = await readJson<{ accepted?: unknown }>(request);
  if (body?.accepted !== true) {
    throw new ApiError(400, 'consent_required', 'لا يمكن تسجيل موافقة بدون قبول صريح.');
  }
  const consentAt = await session.store.recordConsent(session.account.id);
  // The acceptance is in the snapshot (and it is what moves a pending account's
  // screen on), so the copy built before it has to go. The store commits inside
  // its own transaction and takes no env, so the bump is made here - after that
  // commit, which is the order that matters.
  await cacheBumpGeneration(env, session.account.id);
  return json({ ok: true, consentAt });
}

/**
 * A customer deleting their own account. Permanent and immediate, as the plan
 * says: the row goes, and the bills, sessions, codes and notifications go with
 * it through the foreign keys. His own admin account cannot be deleted here.
 */
export async function postDeleteAccount(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  // Deleting is refused to a suspended or blocked account: a suspension is a billing
  // or conduct hold, and it is not the moment to let someone destroy the ledger he
  // may be disputing. He can still take a copy out - see the export below - because
  // his records are his. A lapsed (read-only) customer may delete: the data is his
  // and the subscription has nothing to do with that right.
  requireReadable(session);
  if (session.account.isAdmin) {
    throw new ApiError(400, 'cannot_delete_admin', 'حساب المدير لا يُحذف من التطبيق.');
  }

  const body = await readJson<{ confirm?: string; idToken?: unknown }>(request);
  if (body?.confirm !== 'DELETE') {
    throw new ApiError(400, 'confirm_required', 'اكتب DELETE في حقل التأكيد.');
  }
  // A session token and the word DELETE are not enough to destroy an account:
  // a stolen session must not be able to do it. The caller proves the Google
  // account again, and it has to be the same one this session belongs to.
  if (typeof body.idToken !== 'string' || body.idToken.trim() === '') {
    throw new ApiError(400, 'id_token_missing', 'أعد تسجيل الدخول بجوجل لتأكيد الحذف.');
  }
  const identity = await verifyGoogleIdToken(body.idToken, { clientId: env.GOOGLE_CLIENT_ID });
  if (identity.sub !== session.account.googleSub) {
    throw new ApiError(403, 'wrong_account', 'رمز جوجل هذا لا يخص صاحب الحساب.');
  }

  await withAccount(ctx.db(), session.account.id, async (tx) => {
    await tx.unsafe(`delete from accounts where id = $1::uuid`, [session.account.id]);
  });

  await cacheBumpGeneration(env, session.account.id);
  return json({ ok: true });
}

/** Export account-owned records only, never authentication secrets. */
export async function getAccountExport(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  // The opposite of the delete beside it, on purpose: a suspended or blocked account
  // may still export everything it owns. A suspension is a billing or conduct hold,
  // not a reason to keep a customer away from his own records, and refusing the copy
  // is what would make a dispute impossible to argue. A pending account never gets
  // here with a session worth having, so this stays a session check.
  const account = (await requireSession(request, env, ctx)).account;
  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    const profile = await tx`select id, google_sub, email, name, state, paid_until,
      is_admin, blocked, telegram_chat_id, created_at, last_login_at, consent_at
      from accounts where id = ${account.id}::uuid`;
    const bills = await tx`select * from tbill_purchases where account_id = ${account.id}::uuid order by created_on, id`;
    const sessions = await tx`select user_agent, created_at, last_seen_at, revoked_at
      from sessions where account_id = ${account.id}::uuid order by created_at, id`;
    const notifications = await tx`select category, title, subtitle, created_at, read_at
      from notifications where account_id = ${account.id}::uuid order by created_at, id`;
    const accessCodeHistory = await tx`select issued_at, expires_at, used_at, revoked_at, attempts
      from access_codes where account_id = ${account.id}::uuid order by issued_at, id`;
    const deletedBills = await tx`select bill_id, deleted_at, row_data from deleted_bill_exports
      where account_id = ${account.id}::uuid order by deleted_at, bill_id`;
    return { account: profile[0] ?? null, bills, sessions, notifications, accessCodeHistory, deletedBills };
  }, { retry: true });
  return json({ version: 1, ...result }, {
    headers: {
      'cache-control': 'no-store',
      'content-disposition': 'attachment; filename="bills-account.json"',
    },
  });
}
