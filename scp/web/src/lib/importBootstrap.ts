/**
 * Phase 9.1: Smart Auto-Bootstrapping Imports.
 *
 * When a planner imports a CSV/Excel file (e.g., Demand or Sales History) referencing
 * SKUs, stores, warehouses, suppliers, or resources not yet defined in Master Data,
 * this module detects every missing master entity, infers clean defaults, and creates
 * them atomically (along with missing location_products pairs) so downstream planning
 * and forecasting run immediately with zero UNKNOWN_PRODUCT / UNKNOWN_LOCATION errors.
 */
import type { Dataset, Location, LocationProduct, Product, Resource } from "../api/types";
import type { CollectionKey } from "../model/collections";
import { applyRows, readRows, type Col, type ImportKind, type Options, type RowResult } from "./importer";
import type { Grid } from "./tabular";

export interface MissingProductPlan {
  raw: string;
  id: string;
  name: string;
  type: "FG" | "RM";
}

export interface MissingLocationPlan {
  raw: string;
  id: string;
  name: string;
  type: Location["type"];
}

export interface MissingResourcePlan {
  raw: string;
  id: string;
  name: string;
  location: string;
}

export interface BootstrapPlan {
  products: MissingProductPlan[];
  locations: MissingLocationPlan[];
  resources: MissingResourcePlan[];
  missingLocationProductsCount: number;
  totalMissingEntities: number;
}

function slugId(raw: string, fallback: string, taken: Set<string>): string {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  let base = cleaned || fallback;
  // Preserve already clean IDs verbatim if available
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  const finalId = `${base}-${n}`;
  taken.add(finalId);
  return finalId;
}

function inferLocationType(colPath: string, rawName: string): Location["type"] {
  const field = colPath.split(".").pop()?.toLowerCase() ?? "";
  const lower = rawName.toLowerCase();
  if (field === "supplier" || /\b(supplier|vendor|mill|foundry)\b/.test(lower)) return "supplier";
  if (field === "customer" || /\b(cust|account|client|hospital|clinic)\b/.test(lower)) return "customer";
  if (/\b(plant|factory|mfg|assembly|bakery|dairy|fab)\b/.test(lower)) return "plant";
  if (/\b(store|shop|outlet|branch|retail|boutique|pharmacy|mart)\b/.test(lower)) return "store";
  if (/\b(wh|warehouse|depot)\b/.test(lower)) return "warehouse";
  return "dc";
}

function existsIn(list: { id: string; name?: string }[] | undefined, raw: string): string | null {
  if (!list?.length) return null;
  const lv = raw.toLowerCase();
  return (
    list.find((x) => x.id === raw)?.id ??
    list.find((x) => x.id.toLowerCase() === lv)?.id ??
    list.find((x) => (x.name ?? "").toLowerCase() === lv)?.id ??
    null
  );
}

/**
 * Inspect a parsed spreadsheet grid and column mapping to find every product, location,
 * and resource referenced in the file that does not yet exist in the dataset.
 */
