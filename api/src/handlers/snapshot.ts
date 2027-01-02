import { withAccount, type Sql } from '../db';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { AUCTION_ROWS_LIMIT, SERIES_POINTS, TENORS, buildMarket, cairoToday, type AuctionRowInput } from '../market';
import { ISO_TIMESTAMP_SQL, arabicCount, cairoClock, cairoStamp, daysBetweenDates, daysLeft, groupThousands, hoursLeft } from '../format';
import { SESSION_TTL_DAYS, summarizeSessions } from '../session';
import { walletView, type BillRow } from '../ledgerView';
import { accountSummary } from '../accounts';
import type { Account } from '../accounts';
import { requireReadable, requireWritable, requireAdmin, requireSession } from './auth';
import { rightsFingerprint } from '../accounts';
import { cacheEnabled, cacheDelete, cacheGet, cacheSet, snapshotKey } from '../redis';
import {
  bumpSnapshots,
  generationRow,
  readSnapshotGeneration,
  tolerateMissingColumn,
  tolerateMissingGeneration,
} from '../snapshot-generation';

export { bumpSnapshots, readSnapshotGeneration };
import { readGate, readGateInTransaction } from '../gate';

/**
 * The one call the app makes to fill every screen.
 *
 * Everything here runs inside a single transaction whose session variable is the
 * account id, so row-level security has already decided which bills exist before
 * any of this code sees them.
 */

const BILL_COLUMNS = `
  id::text as id,
  created_on::text as created_at,
  ${ISO_TIMESTAMP_SQL('coalesce(updated_at, created_on::timestamp)')} as updated_at,
  face_value::float8 as face_value,
  yield_rate::float8 as yield_rate,
  tenor_days,
  tax_rate::float8 as tax_rate,
  purchase_price::float8 as purchase_price,
  gross_return::float8 as gross_return,
  tax_amount::float8 as tax_amount,
  issue_date::text as issue_date,
  maturity_date::text as maturity_date,
  purchase_fee::float8 as purchase_fee,
  redemption_fee::float8 as redemption_fee,
  custody_fee::float8 as custody_fee,
  coalesce(fees_confirmed, false) as fees_confirmed,
  actual_purchase_debit_date::text as actual_purchase_debit_date,
  actual_purchase_debit::float8 as actual_purchase_debit,
  actual_credit_date::text as actual_credit_date,
  actual_tax_debit::float8 as actual_tax_debit,
  actual_fees::float8 as actual_fees,
  note,
  sold_on::text as sold_on,
  sale_price::float8 as sale_price,
  sale_tax::float8 as sale_tax,
  sale_net::float8 as sale_net,
  sale_fee::float8 as sale_fee,
  actual_proceeds::float8 as actual_proceeds,
  confirmed_fields,
  coalesce(version, 1) as version`;

interface RawBill {
  id: string;
  position: number;
  created_at: string;
  updated_at: string;
  face_value: number;
  yield_rate: number;
  tenor_days: number;
  tax_rate: number;
  purchase_price: number;
  gross_return: number;
  tax_amount: number;
  issue_date: string;
  maturity_date: string;
  purchase_fee: number | null;
  redemption_fee: number | null;
  custody_fee: number | null;
  fees_confirmed: boolean;
  actual_purchase_debit_date: string | null;
  actual_purchase_debit: number | null;
  actual_credit_date: string | null;
  actual_tax_debit: number | null;
  actual_fees: number | null;
  note: string | null;
  sold_on: string | null;
  sale_price: number | null;
  sale_tax: number | null;
  sale_net: number | null;
  sale_fee: number | null;
  actual_proceeds: number | null;
  confirmed_fields: string | null;
  version: number;
}

