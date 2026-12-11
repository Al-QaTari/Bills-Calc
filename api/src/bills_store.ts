/**
 * Postgres implementation of the ledger store, against the columns
 * `tbill_purchases` actually has (checked with information_schema):
 * created_on, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
 * gross_return, tax_amount, issue_date, maturity_date, purchase_fee,
 * redemption_fee, custody_fee, fees_confirmed, the actual_* statement columns,
 * note, sold_on, sale_*, confirmed_fields, and version.
 *
 * There is no net_return column: it is gross_return - tax_amount.
 */

import type { Sql } from './db';
import type { BillStore, StoredBill } from './bills';

interface Row {
  id: number;
  version: number;
  face_value: number;
  yield_rate: number;
  tenor_days: number;
  tax_rate: number;
  purchase_price: number;
  gross_return: number;
  tax_amount: number;
  purchase_fee: number | null;
  redemption_fee: number | null;
  custody_fee: number | null;
  issue_date: string;
  maturity_date: string;
  note: string | null;
  confirmed_fields: string | null;
}

function toStored(row: Row): StoredBill {
  const gross = Number(row.gross_return);
  const tax = Number(row.tax_amount);
  const net = gross - tax;
  const fees = {
    purchase: Number(row.purchase_fee ?? 0),
    redemption: Number(row.redemption_fee ?? 0),
    custody: Number(row.custody_fee ?? 0),
    total: 0,
  };
  fees.total = Math.round((fees.purchase + fees.redemption + fees.custody) * 100) / 100;
  return {
    id: Number(row.id),
    version: Number(row.version),
    note: row.note ?? '',
    issueDate: row.issue_date,
    faceValue: Number(row.face_value),
    yieldRate: Number(row.yield_rate),
    tenorDays: Number(row.tenor_days),
    taxRate: Number(row.tax_rate),
    purchasePrice: Number(row.purchase_price),
    grossReturn: gross,
    taxAmount: tax,
    netReturn: net,
    totalPayout: Number(row.face_value),
    maturityDate: row.maturity_date,
    fees,
    netProfitAfterFees: Math.round((net - fees.total) * 100) / 100,
    profitRatio:
      Number(row.purchase_price) > 0
        ? Math.round((net / Number(row.purchase_price)) * 10000) / 100
        : 0,
    confirmedFields: (row.confirmed_fields ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  };
}

const SELECT = `
  id, version, face_value, yield_rate, tenor_days, tax_rate, purchase_price,
  gross_return, tax_amount, purchase_fee, redemption_fee, custody_fee,
  issue_date::text as issue_date, maturity_date::text as maturity_date,
  note, confirmed_fields`;

export function postgresBills(sql: Sql): BillStore {
  return {
    async insert(values) {
      const preview = values;
      const taxRate = values.taxRate ?? 20;
      const rows = await sql<Row[]>`
        insert into tbill_purchases (
          created_on, face_value, yield_rate, tenor_days, tax_rate,
          purchase_price, gross_return, tax_amount, issue_date, maturity_date,
          purchase_fee, redemption_fee, custody_fee, fees_confirmed, note, version
        ) values (
          current_date, ${values.faceValue}, ${values.yieldRate}, ${values.tenorDays},
          ${taxRate}, ${preview.purchasePrice}, ${preview.grossReturn},
          ${preview.taxAmount}, ${values.issueDate}::date, ${preview.maturityDate}::date,
          ${preview.fees.purchase}, ${preview.fees.redemption}, ${preview.fees.custody},
          false, ${values.note ?? ''}, 1
        )
        returning ${sql.unsafe(SELECT)}`;
      const row = rows[0];
      if (!row) throw new Error('insert returned no row');
      return toStored(row);
    },

    async get(id) {
      const rows = await sql<Row[]>`
        select ${sql.unsafe(SELECT)} from tbill_purchases where id = ${id}`;
      const row = rows[0];
      return row ? toStored(row) : null;
    },

    async update(id, version, changes) {
      const rows = await sql<Row[]>`
        update tbill_purchases set
          note = coalesce(${changes.note ?? null}, note),
          issue_date = coalesce(${changes.issueDate ?? null}::date, issue_date),
          version = version + 1
        where id = ${id} and version = ${version}
        returning ${sql.unsafe(SELECT)}`;
      const row = rows[0];
      return row ? toStored(row) : null;
    },

    async remove(id, version) {
      const rows = await sql`
        delete from tbill_purchases where id = ${id} and version = ${version}
        returning id`;
      return rows.length > 0;
    },

    async confirm(id, field, value) {
      const column = field;
      // The column name comes from CONFIRM_FIELDS, never from the request.
      const rows = await sql<Row[]>`
        update tbill_purchases set
          ${sql.unsafe(column)} = ${value},
          confirmed_fields = trim(both ',' from coalesce(confirmed_fields, '') || ',' || ${field}),
          version = version + 1
        where id = ${id}
        returning ${sql.unsafe(SELECT)}`;
      const row = rows[0];
      return row ? toStored(row) : null;
    },

    async count() {
      const rows = await sql<{ n: number }[]>`select count(*)::int as n from tbill_purchases`;
      return Number(rows[0]?.n ?? 0);
    },
  };
}
