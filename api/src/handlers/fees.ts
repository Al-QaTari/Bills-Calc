import { withAccount } from '../db';
import type { Env } from '../env';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { cairoToday } from '../market';
import { calculateFeeSettings, readFeeSettings, type FeeSettings } from '../fee-settings';
import type { RequestContext } from '../request-context';
import { requireAdmin, requireSession } from './auth';
import { verifyGoogleIdToken } from '../google';

export async function getFees(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  requireAdmin(await requireSession(request, env, ctx));
  const db = ctx.db();
  const current = await readFeeSettings(db, cairoToday());
  const history = await db<FeeSettings[]>`select effective_on::text as "effectiveOn",
    purchase_rate::float8 as "purchaseRate", redemption_rate::float8 as "redemptionRate",
    custody_annual_rate::float8 as "custodyAnnualRate", purchase_cap::float8 as "purchaseCap",
    redemption_cap::float8 as "redemptionCap"
    from bill_fee_settings order by effective_on desc`;
  return json({ ...current, history });
}

/**
 * POST /v1/admin/fees/preview: what the proposed settings would charge next to
 * the ones in force on the same day, for a face value and tenor he supplies.
 * Every figure is computed here; nothing is written. Bills already stored keep
 * the fees they were stored with (the fees are written at insert, ledger.ts).
 */
export async function postFeesPreview(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  requireAdmin(await requireSession(request, env, ctx));
  const body = await readJson<Partial<FeeSettings> & { faceValue?: unknown; tenorDays?: unknown }>(request);
  const face = Number(body?.faceValue);
  const tenor = Number(body?.tenorDays);
  if (typeof body?.effectiveOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.effectiveOn) ||
      !Number.isFinite(face) || face <= 0 || !Number.isInteger(tenor) || tenor <= 0) {
    throw new ApiError(400, 'invalid_input', 'أدخل تاريخ السريان وقيمة اسمية ومدة صالحة للمعاينة.');
  }
  const invalid = (value: unknown, upper: number) => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > upper;
  if ([body.purchaseRate, body.redemptionRate, body.custodyAnnualRate].some((rate) => invalid(rate, 1)) ||
      [body.purchaseCap, body.redemptionCap].some((cap) => invalid(cap, 10000000))) {
    throw new ApiError(400, 'invalid_fee_settings', 'تحقّق من نسب الرسوم وحدودها.');
  }
  const inForce = await readFeeSettings(ctx.db(), body.effectiveOn);
  const proposed = body as FeeSettings;
  return json({
    effectiveOn: body.effectiveOn,
    faceValue: face,
    tenorDays: tenor,
    inForce: { settings: inForce, fees: calculateFeeSettings(face, tenor, inForce) },
    proposed: { settings: proposed, fees: calculateFeeSettings(face, tenor, proposed) },
  });
}

export async function postFees(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  const session = await requireSession(request, env, ctx);
  requireAdmin(session);
  const body = await readJson<Partial<FeeSettings> & { idToken?: unknown }>(request);
  if (typeof body?.effectiveOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.effectiveOn) || body.effectiveOn < cairoToday()) {
    throw new ApiError(400, 'invalid_fee_date', 'اختر تاريخ سريان اليوم أو تاريخًا لاحقًا.');
  }
  const invalid = (value: unknown, upper: number) => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > upper;
  if ([body.purchaseRate, body.redemptionRate, body.custodyAnnualRate].some((rate) => invalid(rate, 1)) ||
      [body.purchaseCap, body.redemptionCap].some((cap) => invalid(cap, 10000000))) {
    throw new ApiError(400, 'invalid_fee_settings', 'تحقّق من نسب الرسوم وحدودها.');
  }
  if (typeof body.idToken !== 'string' || !body.idToken) throw new ApiError(400, 'id_token_missing', 'أعد تسجيل الدخول بجوجل لتأكيد رسوم جديدة.');
  const identity = await verifyGoogleIdToken(body.idToken, { clientId: env.GOOGLE_CLIENT_ID });
  if (identity.sub !== session.account.googleSub) throw new ApiError(403, 'wrong_account', 'التأكيد لا يخص الحساب الحالي.');
  await withAccount(ctx.db(), session.account.id, async (tx) => {
    await tx`insert into bill_fee_settings values (${body.effectiveOn!}::date, ${body.purchaseRate!},
      ${body.redemptionRate!}, ${body.custodyAnnualRate!}, ${body.purchaseCap!}, ${body.redemptionCap!})`;
    await tx`insert into admin_audit (actor_id, action) values (${session.account.id}::uuid, 'fee_settings_added')`;
  });
  return json({ ok: true }, { status: 201 });
}
