import { withAccount } from '../db';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { requireSession } from './auth';

/**
 * A customer deleting their own account. Permanent and immediate, as the plan
 * says: the row goes, and the bills, sessions, codes and notifications go with
 * it through the foreign keys. His own admin account cannot be deleted here.
 */
export async function postDeleteAccount(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  if (session.account.isAdmin) {
    throw new ApiError(400, 'cannot_delete_admin', 'حساب المدير لا يُحذف من التطبيق.');
  }

  const body = await readJson<{ confirm?: string }>(request);
  if (body.confirm !== 'DELETE') {
    throw new ApiError(400, 'confirm_required', 'اكتب DELETE في حقل التأكيد.');
  }

  await withAccount(ctx.db(), session.account.id, async (tx) => {
    await tx.unsafe(`delete from accounts where id = $1::uuid`, [session.account.id]);
  });

  return json({ ok: true });
}
