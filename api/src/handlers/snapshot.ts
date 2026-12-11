import { json } from '../http';
import { db } from '../db';
import { requireActive, requireSession } from './auth';
import type { SessionDeps } from './auth';
import { cairoToday } from '../market';
import { buildSnapshot } from '../snapshot';
import { postgresSnapshotStore } from '../stores';
import type { SnapshotStore } from '../stores';
import type { Env } from '../env';
import type { Account } from '../accounts';

export interface SnapshotDeps extends SessionDeps {
  snapshotStore?: SnapshotStore;
}

/**
 * GET /v1/snapshot
 *
 * Everything the app renders, in one call and one database wake: the market
 * from the scraped CBE rows, the wallet from his bills, the notification
 * centre, and the admin block for his account only.
 */
export async function getSnapshot(
  request: Request,
  env: Env,
  deps: SnapshotDeps = {},
): Promise<Response> {
  const session = await requireSession(request, env, deps);
  const account = requireActive(session);
  return json(await loadSnapshotBody(account, env, deps));
}

/**
 * The snapshot body on its own, so every mutation can answer with a fresh one
 * in the same shape and the client never merges its own cache.
 */
export async function loadSnapshotBody(
  account: Account,
  env: Env,
  deps: SnapshotDeps = {},
) {
  const store = deps.snapshotStore ?? postgresSnapshotStore(db(env));
  const pieces = await store.load(account);

  return buildSnapshot({
      account: {
        name: account.name,
        email: account.email,
        isAdmin: account.isAdmin,
        paidUntil: account.paidUntil,
        state: account.state,
      },
      marketRows: pieces.marketRows,
      bills: pieces.bills,
      notifications: pieces.notifications,
      notificationMeta: pieces.notificationMeta,
      admin: pieces.admin,
      todayIso: cairoToday(),
      dataUpdatedAt: pieces.latestScrapeAt,
      dataSource: 'live',
    });
}
