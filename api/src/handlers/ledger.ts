import { arabicCount } from '../format';
import { calculateFeeSettings, readFeeSettings, type FeeSettings } from '../fee-settings';
import { withAccount, type Sql } from '../db';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { cairoToday } from '../market';
import { feesFor, feesTotal, maturityDate, netAfterFees, netAtMaturity, primaryYield, round2, secondarySale, type SecondaryInput } from '../money';
import { entriesPage, walletView, WALLET_PAGE_SIZE } from '../ledgerView';
import { billsCsvBytes } from '../csv';
import { billsXlsx } from '../xlsx';
import { insertBill } from '../bills';
import { requireReadable, requireWritable, requireSession, type Session , requireAdmin } from './auth';
import { isReadOnly } from '../accounts';
import { snapshotAfter, loadBills } from './snapshot';

const NOTE_MAX = 500;
const BILLS_MAX = 20000;

export interface BillInput {
  faceValue?: number;
  yieldRate?: number;
  tenorDays?: number;
  taxRate?: number;
  issueDate?: string;
  note?: string | null;
}

function isoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new ApiError(400, 'invalid_input', `تاريخ غير صالح في الحقل: ${field}`);
  }
  return value;
}

function optionalIsoDate(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return isoDate(value, field);
}

function optionalMoney(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ApiError(400, 'invalid_input', `قيمة غير صالحة في الحقل: ${field}`);
  }
  return round2(value);
}

function note(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new ApiError(400, 'invalid_input', 'الملاحظة يجب أن تكون نصًا.');
  if (value.length > NOTE_MAX) {
    throw new ApiError(400, 'note_too_long', `الملاحظة أطول من ${arabicCount(NOTE_MAX)} حرف.`);
  }
  return value;
}

export function computeBill(input: BillInput, settings?: FeeSettings) {
  const issueDate = isoDate(input.issueDate, 'issueDate');
  const tenorDays = Math.trunc(Number(input.tenorDays));
  if (!Number.isFinite(tenorDays) || tenorDays <= 0 || tenorDays > 1000) {
    throw new ApiError(400, 'invalid_input', 'أجل الإذن غير صالح.');
  }
  const result = primaryYield({
    faceValue: Number(input.faceValue),
    yieldRate: Number(input.yieldRate),
    tenorDays,
    taxRate: Number(input.taxRate),
  });
  const fees = settings === undefined ? feesFor(Number(input.faceValue), tenorDays) : calculateFeeSettings(Number(input.faceValue), tenorDays, settings);
  // The rounded figures are the ones that get stored, and the wallet rebuilds
  // its expected profit from them. Working from the unrounded values here made
  // the same bill read 23,046.14 in the wallet and 23,046.15 in the calculator.
  const grossReturn = round2(result.grossReturn);
  const taxAmount = round2(result.taxAmount);
  const netProfitAfterFees = netAfterFees(grossReturn, taxAmount, fees);
  // What lands at maturity, from the same function the wallet uses for a
  // stored bill. The calculator must not be a second opinion.
  const netRecovered = netAtMaturity(result.totalPayout, taxAmount, fees);

  return {
    issueDate,
    tenorDays,
    maturityDate: maturityDate(issueDate, tenorDays),
    purchasePrice: round2(result.purchasePrice),
    grossReturn,
    taxAmount,
    netReturn: round2(grossReturn - taxAmount),
    totalPayout: result.totalPayout,
    realProfitPercent: round2(result.realProfitPercent),
    fees,
    feesTotal: feesTotal(fees),
    netAfterFees: netProfitAfterFees,
    netProfitAfterFees,
    netRecovered,
    // Legacy alias for the older client: same value, older name.
    profitRatio: round2(result.realProfitPercent),
  };
}