export function toBillRow(raw: RawBill): BillRow {
  return {
    id: raw.id,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    faceValue: raw.face_value,
    yieldRate: raw.yield_rate,
    tenorDays: raw.tenor_days,
    taxRate: raw.tax_rate,
    purchasePrice: raw.purchase_price,
    grossReturn: raw.gross_return,
    taxAmount: raw.tax_amount,
    issueDate: raw.issue_date,
    maturityDate: raw.maturity_date,
    purchaseFee: raw.purchase_fee,
    redemptionFee: raw.redemption_fee,
    custodyFee: raw.custody_fee,
    feesConfirmed: raw.fees_confirmed,
    actualPurchaseDebitDate: raw.actual_purchase_debit_date,
    actualPurchaseDebit: raw.actual_purchase_debit,
    actualCreditDate: raw.actual_credit_date,
    actualTaxDebit: raw.actual_tax_debit,
    actualFees: raw.actual_fees,
    note: raw.note,
    soldOn: raw.sold_on,
    salePrice: raw.sale_price,
    saleTax: raw.sale_tax,
    saleNet: raw.sale_net,
    position: raw.position,
    saleFee: raw.sale_fee,
    actualProceeds: raw.actual_proceeds,
    confirmedFields: raw.confirmed_fields,
    version: raw.version,
  };
}

export async function loadBills(tx: Sql, accountId: string): Promise<BillRow[]> {
  const rows = await tx.unsafe<RawBill[]>(
    `select ${BILL_COLUMNS},
            row_number() over (order by id)::int as position
       from tbill_purchases
      where account_id = $1::uuid and deleted_at is null
      order by issue_date desc, created_on desc
      limit 20000`,
    [accountId],
  );
  return rows.map(toBillRow);
}

export async function loadMarketRows(tx: Sql): Promise<{
  recent: AuctionRowInput[];
  history: AuctionRowInput[];
  total: number;
}> {
  type RawAuction = { tenor: number; session_date: string; yield: number };
  const unpack = (rows: RawAuction[]) => rows.map((row) => ({
    tenor: row.tenor, sessionDate: row.session_date, yield: row.yield,
  }));
  const [recent, history, count] = await Promise.all([
    tx.unsafe<RawAuction[]>(`select limited.* from unnest($1::int[]) t(tenor)
      cross join lateral (
        select tenor, session_date, "yield"::float8 as yield
        from cbe_t_bills where tenor = t.tenor and auction_date_key(session_date) is not null
        order by auction_date_key(session_date) desc nulls last
        limit $2
      ) limited`, [[...TENORS], SERIES_POINTS]),
    tx.unsafe<RawAuction[]>(`select tenor, session_date, "yield"::float8 as yield from cbe_t_bills
      where auction_date_key(session_date) is not null
      order by auction_date_key(session_date) desc nulls last, tenor limit $1`, [AUCTION_ROWS_LIMIT + 64]),
    tx.unsafe<{ total: number }[]>(`select count(*)::int as total from cbe_t_bills
      where auction_date_key(session_date) is not null`),
  ]);
  return { recent: unpack(recent), history: unpack(history), total: count[0]?.total ?? 0 };
}

export interface SnapshotBody {
  account: Record<string, unknown>;
  market: unknown;
  auctionRows: unknown;
  yieldSeries: unknown;
  wallet: unknown;
  notifications: unknown;
  admin: unknown;
  dataUpdatedAt: string;
  dataSource: 'live' | 'snapshot';
  writesEnabled: boolean;
  lastRun: { kind: string; inputs: unknown; result: unknown; ranAt: string; ranAtText: string } | null;
}

interface RawNotification {
  id: string;
  category: string;
  title: string;
  subtitle: string;
  created_at: string;
  read_at: string | null;
}

interface RawSession {
  id: string;
  user_agent: string | null;
  created_at: string;
  revoked_at: string | null;
}

