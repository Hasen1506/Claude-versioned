/**
 * Pure, unit-testable SAP S/4HANA / IBP safety-stock, Critical Ratio (Newsvendor),
 * combined demand + lead-time variability, and planning strategy runtime rules.
 * Mirrors the exact statistical math executed by `server/engine/core.ts`.
 */

export type SafetyMethod = "none" | "fixed" | "days_of_supply" | "service_level" | "fill_rate";
export type FormulaRegime = "none" | "static" | "days_of_supply" | "demand_only" | "lead_time_only" | "combined";

export interface SafetyBreakdownInput {
  method: SafetyMethod;
  qty?: number | null;
  days?: number | null;
  serviceLevel?: number | null;
  demandCv?: number | null;
  leadTimeDays: number;
  leadTimeStdDays?: number | null;
  reviewDays?: number | null;
  avgDailyDemand: number;
  lotCycleQty?: number | null;
}

export interface SafetyBreakdown {
  method: SafetyMethod;
  regime: FormulaRegime;
  isDynamic: boolean;
  zScore: number;
  serviceLevel: number;
  sdDaily: number;
  ltDays: number;
  ltStdDays: number;
  reviewDays: number;
  demandVarianceTerm: number;
  leadTimeVarianceTerm: number;
  sigmaCombined: number;
  units: number;
  coverDays: number;
  formulaLabel: string;
}

export interface CriticalRatioResult {
  underageCost: number;
  overageCost: number;
  criticalRatio: number; // optimal cycle service level α* ∈ [0.5, 0.999]
  rawRatio: number;      // exact Cu / (Cu + Co) ∈ (0, 1)
  zScore: number;
}

const EPS = 1e-9;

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

/**
 * Full transparent breakdown of safety stock math matching `server/engine/core.ts`.
 * Explicitly distinguishes static vs dynamic modes and demand-only vs lead-time-only vs combined σ_D + σ_L formulas.
 */