/** POST /v1/ledger/preview: the confirm card's numbers, nothing stored. */
export async function postPreview(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireReadable(session);
  const body = await readJson<BillInput>(request);
  const settings = await readFeeSettings(ctx.db(), isoDate(body?.issueDate, 'issueDate'));
  const result = computeBill(body, settings);
  // A read-only account may still calculate; it just may not leave the record.
  if (!isReadOnly(account)) await recordLastRun(ctx, account.id, 'primary', body, result);
  return json(result);
}

/** GET /v1/ledger/trash: what was deleted in the last 30 days. */
export async function getTrash(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireReadable(session);
  const rows = await withAccount(ctx.db(), account.id, tx => tx.unsafe(
    `select id::text as id, face_value::float8 as "faceValue", tenor_days as "tenorDays",
        issue_date::text as "issueDate", maturity_date::text as "maturityDate",
        deleted_at as "deletedAt",
        greatest(0, 30 - floor(extract(epoch from (now() - deleted_at)) / 86400))::int as "daysLeft"
      from tbill_purchases where account_id = $1::uuid and deleted_at is not null
      order by deleted_at desc limit 200`,
    [account.id],
  ), { retry: true });
  return json({ bills: rows });
}

/** POST /v1/ledger/trash/{id}/restore */
export async function postRestoreBill(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireWritable(session);
  const billId = parseBillId(id);
  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    const restored = await tx.unsafe<{ id: string }[]>(
      `update tbill_purchases set deleted_at = null, version = version + 1, updated_at = now()
        where id = $1::int and account_id = $2::uuid and deleted_at is not null
        returning id::text as id`,
      [billId, account.id],
    );
    if (restored.length === 0) throw new ApiError(404, 'bill_not_found', 'هذا الإذن ليس في سلة المحذوفات.');
    await tx`delete from deleted_bill_exports where account_id = ${account.id}::uuid and bill_id = ${billId}`;
    return snapshotAfter(tx, account, null, env);
  });
  return json({ snapshot: result });
}

/**
 * أ٢: deleted bills go after 30 days, run by the daily cron.
 *
 * This used to be an unscoped delete from the Worker. Under the bills_api role
 * that matched nothing: the table's policy is account_id = app.account_id(), and
 * a cron has no single account, so every night reported 0 and nothing was ever
 * removed. sql/021 does the same work as a security-definer function, which is
 * the only way the sweep can reach rows it is not scoped to.
 */
export async function purgeExpiredTrash(db: Sql): Promise<number> {
  const rows = await db.unsafe<{ removed: number }[]>(
    'select purge_expired_trash(30) as removed',
  );
  return Number(rows[0]?.removed ?? 0);
}

/** Compute the secondary-market estimate without writing a bill. */
export async function postSecondaryPreview(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const account = requireReadable(await requireSession(request, env, ctx));
  const input = await readJson<SecondaryInput>(request);
  if (!input || !Number.isSafeInteger(input.holdingDays) || !Number.isSafeInteger(input.originalTenorDays)) {
    throw new ApiError(400, 'invalid_input', 'أدخل أجل الإذن وأيام الاحتفاظ بأعداد صحيحة.');
  }
  const estimate = secondarySale(input);
  const salePrice = round2(estimate.salePrice);
  const taxAmount = round2(estimate.taxAmount);
  const answer = {
    originalPurchasePrice: round2(estimate.originalPurchasePrice),
    salePrice,
    grossProfit: round2(estimate.grossProfit),
    taxAmount,
    netProfit: round2(estimate.netProfit),
    saleNet: round2(salePrice - taxAmount),
    periodYield: estimate.periodYieldPercent,
    remainingDays: input.originalTenorDays - input.holdingDays,
  };
  if (!isReadOnly(account)) await recordLastRun(ctx, account.id, 'secondary', input, answer);
  return json(answer);
}

