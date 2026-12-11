/**
 * Reads the snapshot's pieces from the one Postgres database.
 *
 * Every query is written against the columns that exist in his Neon database
 * today (checked against information_schema, not assumed):
 *   cbe_t_bills      tenor, yield, session_date (TEXT, DD/MM/YYYY), scrape_date
 *   tbill_purchases  face_value, tenor_days, issue_date, maturity_date,
 *                    purchase_price, gross_return, tax_amount, the three fees,
 *                    sold_on, sale_net, actual_credit_date, actual_tax_debit,
 *                    version
 *
 * The bills query has no account filter on purpose: the API ships with the
 * single-account guard on, so there is exactly one account and every row in
 * that table is his. The filter lands with the multi-account flip, together
 * with tbill_purchases.account_id and row-level security (see sql/002).
 */

import type { Sql } from './db';
import type { AuctionRowInput } from './market';
import type { WalletBill } from './wallet';
import type {
  AdminBlock,
  NotificationMeta,
  SnapshotNotification,
} from './snapshot';
import type { Account } from './accounts';

export interface SnapshotPieces {
  marketRows: AuctionRowInput[];
  latestScrapeAt: string;
  bills: WalletBill[];
  notifications: SnapshotNotification[];
  notificationMeta: NotificationMeta;
  admin: AdminBlock | null;
}

export interface SnapshotStore {
  load(account: Account): Promise<SnapshotPieces>;
}

interface BillRow {
  id: number;
  face_value: number;
  tenor_days: number;
  issue_date: string;
  maturity_date: string;
  purchase_price: number;
  gross_return: number;
  tax_amount: number;
  purchase_fee: number | null;
  redemption_fee: number | null;
  custody_fee: number | null;
  sold_on: string | null;
  sale_net: number | null;
  actual_credit_date: string | null;
  actual_tax_debit: number | null;
}

function toBill(row: BillRow): WalletBill {
  return {
    id: String(row.id),
    faceValue: Number(row.face_value),
    tenorDays: Number(row.tenor_days),
    issueDate: row.issue_date,
    maturityDate: row.maturity_date,
    grossReturn: Number(row.gross_return),
    taxAmount: Number(row.tax_amount),
    netReturn: Number(row.gross_return) - Number(row.tax_amount),
    purchasePrice: Number(row.purchase_price),
    purchaseFee: row.purchase_fee === null ? null : Number(row.purchase_fee),
    redemptionFee: row.redemption_fee === null ? null : Number(row.redemption_fee),
    custodyFee: row.custody_fee === null ? null : Number(row.custody_fee),
    soldOn: row.sold_on,
    saleNet: row.sale_net === null ? null : Number(row.sale_net),
    actualCreditDate: row.actual_credit_date,
    actualTaxDebit: row.actual_tax_debit === null ? null : Number(row.actual_tax_debit),
  };
}

export function postgresSnapshotStore(sql: Sql): SnapshotStore {
  return {
    async load(account: Account): Promise<SnapshotPieces> {
      const marketRows = await sql<{ tenor: number; session_date: string; yield: number }[]>`
        select tenor, session_date, yield
        from cbe_t_bills
        order by scrape_date desc
        limit 2000`;

      const latest = await sql<{ at: Date | null }[]>`
        select max(scrape_date) as at from cbe_t_bills`;

      const billRows = await sql<BillRow[]>`
        select id, face_value, tenor_days, issue_date::text as issue_date,
               maturity_date::text as maturity_date, purchase_price, gross_return,
               tax_amount, purchase_fee, redemption_fee, custody_fee,
               sold_on::text as sold_on, sale_net,
               actual_credit_date::text as actual_credit_date, actual_tax_debit
        from tbill_purchases
        order by issue_date desc, id desc
        limit 2000`;

      const notificationRows = await sql<
        { category: string; title: string; subtitle: string; link_label: string | null; read_at: Date | null }[]
      >`
        select category, title, subtitle, link_label, read_at
        from notifications
        where account_id = ${account.id}::uuid
        order by created_at desc
        limit 50`;

      const sessionInfo = await sql<{ last_seen: Date | null; devices: number }[]>`
        select max(last_seen_at) as last_seen,
               count(distinct id)::int as devices
        from sessions
        where account_id = ${account.id}::uuid
          and last_seen_at > now() - interval '30 days'`;

      const notificationMeta: NotificationMeta = {
        telegramStatus: account.telegramChatId ? 'موصول' : 'متوقف',
        lastLogin: formatCairoTime(sessionInfo[0]?.last_seen ?? null),
        devicesCount: Number(sessionInfo[0]?.devices ?? 0),
        phoneAlertsEnabled: Boolean(account.telegramChatId),
      };

      return {
        marketRows: marketRows.map((row) => ({
          tenor: Number(row.tenor),
          sessionDate: row.session_date,
          yield: Number(row.yield),
        })),
        latestScrapeAt: (latest[0]?.at ?? new Date()).toISOString(),
        bills: billRows.map(toBill),
        notifications: notificationRows.map((row) => ({
          category: row.category as SnapshotNotification['category'],
          title: row.title,
          subtitle: row.subtitle,
          tone: row.read_at === null ? 'unread' : 'read',
          ...(row.link_label ? { linkLabel: row.link_label } : {}),
        })),
        notificationMeta,
        admin: account.isAdmin ? await adminBlock(sql, account) : null,
      };
    },
  };
}

/** Only his account ever gets this; the caller decides. */
async function adminBlock(sql: Sql, account: Account): Promise<AdminBlock> {
  const pending = await sql<{ name: string; created_at: Date }[]>`
    select name, created_at
    from accounts
    where state = 'pendingApproval'
    order by created_at asc
    limit 50`;

  const clients = await sql<
    { name: string; state: string; paid_until: string | null; id: string }[]
  >`
    select id, name, state, paid_until::text as paid_until
    from accounts
    where state <> 'pendingApproval'
    order by created_at asc
    limit 200`;

  return {
    pendingRequests: pending.map((row) => ({
      clientName: row.name,
      requestedAt: row.created_at.toISOString(),
    })),
    // No code has been issued until the approval flow lands.
    code: null,
    clients: clients.map((row) => ({
      name: row.name,
      detail: row.paid_until ? `مدفوع حتى ${row.paid_until}` : 'بدون اشتراك',
      status:
        row.state === 'suspended' || row.state === 'blocked'
          ? 'suspended'
          : 'active',
      isMe: row.id === account.id,
      canSuspend: row.id !== account.id,
    })),
  };
}

/** "9:12 مساءً" on the Cairo clock, or an empty string when never seen. */
function formatCairoTime(value: Date | null): string {
  if (!value) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(value);
  const [hourText, minuteText] = parts.split(':');
  const hour = Number(hourText);
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${minuteText} ${hour < 12 ? 'صباحًا' : 'مساءً'}`;
}