export function computeSafetyStockBreakdown(input: SafetyBreakdownInput): SafetyBreakdown {
  const avgDaily = Math.max(0, input.avgDailyDemand);
  const ltDays = Math.max(1, input.leadTimeDays || 7);
  const reviewDays = Math.max(0, input.reviewDays ?? 0);

  if (!input.method || input.method === "none") {
    return {
      method: "none",
      regime: "none",
      isDynamic: false,
      zScore: 0,
      serviceLevel: 0,
      sdDaily: 0,
      ltDays,
      ltStdDays: 0,
      reviewDays,
      demandVarianceTerm: 0,
      leadTimeVarianceTerm: 0,
      sigmaCombined: 0,
      units: 0,
      coverDays: 0,
      formulaLabel: "SS = 0 (no reserve buffer — order strictly to net requirements)",
    };
  }

  if (input.method === "fixed") {
    const units = Math.max(0, Math.round(input.qty ?? 0));
    return {
      method: "fixed",
      regime: "static",
      isDynamic: false,
      zScore: 0,
      serviceLevel: 0,
      sdDaily: 0,
      ltDays,
      ltStdDays: 0,
      reviewDays,
      demandVarianceTerm: 0,
      leadTimeVarianceTerm: 0,
      sigmaCombined: 0,
      units,
      coverDays: avgDaily > EPS ? Math.round((units / avgDaily) * 10) / 10 : 0,
      formulaLabel: `SS = ${units} u (Static fixed reserve)`,
    };
  }

  if (input.method === "days_of_supply") {
    const days = Math.max(0, input.days ?? 0);
    const units = Math.max(0, Math.round(avgDaily * days));
    return {
      method: "days_of_supply",
      regime: "days_of_supply",
      isDynamic: true,
      zScore: 0,
      serviceLevel: 0,
      sdDaily: 0,
      ltDays,
      ltStdDays: 0,
      reviewDays,
      demandVarianceTerm: 0,
      leadTimeVarianceTerm: 0,
      sigmaCombined: 0,
      units,
      coverDays: Math.round(days * 10) / 10,
      formulaLabel: `SS = d̄ × ${days}d (Dynamic days-of-supply cover)`,
    };
  }

  // Statistical dynamic safety stock (service_level or fill_rate)
  const sl = Math.min(0.999, Math.max(0.5, input.serviceLevel ?? (input.method === "fill_rate" ? 0.98 : 0.95)));
  const cv = Math.max(0, input.demandCv ?? 0.25);
  // Mirrors server/engine/core.ts: when leadTimeStdDays is omitted/null, engine defaults to 10% of lead time
  const ltStdDays = Math.max(0, input.leadTimeStdDays != null ? input.leadTimeStdDays : Math.round(ltDays * 0.1 * 10) / 10);
  const sdDaily = avgDaily * cv * Math.sqrt(7);
  const horizon = ltDays + reviewDays;
  const demandVarianceTerm = sdDaily * sdDaily * horizon;
  const leadTimeVarianceTerm = avgDaily * avgDaily * ltStdDays * ltStdDays;
  const sigmaCombined = Math.sqrt(demandVarianceTerm + leadTimeVarianceTerm);

  let zScore = 1.645;
  if (input.method === "service_level") {
    zScore = normInv(sl);
  } else {
    // Unit fill rate (β): solve unit-normal loss L(z) = (1 - β) * Q_cycle / σ_LT
    const qCycle = Math.max(1, input.lotCycleQty && input.lotCycleQty > 0 ? input.lotCycleQty : avgDaily * Math.max(7, reviewDays || 7));
    const targetLoss = ((1 - sl) * qCycle) / Math.max(EPS, sigmaCombined);
    let lo = -0.5;
    let hi = 4.0;
    for (let i = 0; i < 30; i++) {
      const mid = 0.5 * (lo + hi);
      const loss = normPdf(mid) - mid * (1 - normCdf(mid));
      if (loss > targetLoss) lo = mid;
      else hi = mid;
    }
    zScore = Math.max(0, 0.5 * (lo + hi));
  }

  const units = avgDaily > EPS ? Math.max(0, Math.round(zScore * sigmaCombined)) : 0;
  const coverDays = avgDaily > EPS ? Math.round((units / avgDaily) * 10) / 10 : 0;

  let regime: FormulaRegime = "combined";
  let formulaLabel = "SS = z · √((L + R)·σ_D² + d̄²·σ_L²)";
  if (demandVarianceTerm > EPS && leadTimeVarianceTerm <= EPS) {
    regime = "demand_only";
    formulaLabel = "SS = z · σ_D · √(L + R)  (demand variability only)";
  } else if (demandVarianceTerm <= EPS && leadTimeVarianceTerm > EPS) {
    regime = "lead_time_only";
    formulaLabel = "SS = z · d̄ · σ_L  (lead-time variability only)";
  }

  return {
    method: input.method,
    regime,
    isDynamic: true,
    zScore,
    serviceLevel: sl,
    sdDaily,
    ltDays,
    ltStdDays,
    reviewDays,
    demandVarianceTerm,
    leadTimeVarianceTerm,
    sigmaCombined,
    units,
    coverDays,
    formulaLabel,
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
    title: "Make-to-Stock (Net Requirements)",
    pirRole: "The forecast is released to the plan and drives production/purchasing.",
    soRole: "Customer sales orders ship from stock; they do NOT trigger separate MTO orders and do NOT consume forecast directly.",
    consumptionRule: "No forecast consumption — The forecast is reduced only at Goods Issue.",
    safetyStockGuidance: "FG Safety Stock recommended (MTS buffer protects customer fill rate against forecast error & lead-time jitter).",
    mrpNetting: "The plan nets Free stock + Receipts against forecast + Safety Stock.",
  },
  MTS_CONSUME: {
    code: "MTS_CONSUME",
    sapCode: "Strategy 40",
    title: "Planning with Final Assembly (MTS + Consumption)",
    pirRole: "The forecast is released to the plan to pre-build stock ahead of orders.",
    soRole: "Incoming Customer Requirements (Sales Orders) enter The plan immediately and consume open forecast inside the backward/forward window.",
    consumptionRule: "Backward → Forward consumption prevents double-counting; if Sales Orders exceed forecast, the excess drives extra supply.",
    safetyStockGuidance: "FG Safety Stock recommended (plus MEIO placement across plant/DC network).",
    mrpNetting: "The plan nets Stock + Receipts against max(forecast, Sales Orders) + Safety Stock.",
  },
  MTO: {
    code: "MTO",
    sapCode: "Strategy 20",
    title: "Make-to-Order (Sales-Order Segmented)",
    pirRole: "No forecast at finished-good level — production waits for a firm customer order.",
    soRole: "Each Sales Order creates an individual customer-order segment (individual stock & pegged production order).",
    consumptionRule: "None — 100% driven by confirmed Customer Requirements.",
    safetyStockGuidance: "Usually 0 FG Safety Stock (customized/order-specific). Hold Safety Stock on shared raw materials/components instead.",
    mrpNetting: "Each sales order is planned on its own: stock held for one order never serves another. Free stock, such as what a full batch left over, is used first.",
  },
  ATO: {
    code: "ATO",
    sapCode: "Strategy 50",
    title: "Planning without Final Assembly (ATO)",
    pirRole: "The forecast explodes through the BOM to procure/build sub-assemblies & components before orders arrive, without triggering final assembly.",
    soRole: "Customer Sales Orders consume the forecast and trigger final assembly only once ordered.",
    consumptionRule: "Sales Orders consume the component forecast inside the consumption window and release final assembly.",
    safetyStockGuidance: "Hold 0 FG Safety Stock; place Safety Stock / DDMRP decoupling buffers on key sub-assemblies and long-lead components.",
    mrpNetting: "Components are planned to forecast; final assembly is pegged to confirmed Sales Orders.",
  },
  ASSEMBLY: {
    code: "ASSEMBLY",
    sapCode: "Strategy 70",
    title: "Planning at Assembly Level",
    pirRole: "The forecast is maintained directly on semi-finished sub-assemblies rather than top-level finished SKUs.",
    soRole: "Top-level customer orders explode down and consume assembly-level forecast.",
    consumptionRule: "Dependent requirements from parent orders consume assembly forecast backward/forward.",
    safetyStockGuidance: "Place Safety Stock at the common assembly decoupling point to pool variability across finished variants.",
    mrpNetting: "Assembly The plan nets against Stock + Receipts + consumed assembly forecast.",
  },
};