async function notificationsBlock(tx: Sql, account: Account, currentSessionId: string | null) {
  // «جرّب الآن» is a first-run confirmation (sql/060): once the phone has taken a
  // test notification the control is not shown again, and the app reads that
  // from here rather than from its own storage, so a reinstall does not bring it
  // back. Read on its own so the account row shape stays what it was.
  // A Worker deployed ahead of sql/060 has no column to read. Failing the whole
  // snapshot over a first-run stamp would blank every screen, so the missing column
  // reads as «لم يُجرَّب بعد» - the same answer as a row that never proved it - and
  // the migration makes it real on the next deploy.
  // The catch alone was not enough: this runs inside the request's transaction, and
  // a failed statement aborts the whole transaction (25P02), so every read after it
  // - the notifications, the sessions, the snapshot itself - failed too and the
  // screen went blank over a first-run stamp. The savepoint is what keeps the
  // transaction usable, and only a missing column is forgiven.
  const phoneAlertTestedAt = await tolerateMissingColumn(tx, async () => {
    // Read through the row as JSON rather than naming the column: `to_jsonb(a) ->>
    // 'phone_alert_test_ok_at'` answers null on a database that has not got the
    // column yet, so the statement cannot fail and cannot abort the transaction the
    // rest of the snapshot shares. The savepoint above stays as the guard for this
    // read if it is ever written the plain way again; on the JSON form it never
    // fires. The value keeps the shape every other timestamp in the snapshot has.
    const testRows = await tx.unsafe<{ phone_alert_test_ok_at: string | null }[]>(
      `select ${ISO_TIMESTAMP_SQL("(to_jsonb(a) ->> 'phone_alert_test_ok_at')::timestamptz")} as phone_alert_test_ok_at
         from accounts a where a.id = $1::uuid limit 1`,
      [account.id],
    );
    return testRows[0]?.phone_alert_test_ok_at ?? null;
  });
  const rows = await tx.unsafe<RawNotification[]>(
    `select id::text as id, category, title, subtitle,
            ${ISO_TIMESTAMP_SQL('created_at')} as created_at,
            ${ISO_TIMESTAMP_SQL('read_at')} as read_at
       from notifications
      where account_id = $1::uuid
      order by created_at desc
      limit 50`,
    [account.id],
  );

  // One row per sign-in, newest first; summarizeSessions decides which of them are
  // still valid and how many devices they represent. Bounded: 200 rows is more
  // sign-ins than one account can hold inside the session lifetime.
  const sessionRows = await tx.unsafe<RawSession[]>(
    `select id::text as id,
            user_agent,
            ${ISO_TIMESTAMP_SQL('created_at')} as created_at,
            ${ISO_TIMESTAMP_SQL('revoked_at')} as revoked_at
       from sessions
      where account_id = $1::uuid
      order by created_at desc
      limit 200`,
    [account.id],
  );
  const sessions = summarizeSessions(
    sessionRows.map((row) => ({
      id: row.id,
      userAgent: row.user_agent,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
    })),
    { currentSessionId },
  );

  // `id` is what lets the panel dismiss one row: «مسح» on a single notification
  // needs something to name, and title+createdAt is not unique.
  const items = rows.map((row) => ({
    id: row.id,
    category: row.category,
    title: row.title,
    subtitle: row.subtitle,
    tone: row.read_at ? 'read' : 'unread',
    createdAt: row.created_at,
  }));

  // The customer's own last sign-in, stamped on the account row at every Google
  // sign-in (accounts.ts recordSession) and at a code claim. This used to be
  // summarizeSessions' «previous login», so signing in again never moved it and a
  // sign-out left the old time on screen.
  const lastLoginAt = account.lastLoginAt ?? null;
  return {
    telegramStatus: account.telegramChatId ? 'مفعّل' : 'متوقف',
    lastLoginAt,
    // Legacy alias: the older client renders a ready string.
    lastLogin: lastLoginAt ? cairoClock(lastLoginAt) : '',
    // Distinct devices among the sessions that are still valid, not raw sign-ins.
    devicesCount: sessions.devicesCount,
    // The same question the count cannot answer: how many sign-ins are live now.
    sessionsCount: sessions.sessionsCount,
    // How long a session lasts, so the app can say it without hard-coding 7.
    sessionLifetimeDays: SESSION_TTL_DAYS,
    // `phoneAlertsEnabled` used to sit here as a constant `false`. There is no
    // server-side fact behind it - the phone switches live on the phone - so the
    // field is gone rather than sent as a value that always lied. The app decodes
    // a missing key as false, which is what it did with the constant.
    // The two switchable kinds (sql/022), so the screen renders the switches
    // without a second call. Security and account messages are always sent.
    prefs: { market: account.notifyMarket, maturity: account.notifyMaturity },
    // Null until a test notification has been accepted on some device.
    phoneAlertTestedAt,
    unreadCount: items.filter((item) => item.tone === 'unread').length,
    items,
  };
}