export function analyzeMissingReferences(
  grid: Grid,
  mapped: (Col | null)[],
  ds: Dataset,
  ckey: CollectionKey,
  kind: ImportKind,
): BootstrapPlan {
  const [, ...body] = grid;
  const prodTaken = new Set((ds.products ?? []).map((p) => p.id));
  const locTaken = new Set((ds.locations ?? []).map((l) => l.id));
  const resTaken = new Set((ds.resources ?? []).map((r) => r.id));

  const seenProd = new Map<string, MissingProductPlan>();
  const seenLoc = new Map<string, MissingLocationPlan>();
  const seenRes = new Map<string, MissingResourcePlan>();

  // If the file itself is uploading locations/products/resources, don't flag self-references
  const uploadingSelf =
    kind === "records" && (ckey === "products" || ckey === "locations" || ckey === "resources");
  const selfIds = new Set<string>();
  if (uploadingSelf) {
    const idCol = mapped.findIndex((c) => c?.path === "id");
    const nameCol = mapped.findIndex((c) => c?.path === "name");
    for (const row of body) {
      if (idCol >= 0 && row[idCol]?.trim()) selfIds.add(row[idCol].trim().toLowerCase());
      if (nameCol >= 0 && row[nameCol]?.trim()) selfIds.add(row[nameCol].trim().toLowerCase());
    }
  }

  const defaultPlant =
    (ds.locations ?? []).find((l) => l.type === "plant")?.id ??
    (ds.locations ?? [])[0]?.id ??
    "PLANT-1";

  const existingLp = new Set((ds.location_products ?? []).map((lp) => `${lp.location}|${lp.product}`));
  const neededLp = new Set<string>();

  const prodColIdx = mapped.findIndex((c) => c?.ref === "product" && c.path !== "component");
  const locColIdx = mapped.findIndex((c) => c?.ref === "location" && (c.path === "location" || c.path === "destination"));

  for (const row of body) {
    mapped.forEach((c, i) => {
      if (!c?.ref) return;
      const raw = (row[i] ?? "").trim();
      if (!raw) return;
      const low = raw.toLowerCase();

      if (c.ref === "product") {
        if (ckey === "products" && uploadingSelf && selfIds.has(low)) return;
        if (!existsIn(ds.products, raw) && !seenProd.has(low)) {
          const isComp = c.path === "component" || kind === "bom";
          const id = slugId(raw, "SKU", prodTaken);
          seenProd.set(low, { raw, id, name: raw, type: isComp && c.path === "component" ? "RM" : "FG" });
        }
      } else if (c.ref === "location") {
        if (ckey === "locations" && uploadingSelf && selfIds.has(low)) return;
        if (!existsIn(ds.locations, raw) && !seenLoc.has(low)) {
          const id = slugId(raw, "LOC", locTaken);
          seenLoc.set(low, { raw, id, name: raw, type: inferLocationType(c.path, raw) });
        }
      } else if (c.ref === "resource") {
        if (ckey === "resources" && uploadingSelf && selfIds.has(low)) return;
        if (!existsIn(ds.resources, raw) && !seenRes.has(low)) {
          const id = slugId(raw, "RES", resTaken);
          seenRes.set(low, { raw, id, name: raw, location: defaultPlant });
        }
      }
    });

    // Track missing location_products pairs for transactional tables
    if (
      prodColIdx >= 0 &&
      locColIdx >= 0 &&
      (ckey === "demand" || ckey === "history" || ckey === "receipts" || ckey === "sales_orders")
    ) {
      const rawP = (row[prodColIdx] ?? "").trim();
      const rawL = (row[locColIdx] ?? "").trim();
      if (rawP && rawL) {
        const pid = existsIn(ds.products, rawP) ?? seenProd.get(rawP.toLowerCase())?.id;
        const lid = existsIn(ds.locations, rawL) ?? seenLoc.get(rawL.toLowerCase())?.id;
        if (pid && lid && !existingLp.has(`${lid}|${pid}`)) {
          neededLp.add(`${lid}|${pid}`);
        }
      }
    }
  }

  const products = [...seenProd.values()];
  const locations = [...seenLoc.values()];
  const resources = [...seenRes.values()];

  return {
    products,
    locations,
    resources,
    missingLocationProductsCount: neededLp.size,
    totalMissingEntities: products.length + locations.length + resources.length,
  };
}

/**
 * Mutate a draft Dataset in-place to create every missing master record from the plan
 * and ensure missing location_products records exist for imported demand/history rows.
 */
