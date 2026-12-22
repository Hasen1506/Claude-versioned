import { addDays, unitValueOf } from "./core.ts";
import type { Dataset } from "../types.ts";

// ---------------------------------------------------------------------------
// Configurable Product Variants / Light Super-BOMs (S/4HANA Scenario B — ATO/CTO)
//   - Defines configurable base products with option groups (capacity/grade,
//     finish/coating, controller/packaging) that dynamically adjust:
//       * Resolved BOM component quantities & optional component lines
//       * Unit manufacturing cost, selling price, gross margin %
//       * Assembly lead time
//       * Live component-level ATP stock availability & shortage flags
//   - 1-click Commit: materializes the configured variant SKU, its resolved
//     production_source Super-BOM, MTO location_product, and books a sales_order
//     directly into `ds.demand` so MRP/PPDS immediately explodes the exact variant BOM.
// ---------------------------------------------------------------------------

export interface VariantBomDelta {
  product: string;
  qty: number;
  scrap?: number;
}

export interface VariantOptionChoice {
  id: string;
  code: string;
  label: string;
  description: string;
  price_delta: number;
  cost_delta: number;
  lead_time_delta_days: number;
  /** Multiplies base BOM component quantities (e.g. 1.25 for heavy-duty grade). */
  bom_scale?: number;
  /** Additional components added to the exploded Super-BOM when chosen. */
  add_components?: VariantBomDelta[];
}

export interface VariantOptionGroup {
  id: string;
  label: string;
  choices: VariantOptionChoice[];
}

export interface VariantModel {
  id: string;
  base_product: string;
  base_product_name: string;
  plant_location: string;
  plant_name: string;
  description: string;
  base_price: number;
  base_cost: number;
  base_lead_time_days: number;
  option_groups: VariantOptionGroup[];
  inferred?: boolean;
}

export interface ExplodedBomLine {
  product: string;
  product_name: string;
  qty_per_unit: number;
  required_qty: number;
  on_hand: number;
  shortage_qty: number;
  unit_cost: number;
  ext_cost: number;
  source: "base_bom" | "variant_option";
  status: "ready" | "short";
}

export interface VariantConfigResult {
  ok: boolean;
  model_id: string;
  variant_sku: string;
  variant_name: string;
  plant_location: string;
  qty: number;
  unit_cost: number;
  unit_price: number;
  total_cost: number;
  total_price: number;
  gross_margin_pct: number;
  lead_time_days: number;
  promised_date: string;
  bom_lines: ExplodedBomLine[];
  all_components_ready: boolean;
  short_components: number;
  selected_summary: string;
}

export interface VariantsView {
  as_of: string;
  currency: string;
  models: VariantModel[];
  customers: { id: string; name: string }[];
  booked_variants: {
    order_id: string;
    product: string;
    product_name: string;
    customer: string;
    qty: number;
    due_date: string;
    price: number;
  }[];
}

export interface CommitVariantInput {
  model_id: string;
  selections: Record<string, string>;
  qty: number;
  customer: string;
  due_date?: string | null;
  note?: string;
}

export interface CommitVariantResult {
  ok: boolean;
  message: string;
  order_id: string | null;
  variant_sku: string | null;
  config: VariantConfigResult | null;
  dataset: Dataset;
  view: VariantsView;
}

