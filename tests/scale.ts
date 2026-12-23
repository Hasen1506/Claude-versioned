import type { Dataset } from "../server/types.ts";
import { normalizeDataset } from "../server/examples.ts";

/** A made-up company of any size, always the same: `skuCount` products from one plant through two warehouses. */
export function generateScaleDataset(skuCount = 1000): Dataset {
  const start = "2026-10-05";
  const locations = [
    { id: "SUP-RAW-1", name: "Global Raw Supplier", type: "supplier", region: "APAC", calendar: "CAL-5D" },
    { id: "PLT-MAIN", name: "Mega Assembly Plant", type: "plant", region: "Central", calendar: "CAL-5D" },
    { id: "DC-NORTH", name: "North Regional Hub", type: "dc", region: "North", calendar: "CAL-5D" },
    { id: "DC-SOUTH", name: "South Regional Hub", type: "dc", region: "South", calendar: "CAL-5D" },
  ];

  const products: NonNullable<Dataset["products"]> = [];
  const location_products: NonNullable<Dataset["location_products"]> = [];
  const purchasing_sources: NonNullable<Dataset["purchasing_sources"]> = [];
  const production_sources: NonNullable<Dataset["production_sources"]> = [];
  const demand: NonNullable<Dataset["demand"]> = [];

  // Shared raw materials (10 raw materials feeding N finished SKUs)
  for (let r = 1; r <= 10; r++) {
    const rmId = `RM-${String(r).padStart(3, "0")}`;
    products.push({
      id: rmId,
      name: `Raw Component ${r}`,
      family: "Raw Materials",
      base_uom: "EA",
      unit_value: 4 + r,
      selling_price: 0,
      weight_kg: 0.2,
      volume_m3: 0.001,
      shelf_life_days: null,
      lot_size: { policy: "L4L" },
    } as never);
    location_products.push({
      location: "PLT-MAIN",
      product: rmId,
      on_hand: 20000,
      mrp_type: "deterministic",
      safety_stock: { method: "fixed", qty: 500 },
    } as never);
    purchasing_sources.push({
      id: `PUR-${rmId}`,
      supplier: "SUP-RAW-1",
      location: "PLT-MAIN",
      product: rmId,
      lead_time_days: 5,
      price: 4 + r,
      moq: 100,
    } as never);
  }

  for (let i = 1; i <= skuCount; i++) {
    const sku = `SKU-${String(i).padStart(4, "0")}`;
    const fam = `Family-${(i % 8) + 1}`;
    const rmId = `RM-${String((i % 10) + 1).padStart(3, "0")}`;
    const dc = i % 2 === 0 ? "DC-NORTH" : "DC-SOUTH";

    products.push({
      id: sku,
      name: `Enterprise Product ${i}`,
      family: fam,
      base_uom: "EA",
      unit_value: 25 + (i % 50),
      selling_price: 55 + (i % 80),
      weight_kg: 1.2,
      volume_m3: 0.005,
      shelf_life_days: null,
      lot_size: { policy: "L4L" },
    } as never);

    location_products.push(
      {
        location: "PLT-MAIN",
        product: sku,
        on_hand: 200,
        mrp_type: "deterministic",
        safety_stock: { method: "fixed", qty: 40 },
      } as never,
      {
        location: dc,
        product: sku,
        on_hand: 20,
        mrp_type: "deterministic",
        safety_stock: { method: "fixed", qty: 30 },
      } as never,
    );

    production_sources.push({
      id: `PROD-${sku}`,
      location: "PLT-MAIN",
      product: sku,
      lead_time_days: 1,
      variable_cost: 12,
      components: [{ product: rmId, qty_per: 1 }],
    } as never);

    demand.push({
      id: `DM-${sku}-W1`,
      kind: "forecast",
      location: dc,
      product: sku,
      date: start,
      qty: 80 + (i % 60),
      priority: 5,
      period_days: 7,
      complete_delivery: false,
      customer_ref: "",
      discount: 0,
      released: true,
    } as never);
  }

  return normalizeDataset({
    settings: {
      company_name: `Enterprise Scale Benchmark (${skuCount} SKUs)`,
      currency: "USD",
      planning_start: start,
      horizon_days: 28,
      bucket: "week",
      default_calendar: "CAL-5D",
      default_service_level: 0.95,
    } as never,
    calendars: [{ id: "CAL-5D", name: "Mon-Fri", workdays: [0, 1, 2, 3, 4], holidays: [] } as never],
    locations: locations as never,
    products,
    location_products,
    purchasing_sources,
    production_sources,
    lanes: [
      { id: "LN-N", origin: "PLT-MAIN", destination: "DC-NORTH", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_unit: 1.2 }] } as never,
      { id: "LN-S", origin: "PLT-MAIN", destination: "DC-SOUTH", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_unit: 1.4 }] } as never,
    ],
    demand,
  });
}
