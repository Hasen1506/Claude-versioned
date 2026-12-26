import { runForecast, releaseForecast, runValueAdd } from "./forecast.ts";
import { runSop, releaseSop } from "./sop.ts";
import { computePlanBundle } from "./core.ts";
import { buildSalesView, withPlanDates } from "./selling.ts";
import { memoizeEngine } from "./cache.ts";
import { checkLines, runBop, runEntry } from "./promise/run.ts";
import type {
  Dataset,
  PromiseResult,
  SalesView,
} from "../types.ts";

export { runPurchasing } from "./buyingview.ts";
export { runForecast, releaseForecast, runValueAdd, runSop, releaseSop };
export { checkLines, commit as commitPromises } from "./promise/run.ts";

export { applyPlacement, runInventory, serviceFrontier } from "./inventory.ts";
export { applyInventoryPolicy, runInventoryPolicy } from "./inventoryPolicy.ts";

// Sales & Operations Planning (runSop, releaseSop) is implemented in ./sop.ts over HiGHS WASM LP


// Finite-Capacity Shop-Floor Scheduling (runSchedule, compareSchedules, applySchedule) is implemented in ./schedule.ts
export { applySchedule, compareSchedules, runSchedule } from "./schedule.ts";

// ---------------------------------------------------------------------------
// Order promising (availability check, CTP, backorder processing) is implemented in ./promise/
// ---------------------------------------------------------------------------

export function runPromise(
  ds: Dataset,
  mode: "entry" | "bop" | "check" = "entry",
  checkOrders?: NonNullable<Dataset["demand"]>,
): PromiseResult {
  if (mode === "check") return checkLines(ds, checkOrders ?? []);
  return memoizeEngine("promise", ds, mode, () => (mode === "bop" ? runBop(ds) : runEntry(ds)));
}

// ---------------------------------------------------------------------------
// Purchasing, Sales & Actuals Views
// ---------------------------------------------------------------------------

/** Everything sold, with the day the plan has each open line's goods: the same day Home and Promise dates show. */
export function runSales(ds: Dataset): SalesView {
  const { requirements, reqCoverage } = computePlanBundle(ds);
  return withPlanDates(ds, buildSalesView(ds), requirements.filter((r) => r.kind === "sales_order").map((r) => [r.id.slice(2), reqCoverage.get(r.id)?.availDate ?? null]));
}

export { runActuals } from "./journal.ts";
