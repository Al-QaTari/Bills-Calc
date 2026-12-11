import { ApiError } from './errors';
import type { Sql } from './db';

/**
 * Saving a bill, against the table that actually exists.
 *
 * `tbill_purchases` predates this API. Its `id` is an integer with no usable
 * automatic default (the Python app allocates the bill number itself), and
 * `fees_confirmed` is NOT NULL. Both are supplied explicitly here, and so is every
 * other NOT NULL column: id, created_on, face_value, yield_rate, tenor_days,
 * tax_rate, purchase_price, gross_return, tax_amount, issue_date, maturity_date,
 * fees_confirmed, version, updated_at. (`alerted_on` and `alert_stage` are the
 * alerting columns and are nullable, so they are left alone.)
 */

export interface NewBill {
  accountId: string;
  /** YYYY-MM-DD on the Cairo calendar, the day the bill was recorded. */
  createdOn: string;
  faceValue: number;
  yieldRate: number;
  tenorDays: number;
  taxRate: number;
  purchasePrice: number;
  grossReturn: number;
  taxAmount: number;
  issueDate: string;
  maturityDate: string;
  purchaseFee: number;
  redemptionFee: number;
  custodyFee: number;
  note: string | null;
}

/**
 * The next bill number.
 *
 * A table lock, not an insert-select, and the reason is that a single statement
 * cannot read max(id) and insert it safely: under READ COMMITTED two concurrent
 * inserts both read the same maximum and one of them then fails on the duplicate.
 * SHARE ROW EXCLUSIVE conflicts with the ROW EXCLUSIVE lock every writer takes,
 * so writers queue behind each other, while plain SELECTs (the snapshot, the
 * export) are not blocked. The lock is held only for the transaction that already
 * wraps this call.
 */
export async function insertBill(tx: Sql, bill: NewBill): Promise<string> {
  await tx.unsafe('lock table tbill_purchases in share row exclusive mode');

  const next = await tx.unsafe<{ id: number }[]>(
    'select coalesce(max(id), 0) + 1 as id from tbill_purchases',
  );
  const id = Number(next[0]?.id ?? 1);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ApiError(500, 'bill_id_failed', 'تعذّر تحديد رقم الإذن. أبلغني بهذه الرسالة.');
  }

  const rows = await tx.unsafe<{ id: string }[]>(
    `insert into tbill_purchases
       (id, account_id, created_on, face_value, yield_rate, tenor_days, tax_rate,
        purchase_price, gross_return, tax_amount, issue_date, maturity_date,
        purchase_fee, redemption_fee, custody_fee, fees_confirmed, note, version, updated_at)
     values ($1::int, $2::uuid, $3::date, $4, $5, $6, $7, $8, $9, $10, $11::date, $12::date,
             $13, $14, $15, false, $16, 1, now())
     returning id::text as id`,
    [
      id,
      bill.accountId,
      bill.createdOn,
      bill.faceValue,
      bill.yieldRate,
      bill.tenorDays,
      bill.taxRate,
      bill.purchasePrice,
      bill.grossReturn,
      bill.taxAmount,
      bill.issueDate,
      bill.maturityDate,
      bill.purchaseFee,
      bill.redemptionFee,
      bill.custodyFee,
      bill.note,
    ],
  );

  const saved = rows[0]?.id;
  if (!saved) throw new ApiError(500, 'insert_failed', 'تعذّر حفظ الإذن.');
  return saved;
}
