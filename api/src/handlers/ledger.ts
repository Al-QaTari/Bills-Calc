import { withAccount, type Sql } from '../db';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import type { Env } from '../env';
import type { RequestContext } from '../request-context';
import { cairoToday } from '../market';
import { maturityDate, primaryYield, round2 } from '../money';
import { feesFor } from '../ledgerView';
import { billsCsvBytes } from '../csv';
import { insertBill } from '../bills';
import { requireActive, requireSession, type Session } from './auth';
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
    throw new ApiError(400, 'note_too_long', `الملاحظة أطول من ${NOTE_MAX} حرف.`);
  }
  return value;
}

function computeBill(input: BillInput) {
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
  const fees = feesFor(Number(input.faceValue), tenorDays);
  const netAfterFees = round2(
    result.netReturn - fees.purchase - fees.redemption - fees.custody,
  );

  return {
    issueDate,
    tenorDays,
    maturityDate: maturityDate(issueDate, tenorDays),
    purchasePrice: round2(result.purchasePrice),
    grossReturn: round2(result.grossReturn),
    taxAmount: round2(result.taxAmount),
    netReturn: round2(result.netReturn),
    totalPayout: result.totalPayout,
    realProfitPercent: round2(result.realProfitPercent),
    fees,
    netAfterFees,
    // Legacy aliases for the older client: same values, older names.
    netProfitAfterFees: netAfterFees,
    profitRatio: round2(result.realProfitPercent),
  };
}

/** POST /v1/ledger/preview: the confirm card's numbers, nothing stored. */
export async function postPreview(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireActive(session);
  const body = await readJson<BillInput>(request);
  return json(computeBill(body));
}

/** POST /v1/ledger/bills */
export async function postBill(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireActive(session);
  const body = await readJson<BillInput>(request);
  const computed = computeBill(body);
  const text = note(body.note);

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    const count = await tx.unsafe<{ n: number }[]>(
      `select count(*)::int as n from tbill_purchases where account_id = $1::uuid`,
      [account.id],
    );
    if ((count[0]?.n ?? 0) >= BILLS_MAX) {
      throw new ApiError(400, 'too_many_bills', 'وصلت المحفظة إلى الحد الأقصى لعدد الأذون.');
    }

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
    });

    return { id, snapshot: await snapshotAfter(tx, account) };
  });

  return json({ bill: { id: result.id, ...computed }, snapshot: result.snapshot }, { status: 201 });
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
  const account = requireActive(session);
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

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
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

    return snapshotAfter(tx, account);
  });

  return json({ snapshot: result });
}

/** POST /v1/ledger/bills/{id}/confirm: one field from the bank statement at a time. */
export async function postConfirm(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireActive(session);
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

    return snapshotAfter(tx, account);
  });

  return json({ snapshot: result });
}

/** DELETE /v1/ledger/bills/{id}?version=N */
export async function deleteBill(request: Request, env: Env, id: string, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireActive(session);
  const billId = parseBillId(id);

  const url = new URL(request.url);
  const version = Number(url.searchParams.get('version'));
  if (!Number.isInteger(version)) {
    throw new ApiError(400, 'version_required', 'النسخة مطلوبة للحذف.');
  }

  const result = await withAccount(ctx.db(), account.id, async (tx) => {
    const deleted = await tx.unsafe<{ id: string }[]>(
      `delete from tbill_purchases
        where id = $1::int and account_id = $2::uuid and version = $3
        returning id::text as id`,
      [billId, account.id, version],
    );
    if (deleted.length === 0) {
      const exists = await tx.unsafe<{ n: number }[]>(
        `select count(*)::int as n from tbill_purchases where id = $1::int and account_id = $2::uuid`,
        [billId, account.id],
      );
      if ((exists[0]?.n ?? 0) === 0) throw new ApiError(404, 'bill_not_found', 'الإذن غير موجود.');
      throw new ApiError(409, 'stale_version', 'تم تعديل هذا الإذن من مكان آخر، أعد التحميل ثم حاول.');
    }
    return snapshotAfter(tx, account);
  });

  return json({ snapshot: result });
}

export type { Session };

/**
 * GET /v1/ledger/export: the whole ledger as a CSV file.
 *
 * A read of the account's own bills, so the retry is safe. The file is built from
 * the same rows the snapshot reads, which is what keeps the export and the wallet
 * from disagreeing about a bill.
 */
export async function getExport(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  const account = requireActive(session);

  const rows = await withAccount(ctx.db(), account.id, (tx) => loadBills(tx, account.id), { retry: true });
  const today = cairoToday();

  return new Response(billsCsvBytes(rows), {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="bills-${today}.csv"`,
    },
  });
}
