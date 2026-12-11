import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { db } from '../db';
import { requireActive, requireSession } from './auth';
import { loadSnapshotBody } from './snapshot';
import type { SnapshotDeps } from './snapshot';
import { postgresBills } from '../bills_store';
import {
  MAX_BILLS,
  assertConfirmField,
  newBillRow,
  normaliseNote,
  readBillInput,
} from '../bills';
import type { BillInput, BillStore } from '../bills';
import { LedgerInputError } from '../ledger';
import type { Env } from '../env';

export interface BillDeps extends SnapshotDeps {
  bills?: BillStore;
}

function store(env: Env, deps: BillDeps): BillStore {
  return deps.bills ?? postgresBills(db(env));
}

function asApiError(error: unknown): never {
  if (error instanceof LedgerInputError) {
    throw new ApiError(400, error.code, error.message);
  }
  throw error;
}

/** Path id from `/v1/ledger/bills/{id}`. */
function billId(value: string | undefined): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(404, 'bill_not_found', 'هذا الإذن غير موجود.');
  }
  return id;
}

/** POST /v1/ledger/bills — save a bill, recomputing every figure here. */
export async function postBill(
  request: Request,
  env: Env,
  deps: BillDeps = {},
): Promise<Response> {
  const session = await requireSession(request, env, deps);
  const account = requireActive(session);

  const body = await readJson<Partial<BillInput>>(request);
  const input = readBillInput(body);
  const bills = store(env, deps);

  if ((await bills.count()) >= MAX_BILLS) {
    throw new ApiError(409, 'ledger_full', 'وصلت للحد الأقصى من الأذون المسجّلة.');
  }

  let row;
  try {
    row = newBillRow(input);
  } catch (error) {
    asApiError(error);
  }
  const bill = await bills.insert({ ...input, ...row.preview });

  return json({ bill, snapshot: await loadSnapshotBody(account, env, deps) }, { status: 201 });
}

/** PATCH /v1/ledger/bills/{id} — edit the note or the issue date. */
export async function patchBill(
  request: Request,
  env: Env,
  id: string | undefined,
  deps: BillDeps = {},
): Promise<Response> {
  const session = await requireSession(request, env, deps);
  const account = requireActive(session);
  const bill = billId(id);

  const body = await readJson<{ version?: number; note?: string; issueDate?: string }>(request);
  const version = Number(body.version);
  if (!Number.isInteger(version) || version <= 0) {
    throw new ApiError(400, 'version_required', 'نسخة الإذن مطلوبة للتعديل.');
  }

  const updated = await store(env, deps).update(bill, version, {
    ...(body.note === undefined ? {} : { note: normaliseNote(body.note) }),
    ...(body.issueDate === undefined ? {} : { issueDate: String(body.issueDate) }),
  });
  if (!updated) {
    throw new ApiError(409, 'stale_version', 'الإذن اتغيّر من مكان تاني، حدّث الصفحة.');
  }

  return json({ bill: updated, snapshot: await loadSnapshotBody(account, env, deps) });
}

/** DELETE /v1/ledger/bills/{id}?version=N */
export async function deleteBill(
  request: Request,
  env: Env,
  id: string | undefined,
  deps: BillDeps = {},
): Promise<Response> {
  const session = await requireSession(request, env, deps);
  const account = requireActive(session);
  const bill = billId(id);

  const url = new URL(request.url);
  const version = Number(url.searchParams.get('version'));
  if (!Number.isInteger(version) || version <= 0) {
    throw new ApiError(400, 'version_required', 'نسخة الإذن مطلوبة للحذف.');
  }

  const removed = await store(env, deps).remove(bill, version);
  if (!removed) {
    throw new ApiError(409, 'stale_version', 'الإذن اتغيّر من مكان تاني، حدّث الصفحة.');
  }

  return json({ ok: true, snapshot: await loadSnapshotBody(account, env, deps) });
}

/** POST /v1/ledger/bills/{id}/confirm — one field from the bank statement. */
export async function confirmBill(
  request: Request,
  env: Env,
  id: string | undefined,
  deps: BillDeps = {},
): Promise<Response> {
  const session = await requireSession(request, env, deps);
  const account = requireActive(session);
  const bill = billId(id);

  const body = await readJson<{ field?: string; value?: number | string }>(request);
  const target = assertConfirmField(body.field);
  if (body.value === undefined || body.value === null || body.value === '') {
    throw new ApiError(400, 'value_required', 'القيمة مطلوبة.');
  }

  const updated = await store(env, deps).confirm(bill, target.column, body.value);
  if (!updated) throw new ApiError(404, 'bill_not_found', 'هذا الإذن غير موجود.');

  return json({ bill: updated, snapshot: await loadSnapshotBody(account, env, deps) });
}