interface RawAdminAccount {
  id: string;
  name: string;
  email: string;
  state: string;
  is_admin: boolean;
  paid_until: string | null;
  created_at: string;
  last_login_at: string | null;
}

interface RawStats {
  account_id: string;
  bills: number;
  nominal: number;
}

async function adminBlock(tx: Sql, account: Account, today: string) {
  if (!account.isAdmin) return null;

  const [accounts, stats, codes] = await Promise.all([
    tx.unsafe<RawAdminAccount[]>(
      `select id::text as id, name, email, state, is_admin, paid_until::text as paid_until,
              ${ISO_TIMESTAMP_SQL('created_at')} as created_at,
              ${ISO_TIMESTAMP_SQL('last_login_at')} as last_login_at
         from accounts
        order by is_admin desc, created_at`,
    ),
    // A security-definer function that returns aggregates only, never a customer's
    // bill rows. His rule: he sees their totals, not their portfolios.
    tx.unsafe<RawStats[]>(`select account_id::text as account_id, bills, nominal::float8 as nominal from admin_client_stats()`),
    tx.unsafe<{ account_id: string; name: string; issued_at: string; expires_at: string }[]>(
      `select a.id::text as account_id,
              a.name,
              ${ISO_TIMESTAMP_SQL('c.issued_at')} as issued_at,
              ${ISO_TIMESTAMP_SQL('c.expires_at')} as expires_at
         from access_codes c join accounts a on a.id = c.account_id
        where c.used_at is null and c.revoked_at is null and c.expires_at > now()
        order by c.issued_at desc limit 1`,
    ),
  ]);

  // The live code per client, so the admin list can show how long each has left
  // rather than making the app subtract timestamps on its own clock.
  const clientCodes = await tx.unsafe<{ account_id: string; expires_at: string }[]>(
    `select account_id::text as account_id,
            ${ISO_TIMESTAMP_SQL('expires_at')} as expires_at
       from access_codes
      where used_at is null and revoked_at is null and expires_at > now()
      order by issued_at desc`,
  );
  const codeByAccount = new Map<string, string>();
  for (const row of clientCodes) {
    if (!codeByAccount.has(row.account_id)) codeByAccount.set(row.account_id, row.expires_at);
  }

  // Every code a client has ever been issued, newest first, five at most. The panel
  // showed only the live one, so once a customer redeemed it the card read «لم
  // يُصدر لهذا العميل كود بعد» - true of no live code, false of the account, and
  // exactly the sentence his customer saw after a successful sign-in. The rows were
  // always there; nothing read them.
  type CodeRow = {
    account_id: string;
    issued_at: string;
    used_at: string | null;
    grant_days: number | null;
    expires_at: string;
  };
  const codeHistory = await tx.unsafe<CodeRow[]>(
    `select account_id::text as account_id,
            ${ISO_TIMESTAMP_SQL('issued_at')} as issued_at,
            ${ISO_TIMESTAMP_SQL('used_at')} as used_at,
            grant_days,
            ${ISO_TIMESTAMP_SQL('expires_at')} as expires_at
       from (
         select c.*, row_number() over (partition by account_id order by issued_at desc) as rn
           from access_codes c
       ) ranked
      where rn <= 5
      order by account_id, issued_at desc`,
  );
  const historyByAccount = new Map<string, CodeRow[]>();
  for (const row of codeHistory) {
    const list = historyByAccount.get(row.account_id) ?? [];
    list.push(row);
    historyByAccount.set(row.account_id, list);
  }

  const byId = new Map(stats.map((row) => [row.account_id, row]));

  return {
    pendingRequests: accounts
      .filter((row) => row.state === 'pendingApproval')
      .map((row) => ({ accountId: row.id, clientName: row.name, requestedAt: row.created_at })),
    // The plain code is shown once, when it is issued; only its hash is stored.
    code: codes[0]
      ? {
          // س٠٢: the panel issues the next code for this exact account, so the
          // card carries its id instead of guessing from the name.
          accountId: codes[0].account_id,
          clientName: codes[0].name,
          issuedAt: codes[0].issued_at,
          expiresAt: codes[0].expires_at,
          // The code lives 24 hours, so "days left" is 1 until the last hour.
          daysLeft: daysLeft(codes[0].expires_at),
          hoursLeft: hoursLeft(codes[0].expires_at),
        }
      : null,
    clients: accounts.map((row) => {
      const stats = byId.get(row.id);
      const billsCount = stats?.bills ?? 0;
      const nominal = stats?.nominal ?? 0;
      const codeExpiresAt = codeByAccount.get(row.id) ?? null;
      const history = historyByAccount.get(row.id) ?? [];
      // `state` is the truth; `status` is the older client's three-value vocabulary.
      const status =
        row.state === 'active'
          ? 'active'
          : row.state === 'pendingApproval'
            ? 'codeIssued'
            : 'suspended';
      return {
        accountId: row.id,
        name: row.name,
        // The client page shows who they are, and the email is part of that.
        email: row.email,
        state: row.state,
        status,
        detail: row.is_admin
          ? `أدمن · ${groupThousands(nominal)} اسمي`
          : `${groupThousands(nominal)} اسمي · ${arabicCount(billsCount)} أذون`,
        isAdmin: row.is_admin,
        isMe: row.id === account.id,
        paidUntil: row.paid_until,
        // Days left on the subscription (today is 0), and on the code if this
        // client is holding one. Null means "nothing to count down".
        paidDaysLeft: row.paid_until ? daysBetweenDates(today, row.paid_until) : null,
        codeExpiresAt,
        codeDaysLeft: daysLeft(codeExpiresAt),
        // The two facts the card needs to stop saying "no code was ever issued":
        // when one was last issued, and when one was last redeemed.
        lastCodeIssuedAt: history[0]?.issued_at ?? null,
        lastCodeUsedAt: history.find((entry) => entry.used_at !== null)?.used_at ?? null,
        // The history itself, so the panel can show what was issued, when, for how
        // long, and when it was used.
        codes: history.map((entry) => ({
          issuedAt: entry.issued_at,
          usedAt: entry.used_at,
          grantDays: entry.grant_days,
          expiresAt: entry.expires_at,
        })),
        billsCount,
        nominal,
        // When the customer last signed in. Null is a real answer - an account that
        // never did - and the app says so instead of showing an empty row.
        lastLoginAt: row.last_login_at ?? null,
        canSuspend: !row.is_admin && row.state === 'active',
        // Suspend is the reversible hold; block is the permanent one, and the two
        // flags keep the app from offering an action the server would refuse.
        canBlock: !row.is_admin && row.state !== 'blocked',
        canUnblock: !row.is_admin && row.state === 'blocked',
      };
    }),
  };
}