export function applyBootstrapToDataset(
  draft: Dataset,
  plan: BootstrapPlan,
  importedRows?: RowResult[],
  ckey?: CollectionKey,
): { createdProducts: number; createdLocations: number; createdResources: number; createdLocationProducts: number } {
  const prods = (draft.products ??= []);
  const locs = (draft.locations ??= []);
  const ress = (draft.resources ??= []);
  const lps = (draft.location_products ??= []);

  let createdProducts = 0;
  let createdLocations = 0;
  let createdResources = 0;
  let createdLocationProducts = 0;

  for (const p of plan.products) {
    if (!prods.some((x) => x.id === p.id)) {
      prods.push({
        id: p.id,
        name: p.name,
        type: p.type,
        base_uom: "ea",
        family: "Imported",
      } as unknown as Product);
      createdProducts++;
    }
  }

  const defaultCal = draft.settings?.default_calendar ?? draft.calendars?.[0]?.id ?? null;
  for (const l of plan.locations) {
    if (!locs.some((x) => x.id === l.id)) {
      locs.push({
        id: l.id,
        name: l.name,
        type: l.type,
        region: "Imported",
        ...(defaultCal ? { calendar: defaultCal } : {}),
      } as Location);
      createdLocations++;
    }
  }

  const plantId =
    locs.find((l) => l.type === "plant")?.id ??
    locs[0]?.id ??
    "PLANT-1";

  for (const r of plan.resources) {
    if (!ress.some((x) => x.id === r.id)) {
      ress.push({
        id: r.id,
        name: r.name,
        location: locs.some((l) => l.id === r.location) ? r.location : plantId,
        units: 1,
        hours_per_shift: 8,
        shifts_per_day: 1,
        efficiency: 0.9,
      } as Resource);
      createdResources++;
    }
  }

  // Ensure location_products pairs exist for imported demand/history/receipts rows so MRP & forecasting run cleanly
  if (
    importedRows &&
    ckey &&
    (ckey === "demand" || ckey === "history" || ckey === "receipts" || ckey === "sales_orders")
  ) {
    const existingLp = new Set(lps.map((lp) => `${lp.location}|${lp.product}`));
    const prodMap = new Map(prods.map((p) => [p.id, p]));
    const locMap = new Map(locs.map((l) => [l.id, l]));
    for (const row of importedRows) {
      const rec = row.record;
      if (!rec) continue;
      const loc = String(rec.location ?? "");
      const prod = String(rec.product ?? "");
      if (!loc || !prod || !prodMap.has(prod) || !locMap.has(loc)) continue;
      const key = `${loc}|${prod}`;
      if (existingLp.has(key)) continue;
      existingLp.add(key);
      lps.push({
        location: loc,
        product: prod,
        on_hand: 0,
        mrp_type: "deterministic",
        strategy: "MTS",
        unit_value: 20,
        selling_price: 45,
        lot_sizing: { policy: "L4L" },
        safety_stock: { method: "fixed", qty: 0 },
      } as unknown as LocationProduct);
      createdLocationProducts++;
    }
  }

  return { createdProducts, createdLocations, createdResources, createdLocationProducts };
}

/**
 * Preview or execute a full auto-bootstrapped import on a dataset (pure helper for both UI preview and unit tests).
 */
export function previewImportWithBootstrap(
  ds: Dataset,
  grid: Grid,
  cols: Col[],
  ckey: CollectionKey,
  kind: ImportKind,
  opt: Options & { autoBootstrap: boolean },
) {
  const initial = readRows(grid, cols, ds, ckey, kind, opt);
  const plan = analyzeMissingReferences(grid, initial.mapped, ds, ckey, kind);

  if (!opt.autoBootstrap || plan.totalMissingEntities === 0) {
    return { res: initial, plan, virtualDs: ds };
  }

  // Create a lightweight virtual clone of just the master arrays so readRows resolves every new SKU/location cleanly
  const virtualDs: Dataset = {
    ...ds,
    products: [...(ds.products ?? [])],
    locations: [...(ds.locations ?? [])],
    resources: [...(ds.resources ?? [])],
    location_products: [...(ds.location_products ?? [])],
  };
  applyBootstrapToDataset(virtualDs, plan);
  const res = readRows(grid, cols, virtualDs, ckey, kind, opt);
  return { res, plan, virtualDs };
}

/**
 * Atomically bootstrap missing master records and apply imported rows into a draft dataset.
 */
export function commitImportWithBootstrap(
  draft: Dataset,
  grid: Grid,
  cols: Col[],
  ckey: CollectionKey,
  kind: ImportKind,
  opt: Options & { autoBootstrap: boolean; replace: boolean },
) {
  const initial = readRows(grid, cols, draft, ckey, kind, opt);
  const plan = analyzeMissingReferences(grid, initial.mapped, draft, ckey, kind);
  let created = { createdProducts: 0, createdLocations: 0, createdResources: 0, createdLocationProducts: 0 };

  if (opt.autoBootstrap && plan.totalMissingEntities > 0) {
    created = applyBootstrapToDataset(draft, plan);
  }
  const finalRead = opt.autoBootstrap ? readRows(grid, cols, draft, ckey, kind, opt) : initial;
  applyRows(draft, ckey, kind, finalRead.rows, opt.replace);

  if (opt.autoBootstrap) {
    const lpRes = applyBootstrapToDataset(draft, { ...plan, products: [], locations: [], resources: [] }, finalRead.rows, ckey);
    created.createdLocationProducts += lpRes.createdLocationProducts;
  }

  return {
    imported: finalRead.rows.filter((r) => r.record).length,
    skipped: finalRead.rows.filter((r) => !r.record).length,
    created,
    plan,
  };
}
