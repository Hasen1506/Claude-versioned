// What the parts of the product page share.
import type { Dataset, LocationProduct } from "../../api/types";
import { store } from "../../state/store";

export type Tab = "stock" | "basic" | "purchasing" | "mrp1" | "mrp2" | "mrp3" | "mrp4" | "work" | "costing";

export const STRATEGY_SHORT: Record<string, string> = {
  MTS: "To stock, from the forecast",
  MTS_CONSUME: "To stock",
  MTO: "To order",
  ATO: "Assembled to order",
  ASSEMBLY: "Forecast on the assembly",
};

export function upsertLocationProduct(loc: string, prod: string, mutate: (lp: Record<string, unknown>) => void) {
  store.update((d) => {
    const list = (d.location_products ??= []);
    let idx = list.findIndex((x) => x.location === loc && x.product === prod);
    if (idx < 0) {
      list.push({
        location: loc,
        product: prod,
        mrp_controller: "",
        procurement: "any",
        phantom: false,
        float_before_workdays: 0,
        float_after_workdays: 0,
        strategy: "MTS_CONSUME",
        mrp_type: "deterministic",
        on_hand: 0,
        lot_sizing: { policy: "L4L", min_qty: 0, ordering_cost: 0 },
        safety_stock: { method: "none", review_period_days: 7, distribution: "normal" },
        safety_time_days: 0,
        planning_time_fence_days: 0,
        firming_type: 0,
        demand_time_fence_days: 0,
        gr_processing_days: 0,
        consumption_backward_days: 14,
        consumption_forward_days: 14,
        ddmrp_buffer: false,
        direct_production: false,
      } as unknown as LocationProduct);
      idx = list.length - 1;
    }
    const next = structuredClone(list[idx]) as unknown as Record<string, unknown>;
    mutate(next);
    list[idx] = next as unknown as LocationProduct;
  });
}
/** Each order covers…: the lot-size rule in plain words (L4L, POQ and EOQ are glossary terms, not labels). */
export function orderingLabel(policy?: string | null, periods?: number | null): string {
  if (!policy) return "company default";
  const n = periods ?? 1;
  return ({ L4L: "exactly what's needed", FIXED: "fixed batches", EOQ: "economic batch size", MIN_MAX: "top up to a maximum",
    PPB: "periods while holding stays within an order's cost", LUC: "periods at the least cost a unit",
    GROFF: "periods by Groff's rule",
    POQ: n === 1 ? "a period's need" : `${n} periods' need` } as Record<string, string>)[policy] ?? policy.toLowerCase();
}

/** How a product reaches a place, from the master data alone (no plan needed). */
export function supplyWays(ds: Dataset, loc: string, prod: string) {
  const makes = (ds.production_sources ?? []).filter((p) => p.location === loc && p.product === prod);
  const buys = (ds.purchasing_sources ?? []).filter((p) => p.location === loc && p.product === prod);
  const stocking = new Set((ds.locations ?? []).filter((l) => l.type !== "supplier" && l.type !== "customer").map((l) => l.id));
  const ships = (ds.lanes ?? []).filter((l) => l.destination === loc && stocking.has(l.origin) && (!l.products?.length || l.products.includes(prod)));
  const co = (ds.production_sources ?? []).filter((p) => p.location === loc && (p.co_products ?? []).some((c) => c.product === prod));
  return { makes, buys, ships, co };
}
