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

export function billsXlsx(rows: BillRow[]): Uint8Array<ArrayBuffer> {
  const data = [CSV_HEADERS, ...rows.map(billSheetCells)];
  const cells = data.map((row, i) => `<row r="${i + 1}">${row.map((value, col) => {
    if (value === null) return '';
    const index = `${String.fromCharCode(65 + col)}${i + 1}`;
    return typeof value === 'number' && Number.isFinite(value)
      ? `<c r="${index}"><v>${value}</v></c>`
      : `<c r="${index}" t="inlineStr"><is><t xml:space="preserve">${escapeText(String(value))}</t></is></c>`;
  }).join('')}</row>`).join('');
  return new Uint8Array(zipSync({
    '[Content_Types].xml': strToU8(`${xml}<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`),
    '_rels/.rels': strToU8(`${xml}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${relSchema}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': strToU8(`${xml}<workbook xmlns="${sheetSchema}" xmlns:r="${relSchema}"><sheets><sheet name="المحفظة" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`${xml}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${relSchema}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    'xl/worksheets/sheet1.xml': strToU8(`${xml}<worksheet xmlns="${sheetSchema}"><sheetViews><sheetView workbookViewId="0" rightToLeft="1"/></sheetViews><sheetData>${cells}</sheetData></worksheet>`),
  }));
}
