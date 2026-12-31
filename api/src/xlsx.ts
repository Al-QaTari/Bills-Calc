import { strToU8, zipSync } from 'fflate';
import { billSheetCells, CSV_HEADERS } from './csv';
import type { BillRow } from './ledgerView';

const schema = 'http://schemas.openxmlformats.org';
const sheetSchema = `${schema}/spreadsheetml/2006/main`;
const relSchema = `${schema}/officeDocument/2006/relationships`;
const pkg = `${schema}/package/2006`;
const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function escapeText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Column widths, in the order of `CSV_HEADERS`.
 *
 * The sheet used to be written with no `<cols>` at all, so every column opened at
 * the default width and an Arabic header («تاريخ الاستحقاق الفعلي») sat on top of
 * the cell beside it. The widths are sized to the content: dates and counts narrow,
 * money wide, the note widest.
 */
const COLUMN_WIDTHS: readonly number[] = [
  9,  // رقم الأذن
  13, // تاريخ الشراء
  14, // الاسمية
  9,  // العائد %
  9,  // المدة (يوم)
  13, // تاريخ الإصدار
  13, // تاريخ الاستحقاق
  14, // سعر الشراء
  14, // الربح المتوقع
  12, // الضريبة
  12, // عمولة الشراء
  13, // عمولة الاسترداد
  12, // عمولة الحفظ
  12, // عمولة البيع
  10, // الحالة
  12, // تاريخ البيع
  13, // سعر البيع
  12, // ضريبة البيع
  13, // صافي البيع
  15, // المتحصل الفعلي
  15, // تاريخ الاستحقاق الفعلي
  32, // ملاحظة
  10, // رقم النسخة
  11, // أساس الربح
];

/** The columns that hold money, so they open with thousands separators. */
const MONEY_COLUMNS = new Set<number>([2, 7, 8, 9, 10, 11, 12, 15, 16, 17, 18]);

/** The cell style ids in `xl/styles.xml`: 0 is the default, 1 the header, 2 money. */
const STYLE_HEADER = 1;
const STYLE_MONEY = 2;

function columnLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const colsXml = `<cols>${COLUMN_WIDTHS.map((width, index) => (
  `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`
)).join('')}</cols>`;

const stylesXml = `${xml}<styleSheet xmlns="${sheetSchema}">`
  + '<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts>'
  + '<fonts count="2">'
  + '<font><sz val="11"/><name val="Calibri"/></font>'
  + '<font><b/><sz val="11"/><name val="Calibri"/></font>'
  + '</fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  // Every cell is centred, horizontally and vertically. The three styles below
  // are the only cell styles the sheet uses, so centring them centres the whole
  // sheet - and a cell that carries no style at all is centred too, by the same
  // alignment on the default. The header stays distinguishable by its weight,
  // not by where its text sits.
  + '<cellXfs count="3">'
  + `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>`
  // The header wraps: several of the Arabic labels («تاريخ الاستحقاق الفعلي»)
  // are wider than their columns, and centred without wrapping they ran into
  // the cell beside them. Two lines fit the height set on the header row.
  + `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>`
  + `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>`
  + '</cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
  + '</styleSheet>';

export function billsXlsx(rows: BillRow[]): Uint8Array<ArrayBuffer> {
  const data = [CSV_HEADERS, ...rows.map(billSheetCells)];
  const cells = data.map((row, i) => {
    const header = i === 0;
    // The header row is taller so its wrapped labels have two lines to sit in.
    const rowOpen = header ? `<row r="1" ht="32" customHeight="1">` : `<row r="${i + 1}">`;
    return `${rowOpen}${row.map((value, col) => {
      if (value === null) return '';
      const index = `${columnLetter(col)}${i + 1}`;
      const style = header ? STYLE_HEADER : MONEY_COLUMNS.has(col) ? STYLE_MONEY : 0;
      const attr = style === 0 ? '' : ` s="${style}"`;
      return typeof value === 'number' && Number.isFinite(value)
        ? `<c r="${index}"${attr}><v>${value}</v></c>`
        : `<c r="${index}"${attr} t="inlineStr"><is><t xml:space="preserve">${escapeText(String(value))}</t></is></c>`;
    }).join('')}</row>`;
  }).join('');
  return new Uint8Array(zipSync({
    '[Content_Types].xml': strToU8(`${xml}<Types xmlns="${pkg}/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      + '</Types>'),
    '_rels/.rels': strToU8(`${xml}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${relSchema}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': strToU8(`${xml}<workbook xmlns="${sheetSchema}" xmlns:r="${relSchema}"><sheets><sheet name="المحفظة" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`${xml}<Relationships xmlns="${pkg}/relationships">`
      + `<Relationship Id="rId1" Type="${relSchema}/worksheet" Target="worksheets/sheet1.xml"/>`
      + `<Relationship Id="rId2" Type="${relSchema}/styles" Target="styles.xml"/>`
      + '</Relationships>'),
    'xl/styles.xml': strToU8(stylesXml),
    // The header row is frozen and the sheet reads right to left: the same two
    // things the CSV could never carry, which is why XLSX is the export that is
    // offered first.
    'xl/worksheets/sheet1.xml': strToU8(`${xml}<worksheet xmlns="${sheetSchema}"><sheetViews><sheetView workbookViewId="0" rightToLeft="1">`
      + '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
      + '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>'
      + `</sheetView></sheetViews>${colsXml}<sheetData>${cells}</sheetData></worksheet>`),
  }));
}
