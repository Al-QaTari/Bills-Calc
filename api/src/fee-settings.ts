import type { Sql } from './db';
import { ApiError } from './errors';
import { DAYS_IN_YEAR, round2, type FeeSet } from './money';

export interface FeeSettings {
  effectiveOn: string;
  purchaseRate: number;
  redemptionRate: number;
  custodyAnnualRate: number;
  purchaseCap: number;
  redemptionCap: number;
  /** عمولة البيع في السوق الثانوي: نسبة من القيمة الاسمية، وحد أدنى، وحد أقصى. */
  saleRate: number;
  saleMin: number;
  saleMax: number;
}

export async function readFeeSettings(tx: Sql, date: string): Promise<FeeSettings> {
  const rows = await tx<FeeSettings[]>`select effective_on::text as "effectiveOn",
    purchase_rate::float8 as "purchaseRate", redemption_rate::float8 as "redemptionRate",
    custody_annual_rate::float8 as "custodyAnnualRate", purchase_cap::float8 as "purchaseCap",
    redemption_cap::float8 as "redemptionCap", sale_rate::float8 as "saleRate",
    sale_min::float8 as "saleMin", sale_max::float8 as "saleMax"
    from bill_fee_settings where effective_on <= ${date}::date order by effective_on desc limit 1`;
  if (!rows[0]) throw new ApiError(503, 'fee_settings_missing', 'لا توجد نسب رسوم لهذا التاريخ.');
  return rows[0];
}

/**
 * عمولة البيع: نسبة من القيمة الاسمية بحد أدنى وحد أقصى من نفس الإعدادات. مفيش
 * نسبة مكتوبة في الكود، عشان تتغيّر من شاشة «إعدادات الرسوم» زي الباقي.
 */
export function saleCommission(nominal: number, settings: FeeSettings): number {
  return round2(Math.min(Math.max(nominal * settings.saleRate, settings.saleMin), settings.saleMax));
}

export function calculateFeeSettings(nominal: number, tenor: number, settings: FeeSettings): FeeSet {
  return {
    purchase: round2(Math.min(settings.purchaseCap, nominal * settings.purchaseRate)),
    redemption: round2(Math.min(settings.redemptionCap, nominal * settings.redemptionRate)),
    custody: round2(nominal * tenor * settings.custodyAnnualRate / DAYS_IN_YEAR),
    sale: saleCommission(nominal, settings),
  };
}
