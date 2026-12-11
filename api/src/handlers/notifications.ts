import { withAccount } from '../db';
import { json } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { requireActive, requireSession } from './auth';

/** POST /v1/notifications/read: mark one, several, or all of them as read. */
export async function postMarkRead(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireActive(session);

  let ids: string[] | null = null;
  const raw = await request.text();
  if (raw.trim().length > 0) {
    const body = JSON.parse(raw) as { ids?: unknown };
    if (Array.isArray(body.ids)) {
      const list = body.ids.filter((id): id is string => typeof id === 'string');
      if (list.length > 0) ids = list;
    }
  }

  const updated = await withAccount(ctx.db(), account.id, async (tx) => {
    if (ids) {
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
