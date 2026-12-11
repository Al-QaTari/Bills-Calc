/**
 * The one call that loads the whole app.
 *
 * Everything the client renders comes from here: the market block, the auction
 * table, the chart series, the wallet derived from the customer's bills, the
 * notification centre, and the admin block for his account only. Pure
 * assembly: the pieces are built and tested on their own.
 */

import { buildMarket } from './market';
import type { AuctionRowInput } from './market';
import { buildWallet } from './wallet';
import type { WalletBill } from './wallet';

export interface SnapshotAccount {
  name: string;
  email: string;
  isAdmin: boolean;
  paidUntil: string | null;
  state: string;
}

export interface SnapshotNotification {
  category: 'security' | 'market' | 'maturity' | 'account';
  title: string;
  subtitle: string;
  tone: 'unread' | 'read';
  linkLabel?: string;
}

export interface NotificationMeta {
  telegramStatus: string;
  lastLogin: string;
  devicesCount: number;
  phoneAlertsEnabled: boolean;
}

export interface AdminBlock {
  pendingRequests: Array<{ clientName: string; requestedAt: string }>;
  code: { code: string; clientName: string; issuedAt: string; expiresAt: string } | null;
  clients: Array<{
    name: string;
    detail: string;
    status: 'active' | 'suspended' | 'codeIssued';
    isMe?: boolean;
    canSuspend?: boolean;
  }>;
}

export interface SnapshotInput {
  account: SnapshotAccount;
  marketRows: AuctionRowInput[];
  bills: WalletBill[];
  notifications: SnapshotNotification[];
  notificationMeta: NotificationMeta;
  admin: AdminBlock | null;
  /** Cairo calendar date, YYYY-MM-DD. */
  todayIso: string;
  /** RFC 3339 timestamp of the newest market data. */
  dataUpdatedAt: string;
  /** `live`, or `snapshot` when the database was unavailable. */
  dataSource: 'live' | 'snapshot';
}

export function buildSnapshot(input: SnapshotInput) {
  const view = buildMarket(input.marketRows, input.todayIso);
  const wallet = buildWallet(input.bills, input.todayIso, input.dataUpdatedAt);
  const unread = input.notifications.filter((item) => item.tone === 'unread').length;

  return {
    account: input.account,
    market: view.market,
    auctionRows: view.auctionRows,
    yieldSeries: view.yieldSeries,
    wallet,
    notifications: {
      ...input.notificationMeta,
      unreadCount: unread,
      items: input.notifications,
    },
    // Only ever populated for his account; null for everyone else.
    admin: input.account.isAdmin ? input.admin : null,
    dataUpdatedAt: input.dataUpdatedAt,
    dataSource: input.dataSource,
    // Nothing can be written while the database is unavailable.
    writesEnabled: input.dataSource === 'live' && input.account.state === 'active',
  };
}
