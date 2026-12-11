/**
 * The ledger: bills saved, edited, deleted and confirmed against the statement.
 *
 * Every stored figure is computed here from the preview, never taken from the
 * client. The table is the one the Python app already owns (`tbill_purchases`),
 * so his Streamlit wallet and the API read the same rows.
 */

import { ApiError } from './errors';
import { previewBill } from './ledger';
import type { BillPreview } from './ledger';

export const MAX_NOTE_LENGTH = 500;
export const MAX_BILLS = 20000;

/** One field the customer confirms from the bank statement, and its column. */
export const CONFIRM_FIELDS: Record<string, { column: string; label: string }> = {
  purchase_debit_date: { column: 'actual_purchase_debit_date', label: 'تاريخ خصم الشراء' },
  purchase_debit: { column: 'actual_purchase_debit', label: 'المبلغ المخصوم عند الشراء' },
  credit_date: { column: 'actual_credit_date', label: 'تاريخ نزول القيمة الاسمية' },
  proceeds: { column: 'actual_proceeds', label: 'المبلغ المستلم' },
  tax: { column: 'actual_tax_debit', label: 'الضريبة المخصومة' },
  fees: { column: 'actual_fees', label: 'إجمالي الرسوم المخصومة' },
};

export interface BillInput {
  faceValue: number;
  yieldRate: number;
  tenorDays: number;
  taxRate?: number;
  issueDate: string;
  note?: string;
}

export interface StoredBill extends BillPreview {
  id: number;
  version: number;
  note: string;
  issueDate: string;
  faceValue: number;
  yieldRate: number;
  tenorDays: number;
  taxRate: number;
  confirmedFields: string[];
}

export interface BillStore {
  insert(values: BillInput & BillPreview): Promise<StoredBill>;
  get(id: number): Promise<StoredBill | null>;
  update(
    id: number,
    version: number,
    changes: { note?: string; issueDate?: string },
  ): Promise<StoredBill | null>;
  remove(id: number, version: number): Promise<boolean>;
  confirm(id: number, field: string, value: number | string): Promise<StoredBill | null>;
  count(): Promise<number>;
}

export function normaliseNote(note: unknown): string {
  if (note === undefined || note === null) return '';
  const text = String(note).trim();
  if (text.length > MAX_NOTE_LENGTH) {
    throw new ApiError(400, 'note_too_long', `الملاحظة أطول من ${MAX_NOTE_LENGTH} حرف.`);
  }
  return text;
}

export function readBillInput(body: Partial<BillInput>): BillInput {
  return {
    faceValue: Number(body.faceValue),
    yieldRate: Number(body.yieldRate),
    tenorDays: Number(body.tenorDays),
    taxRate: body.taxRate === undefined ? undefined : Number(body.taxRate),
    issueDate: String(body.issueDate ?? ''),
    note: normaliseNote(body.note),
  };
}

export function assertConfirmField(field: unknown): { column: string; label: string } {
  const key = String(field ?? '');
  const target = CONFIRM_FIELDS[key];
  if (!target) {
    throw new ApiError(400, 'confirm_field_unknown', 'حقل غير معروف في الكشف.');
  }
  return target;
}

/** A fresh row, with the money computed by the ledger module. */
export function newBillRow(input: BillInput) {
  const preview = previewBill({
    faceValue: input.faceValue,
    yieldRate: input.yieldRate,
    tenorDays: input.tenorDays,
    taxRate: input.taxRate,
    issueDate: input.issueDate,
  });
  return {
    faceValue: input.faceValue,
    yieldRate: input.yieldRate,
    tenorDays: Math.trunc(input.tenorDays),
    taxRate: input.taxRate ?? 20,
    issueDate: input.issueDate,
    note: input.note ?? '',
    preview,
  };
}
