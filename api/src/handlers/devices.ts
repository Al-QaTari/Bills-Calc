import { withAccount } from '../db';
import type { Env } from '../env';
import { ApiError } from '../errors';
import { ISO_TIMESTAMP_SQL } from '../format';
import { json } from '../http';
import type { RequestContext } from '../request-context';
import { requireSession } from './auth';
import { bumpSnapshots } from './snapshot';

/**
 * The device list, one row per device.
 *
 * A session row knows a browser string and, since 034, a device id the app
 * generates once per install. Grouping by the browser string alone made two phones
 * of the same model one entry, so the list could not tell the customer which of two
 * identical rows to end. Grouping by the device id fixes that, and a row that has
 * no device id - an app that has not shipped the header yet - falls back to its
 * user-agent string, which is what the list showed before.
 */
export async function getDevices(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const { account, claims } = await requireSession(request, env, ctx);
  const devices = await withAccount(ctx.db(), account.id, tx => tx.unsafe(
    `select coalesce(device_id, nullif(btrim(user_agent), ''), 'unknown') as "deviceId",
        count(*)::int as "sessions",
        bool_or(id = $2::uuid) as current,
        -- The caller's own session wins the tie, so the row the app is holding is
        -- the id it sees for its own device.
        (array_agg(id::text order by (id = $2::uuid) desc, last_seen_at desc))[1] as id,
        (array_agg(user_agent order by last_seen_at desc))[1] as "userAgent",
        max(${ISO_TIMESTAMP_SQL('last_seen_at')}) as "lastSeenAt"
      from sessions
     where account_id = $1::uuid and revoked_at is null
       and created_at > now() - interval '7 days'
     group by 1
     order by "lastSeenAt" desc`,
    [account.id, claims.sid],
  ));
  return json({ devices });
}

/**
 * End a device: every live session that device has.
 *
 * The path segment is the device key and nothing else. It used to mean a session id
 * unless `?device=` was present, which gave one path two meanings and left the
 * obvious call unable to end a device at all. No client had shipped, so the plain
 * contract replaced it: `DELETE /v1/account/devices/{deviceId}` ends the device, and
 * signing out (`POST /v1/auth/logout`) is the only way to end a single session.
 * There is deliberately no route that ends one arbitrary session by id - that would
 * be a second way to do the same thing with more room to get it wrong.
 *
 * The key is whatever the list showed: `device_id` when the app sent `X-Device-Id`
 * at sign-in, otherwise the trimmed browser string, otherwise "unknown" (034). The
 * router percent-decodes the segment, so a browser-string key with a slash in it
 * ("Dart/3.5") works as a path segment.
 */
export async function deleteDevice(
  request: Request,
  env: Env,
  ctx: RequestContext,
  deviceId: string,
): Promise<Response> {
  const { account } = await requireSession(request, env, ctx);

  const wanted = deviceId.trim();
  if (wanted === '') throw new ApiError(400, 'device_required', 'معرّف الجهاز مطلوب.');

  const revoked = await withAccount(ctx.db(), account.id, async (tx) => {
    // The device count and the sign-in list live in the snapshot's notifications
    // block, so ending a device has to retire the copy that still counts it.
    await bumpSnapshots(tx, account.id);
    return tx.unsafe<{ id: string }[]>(
      `update sessions set revoked_at = now()
        where account_id = $1::uuid and revoked_at is null
          and coalesce(device_id, nullif(btrim(user_agent), ''), 'unknown') = $2
        returning id::text as id`,
      [account.id, wanted],
    );
  });
  if (revoked.length === 0) throw new ApiError(404, 'device_not_found', 'الجهاز غير موجود.');
  return json({ ok: true, ended: revoked.length });
}
