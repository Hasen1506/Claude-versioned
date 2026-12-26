import type { PlanResult } from "../api/types";

/** The share of demand covered on time, or null when there is no demand to cover: a plan of nothing is not 100% on time. */
export const coveredOnTime = (k: Pick<PlanResult["kpis"], "independent_demand" | "on_time_fill_rate"> | null | undefined): number | null =>
  k && k.independent_demand > 1e-6 && Number.isFinite(k.on_time_fill_rate) ? k.on_time_fill_rate : null;
