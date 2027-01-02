import { arabicCount } from '../format';
import { logWorkerEvent } from '../logging';
import { calculateFeeSettings, readFeeSettings, saleCommission, type FeeSettings } from '../fee-settings';
import { withAccount, type Sql } from '../db';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { cairoToday } from '../market';
import { assertAmountInput, assertTenorInput, assertYieldInput, feesFor, feesTotal, maturityDate, maturityProblem, netAfterFees, netAtMaturity, primaryYield, round2, saleNetOf, secondarySale, type SaleFeeSettings, type SecondaryInput } from '../money';
import { entriesPage, walletView, WALLET_PAGE_SIZE } from '../ledgerView';
import { billsCsvBytes } from '../csv';
import { billsXlsx } from '../xlsx';
import { insertBill } from '../bills';
import { requireReadable, requireWritable, requireSession, type Session , requireAdmin } from './auth';
import { isReadOnly } from '../accounts';
import { snapshotAfter, loadBills } from './snapshot';

const NOTE_MAX = 500;
const BILLS_MAX = 20000;

/**
 * The tax rate the customer typed, or a refusal.
 *
 * `Number("")` is 0, and 0 is a valid rate, so a blank field was stored as a 0%
 * bill: the profit on screen came out with no tax taken at all, and the row said
 * the bank had charged nothing. A blank field means "not entered", which is a
 * different thing from "no tax", and the app never sends one - its calculator
 * falls back to its own default rate before it calls (lib/features/calculator/
 * calculator_screen.dart, _taxRateValue). An explicit 0 is still accepted,
 * because a rate of zero is a real instruction.
 */
export function readTaxRate(value: unknown): number {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    throw new ApiError(
      400,
      'tax_rate_required',
      'أدخل نسبة الضريبة. الحقل الفاضي مش معناه صفر، ولو النسبة صفر اكتبها.',
    );
  }
  // A withholding rate from 0 to 100%, which is the same bound the calculator's own
  // validation puts on it (money.ts, validatePrimaryInput). Egypt withholds 20% of a
  // treasury bill's return from an individual and the app starts from that
  // (constants.py:40, DEFAULT_TAX_RATE_PERCENT); the field exists so he can type his
  // own, and 20.5 has to stay 20.5. Above 100% the tax is larger than the whole
  // return it is taken from, and below zero it pays him a subsidy on tax.
  //
  // Before this, the function returned Number(value) as it arrived: a negative rate
  // raised the profit, a rate of a million multiplied the tax by ten thousand, and
  // 'abc' became NaN, which then made every figure on the bill NaN.
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new ApiError(400, 'invalid_input', 'نسبة الضريبة لازم تكون بين 0 و100.');
  }
  const rate = Number(typeof value === 'string' ? value.trim() : value);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    throw new ApiError(400, 'invalid_input', 'نسبة الضريبة لازم تكون بين 0 و100.');
  }
  return rate;
}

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
  // The pattern checks the shape, not the day: '2026-02-30' matches it and is not a
  // date. Date.UTC rolls it to 2 March, so the maturity of a 91-day bill came back
  // as 2026-06-01 and the row was only refused later, by the database's date
  // column, as a storage error rather than a 400 that names the field.
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const asDate = new Date(Date.UTC(year, month - 1, day));
  if (
    asDate.getUTCFullYear() !== year ||
    asDate.getUTCMonth() !== month - 1 ||
    asDate.getUTCDate() !== day
  ) {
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

/** A value that has to be there: the confirm path refuses an empty one. */
function requiredMoney(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ApiError(400, 'confirm_value_required', `أدخل قيمة صحيحة قبل تأكيد الحقل: ${field}`);
  }
  return round2(value);
}