/** Keeps the last calculation per account; the snapshot returns it as lastRun. */
async function recordLastRun(ctx: RequestContext, accountId: string, kind: 'primary' | 'secondary', inputs: unknown, result: unknown): Promise<void> {
  await withAccount(ctx.db(), accountId, (tx) => tx.unsafe(
    `insert into calc_last_run (account_id, kind, inputs, result, ran_at)
     values ($1::uuid, $2, $3::jsonb, $4::jsonb, now())
     on conflict (account_id) do update
       set kind = excluded.kind, inputs = excluded.inputs, result = excluded.result, ran_at = now()`,
    [accountId, kind, JSON.stringify(inputs), JSON.stringify(result)],
  ));
}

/**
 * GET /v1/ledger/bills?offset=&limit=
 *
 * One page of the account's own bills, in the same order the snapshot uses. The
 * wallet asks for the next page as he scrolls instead of receiving every bill
 * in one body.
 */
/**
 * GET /v1/ledger/entries?offset=&limit=
 *
 * ف٠١: the wallet's log, a page at a time. The snapshot no longer carries every
 * movement; this is where they come from.
 */
export async function getEntriesPage(
  request: Request,
  env: Env,
  ctx: RequestContext,
): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireReadable(session);
  const url = new URL(request.url);
  const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
  const limit = Number.parseInt(url.searchParams.get('limit') ?? '60', 10);
  return withAccount(ctx.db(), account.id, async (tx) => {
    const rows = await loadBills(tx, account.id);
    const page = entriesPage(rows, cairoToday(), {
      offset: Number.isFinite(offset) ? offset : 0,
      limit: Number.isFinite(limit) ? limit : 60,
    });
    return json(page);
  });
}

export async function getBillsPage(
  request: Request,
  env: Env,
  ctx: RequestContext,
): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireReadable(session);
  const url = new URL(request.url);
  const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
  const limit = Number.parseInt(url.searchParams.get('limit') ?? String(WALLET_PAGE_SIZE), 10);
  if (!Number.isFinite(offset) || offset < 0) {
    throw new ApiError(400, 'bad_cursor', 'موضع الصفحة غير صحيح.');
  }
  const rows = await withAccount(ctx.db(), account.id, (tx) => loadBills(tx, account.id));
  const view = walletView(rows, cairoToday(), { offset, limit });
  return json({ bills: view.bills, nextCursor: view.nextCursor, billsCount: view.billsCount });
}

/** POST /v1/ledger/bills */
export async function postBill(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireWritable(session);
  const body = await readJson<BillInput>(request);
  const issueDate = isoDate(body?.issueDate, 'issueDate');
  const text = note(body.note);

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    const count = await tx.unsafe<{ n: number }[]>(
      `select count(*)::int as n from tbill_purchases where account_id = $1::uuid and deleted_at is null`,
      [account.id],
    );
    if ((count[0]?.n ?? 0) >= BILLS_MAX) {
      throw new ApiError(400, 'too_many_bills', 'وصلت المحفظة إلى الحد الأقصى لعدد الأذون.');
    }

    const feeSettings = await readFeeSettings(tx, issueDate);
    const computed = computeBill(body, feeSettings);
    const id = await insertBill(tx, {
      accountId: account.id,
      createdOn: cairoToday(),
      faceValue: Number(body.faceValue),
      yieldRate: Number(body.yieldRate),
      tenorDays: computed.tenorDays,
      taxRate: Number(body.taxRate),
      purchasePrice: computed.purchasePrice,
      grossReturn: computed.grossReturn,
      taxAmount: computed.taxAmount,
      issueDate: computed.issueDate,
      maturityDate: computed.maturityDate,
      purchaseFee: computed.fees.purchase,
      redemptionFee: computed.fees.redemption,
      custodyFee: computed.fees.custody,
      note: text,
      feeSettings,
    });

    return { id, computed, snapshot: await snapshotAfter(tx, account, null, env) };
  });

  return json({ bill: { id: result.id, ...result.computed }, snapshot: result.snapshot }, { status: 201 });
}

/**
 * ح٠٥: the rule for a recorded sale, in one place. A price or a net of zero is
 * not a sale, and the net has to be the price minus its tax to the piaster.
 */