type DatasetWithVariants = Dataset & {
  variant_models?: VariantModel[];
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Auto-infers realistic Super-BOM variant models from existing FG production sources so every dataset works immediately. */
export function inferVariantModels(ds: Dataset): VariantModel[] {
  const existing = (ds as DatasetWithVariants).variant_models;
  if (Array.isArray(existing) && existing.length > 0) return existing;

  const prodMap = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const locMap = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const sources = [...(ds.production_sources ?? [])].sort((a, b) => {
    const ta = prodMap.get(a.product)?.type === "FG" ? 0 : 1;
    const tb = prodMap.get(b.product)?.type === "FG" ? 0 : 1;
    return ta - tb;
  });
  const rawComponents = (ds.products ?? []).filter((p) => p.type === "RM" || p.type === "PKG");

  // Prefer finished goods that already have a production_source BOM
  const seenBase = new Set<string>();
  const models: VariantModel[] = [];

  for (const ps of sources) {
    if (seenBase.has(ps.product)) continue;
    const prod = prodMap.get(ps.product);
    if (!prod || (prod.type !== "FG" && prod.type !== "SFG")) continue;
    seenBase.add(ps.product);

    const plant = locMap.get(ps.location);
    const baseCost = round2(unitValueOf(ds, ps.location, ps.product).value || prod.standard_cost || 450);
    const basePrice = round2(Number(prod.price) || Math.max(baseCost * 1.38, 650));
    const lpMatch = (ds.location_products ?? []).find((x) => x.location === ps.location && x.product === ps.product);
    const baseLt = Math.max(
      2,
      Math.round(
        (ps as unknown as { lead_time?: number }).lead_time ??
          (lpMatch as unknown as { lead_time_days?: number })?.lead_time_days ??
          5,
      ),
    );

    // Pick optional extra component from dataset if available (not already in base BOM)
    const bomSet = new Set((ps.components ?? []).map((c) => c.product));
    const altComp = rawComponents.find((c) => !bomSet.has(c.id)) ?? rawComponents[0];

    models.push({
      id: `VM-${prod.id}`,
      base_product: prod.id,
      base_product_name: prod.name || prod.id,
      plant_location: ps.location,
      plant_name: plant?.name || ps.location,
      description: `Configurable ATO/CTO Super-BOM built on ${prod.name || prod.id} at ${plant?.name || ps.location}.`,
      base_price: basePrice,
      base_cost: baseCost,
      base_lead_time_days: baseLt,
      inferred: true,
      option_groups: [
        {
          id: "grade",
          label: "Build Grade / Duty Spec",
          choices: [
            {
              id: "std",
              code: "STD",
              label: "Standard Commercial",
              description: "Standard BOM spec & regular tolerances",
              price_delta: 0,
              cost_delta: 0,
              lead_time_delta_days: 0,
              bom_scale: 1,
            },
            {
              id: "hd",
              code: "HD",
              label: "Heavy-Duty Industrial (+20% Material)",
              description: "Reinforced material gauge (+20% BOM consumption)",
              price_delta: round2(basePrice * 0.16),
              cost_delta: round2(baseCost * 0.11),
              lead_time_delta_days: 2,
              bom_scale: 1.2,
            },
            {
              id: "exp",
              code: "EXP",
              label: "Export / Precision Spec (+35% Margin)",
              description: "Export-grade tolerances + full QA certification",
              price_delta: round2(basePrice * 0.28),
              cost_delta: round2(baseCost * 0.15),
              lead_time_delta_days: 4,
              bom_scale: 1.15,
            },
          ],
        },
        {
          id: "finish",
          label: "Finish & Protection",
          choices: [
            {
              id: "raw",
              code: "NAT",
              label: "Standard Factory Finish",
              description: "Default shop-floor finish",
              price_delta: 0,
              cost_delta: 0,
              lead_time_delta_days: 0,
            },
            {
              id: "coat",
              code: "CTD",
              label: "Anti-Corrosion Powder / Protective Coat",
              description: "Extended outdoor/humid environment protection",
              price_delta: round2(basePrice * 0.08),
              cost_delta: round2(baseCost * 0.045),
              lead_time_delta_days: 1,
              add_components: altComp ? [{ product: altComp.id, qty: 0.5 }] : [],
            },
          ],
        },
        {
          id: "pack",
          label: "Packaging & Dispatch Kit",
          choices: [
            {
              id: "bulk",
              code: "BLK",
              label: "Standard Carton / Pallet",
              description: "Standard B2B dispatch packing",
              price_delta: 0,
              cost_delta: 0,
              lead_time_delta_days: 0,
            },
            {
              id: "custom",
              code: "OEM",
              label: "OEM Branded Export Crate + Spares Kit",
              description: "Custom export crate with barcode labels & spare kit",
              price_delta: round2(basePrice * 0.06),
              cost_delta: round2(baseCost * 0.03),
              lead_time_delta_days: 1,
              add_components: altComp ? [{ product: altComp.id, qty: 1 }] : [],
            },
          ],
        },
      ],
    });
    if (models.length >= 6) break;
  }

  // Fallback if dataset has finished products without production sources yet
  if (models.length === 0) {
    const fg = (ds.products ?? []).find((p) => p.type === "FG") ?? (ds.products ?? [])[0];
    const plant = (ds.locations ?? []).find((l) => l.type === "plant") ?? (ds.locations ?? [])[0];
    if (fg && plant) {
      const baseCost = round2(fg.standard_cost || 400);
      const basePrice = round2(fg.price || baseCost * 1.4);
      models.push({
        id: `VM-${fg.id}`,
        base_product: fg.id,
        base_product_name: fg.name || fg.id,
        plant_location: plant.id,
        plant_name: plant.name || plant.id,
        description: `Configurable variant kit based on ${fg.name || fg.id}.`,
        base_price: basePrice,
        base_cost: baseCost,
        base_lead_time_days: 5,
        inferred: true,
        option_groups: [
          {
            id: "grade",
            label: "Build Grade",
            choices: [
              { id: "std", code: "STD", label: "Standard", description: "Base configuration", price_delta: 0, cost_delta: 0, lead_time_delta_days: 0 },
              { id: "hd", code: "HD", label: "Heavy-Duty", description: "Reinforced spec", price_delta: round2(basePrice * 0.15), cost_delta: round2(baseCost * 0.1), lead_time_delta_days: 2 },
            ],
          },
        ],
      });
    }
  }

  return models;
}

export function buildVariantsView(ds: Dataset): VariantsView {
  const asOf = ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency || "INR";
  const models = inferVariantModels(ds);
  const prodMap = new Map((ds.products ?? []).map((p) => [p.id, p.name || p.id]));
  const customers = (ds.locations ?? [])
    .filter((l) => l.type === "customer")
    .map((l) => ({ id: l.id, name: l.name || l.id }));

  const booked_variants = (ds.demand ?? [])
    .filter((d) => d.kind === "sales_order" && ((d.id ?? "").startsWith("CTO-") || d.product.includes("-CFG-")))
    .map((d) => ({
      order_id: d.id ?? `CTO-${d.product}`,
      product: d.product,
      product_name: prodMap.get(d.product) ?? d.product,
      customer: d.location,
      qty: d.qty,
      due_date: d.date,
      price: d.price ?? 0,
    }))
    .reverse();

  return { as_of: asOf, currency, models, customers, booked_variants };
}

export function configureVariant(
  ds: Dataset,
  input: { model_id: string; selections?: Record<string, string>; qty?: number },
): VariantConfigResult {
  const asOf = ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const models = inferVariantModels(ds);
  const model = models.find((m) => m.id === input.model_id) ?? models[0];
  const qty = Math.max(1, round3(Number(input.qty) || 1));

  if (!model) {
    return {
      ok: false,
      model_id: input.model_id,
      variant_sku: "",
      variant_name: "No configurable product found",
      plant_location: "",
      qty,
      unit_cost: 0,
      unit_price: 0,
      total_cost: 0,
      total_price: 0,
      gross_margin_pct: 0,
      lead_time_days: 0,
      promised_date: asOf,
      bom_lines: [],
      all_components_ready: false,
      short_components: 0,
      selected_summary: "",
    };
  }

  const selections = input.selections ?? {};
  const codes: string[] = [];
  const labels: string[] = [];
  let priceDelta = 0;
  let costDelta = 0;
  let ltDelta = 0;
  let bomScale = 1;
  const extraComponents = new Map<string, number>();

  for (const grp of model.option_groups) {
    const choice = grp.choices.find((c) => c.id === selections[grp.id]) ?? grp.choices[0];
    if (!choice) continue;
    codes.push(choice.code);
    labels.push(choice.label);
    priceDelta += choice.price_delta;
    costDelta += choice.cost_delta;
    ltDelta += choice.lead_time_delta_days;
    if (choice.bom_scale && choice.bom_scale > 0) bomScale *= choice.bom_scale;
    for (const add of choice.add_components ?? []) {
      extraComponents.set(add.product, round3((extraComponents.get(add.product) ?? 0) + add.qty));
    }
  }

  const prodMap = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const basePs = (ds.production_sources ?? []).find(
    (ps) => ps.product === model.base_product && ps.location === model.plant_location,
  ) ?? (ds.production_sources ?? []).find((ps) => ps.product === model.base_product);

  const stockAtPlant = (productId: string) => {
    const lp = (ds.location_products ?? []).find((x) => x.location === model.plant_location && x.product === productId);
    if (lp) return lp.on_hand ?? 0;
    return (ds.location_products ?? [])
      .filter((x) => x.product === productId)
      .reduce((s, x) => s + (x.on_hand ?? 0), 0);
  };

  const outQty = Math.max(1e-6, basePs?.output_qty ?? 1);
  const bomLines: ExplodedBomLine[] = [];
  const baseSeen = new Map<string, ExplodedBomLine>();

  for (const comp of basePs?.components ?? []) {
    const scrapMult = 1 / Math.max(0.01, 1 - Math.max(0, comp.scrap ?? 0));
    const perUnit = round3(((comp.qty ?? 1) / outQty) * bomScale * scrapMult);
    const reqQty = round3(perUnit * qty);
    const onHand = round3(stockAtPlant(comp.product));
    const shortage = Math.max(0, round3(reqQty - onHand));
    const unitCost = round2(unitValueOf(ds, model.plant_location, comp.product).value || prodMap.get(comp.product)?.standard_cost || 0);
    const line: ExplodedBomLine = {
      product: comp.product,
      product_name: prodMap.get(comp.product)?.name || comp.product,
      qty_per_unit: perUnit,
      required_qty: reqQty,
      on_hand: onHand,
      shortage_qty: shortage,
      unit_cost: unitCost,
      ext_cost: round2(reqQty * unitCost),
      source: "base_bom",
      status: shortage > 1e-4 ? "short" : "ready",
    };
    bomLines.push(line);
    baseSeen.set(comp.product, line);
  }

  for (const [compId, addPerUnit] of extraComponents.entries()) {
    const existing = baseSeen.get(compId);
    if (existing) {
      existing.qty_per_unit = round3(existing.qty_per_unit + addPerUnit);
      existing.required_qty = round3(existing.qty_per_unit * qty);
      existing.shortage_qty = Math.max(0, round3(existing.required_qty - existing.on_hand));
      existing.ext_cost = round2(existing.required_qty * existing.unit_cost);
      existing.status = existing.shortage_qty > 1e-4 ? "short" : "ready";
      continue;
    }
    const reqQty = round3(addPerUnit * qty);
    const onHand = round3(stockAtPlant(compId));
    const shortage = Math.max(0, round3(reqQty - onHand));
    const unitCost = round2(unitValueOf(ds, model.plant_location, compId).value || prodMap.get(compId)?.standard_cost || 0);
    bomLines.push({
      product: compId,
      product_name: prodMap.get(compId)?.name || compId,
      qty_per_unit: addPerUnit,
      required_qty: reqQty,
      on_hand: onHand,
      shortage_qty: shortage,
      unit_cost: unitCost,
      ext_cost: round2(reqQty * unitCost),
      source: "variant_option",
      status: shortage > 1e-4 ? "short" : "ready",
    });
  }

  const unitCost = round2(model.base_cost + costDelta);
  const unitPrice = round2(model.base_price + priceDelta);
  const totalCost = round2(unitCost * qty);
  const totalPrice = round2(unitPrice * qty);
  const grossMarginPct = unitPrice > 0 ? round2(((unitPrice - unitCost) / unitPrice) * 100) : 0;
  const shortComponents = bomLines.filter((b) => b.status === "short").length;
  // If components are short, add procurement buffer of 5 days to promise date
  const leadTimeDays = Math.max(1, model.base_lead_time_days + ltDelta + (shortComponents > 0 ? 5 : 0));
  const variantSku = `${model.base_product}-CFG-${codes.join("-")}`;

  return {
    ok: true,
    model_id: model.id,
    variant_sku: variantSku,
    variant_name: `${model.base_product_name} [${codes.join(" / ")}]`,
    plant_location: model.plant_location,
    qty,
    unit_cost: unitCost,
    unit_price: unitPrice,
    total_cost: totalCost,
    total_price: totalPrice,
    gross_margin_pct: grossMarginPct,
    lead_time_days: leadTimeDays,
    promised_date: addDays(asOf, leadTimeDays),
    bom_lines: bomLines,
    all_components_ready: shortComponents === 0,
    short_components: shortComponents,
    selected_summary: labels.join(" · "),
  };
}

export function commitVariantOrder(ds: Dataset, input: CommitVariantInput): CommitVariantResult {
  const cfg = configureVariant(ds, { model_id: input.model_id, selections: input.selections, qty: input.qty });
  if (!cfg.ok || !cfg.variant_sku) {
    return {
      ok: false,
      message: "Could not resolve configurable variant model.",
      order_id: null,
      variant_sku: null,
      config: null,
      dataset: ds,
      view: buildVariantsView(ds),
    };
  }
  const customerId = input.customer || (ds.locations ?? []).find((l) => l.type === "customer")?.id;
  if (!customerId) {
    return {
      ok: false,
      message: "Select a customer location to book the configured MTO sales order.",
      order_id: null,
      variant_sku: cfg.variant_sku,
      config: cfg,
      dataset: ds,
      view: buildVariantsView(ds),
    };
  }

  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  if (!next.products) next.products = [];
  if (!next.location_products) next.location_products = [];
  if (!next.production_sources) next.production_sources = [];
  if (!next.demand) next.demand = [];

  const baseProd = next.products.find((p) => p.id === cfg.variant_sku.split("-CFG-")[0]);

  // 1. Materialize concrete Variant SKU if not already in products
  if (!next.products.some((p) => p.id === cfg.variant_sku)) {
    next.products.push({
      id: cfg.variant_sku,
      name: cfg.variant_name,
      type: "FG",
      base_uom: baseProd?.base_uom || "unit",
      family: baseProd?.family || "Configurable",
      standard_cost: cfg.unit_cost,
      price: cfg.unit_price,
      weight_kg: baseProd?.weight_kg ?? null,
      volume_m3: baseProd?.volume_m3 ?? null,
      shelf_life_days: baseProd?.shelf_life_days ?? null,
      inspect_on_receipt: true,
    } as unknown as NonNullable<Dataset["products"]>[number]);
  }

  // 2. Materialize MTO location_product at plant
  if (!next.location_products.some((lp) => lp.location === cfg.plant_location && lp.product === cfg.variant_sku)) {
    next.location_products.push({
      location: cfg.plant_location,
      product: cfg.variant_sku,
      on_hand: 0,
      role: "non_stocking",
      strategy: "MTO",
      procurement: "make",
      mrp_type: "deterministic",
      lead_time_days: cfg.lead_time_days,
      unit_cost: cfg.unit_cost,
    } as unknown as NonNullable<Dataset["location_products"]>[number]);
  }

  // 3. Ensure transport lane from plant to customer supports the new variant SKU (or is open to all products)
  // every route that carries the base model carries its variant, or a DC on the way could not be supplied
  for (const lane of next.lanes ?? []) {
    if (baseProd && lane.products?.includes(baseProd.id) && !lane.products.includes(cfg.variant_sku)) lane.products.push(cfg.variant_sku);
  }
  const existingLane = (next.lanes ?? []).find(
    (l) => l.origin === cfg.plant_location && l.destination === customerId,
  );
  if (existingLane && Array.isArray(existingLane.products) && existingLane.products.length > 0) {
    if (!existingLane.products.includes(cfg.variant_sku)) {
      existingLane.products.push(cfg.variant_sku);
    }
  } else if (!existingLane && cfg.plant_location !== customerId) {
    // Check if there is an intermediate DC lane; if not, create direct plant → customer lane
    const hasAnyToCust = (next.lanes ?? []).some(
      (l) => l.destination === customerId && (!l.products || l.products.length === 0),
    );
    if (!hasAnyToCust) {
      if (!next.lanes) next.lanes = [];
      next.lanes.push({
        id: `LANE-CTO-${cfg.plant_location}-${customerId}`,
        origin: cfg.plant_location,
        destination: customerId,
        lead_time_days: 2,
        cost_per_unit: 0,
        products: [],
      } as unknown as NonNullable<Dataset["lanes"]>[number]);
    }
  }

  // 4. Materialize resolved Super-BOM production_source
  const psId = `PS-${cfg.variant_sku}`;
  if (!next.production_sources.some((ps) => ps.id === psId)) {
    const basePs = next.production_sources.find(
      (ps) => ps.location === cfg.plant_location && ps.product === cfg.variant_sku.split("-CFG-")[0],
    );
    next.production_sources.push({
      id: psId,
      location: cfg.plant_location,
      product: cfg.variant_sku,
      output_qty: 1,
      lead_time_days: cfg.lead_time_days,
      variable_cost: Math.max(0, round2(cfg.unit_cost * 0.2)),
      components: cfg.bom_lines.map((b) => ({
        product: b.product,
        qty: b.qty_per_unit,
        scrap: 0,
        fixed_qty: false,
        change: null,
      })),
      operations: basePs?.operations ? JSON.parse(JSON.stringify(basePs.operations)) : [],
    } as unknown as NonNullable<Dataset["production_sources"]>[number]);
  }

  // 5. Book configured MTO Sales Order in ds.demand
  const existingIds = new Set(next.demand.map((d) => d.id));
  let seq = 1;
  while (existingIds.has(`CTO-${String(seq).padStart(4, "0")}`)) seq += 1;
  const orderId = `CTO-${String(seq).padStart(4, "0")}`;
  const dueDate = input.due_date || cfg.promised_date;

  next.demand.push({
    id: orderId,
    kind: "sales_order",
    location: customerId,
    product: cfg.variant_sku,
    date: dueDate,
    qty: cfg.qty,
    price: cfg.unit_price,
    priority: 1,
    note: `Configured ATO/CTO (${cfg.selected_summary})${input.note ? ` · ${input.note}` : ""}`,
  } as unknown as NonNullable<Dataset["demand"]>[number]);

  return {
    ok: true,
    message: `Booked configured MTO Sales Order ${orderId} for ${cfg.qty} × ${cfg.variant_sku} (due ${dueDate}). Run Supply Plan to explode its Super-BOM.`,
    order_id: orderId,
    variant_sku: cfg.variant_sku,
    config: cfg,
    dataset: next,
    view: buildVariantsView(next),
  };
}
