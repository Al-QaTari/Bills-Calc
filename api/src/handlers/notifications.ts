import { withAccount } from '../db';
import { json, readJsonOptional } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { requireActive, requireSession } from './auth';

/** POST /v1/notifications/read: mark one, several, or all of them as read. */
export async function postMarkRead(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireActive(session);

  const body = await readJsonOptional<{ ids?: unknown }>(request);
  const ids = Array.isArray(body.ids)
    ? body.ids.filter((id): id is string => typeof id === 'string')
    : null;

  const updated = await withAccount(ctx.db(), account.id, async (tx) => {
    if (ids !== null && ids.length > 0) {
      return tx.unsafe<{ id: string }[]>(
        `update notifications set read_at = now()
          where account_id = $1::uuid and read_at is null and id = any($2::uuid[])
          returning id::text as id`,
        [account.id, ids],
      );
    }
    return tx.unsafe<{ id: string }[]>(
      `update notifications set read_at = now()
        where account_id = $1::uuid and read_at is null
        returning id::text as id`,
      [account.id],
    );
  });

  return json({ ok: true, marked: updated.length });
}