export function assertSaleAmounts(input: {
  price: number | null;
  net: number | null;
  tax?: number | null;
}): void {
  for (const value of [input.price, input.net]) {
    if (value !== null && value <= 0) {
      throw new ApiError(400, 'sale_amount_invalid', 'سعر البيع وصافي البيع يجب أن يكونا أكبر من صفر.');
    }
  }
  if (input.price === null || input.net === null) return;
  const expected = round2(input.price - (input.tax ?? 0));
  if (Math.abs(expected - input.net) > 0.01) {
    throw new ApiError(400, 'sale_net_mismatch', 'صافي البيع لا يساوي سعر البيع بعد الضريبة. راجع الأرقام.');
  }
}

const PATCH_COLUMNS: Record<string, { column: string; kind: 'date' | 'money' | 'text' }> = {
  issueDate: { column: 'issue_date', kind: 'date' },
  note: { column: 'note', kind: 'text' },
  actualPurchaseDebitDate: { column: 'actual_purchase_debit_date', kind: 'date' },
  actualPurchaseDebit: { column: 'actual_purchase_debit', kind: 'money' },
  actualCreditDate: { column: 'actual_credit_date', kind: 'date' },
  actualProceeds: { column: 'actual_proceeds', kind: 'money' },
  actualTaxDebit: { column: 'actual_tax_debit', kind: 'money' },
  actualFees: { column: 'actual_fees', kind: 'money' },
  soldOn: { column: 'sold_on', kind: 'date' },
  salePrice: { column: 'sale_price', kind: 'money' },
  saleTax: { column: 'sale_tax', kind: 'money' },
  saleNet: { column: 'sale_net', kind: 'money' },
};

const CONFIRM_COLUMNS: Record<string, string> = {
  purchase_debit_date: 'actual_purchase_debit_date',
  purchase_debit: 'actual_purchase_debit',
  credit_date: 'actual_credit_date',
  proceeds: 'actual_proceeds',
  tax: 'actual_tax_debit',
  fees: 'actual_fees',
};

/**
 * A bill id from the path.
 *
 * `tbill_purchases.id` is an integer, not a uuid: the app receives it as text from
 * the snapshot and sends it back, so it arrives as digits. Validated here and cast
 * to int in the statements, which is also what keeps a nonsense id a 404 instead
 * of a database error.
 */
export function parseBillId(value: string): number {
  if (!/^\d{1,10}$/.test(value)) {
    throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) {
    throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
  }
  return id;
}

