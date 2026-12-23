/** Best service level from the cost of a shortage and of a leftover, and what each planning strategy does. */

export type SafetyMethod = "none" | "fixed" | "days_of_supply" | "service_level" | "fill_rate";

export interface CriticalRatioResult {
  underageCost: number;
  overageCost: number;
  criticalRatio: number; // optimal cycle service level α* ∈ [0.5, 0.999]
  rawRatio: number;      // exact Cu / (Cu + Co) ∈ (0, 1)
  zScore: number;
}

function erfApprox(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-ax * ax);
  return sign * y;
}

export function normCdf(z: number): number {
  return 0.5 * (1 + erfApprox(z / Math.SQRT2));
}

export function normPdf(z: number): number {
  return Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
}

/** Inverse standard normal CDF Φ⁻¹(p) via exact bisection matching server/engine/core.ts. */
export function normInv(p: number): number {
  const clamped = Math.min(0.9999, Math.max(0.0001, p));
  if (Math.abs(clamped - 0.5) < 1e-9) return 0;
  const neg = clamped < 0.5;
  const target = neg ? 1 - clamped : clamped;
  let lo = 0;
  let hi = 4.0;
  for (let i = 0; i < 32; i++) {
    const mid = 0.5 * (lo + hi);
    if (normCdf(mid) < target) lo = mid;
    else hi = mid;
  }
  const z = 0.5 * (lo + hi);
  return neg ? -z : z;
}

/**
 * Newsvendor Critical Ratio: CR = C_u / (C_u + C_o).
 * Determines the economically optimal Cycle Service Level (α*) and Z-score for a SKU.
 */
export function computeCriticalRatio(underageCost: number, overageCost: number): CriticalRatioResult | null {
  if (!Number.isFinite(underageCost) || !Number.isFinite(overageCost)) return null;
  if (underageCost <= 0 || overageCost <= 0) return null;
  const rawRatio = underageCost / (underageCost + overageCost);
  const criticalRatio = Math.min(0.999, Math.max(0.5, rawRatio));
  const zScore = normInv(criticalRatio);
  return {
    underageCost,
    overageCost,
    rawRatio,
    criticalRatio,
    zScore,
  };
}

export interface StrategyBehaviorSpec {
  code: string;
  sapCode: string;
  title: string;
  pirRole: string;
  soRole: string;
  consumptionRule: string;
  safetyStockGuidance: string;
  mrpNetting: string;
}

export const STRATEGY_BEHAVIOR: Record<string, StrategyBehaviorSpec> = {
  MTS: {
    code: "MTS",
    sapCode: "Strategy 10",
    title: "Made to stock, from the forecast alone",
    pirRole: "The plan makes and buys what the forecast says.",
    soRole: "Orders ship from stock. They don't change what is planned.",
    consumptionRule: "Nothing is taken off the forecast until goods leave.",
    safetyStockGuidance: "Keep some: customers buy from the shelf, and the forecast is never exact.",
    mrpNetting: "Needed = forecast + safety stock − free stock − open orders.",
  },
  MTS_CONSUME: {
    code: "MTS_CONSUME",
    sapCode: "Strategy 40",
    title: "Made to stock, orders use up the forecast",
    pirRole: "The plan builds stock ahead of the orders, from the forecast.",
    soRole: "Each order takes the forecast near its date with it, so the same demand isn't planned twice.",
    consumptionRule: "Forecast before the order's date is used up first, then after it. Orders beyond the forecast are planned on top.",
    safetyStockGuidance: "Keep some: customers buy from the shelf. Safety stock says at which places it works best.",
    mrpNetting: "Needed = orders + the forecast left over + safety stock − stock − open orders.",
  },
  MTO: {
    code: "MTO",
    sapCode: "Strategy 20",
    title: "Made to order",
    pirRole: "None on this product: nothing is made before a customer orders.",
    soRole: "Each order gets its own production order and its own stock.",
    consumptionRule: "Only orders count.",
    safetyStockGuidance: "Usually none on the product. Keep it on the parts many products share.",
    mrpNetting: "Each sales order is planned on its own: stock held for one order never serves another. Free stock, such as what a full batch left over, is used first.",
  },
  ATO: {
    code: "ATO",
    sapCode: "Strategy 50",
    title: "Assembled to order",
    pirRole: "Parts are made and bought from the forecast before orders arrive. The product itself is not.",
    soRole: "An order uses up the forecast and starts the final assembly.",
    consumptionRule: "The forecast near an order's date is used up by it.",
    safetyStockGuidance: "None on the product. Keep it on the main assemblies and on parts that take long to get.",
    mrpNetting: "Parts follow the forecast, the final assembly follows the orders.",
  },
  ASSEMBLY: {
    code: "ASSEMBLY",
    sapCode: "Strategy 70",
    title: "Forecast on the assembly",
    pirRole: "You forecast this assembly, not the products it goes into.",
    soRole: "Orders for the finished products use up the assembly's forecast.",
    consumptionRule: "What the finished products need is taken off this forecast, before their date first, then after it.",
    safetyStockGuidance: "Keep it here: one buffer serves every product built from it.",
    mrpNetting: "Needed = that need + the forecast left over + safety stock − stock − open orders.",
  },
};
