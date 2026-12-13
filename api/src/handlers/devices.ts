import { withAccount } from '../db';
import type { Env } from '../env';
import { ApiError } from '../errors';
import { ISO_TIMESTAMP_SQL } from '../format';
import { json } from '../http';
import type { RequestContext } from '../request-context';
import { requireSession } from './auth';

export async function getDevices(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const { account, claims } = await requireSession(request, env, ctx);
  const devices = await withAccount(ctx.db(), account.id, tx => tx.unsafe(
    `select id::text as id, user_agent as "userAgent", id = $2::uuid as current,
        ${ISO_TIMESTAMP_SQL('last_seen_at')} as "lastSeenAt"
      from sessions where account_id = $1::uuid and revoked_at is null
        and created_at > now() - interval '7 days' order by last_seen_at desc`,
    [account.id, claims.sid],
  ));
  return json({ devices });
}

export async function deleteDevice(request: Request, env: Env, ctx: RequestContext, id: string): Promise<Response> {
  const { account } = await requireSession(request, env, ctx);
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new ApiError(404, 'device_not_found', 'الجلسة غير موجودة.');
  }
  const revoked = await withAccount(ctx.db(), account.id, tx => tx`
    update sessions set revoked_at = now()
    where account_id = ${account.id}::uuid and id = ${id}::uuid and revoked_at is null
    returning id`);
  if (revoked.length === 0) throw new ApiError(404, 'device_not_found', 'الجلسة غير موجودة.');
  return json({ ok: true });
}