/** PATCH /v1/ledger/bills/{id}: every field carries the version the client last saw. */
export async function patchBill(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireWritable(session);
  const billId = parseBillId(id);

  const body = await readJson<BillInput & Record<string, unknown>>(request);
  const version = Number(body.version);
  if (!Number.isInteger(version)) {
    throw new ApiError(400, 'version_required', 'النسخة مطلوبة لتعديل الإذن.');
  }

  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  let recomputeMaturity = false;
  let tenorDays: number | null = null;

  for (const [key, spec] of Object.entries(PATCH_COLUMNS)) {
    if (!(key in body)) continue;
    const raw = body[key];
    let value: string | number | null;
    if (spec.kind === 'date') value = optionalIsoDate(raw, key);
    else if (spec.kind === 'money') value = optionalMoney(raw, key);
    else value = note(raw);
    params.push(value);
    sets.push(`${spec.column} = $${params.length}`);
    if (key === 'issueDate') recomputeMaturity = true;
  }

  if (sets.length === 0) throw new ApiError(400, 'nothing_to_update', 'لا يوجد ما يُعدّل.');

  // ح٠٥: a sale is money. A zero or negative price, or a net that is not the
  // price minus its tax, is refused here rather than stored and shown in the
  // ledger as if it were real.
  const saleTouched = ['salePrice', 'saleTax', 'saleNet'].some((key) => key in body);
  if (saleTouched) {
    assertSaleAmounts({
      price: 'salePrice' in body ? optionalMoney(body.salePrice, 'salePrice') : null,
      net: 'saleNet' in body ? optionalMoney(body.saleNet, 'saleNet') : null,
    });
  }

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    if (saleTouched) {
      const current = await tx.unsafe<{ sale_price: number | null; sale_tax: number | null; sale_net: number | null }[]>(
        `select sale_price::float8 as sale_price, sale_tax::float8 as sale_tax, sale_net::float8 as sale_net
           from tbill_purchases where id = $1::int and account_id = $2::uuid`,
        [billId, account.id],
      );
      const row = current[0];
      if (!row) throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
      const merged = {
        price: 'salePrice' in body ? optionalMoney(body.salePrice, 'salePrice') : row.sale_price,
        tax: 'saleTax' in body ? optionalMoney(body.saleTax, 'saleTax') : row.sale_tax,
        net: 'saleNet' in body ? optionalMoney(body.saleNet, 'saleNet') : row.sale_net,
      };
      assertSaleAmounts(merged);
    }
    if (recomputeMaturity) {
      const current = await tx.unsafe<{ tenor_days: number; issue_date: string }[]>(
        `select tenor_days, issue_date::text as issue_date from tbill_purchases
          where id = $1::int and account_id = $2::uuid`,
        [billId, account.id],
      );
      const row = current[0];
      if (!row) throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
      tenorDays = row.tenor_days;
      const issue = body.issueDate as string;
      params.push(maturityDate(isoDate(issue, 'issueDate'), tenorDays));
      sets.push(`maturity_date = $${params.length}::date`);
    }

    params.push(billId, account.id, version);
    const updated = await tx.unsafe<{ id: string }[]>(
      `update tbill_purchases
          set ${sets.join(', ')}, version = version + 1, updated_at = now()
        where id = $${params.length - 2}::int
          and account_id = $${params.length - 1}::uuid
          and version = $${params.length}
        returning id::text as id`,
      params,
    );

    if (updated.length === 0) {
      const exists = await tx.unsafe<{ n: number }[]>(
        `select count(*)::int as n from tbill_purchases where id = $1::int and account_id = $2::uuid`,
        [billId, account.id],
      );
      if ((exists[0]?.n ?? 0) === 0) throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
      throw new ApiError(409, 'stale_version', 'تم تعديل هذا الإذن من مكان آخر، أعد التحميل ثم حاول.');
    }

    return snapshotAfter(tx, account, null, env);
  });

  return json({ snapshot: result });
}

/** POST /v1/ledger/bills/{id}/confirm: one field from the bank statement at a time. */
export async function postConfirm(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireWritable(session);
  const billId = parseBillId(id);

  const body = await readJson<{ field?: string; value?: unknown; version?: number }>(request);
  const field = body.field ?? '';
  const column = CONFIRM_COLUMNS[field];
  if (!column) throw new ApiError(400, 'invalid_field', 'حقل غير معروف في كشف الحساب.');

  const isDate = column.endsWith('_date');
  const value = isDate ? optionalIsoDate(body.value, field) : optionalMoney(body.value, field);
  const version = Number(body.version);
  if (!Number.isInteger(version)) {
    throw new ApiError(400, 'version_required', 'النسخة مطلوبة لتأكيد القيمة.');
  }

  const params: (string | number | null)[] = [value, field, billId, account.id, version];

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    const updated = await tx.unsafe<{ id: string }[]>(
      `update tbill_purchases
          set ${column} = $1,
              confirmed_fields = nullif(trim(both ',' from
                coalesce(confirmed_fields, '') || ',' || $2), ''),
              fees_confirmed = case when $2 = 'fees' then true else fees_confirmed end,
              version = version + 1,
              updated_at = now()
        where id = $3::int and account_id = $4::uuid and version = $5
        returning id::text as id`,
      params,
    );

    if (updated.length === 0) {
      const exists = await tx.unsafe<{ n: number }[]>(
        `select count(*)::int as n from tbill_purchases where id = $1::int and account_id = $2::uuid`,
        [billId, account.id],
      );
      if ((exists[0]?.n ?? 0) === 0) throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
      throw new ApiError(409, 'stale_version', 'تم تعديل هذا الإذن من مكان آخر، أعد التحميل ثم حاول.');
    }

    return snapshotAfter(tx, account, null, env);
  });

  return json({ snapshot: result });
}

