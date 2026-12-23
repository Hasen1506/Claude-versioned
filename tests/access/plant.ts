/** A plant that sells one product and buys one part, small enough to check by eye. */
import type { Dataset } from "../../server/types.ts";
import { runPlan } from "../../server/engine/core.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { purchasingAction } from "../../server/engine/commercial.ts";
export const plant = (): Dataset => ({
  settings: { company_name: "Test Plant", planning_start: "2026-01-05", horizon_periods: 8, bucket: "week", currency: "INR" },
  locations: [{ id: "PLANT", name: "Plant", type: "plant" }, { id: "SHOP", name: "Shop", type: "customer" }, { id: "OTHER", name: "Other shop", type: "customer" }, { id: "ACME", name: "Acme", type: "supplier" }, { id: "RIVAL", name: "Rival", type: "supplier" }],
  products: [{ id: "MIXER", name: "Mixer", uom: "PCS", price: 100, unit_value: 40, family: "KITCHEN" }, { id: "BLENDER", name: "Blender", uom: "PCS", price: 90, unit_value: 40, family: "KITCHEN" }, { id: "MOTOR", name: "Motor", uom: "PCS", unit_value: 10, family: "PARTS" }],
  location_products: [{ location: "PLANT", product: "MIXER", on_hand: 50 }, { location: "PLANT", product: "BLENDER", on_hand: 20 }, { location: "PLANT", product: "MOTOR", on_hand: 0 }],
  purchasing_sources: [{ id: "BUY-MOTOR", supplier: "ACME", location: "PLANT", product: "MOTOR", price: 10, lead_time_days: 7 }],
  production_sources: [{ id: "MAKE-MIXER", location: "PLANT", product: "MIXER", lead_time_days: 7, components: [{ product: "MOTOR", qty: 1 }] }],
  lanes: [{ id: "L1", origin: "PLANT", destination: "SHOP", modes: [{ id: "road", name: "Road", transit_days: 1 }] }, { id: "L2", origin: "PLANT", destination: "OTHER", modes: [{ id: "road", name: "Road", transit_days: 1 }] }],
  demand: [{ id: "SO-00001", kind: "sales_order", location: "SHOP", product: "MIXER", date: "2026-01-20", qty: 80, price: 100 }],
} as unknown as Dataset);

/** The plant with the one purchase it plans, 30 motors, sent to Acme. */
export function ordered(): { ds: Dataset; po: string; line: string } {
  const buy = runPlan(plant()).orders.filter((o) => o.kind === "buy").map((o) => o.id), firm = firmOrders(plant(), { ids: buy }).dataset as Dataset, po = firm.purchase_orders![0].id;
  const ds = purchasingAction(firm, { action: "send", po } as never).dataset as Dataset;
  return { ds, po, line: ds.receipts!.find((r) => r.po === po)!.id };
}
