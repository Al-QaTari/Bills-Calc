import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { apiRequest, migrated, PGlite, pgliteSql, type PGliteLike } from './harness';
import { deleteDevice, getDevices } from '../src/handlers/devices';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Item A-15/A-39: a session is not a device.
 *
 * The list was grouped by `user_agent`, so two phones of the same model with the
 * same app version were one entry, and the customer could not tell which of the two
 * identical rows he was ending. 034 adds the device id the app generates once per
 * install, the list groups by it, and ending a device ends every session that
 * device has rather than only the newest.
 *
 * A row with no device id - an app that has not shipped the header - still shows,
 * grouped by its browser string, exactly as before.
 */
const live = PGlite ? describe : describe.skip;

const ACCOUNT = '55555555-5555-4555-8555-555555555555';
const OTHER = '66666666-6666-4666-8666-666666666666';
const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const S2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const S3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET } as unknown as Env;

async function seeded(): Promise<{ db: PGliteLike; ctx: RequestContext; token: string }> {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version) values
      ($1::uuid, 'sub-5', 'c@example.com', 'عميل', 'active', false, 1),
      ($2::uuid, 'sub-6', 'o@example.com', 'آخر', 'active', false, 1)`,
    [ACCOUNT, OTHER],
  );
  // Two sessions on the same phone (same device id), one on another phone with the
  // same user-agent string, and one row with no device id at all.
  await db.query(
    `insert into sessions (id, account_id, user_agent, device_id, last_seen_at) values
      ($1::uuid, $4::uuid, 'Flutter/3.24', 'phone-a', now() - interval '2 hours'),
      ($2::uuid, $4::uuid, 'Flutter/3.24', 'phone-a', now() - interval '1 hour'),
      ($3::uuid, $4::uuid, 'Flutter/3.24', 'phone-b', now()),
      ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', $4::uuid, 'Dart/3.5', null, now() - interval '3 hours')`,
    [S1, S2, S3, ACCOUNT],
  );
  const { token } = await signSession({ sub: ACCOUNT, sid: S1, sv: 1 }, SECRET);
  return { db, ctx: { db: () => pgliteSql(db) } as unknown as RequestContext, token };
}

type Device = {
  deviceId: string;
  sessions: number;
  current: boolean;
  id: string;
  userAgent: string;
  lastSeenAt: string;
};

live('the device list', () => {
  it('lists one row per device, in the payload the app parses', async () => {
    const { db, ctx, token } = await seeded();
    const response = await getDevices(apiRequest('/v1/account/devices', { token }), env, ctx);
    const body = (await response.json()) as { devices: Device[] };

    // One artifact, two consumers. The app's parser test reads these same bytes from
    // api/test/fixtures/devices-list.json, so a change to the shape here breaks its
    // test as well as this one - which is the point, because both suites were green
    // while the app was written against a hand-written mock of this payload.
    //
    // The one field that cannot be pinned is lastSeenAt: it is the clock. It is
    // replaced with the fixture's own values in list order, which pins the order the
    // list is sorted in as well as the shape. The device keyed by a browser string
    // with a slash in it (Dart/3.5) is in the file on purpose: it is the key that has
    // to be percent-encoded to survive the delete path.
    const fixture = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'devices-list.json'), 'utf8'),
    ) as { devices: Device[] };
    expect(body.devices).toHaveLength(fixture.devices.length);
    expect({
      devices: body.devices.map((device, i) => ({ ...device, lastSeenAt: fixture.devices[i]!.lastSeenAt })),
    }).toEqual(fixture);
    // ...and the real values are still ISO-8601 UTC at second precision.
    for (const device of body.devices) {
      expect(device.lastSeenAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }

    // The pre-034 rule, run on the same rows: grouping by the browser string turns
    // phone-a and phone-b into one entry, which is the defect.
    const oldGrouping = await db.query<{ n: number }>(
      `select count(*)::int as n from (
         select coalesce(nullif(btrim(user_agent), ''), 'unknown') from sessions
          where account_id = $1::uuid and revoked_at is null
            and created_at > now() - interval '7 days'
          group by 1) as grouped`,
      [ACCOUNT],
    );
    expect(Number(oldGrouping.rows[0]!.n)).toBe(2);
    await db.close();
  });

  it('ends every session of one device, by the device id the list showed', async () => {
    const { db, ctx, token } = await seeded();
    const response = await deleteDevice(
      apiRequest('/v1/account/devices/phone-a', { token, method: 'DELETE' }),
      env,
      ctx,
      'phone-a',
    );
    expect(response.status).toBe(200);
    // The body says how much ended: two sessions on this one device, not one row.
    expect(await response.json()).toEqual({ ok: true, ended: 2 });

    const remaining = await db.query<{ device_id: string | null }>(
      `select device_id from sessions where account_id = $1::uuid and revoked_at is null order by device_id`,
      [ACCOUNT],
    );
    expect(remaining.rows.map((r) => r.device_id)).toEqual(['phone-b', null]);
    await db.close();
  });

  it('ends a device whose key is the browser string, when the app sent no device id', async () => {
    const { db, ctx, token } = await seeded();
    // The pre-034 row has no device_id, so the list shows it under its user-agent and
    // the delete has to accept that key - percent-encoded, since it contains a slash.
    const response = await deleteDevice(
      apiRequest('/v1/account/devices/Dart%2F3.5', { token, method: 'DELETE' }),
      env,
      ctx,
      'Dart/3.5',
    );
    expect(await response.json()).toEqual({ ok: true, ended: 1 });

    const remaining = await db.query<{ id: string }>(
      `select id::text as id from sessions where account_id = $1::uuid and revoked_at is null order by id`,
      [ACCOUNT],
    );
    // The three phone rows are untouched; only the row with no device id ended.
    expect(remaining.rows.map((r) => r.id).sort()).toEqual([S1, S2, S3]);
    await db.close();
  });

  it('reads the path as a device key, so a session id ends nothing', async () => {
    // The old contract let this path hold a session id. It no longer does: a session
    // id is just a device key nobody has, which is a 404 - not a silent revocation of
    // somebody's session.
    const { db, ctx, token } = await seeded();
    await expect(
      deleteDevice(
        apiRequest(`/v1/account/devices/${S2}`, { token, method: 'DELETE' }),
        env,
        ctx,
        S2,
      ),
    ).rejects.toMatchObject({ status: 404 });

    const still = await db.query<{ id: string }>(
      `select id::text as id from sessions where account_id = $1::uuid and revoked_at is null order by id`,
      [ACCOUNT],
    );
    expect(still.rows.map((r) => r.id)).toContain(S2);
    await db.close();
  });

  it("refuses a device that is not the caller's", async () => {
    const { db, ctx, token } = await seeded();
    await expect(
      deleteDevice(
        apiRequest('/v1/account/devices/someone-else', { token, method: 'DELETE' }),
        env,
        ctx,
        'someone-else',
      ),
    ).rejects.toMatchObject({ status: 404 });
    await db.close();
  });
});