/**
 * POST /v1/ledger/wipe: «مسح جميع البيانات».
 *
 * The admin's own danger-zone action. Every bill of the account is soft-deleted
 * in one statement, exactly like a single delete: the rows stay recoverable in
 * the trash for thirty days and each one is copied to deleted_bill_exports, so
 * "wipe" is never a silent destruction of data that cannot be undone. The
 * caller must repeat the phrase, so no tap alone can reach it.
 */
export async function wipeBills(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireWritable(session);
  requireAdmin(session);

  const body = await readJson<{ confirm?: string }>(request);
  if ((body.confirm ?? '').trim() !== 'امسح كل شيء') {
    throw new ApiError(400, 'confirm_required', 'اكتب «امسح كل شيء» للتأكيد.');
  }

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    await tx.unsafe(
      `with original as (
         update tbill_purchases b
            set deleted_at = now(), version = b.version + 1, updated_at = now()
          where b.account_id = $1::uuid and b.deleted_at is null
          returning b.*
       ) insert into deleted_bill_exports (account_id, bill_id, row_data)
         select account_id, id, to_jsonb(original) from original`,
      [account.id],
    );
    return snapshotAfter(tx, account, null, env);
  });

  return json({ snapshot: result });
}

/** DELETE /v1/ledger/bills/{id}?version=N */
export async function deleteBill(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireWritable(session);
  const billId = parseBillId(id);

  const url = new URL(request.url);
  const version = Number(url.searchParams.get('version'));
  if (!Number.isInteger(version)) {
    throw new ApiError(400, 'version_required', 'النسخة مطلوبة للحذف.');
  }

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    const trashed = await tx.unsafe<{ id: string }[]>(
      `with original as (
         update tbill_purchases b
            set deleted_at = now(), version = b.version + 1, updated_at = now()
          where b.id = $1::int and b.account_id = $2::uuid and b.version = $3 and b.deleted_at is null
          returning b.*
       ) insert into deleted_bill_exports (account_id, bill_id, row_data)
         select account_id, id, to_jsonb(original) from original
         returning bill_id::text as id`,
      [billId, account.id, version],
    );
    if (trashed.length === 0) {
      const exists = await tx.unsafe<{ n: number }[]>(
        `select count(*)::int as n from tbill_purchases
          where id = $1::int and account_id = $2::uuid and deleted_at is null`,
        [billId, account.id],
      );
      if ((exists[0]?.n ?? 0) === 0) throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
      throw new ApiError(409, 'stale_version', 'تم تعديل هذا الإذن من مكان آخر، أعد التحميل ثم حاول.');
    }
    return snapshotAfter(tx, account, null, env);
  });

  return json({ snapshot: result });
}


/**
 * GET /v1/ledger/export: the whole ledger as a CSV file.
 *
 * A read of the account's own bills, so the retry is safe. The file is built from
 * the same rows the snapshot reads, which is what keeps the export and the wallet
 * from disagreeing about a bill.
 */
export async function getExport(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireReadable(session);

  const rows = await withAccount(ctx.db(), account.id, (tx) => loadBills(tx, account.id), { retry: true });
  const today = cairoToday();
  const format = new URL(request.url).searchParams.get('format');
  if (format === 'xlsx') {
    return new Response(billsXlsx(rows), { headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename="bills-${today}.xlsx"`,
    }});
  }
  if (format !== null && format !== 'csv') throw new ApiError(400, 'invalid_export_format', 'صيغة التصدير غير متاحة.');

  return new Response(billsCsvBytes(rows), {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="bills-${today}.csv"`,
    },
  });
}