function requiredIsoDate(value: unknown, field: string): string {
  if (value === null || value === undefined || value === '') {
    throw new ApiError(400, 'confirm_value_required', `أدخل تاريخًا صحيحًا قبل تأكيد الحقل: ${field}`);
  }
  return isoDate(value, field);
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
  // Row 22: the face value a customer types follows the amount rule (positive, a
  // multiple of 25,000, sanity-bounded); the arithmetic below then just prices it.
  const faceValue = assertAmountInput(Number(input.faceValue), 'القيمة الاسمية');
  const result = primaryYield({
    faceValue,
    yieldRate: Number(input.yieldRate),
    tenorDays,
    taxRate: readTaxRate(input.taxRate),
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
  // The request's own tenor and yield, before anything is priced: `computeBill` is
  // also called with a stored row on the replay path, where an imported bill's
  // tenor must not be judged by today's rule.
  assertTenorInput(body?.tenorDays);
  assertYieldInput(body?.yieldRate);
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
 * DELETE /v1/ledger/trash/{id}: out of the trash for good.
 *
 * His decision, 23 December: every customer may remove his own trashed bill
 * permanently; the confirmation in the app says it cannot be undone. The rule that
 * keeps it safe is in the database, not here: `delete_trashed_bill` only matches a
 * row that is already trashed and belongs to this account, so a live bill can never
 * be reached through this route whatever id arrives.
 *
 * The recovery copy (`deleted_bill_exports`) goes in the same transaction, exactly
 * as the restore path does - a hard delete that leaves a readable copy behind is
 * not a delete.
 */
export async function deleteTrashedBill(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireWritable(session);
  const billId = parseBillId(id);
  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    const removed = await tx.unsafe<{ removed: boolean }[]>(
      `select delete_trashed_bill($1::uuid, $2::int) as removed`,
      [account.id, billId],
    );
    if (removed[0]?.removed !== true) {
      throw new ApiError(404, 'bill_not_found', 'هذا الإذن ليس في سلة المحذوفات.');
    }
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

/**
 * أ٢: the sign-in throttle forgets a subject after a quiet week.
 *
 * `auth_throttle` had no expiry at all: one row per address that ever failed a
 * sign-in, kept forever. A row that is blocked right now is never dropped early,
 * which is why the function checks the block as well as the age. Security
 * definer, like the trash purge, so the cron is not silently scoped to nothing.
 */
export async function purgeAuthThrottle(db: Sql): Promise<number> {
  const rows = await db.unsafe<{ removed: number }[]>(
    'select purge_auth_throttle(7) as removed',
  );
  return Number(rows[0]?.removed ?? 0);
}

/**
 * أ٢: a recovery copy of a deleted bill goes after the same 30 days the trash
 * keeps. `deleted_bill_exports` is under row-level security, so this has to be
 * the function and not a delete: unscoped, the Worker's delete matches zero rows
 * and reports success.
 */
export async function purgeExpiredBillExports(db: Sql): Promise<number> {
  const rows = await db.unsafe<{ removed: number }[]>(
    'select purge_expired_bill_exports(30) as removed',
  );
  return Number(rows[0]?.removed ?? 0);
}

/** Compute the secondary-market estimate without writing a bill. */
/**
 * The fee settings a sale is priced with.
 *
 * With no bill, today's row - the free-standing calculator. With a bill, that
 * bill's own numbers: its stored purchase fee, which is what it actually cost
 * him, and the rates it was bought under. The purchase fee moved on 2026-12-29
 * (0.000025 -> 0.00025, sql/063), so pricing an old bill from today's row charges
 * it ten times the fee it paid and the card disagrees with the wallet, which has
 * always read the stored figure.
 */
async function settingsForSale(
  ctx: RequestContext,
  accountId: string,
  billId: number | undefined,
  today: FeeSettings,
): Promise<SaleFeeSettings> {
  if (billId === undefined) {
    return {
      saleRate: today.saleRate,
      saleMin: today.saleMin,
      saleMax: today.saleMax,
      custodyAnnualRate: today.custodyAnnualRate,
      purchaseRate: today.purchaseRate,
      purchaseCap: today.purchaseCap,
    };
  }
  const rows = await withAccount(ctx.db(), accountId, (tx) =>
    tx.unsafe<{ purchase_fee: number | null; applied_fee_settings: FeeSettings | null }[]>(
      `select purchase_fee::float8 as purchase_fee, applied_fee_settings
         from tbill_purchases
        where id = $1::int and account_id = $2::uuid and deleted_at is null`,
      [billId, accountId],
    ),
  );
  const row = rows[0];
  if (!row) throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
  // A row written before 013 has no applied settings; its stored purchase fee is
  // still the truth about what it cost, so only the rates fall back to today.
  const rates = row.applied_fee_settings ?? today;
  return {
    saleRate: rates.saleRate,
    saleMin: rates.saleMin,
    saleMax: rates.saleMax,
    custodyAnnualRate: rates.custodyAnnualRate,
    purchaseRate: rates.purchaseRate,
    purchaseCap: rates.purchaseCap,
    storedPurchaseFee: row.purchase_fee ?? undefined,
  };
}

export async function postSecondaryPreview(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const account = requireReadable(await requireSession(request, env, ctx));
  const input = await readJson<SecondaryInput>(request);
  if (!input || !Number.isSafeInteger(input.holdingDays) || !Number.isSafeInteger(input.originalTenorDays)) {
    throw new ApiError(400, 'invalid_input', 'أدخل أجل الإذن وأيام الاحتفاظ بأعداد صحيحة.');
  }
  // The sale commission and the custody rate are his settings, not constants:
  // the same row the primary calculator reads, on the same day.
  const feeSettings = await readFeeSettings(ctx.db(), cairoToday());
  // Row 22: the same rule on the nominal this screen takes.
  assertAmountInput(Number(input.faceValue), 'القيمة الاسمية');
  if (input.billId !== undefined && !Number.isSafeInteger(input.billId)) {
    throw new ApiError(400, 'invalid_input', 'معرّف الإذن غير صالح.');
  }
  const estimate = secondarySale(input, await settingsForSale(ctx, account.id, input.billId, feeSettings));
  const salePrice = round2(estimate.salePrice);
  const taxAmount = round2(estimate.taxAmount);
  const saleFee = round2(estimate.saleFee);
  const custodyFee = round2(estimate.custodyFee);
  const purchaseFee = round2(estimate.purchaseFee);
  const answer = {
    originalPurchasePrice: round2(estimate.originalPurchasePrice),
    salePrice,
    grossProfit: round2(estimate.grossProfit),
    taxAmount,
    saleFee,
    custodyFee,
    // The purchase fee is returned on its own because it was paid when the bill
    // was bought, not taken by the sale - and it is also inside feesTotal, so
    // that netProfit = grossProfit - taxAmount - feesTotal holds inside this
    // body. Without it the card showed a fee line that did not explain the profit
    // beside it: 149.66 of fees against a profit 274.66 below gross minus tax.
    purchaseFee,
    feesTotal: round2(saleFee + custodyFee + purchaseFee),
    netProfit: round2(estimate.netProfit),
    // Auditor item A: sale_net is CASH - the price minus the tax on the profit -
    // which is what sql/028 defines and what the confirm endpoint validates.
    // Netting the fees here made the preview propose a number its own endpoint
    // refused (39.90 apart on a 500,000 bill). It is derived in one place now
    // (money.saleNetOf), so the preview, the check and the PATCH cannot drift.
    saleNet: saleNetOf(salePrice, taxAmount),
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

/**
 * The client's key for a create, when it sent one.
 *
 * A double tap, a request retried after a timeout, and a form submitted twice all
 * arrive as two creates. The key is the client's statement that two calls carrying
 * it are one request, and the database keeps one row for it (sql/024). A caller
 * that sends nothing keeps the old behaviour exactly.
 */
function idempotencyKey(request: Request, body: { idempotencyKey?: unknown } | null): string | null {
  const header = request.headers.get('idempotency-key')?.trim() ?? '';
  const fromBody = typeof body?.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  const key = header || fromBody;
  if (key === '') return null;
  if (key.length > 100) {
    throw new ApiError(400, 'idempotency_key_invalid', 'مفتاح تكرار الطلب أطول من المسموح.');
  }
  return key;
}

/** POST /v1/ledger/bills */
export async function postBill(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireWritable(session);
  const body = await readJson<BillInput & { idempotencyKey?: unknown }>(request);
  const issueDate = isoDate(body?.issueDate, 'issueDate');
  // Same two rules as the preview, and before the idempotency lookup: a retry of a
  // stored bill replays from the row, but a request that names a tenor or a yield
  // outside the rule is refused here whether or not it has been seen before.
  assertTenorInput(body?.tenorDays);
  assertYieldInput(body?.yieldRate);
  const text = note(body.note);
  const key = idempotencyKey(request, body);

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    // One create at a time per account. The cap below is a count followed by an
    // insert, and two requests that both read the count before either inserted
    // both passed it; the row lock makes the second wait and count again. It also
    // keeps the idempotency check below and the insert it guards in one order, so
    // two replays of the same key cannot both miss.
    await tx.unsafe(`select id from accounts where id = $1::uuid for update`, [account.id]);

    if (key !== null) {
      const existing = await tx.unsafe<{
        id: string;
        applied_fee_settings: FeeSettings | null;
        face_value: number;
        yield_rate: number;
        tenor_days: number;
        tax_rate: number;
        issue_date: string;
      }[]>(
        `select id::text as id, applied_fee_settings,
                face_value::float8 as face_value, yield_rate::float8 as yield_rate,
                tenor_days::int as tenor_days, tax_rate::float8 as tax_rate,
                issue_date::text as issue_date
           from tbill_purchases
          where account_id = $1::uuid and idempotency_key = $2 and deleted_at is null`,
        [account.id, key],
      );
      const row = existing[0];
      if (row) {
        // The same request again: the bill already exists, so nothing is inserted
        // and the answer is the one the first call gave - its id, and the numbers
        // it was stored with (that day's fee settings, not today's).
        //
        // The numbers come from the STORED inputs, not from the body that just
        // arrived: a retry with a changed field used to return 201 with figures
        // that belonged to no stored row.
        const computed = computeBill(
          {
            faceValue: row.face_value,
            yieldRate: row.yield_rate,
            tenorDays: row.tenor_days,
            taxRate: row.tax_rate,
            issueDate: row.issue_date,
          },
          row.applied_fee_settings ?? undefined,
        );
        return { id: row.id, computed, replay: true, snapshot: await snapshotAfter(tx, account, null, env) };
      }
    }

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
      idempotencyKey: key,
    });

    return { id, computed, replay: false, snapshot: await snapshotAfter(tx, account, null, env) };
  });

  if (result.replay) {
    // Logged, not returned: the client asked for one create and gets the one
    // answer it would have got, which is what makes a retry safe to send.
    logWorkerEvent('bill_replayed');
  }
  // Same status and same body on a replay: an idempotent call has to look like
  // the call it repeats, or the app would have to know which one it is holding.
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
  const expected = saleNetOf(input.price, input.tax);
  if (Math.abs(expected - input.net) > 0.01) {
    throw new ApiError(400, 'sale_net_mismatch', 'صافي البيع لا يساوي سعر البيع بعد الضريبة. راجع الأرقام.');
  }
}

/**
 * ٢٨: the statement's figures, with the same care the sale path gives a price.
 *
 * `actualProceeds`, `actualPurchaseDebit`, `actualTaxDebit` and `actualFees` were
 * written straight from the request: a negative tax or a proceeds larger than
 * the bill itself went in as the realized profit. A statement figure is money, so
 * it gets a sign rule and a ceiling: proceeds and what was paid are above zero,
 * tax and fees may be zero, and none of them can be more than the face value.
 */
const STATEMENT_AMOUNTS: Record<string, { positive: boolean; label: string }> = {
  actual_proceeds: { positive: true, label: 'المبلغ المستلم' },
  actual_purchase_debit: { positive: true, label: 'المبلغ المخصوم عند الشراء' },
  actual_tax_debit: { positive: false, label: 'الضريبة' },
  actual_fees: { positive: false, label: 'الرسوم' },
};

function assertStatementAmount(column: string, value: number | null, faceValue: number): void {
  const rule = STATEMENT_AMOUNTS[column];
  if (!rule || value === null) return;
  if (rule.positive ? value <= 0 : value < 0) {
    throw new ApiError(
      400,
      'statement_amount_invalid',
      `${rule.label} لازم تكون ${rule.positive ? 'أكبر من صفر' : 'صفر أو أكبر'}.`,
    );
  }
  if (value > faceValue) {
    throw new ApiError(
      400,
      'statement_amount_invalid',
      `${rule.label} أكبر من الاسمية (${faceValue}). راجع كشف الحساب.`,
    );
  }
}

const PATCH_COLUMNS: Record<string, { column: string; kind: 'date' | 'money' | 'text' }> = {
  issueDate: { column: 'issue_date', kind: 'date' },
  // ج٠٨: the maturity is the bill's own, not the issue date plus a tenor the
  // app may have normalised (357/336 days is shown as 364). It moves only when
  // the person moves it.
  maturityDate: { column: 'maturity_date', kind: 'date' },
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
  // عمولة البيع اللي حاسبة السوق الثانوي حسبتها. اختيارية: تطبيق قديم ما بيبعتهاش،
  // وساعتها السيرفر بيحسبها من جدول الرسوم السارية يوم البيع ويسجلها (053).
  saleFee: { column: 'sale_fee', kind: 'money' },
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

  for (const [key, spec] of Object.entries(PATCH_COLUMNS)) {
    if (!(key in body)) continue;
    const raw = body[key];
    let value: string | number | null;
    if (spec.kind === 'date') value = optionalIsoDate(raw, key);
    else if (spec.kind === 'money') value = optionalMoney(raw, key);
    else value = note(raw);
    params.push(value);
    sets.push(`${spec.column} = $${params.length}`);
  }

  if (sets.length === 0) throw new ApiError(400, 'nothing_to_update', 'لا يوجد ما يُعدّل.');

  // ح٠٥: a sale is money. A zero or negative price, or a net that is not the
  // price minus its tax, is refused - but only where the tax is known, which is
  // inside the transaction below, on the row merged with what the request carries.
  //
  // There used to be a second, earlier check here that passed the price and the
  // net with no tax at all. Its expected net was therefore `price - 0`, so every
  // sale that carried a tax was refused as a mismatch before the correct check
  // could run: price 480000, tax 900, net 479100 came back 400. The app could not
  // record a taxed sale at all. One check, with the tax, is the whole rule.
  const saleTouched = ['salePrice', 'saleTax', 'saleNet'].some((key) => key in body);

  // The statement columns this request carries, by column name.
  const statementTouched = Object.entries(PATCH_COLUMNS)
    .filter(([key, spec]) => key in body && spec.column in STATEMENT_AMOUNTS)
    .map(([key, spec]) => ({ key, column: spec.column }));

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    if (statementTouched.length > 0) {
      const current = await tx.unsafe<{ face_value: number }[]>(
        `select face_value::float8 as face_value from tbill_purchases
          where id = $1::int and account_id = $2::uuid`,
        [billId, account.id],
      );
      const face = current[0]?.face_value;
      if (face === undefined) throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
      for (const { key, column } of statementTouched) {
        assertStatementAmount(column, optionalMoney(body[key], key), face);
      }
    }
    if (saleTouched) {
      const current = await tx.unsafe<{
        sale_price: number | null;
        sale_tax: number | null;
        sale_net: number | null;
        sale_fee: number | null;
        sold_on: string | null;
        face_value: number;
        issue_date: string;
        maturity_date: string;
        tenor_days: number;
      }[]>(
        `select sale_price::float8 as sale_price, sale_tax::float8 as sale_tax, sale_net::float8 as sale_net,
                sale_fee::float8 as sale_fee, sold_on::text as sold_on, face_value::float8 as face_value,
                issue_date::text as issue_date, maturity_date::text as maturity_date,
                tenor_days as tenor_days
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
      // ج٠٣: `sale_net` is not a free-standing field any more - migration 028 gave
      // it one meaning, the cash after tax (`price - tax`). A correction that
      // changes the price or the tax and leaves the net out is therefore a
      // correction of the net too: the stored net is derived again instead of
      // being compared against the new price and refused.
      if (!('saleNet' in body) && merged.price !== null) {
        const derived = saleNetOf(merged.price, merged.tax);
        merged.net = derived;
        params.push(derived);
        sets.push(`sale_net = $${params.length}`);
      }
      assertSaleAmounts(merged);
      // The commission the sale actually costs. The app that records a sale today
      // sends the price, the tax and the net, and no commission - so the wallet's
      // profit for a sold bill was missing it, and the card and the wallet showed
      // two different profits for the same sale. When the app does not send one,
      // it is read from the fee schedule in force on the sale date and stored, so
      // the figure is the one the calculator quoted rather than one guessed at
      // read time from today's schedule.
      const soldOn = 'soldOn' in body ? optionalIsoDate(body.soldOn, 'soldOn') : row.sold_on;
      // A sale before the issue date or after maturity is not a secondary-market
      // sale: the first does not exist yet and the second is a redemption. The
      // Streamlit screen refuses it too (ledger.sale_date_problem); this is the
      // same rule on the route a client can call directly.
      // The maturity the PATCH would leave behind: the body's value where it
      // sends one, the stored one otherwise. It must still be issue + tenor
      // within the fold (money.maturityProblem) - the 336/357-as-364 case passes,
      // a 364-day bill with a 30-day maturity does not.
      if (
        ['issueDate', 'tenorDays', 'maturityDate'].some((key) => key in body)
      ) {
        const issueAfter =
          typeof body.issueDate === 'string' ? body.issueDate : row.issue_date;
        const tenorAfter =
          body.tenorDays === undefined ? row.tenor_days : Number(body.tenorDays);
        const maturityAfter =
          typeof body.maturityDate === 'string'
            ? body.maturityDate
            : row.maturity_date;
        const problem = maturityProblem(issueAfter, tenorAfter, maturityAfter);
        if (problem) throw new ApiError(400, 'maturity_mismatch', problem);
      }
      if (soldOn !== null && (soldOn < row.issue_date || soldOn > row.maturity_date)) {
        throw new ApiError(
          400,
          'sale_date_out_of_range',
          'تاريخ البيع لازم يكون بين تاريخ الإصدار وتاريخ الاستحقاق.',
        );
      }
      if (!('saleFee' in body) && merged.price !== null && soldOn !== null && row.sale_fee === null) {
        const settings = await readFeeSettings(tx, soldOn);
        const commission = saleCommission(row.face_value, settings);
        params.push(commission);
        sets.push(`sale_fee = $${params.length}`);
      }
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

  // A confirmation is the bank statement's figure, so there has to be a figure.
  // These two used to accept null, and a body with no value wrote NULL over the
  // amount the customer had just confirmed.
  const isDate = column.endsWith('_date');
  const value = isDate ? requiredIsoDate(body.value, field) : requiredMoney(body.value, field);
  const version = Number(body.version);
  if (!Number.isInteger(version)) {
    throw new ApiError(400, 'version_required', 'النسخة مطلوبة لتأكيد القيمة.');
  }

  const params: (string | number | null)[] = [value, field, billId, account.id, version];

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    if (!isDate) {
      const current = await tx.unsafe<{ face_value: number }[]>(
        `select face_value::float8 as face_value from tbill_purchases
          where id = $1::int and account_id = $2::uuid`,
        [billId, account.id],
      );
      const face = current[0]?.face_value;
      if (face === undefined) throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
      assertStatementAmount(column, value as number, face);
    }
    const updated = await tx.unsafe<{ id: string }[]>(
      `update tbill_purchases
          set ${column} = $1,
              -- The list of confirmed fields, built once per name: confirming the
              -- same field twice used to append it a second time, so the column
              -- grew with every re-confirmation. Order is kept - the entry stays
              -- where it first appeared.
              confirmed_fields = (
                select string_agg(entry.name, ',' order by entry.first_at)
                  from (
                    select name, min(ord) as first_at
                      from unnest(string_to_array(coalesce(confirmed_fields, ''), ',') || $2::text)
                           with ordinality as u(name, ord)
                     where name <> ''
                     group by name
                  ) as entry
              ),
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
  // Number(null) is 0 and Number.isInteger(0) is true, so a request with no
  // version at all used to pass this guard and come back as 409 stale_version -
  // "somebody else changed it" for a request that never named a version (row 58).
  const rawVersion = url.searchParams.get('version');
  const version = Number(rawVersion);
  if (rawVersion === null || rawVersion.trim() === '' || !Number.isInteger(version) || version < 1) {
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
  // An empty ledger is not a file with one line in it. A header-only sheet opens in
  // a spreadsheet as a document with no rows, which reads as a broken export; the
  // answer is a sentence, for CSV and XLSX alike, and the app shows it as it is.
  if (rows.length === 0) {
    throw new ApiError(409, 'nothing_to_export', 'لا توجد أذون للتصدير.');
  }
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
