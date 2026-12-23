import { runForecast, releaseForecast, runValueAdd } from "./forecast.ts";
import { runSop, releaseSop } from "./sop.ts";
import { buildSalesView } from "./selling.ts";
import { memoizeEngine } from "./cache.ts";
import { checkLines, runBop, runEntry } from "./promise/run.ts";
import type {
  Dataset,
  PromiseResult,
  SalesView,
} from "../types.ts";

export { runPurchasing } from "./buyingview.ts";
export { runForecast, releaseForecast, runValueAdd, runSop, releaseSop };
export { checkLines, checkOrder, commit as commitPromises } from "./promise/run.ts";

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

export function runSales(ds: Dataset): SalesView {
  return buildSalesView(ds);
}

export { runActuals } from "./journal.ts";
