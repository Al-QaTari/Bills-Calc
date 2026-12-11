import { dmy } from './format';
import { billStatus, expectedNet, type BillRow, type BillStatus } from './ledgerView';

/**
 * The ledger as a CSV file, built on the server.
 *
 * Why here and not in the app: the wallet block carries twelve fields per bill, and
 * a real export needs the fees, the actuals and the notes too, which the app never
 * receives. Building it here also keeps one copy of the formatting rules (his
 * DD/MM/YYYY dates, Arabic headers, the Excel byte-order mark) instead of two.
 *
 * Numbers are written plain, with no thousands separators, so a spreadsheet reads
 * them as numbers. Only text that needs quoting is quoted.
 */

const STATUS_LABEL: Record<BillStatus, string> = {
  open: 'مفتوح',
  sold: 'مباع',
  settled: 'مستلم',
};

export const CSV_HEADERS = [
  'رقم الأذن',
  'تاريخ الشراء',
  'الاسمية',
  'العائد %',
  'المدة (يوم)',
  'تاريخ الإصدار',
  'تاريخ الاستحقاق',
  'سعر الشراء',
  'الربح المتوقع',
  'الضريبة',
  'عمولة الشراء',
  'عمولة الاسترداد',
  'عمولة الحفظ',
  'الحالة',
  'تاريخ البيع',
  'سعر البيع',
  'ضريبة البيع',
  'صافي البيع',
  'المتحصل الفعلي',
  'تاريخ الاستحقاق الفعلي',
  'ملاحظة',
  'رقم النسخة',
] as const;

/** Excel needs the quotes doubled and the cell wrapped. */
function cell(value: string | number | null): string {
  if (value === null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function date(value: string | null): string {
  return value ? dmy(value.slice(0, 10)) : '';
}

function rowOf(row: BillRow): string {
  return [
    cell(row.id),
    cell(date(row.createdAt)),
    cell(row.faceValue),
    cell(row.yieldRate),
    cell(row.tenorDays),
    cell(date(row.issueDate)),
    cell(date(row.maturityDate)),
    cell(row.purchasePrice),
    cell(expectedNet(row)),
    cell(row.taxAmount),
    cell(row.purchaseFee),
    cell(row.redemptionFee),
    cell(row.custodyFee),
    cell(STATUS_LABEL[billStatus(row)]),
    cell(date(row.soldOn)),
    cell(row.salePrice),
    cell(row.saleTax),
    cell(row.saleNet),
    cell(row.actualProceeds),
    cell(date(row.actualCreditDate)),
    cell(row.note),
    cell(row.version),
  ].join(',');
}

/** Header, then one line per bill. CRLF, because that is what spreadsheets expect. */
export function billsCsv(rows: BillRow[]): string {
  const lines = [CSV_HEADERS.map((header) => cell(header)).join(',')];
  for (const row of rows) lines.push(rowOf(row));
  return lines.join('\r\n');
}

/** The bytes to send: a UTF-8 byte-order mark, so Excel shows the Arabic correctly. */
export function billsCsvBytes(rows: BillRow[]): string {
  return `\uFEFF${billsCsv(rows)}`;
}
