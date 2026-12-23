import type { Dataset, PlannedOrder } from "../api/types";

export const addDays = (iso: string, n: number) => {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** The planned orders that can be firmed now: convertible, starting inside the firm zone, not a customer's own. */
export function firmCandidates(ds: Dataset, orders: PlannedOrder[]): PlannedOrder[] {
  const limit = addDays(ds.settings.planning_start, ds.execution?.firm_zone_days ?? 14);
  return orders.filter((o) => o.start_date < limit && o.convertible
    && !(ds.locations ?? []).some((l) => l.id === o.location && l.type === "customer"));
}
