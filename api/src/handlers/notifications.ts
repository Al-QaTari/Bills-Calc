import { withAccount } from '../db';
import { ApiError } from '../errors';
import { json, readJsonOptional } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { requireReadable, requireWritable, requireSession } from './auth';
import { bumpSnapshots } from './snapshot';

/** POST /v1/notifications/read: mark one, several, or all of them as read. */
export async function postMarkRead(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireReadable(session);

  const body = await readJsonOptional<{ ids?: unknown }>(request);
  // Row 57: `ids` was filtered to the strings it held and then cast to uuid[], so
  // three shapes reached the "mark everything" branch by accident - `"x"` (not an
  // array), `[]` (an array with nothing in it) and `[123]` (every element dropped
  // by the filter). Each of them marked every unread notification read, which is
  // not something a malformed request may do. The rule now: `ids` absent means
  // mark everything; present means a non-empty array of UUIDs, or a 400.
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let ids: string[] | null = null;
  if (body.ids !== undefined && body.ids !== null) {
    if (!Array.isArray(body.ids)) {
      throw new ApiError(400, 'invalid_input', 'أرسل مصفوفة من معرّفات الإشعارات.');
    }
    if (body.ids.length === 0) {
      throw new ApiError(400, 'invalid_input', 'حدّد إشعارًا واحدًا على الأقل.');
    }
    if (!body.ids.every((id): id is string => typeof id === 'string' && UUID.test(id))) {
      throw new ApiError(400, 'invalid_input', 'معرّف إشعار غير صالح.');
    }
    ids = body.ids as string[];
  }

  const updated = await withAccount(ctx.db(), account.id, async (tx) => {
    // The unread count and the tone of every item are part of the snapshot, so a
    // read that lands here has to retire the copies that still say unread.
    await bumpSnapshots(tx, account.id);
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

/**
 * The switchable preferences, in the one shape the app reads and writes.
 *
 * `security` and `account` are not here on purpose: a new sign-in, a suspension or
 * a renewal reminder are not marketing, and a customer switching them off would be
 * switching off the record of what happened to their own account. They always go.
 */
export function prefsBody(account: { notifyMarket: boolean; notifyMaturity: boolean }) {
  return { market: account.notifyMarket, maturity: account.notifyMaturity };
}

/** GET /v1/account/notifications/prefs */
export async function getNotificationPrefs(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireReadable(session);
  return json(prefsBody(session.account));
}

/**
 * PATCH /v1/account/notifications/prefs
 *
 * Body: `{"market": false}`, `{"maturity": true}`, or both. Anything missing keeps
 * its value, so the app can send one switch at a time. Returns the stored answer,
 * which is what the screen should render - not what was sent.
 */
export async function patchNotificationPrefs(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireReadable(session);

  const body = await readJsonOptional<{ market?: unknown; maturity?: unknown }>(request);
  const wants = (value: unknown, name: string): boolean | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'boolean') {
      throw new ApiError(400, 'invalid_input', `قيمة ${name} يجب أن تكون صحيحًا أو خطأ.`);
    }
    return value;
  };
  const market = wants(body.market, 'market');
  const maturity = wants(body.maturity, 'maturity');
  if (market === null && maturity === null) {
    throw new ApiError(400, 'invalid_input', 'أرسل market أو maturity.');
  }

  const rows = await withAccount(ctx.db(), account.id, async (tx) => {
    // The two switches are served inside the snapshot's notifications block, and
    // this route is one of the writes that never bumped the generation: the screen
    // kept drawing the old switch for twenty seconds after it was flipped.
    await bumpSnapshots(tx, account.id);
    return tx.unsafe<{ notify_market: boolean; notify_maturity: boolean }[]>(
      `update accounts
          set notify_market = coalesce($2::boolean, notify_market),
              notify_maturity = coalesce($3::boolean, notify_maturity)
        where id = $1::uuid
        returning notify_market, notify_maturity`,
      [account.id, market, maturity],
    );
  });
  const row = rows[0];
  if (!row) throw new ApiError(404, 'account_not_found', 'الحساب غير موجود.');
  return json(prefsBody({ notifyMarket: row.notify_market, notifyMaturity: row.notify_maturity }));
}
