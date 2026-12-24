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
  'عمولة البيع',
  'الحالة',
  'تاريخ البيع',
  'سعر البيع',
  'ضريبة البيع',
  'صافي البيع',
  'المتحصل الفعلي',
  'تاريخ الاستحقاق الفعلي',
  'ملاحظة',
  'رقم النسخة',
  'أساس الربح',
] as const;

/** Excel needs the quotes doubled and the cell wrapped. */
function cell(value: string | number | null): string {
  if (value === null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  // A note beginning with = + - @ is a formula to Excel and Sheets, and so is one
  // that begins with spaces and then a formula character: the spreadsheet trims
  // the spaces before it decides. The leading apostrophe makes it text; the sheet
  // he opens must never execute a note (row 23).
  const safe = /^[\s]*[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

function date(value: string | null): string {
  return value ? dmy(value.slice(0, 10)) : '';
}

export function billSheetCells(row: BillRow): (string | number | null)[] {
  return [
    row.id,
    date(row.createdAt),
    row.faceValue,
    row.yieldRate,
    row.tenorDays,
    date(row.issueDate),
    date(row.maturityDate),
    row.purchasePrice,
    expectedNet(row),
    row.taxAmount,
    row.purchaseFee,
    row.redemptionFee,
    row.custodyFee,
    row.saleFee ?? null,
    STATUS_LABEL[billStatus(row)],
    date(row.soldOn),
    row.salePrice,
    row.saleTax,
    row.saleNet,
    row.actualProceeds,
    date(row.actualCreditDate),
    row.note,
    row.version,
    billStatus(row) === 'sold' ? 'بيع' : 'استحقاق',
  ];
}

/** Header, then one line per bill. CRLF, because that is what spreadsheets expect. */
export function billsCsv(rows: BillRow[]): string {
  const lines = [CSV_HEADERS.map((header) => cell(header)).join(',')];
  for (const row of rows) lines.push(billSheetCells(row).map(cell).join(','));
  return lines.join('\r\n');
}

/** The bytes to send: a UTF-8 byte-order mark, so Excel shows the Arabic correctly. */
export function billsCsvBytes(rows: BillRow[]): string {
  return `\uFEFF${billsCsv(rows)}`;
}