export async function assemble(
  tx: Sql,
  account: Account,
  options: { currentSessionId?: string | null; multiAccountEnabled?: boolean } = {},
): Promise<SnapshotBody> {
  const today = cairoToday();
  const [bills, marketRows, notifications, admin, lastRunRows] = await Promise.all([
    loadBills(tx, account.id),
    loadMarketRows(tx),
    notificationsBlock(tx, account, options.currentSessionId ?? null),
    adminBlock(tx, account, today),
    tx.unsafe<{ kind: string; inputs: unknown; result: unknown; ran_at: string }[]>(
      `select kind, inputs, result, to_char(ran_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as ran_at
         from calc_last_run where account_id = $1::uuid`,
      [account.id],
    ),
  ]);
  const market = buildMarket(marketRows.recent, today);
  const history = buildMarket(marketRows.history, today);
  market.market.totalAuctions = marketRows.total;
  const wallet = walletView(bills, today, {}, market.market.nextAuction.lastRecordedDate ?? null);

  return {
    account: accountSummary(account),
    market: market.market,
    auctionRows: history.auctionRows,
    yieldSeries: market.yieldSeries,
    wallet,
    notifications,
    admin: admin === null ? null : { ...admin, multiAccountEnabled: options.multiAccountEnabled ?? false },
    // ف٠٢: the freshness line is the newest real change, not the moment of the
    // request. It used to be `new Date()`, which changed on every call - so the
    // ETag never matched and a 304 could never be sent.
    dataUpdatedAt: wallet.dataUpdatedAt,
    dataSource: 'live',
    writesEnabled: true,
    lastRun: lastRunRows[0]
      ? {
          kind: lastRunRows[0].kind,
          inputs: lastRunRows[0].inputs,
          result: lastRunRows[0].result,
          ranAt: lastRunRows[0].ran_at,
          ranAtText: cairoStamp(lastRunRows[0].ran_at),
        }
      : null,
  };
}

