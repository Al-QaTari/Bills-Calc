import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { requireActive, requireSession } from './auth';
import type { SessionDeps } from './auth';
import { LedgerInputError, previewBill } from '../ledger';
import type { BillPreviewInput } from '../ledger';
import type { Env } from '../env';

/**
 * POST /v1/ledger/preview
 *
 * The app's «اشتريت هذا الأذن» card calls this so the numbers it shows are the
 * numbers that will be stored. Nothing is written and nothing is read from the
 * database beyond the session check.
 */
export async function postPreview(
  request: Request,
  env: Env,
  deps: SessionDeps = {},
): Promise<Response> {
  const session = await requireSession(request, env, deps);
  requireActive(session);

  const body = await readJson<Partial<BillPreviewInput>>(request);
  try {
    const preview = previewBill({
      faceValue: Number(body.faceValue),
      yieldRate: Number(body.yieldRate),
      tenorDays: Number(body.tenorDays),
      taxRate: body.taxRate === undefined ? undefined : Number(body.taxRate),
      issueDate: String(body.issueDate ?? ''),
    });
    return json(preview);
  } catch (error) {
    if (error instanceof LedgerInputError) {
      throw new ApiError(400, error.code, error.message);
    }
    throw error;
  }
}
