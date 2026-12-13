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
}

export async function readFeeSettings(tx: Sql, date: string): Promise<FeeSettings> {
  const rows = await tx<FeeSettings[]>`select effective_on::text as "effectiveOn",
    purchase_rate::float8 as "purchaseRate", redemption_rate::float8 as "redemptionRate",
    custody_annual_rate::float8 as "custodyAnnualRate", purchase_cap::float8 as "purchaseCap",
    redemption_cap::float8 as "redemptionCap"
    from bill_fee_settings where effective_on <= ${date}::date order by effective_on desc limit 1`;
  if (!rows[0]) throw new ApiError(503, 'fee_settings_missing', 'لا توجد نسب رسوم لهذا التاريخ.');
  return rows[0];
}

export function calculateFeeSettings(nominal: number, tenor: number, settings: FeeSettings): FeeSet {
  return {
    purchase: round2(Math.min(settings.purchaseCap, nominal * settings.purchaseRate)),
    redemption: round2(Math.min(settings.redemptionCap, nominal * settings.redemptionRate)),
    custody: round2(nominal * tenor * settings.custodyAnnualRate / DAYS_IN_YEAR),
  };
}