/**
 * The validator is scoped to the account as well as the body, so a 304 can only
 * ever confirm a copy that was issued to the same account.
 */
export async function etagFor(accountId: string, body: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(`${accountId}:${JSON.stringify(body)}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  let binary = '';
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return `W/"${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 27)}"`;
}

export async function getSnapshot(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireReadable(session);

  // Read-through cache: the same snapshot for every device of this account for a
  // few seconds. Every write deletes the key (snapshotAfter below), so a stale
  // screen cannot outlive the write that changed it.
  // The key carries the rights the body was built under, so a copy from before a
  // grace month ended (or before a renewal) can never answer after it.
  // The generation this read builds its key under. A write that commits while this
  // request is in flight bumps it, and the copy assembled below is then published
  // under the old generation, where nobody looks any more (row 10).
  // The generation is the database's answer now, read here and read again inside
  // the transaction below. It used to be Redis's, bumped after the commit - and a
  // bump that did not land left the old generation current, so the copy written
  // under it was served as current until its TTL ran out. Nothing in the Worker
  // could tell, because the thing that had to record the write was the thing that
  // had failed. The counter in sql/049 moves in the write's own transaction, so a
  // committed write cannot leave it behind, and a Redis failure can only miss.
  const generation = await readSnapshotGeneration(ctx.db(), account.id);
  // `null`: this database has no generation table yet, so no copy can be proven
  // current. Nothing is read from the cache and nothing is published into it; the
  // answer comes from the database until 049 lands.
  const cacheKey =
    generation === null ? null : snapshotKey(account.id, rightsFingerprint(account), generation);
  // The customer surface switch, which only the admin block reports. Read here
  // rather than inside the transaction below: a failed statement would abort the
  // whole snapshot, and a switch that cannot be read must never cost a screen.
  // The whole state, not only the boolean: the admin screen's «سطح العملاء» card
  // needs `open`, `source` and `updatedAt`, and it used to fetch them from
  // GET /v1/admin/gate after this snapshot had already arrived - a second round
  // trip that the card could not render without (item 5, 28 December). The
  // switch now rides in the admin block, so the card draws from the snapshot the
  // app already has and the surface stops waiting behind a call of its own.
  const gate = account.isAdmin ? await readGate(ctx.db(), env) : null;
  const gateOpen = gate?.open ?? false;
  const cached = cacheKey === null ? null : await cacheGet(env, cacheKey);
  if (cacheKey !== null && cached !== null) {
    try {
      const parsed = JSON.parse(cached) as SnapshotBody;
      const cachedEtag = await etagFor(account.id, parsed);
      if (request.headers.get('if-none-match') === cachedEtag) {
        return new Response(null, { status: 304, headers: { ETag: cachedEtag, 'x-cache': 'HIT' } });
      }
      return Response.json(parsed, { headers: { ETag: cachedEtag, 'x-cache': 'HIT' } });
    } catch {
      await cacheDelete(env, cacheKey);
    }
  }

  // A read, plus one idempotent write (the session touch), so a single retry is safe.
  const { body, generation: generationAtRead } = await withAccount(
    ctx.db(),
    account.id,
    async (tx) => {
      // Keep the device list honest without a write on every request: one touch an hour.
      await tx.unsafe(
        `update sessions set last_seen_at = now()
          where id = $1::uuid and last_seen_at < now() - interval '1 hour'`,
        [session.claims.sid],
      );
      const body = await assemble(tx, account, { currentSessionId: session.claims.sid, multiAccountEnabled: gateOpen });
      if (body.admin !== null && gate !== null) {
        (body.admin as unknown as Record<string, unknown>).gate = gate;
      }
      // Read after the assembly, in the same transaction: a write that committed
      // while this body was being built has already moved the counter, so this
      // copy is not published under a generation it no longer belongs to. `null`
      // is a database that has not run sql/049 yet, and it publishes nothing.
      const generation = await tolerateMissingGeneration(tx, () => generationRow(tx, account.id));
      return { body, generation };
    },
    { retry: true },
  );
  const etag = await etagFor(account.id, body);

  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers: { ETag: etag } });
  }
  // Publish only if nothing committed while this read was running. The second read
  // of the generation is the check: a write that landed between the first read and
  // now bumped the counter, so this body may predate it and must not be stored -
  // it is still the right answer for this caller, because it was read from the
  // database after the request arrived, and the next request builds its own.
  if (cacheKey !== null && cacheEnabled(env) && generationAtRead === generation) {
    await cacheSet(env, cacheKey, JSON.stringify(body), SNAPSHOT_CACHE_SECONDS);
  }
  return Response.json(body, { headers: { ETag: etag, 'x-cache': 'MISS' } });
}

/**
 * POST /v1/admin/refresh: «تحديث سريع».
 *
 * Re-reads the database and returns a fresh snapshot, admin only. Nothing is
 * scraped here and nothing is dispatched: this is the cheap "show me what is in
 * the database now" that the admin screen calls, and it deliberately ignores
 * If-None-Match so the answer is always a body and never a 304.
 */
export async function postRefresh(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const account = requireReadable(session);

  const body = await withAccount(
    ctx.db(),
    account.id,
    async (tx) => {
      await tx.unsafe(
        `update sessions set last_seen_at = now()
          where id = $1::uuid and last_seen_at < now() - interval '1 hour'`,
        [session.claims.sid],
      );
      // The gate is read here for the same reason getSnapshot reads it: the admin
      // screen draws its switch from `admin.gate`, and a refresh that answers
      // without it empties the switch until the next full snapshot.
      const gate = account.isAdmin ? await readGateInTransaction(tx, env) : null;
      const refreshed = await assemble(tx, account, {
        currentSessionId: session.claims.sid,
        multiAccountEnabled: gate?.open ?? false,
      });
      if (refreshed.admin !== null && gate !== null) {
        (refreshed.admin as unknown as Record<string, unknown>).gate = gate;
      }
      return refreshed;
    },
    { retry: true },
  );

  return Response.json(body, { headers: { 'Cache-Control': 'private, no-store, max-age=0' } });
}

/** Used after a mutation, inside the same transaction that made the change. */
export async function snapshotAfter(
  tx: Sql,
  account: Account,
  currentSessionId: string | null = null,
  env?: Env,
): Promise<SnapshotBody> {
  // Every mutation comes through here, so this is the one place the cache has to
  // be told that this account's snapshot is no longer what the server would say.
  // AFTER the commit, not before, and as a generation bump rather than a delete:
  // a delete can be undone by a reader that started before the commit and stores
  // its pre-commit copy afterwards, while a bump makes every copy written under
  // the old generation unreachable at once (row 10).
  await bumpSnapshots(tx, account.id);
  // Only the admin block carries this flag, so a customer's mutation pays nothing
  // for it. In-transaction on purpose: the caller already holds the connection.
  const gate = env !== undefined && account.isAdmin ? await readGateInTransaction(tx, env) : null;
  const body = await assemble(tx, account, {
    currentSessionId,
    multiAccountEnabled: gate?.open ?? false,
  });
  // Every mutation answers with this snapshot, so without the gate here the admin
  // switch empties after any edit and only comes back with the next full read.
  if (body.admin !== null && gate !== null) {
    (body.admin as unknown as Record<string, unknown>).gate = gate;
  }
  return body;
}

/** How long one snapshot may be reused. Short on purpose: writes clear it anyway. */
export const SNAPSHOT_CACHE_SECONDS = 20;
