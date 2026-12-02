/**
 * Phase 2.3 — Universal Multi-Sheet ERP Onboarding Engine.
 *
 * Accepts a multi-sheet .xlsx workbook (or multiple CSV/TSV files), automatically:
 *   1. Detects each sheet's ERP entity (`locations`, `products`, `lanes`, `resources`,
 *      `purchasing_sources`, `location_products`, `demand`, `history`) using sheet-name
 *      heuristics + fuzzy column-signature scoring.
 *   2. Fuzzy-maps sloppy ERP headers (`Plant_Code`, `Item_No`, `SOH_Qty`, `Weekly_Sold_Units`, etc.).
 *   3. Auto-bootstraps missing master nodes (Locations / Products referenced in stock or demand).
 *   4. Runs Full-Network Master Data Hygiene (`auditMasterData` + `applyMasterRepairs`) so messy
 *      ERP exports turn into a clean, immediately plannable supply-chain twin in one click.
 */
import type { Dataset } from "../api/types";
import type { WorkbookSheet } from "./tabular";
import { applyMasterRepairs, auditMasterData, type MasterHygieneReport } from "./masterClean";

function parseDateLoose(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${y}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    return new Date(Math.round((Number(s) - 25569) * 86400000)).toISOString().slice(0, 10);
  }
  return null;
}

export type ErpEntityKey =
  | "locations"
  | "products"
  | "lanes"
  | "resources"
  | "purchasing_sources"
  | "location_products"
  | "demand"
  | "history"
  | "unknown";

export const ERP_ENTITY_LABELS: Record<ErpEntityKey, string> = {
  locations: "Places (Plants / DCs / Suppliers / Customers)",
  products: "Products / SKUs",
  lanes: "Transport Lanes / Routes",
  resources: "Machines / Work Centres",
  purchasing_sources: "Supplier Sourcing / Lead Times",
  location_products: "On-Hand Inventory / SOH",
  demand: "Open Demand / Customer Orders",
  history: "Historical Sales / Shipments",
  unknown: "Ignore sheet",
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const FIELD_ALIASES: Record<string, string[]> = {
  id: ["id", "code", "no", "number", "siteid", "plantcode", "locationid", "locationcode", "sku", "skucode", "itemno", "itemcode", "material", "materialcode", "laneid", "routeid", "resourceid", "machineid", "vendorid"],
  name: ["name", "description", "desc", "title", "productname", "itemname", "sitename", "plantname", "resourcename"],
  type: ["type", "kind", "category", "role", "itemtype", "sitetype", "loctype"],
  region: ["region", "city", "country", "zone", "state", "area"],
  uom: ["uom", "unit", "units", "unitofmeasure"],
  selling_price: ["sellingprice", "price", "salesprice", "listprice", "unitprice", "mrp"],
  standard_cost: ["standardcost", "cost", "unitcost", "cogs", "stdcost"],
  origin: ["origin", "from", "fromlocation", "fromsite", "source", "sourcelocation", "shipfrom"],
  destination: ["destination", "to", "tolocation", "tosite", "dest", "shipto"],
  transit_days: ["transitdays", "transit", "transittime", "days", "leadtime", "lt"],
  mode: ["mode", "transportmode", "shipmode", "freightmode"],
  location: ["location", "locationid", "site", "plant", "plantcode", "warehouse", "dc", "depot", "store", "customer", "shipto"],
  product: ["product", "productid", "sku", "skucode", "item", "itemno", "itemcode", "material", "materialcode", "part"],
  supplier: ["supplier", "supplierid", "vendor", "vendorid", "vendorcode"],
  lead_time_days: ["leadtimedays", "leadtime", "lt", "ltdays", "supplierlt", "deliverydays"],
  on_hand: ["onhand", "stock", "soh", "sohqty", "stockonhand", "inventory", "inventoryqty", "qtyonhand", "availableqty"],
  safety_stock: ["safetystock", "ss", "ssqty", "minstock", "buffer"],
  qty: ["qty", "quantity", "units", "demand", "demandqty", "orderqty", "salesqty", "sold", "weeklysoldunits", "shippedqty", "volume"],
  date: ["date", "duedate", "deliverydate", "week", "weekof", "orderdate", "salesdate", "period", "shipdate"],
  hours_per_day: ["hoursperday", "hours", "dailyhours", "capacityhours", "shiftlength"],
};

function findColIndex(headers: string[], field: string): number {
  const aliases = FIELD_ALIASES[field] ?? [field];
  const normed = headers.map(norm);
  for (const alias of aliases) {
    const idx = normed.indexOf(alias);
    if (idx >= 0) return idx;
  }
  for (const alias of aliases) {
    if (alias.length < 4) continue;
    const idx = normed.findIndex((h) => h.includes(alias));
    if (idx >= 0) return idx;
  }
  return -1;
}

export function detectSheetEntity(sheetName: string, headers: string[]): { entity: ErpEntityKey; confidence: number } {
  const sn = norm(sheetName);
  const nh = headers.map(norm);
  const has = (field: string) => findColIndex(headers, field) >= 0;

  const scores: Record<Exclude<ErpEntityKey, "unknown">, number> = {
    locations: 0,
    products: 0,
    lanes: 0,
    resources: 0,
    purchasing_sources: 0,
    location_products: 0,
    demand: 0,
    history: 0,
  };

  // Sheet name strong priors
  if (/location|plant|site|warehouse|dc|node|place|facility/.test(sn)) scores.locations += 45;
  if (/product|sku|item|material|catalog|article/.test(sn)) scores.products += 45;
  if (/lane|route|transit|transport|freight|network/.test(sn)) scores.lanes += 45;
  if (/resource|machine|line|workcent|capacity|equipment/.test(sn)) scores.resources += 45;
  if (/purchas|supplier|vendor|sourcing|procure|info/.test(sn)) scores.purchasing_sources += 45;
  if (/stock|soh|inventory|onhand|balance|mb52/.test(sn)) scores.location_products += 45;
  if (/demand|order|forecast|salesorder|backlog|vbap/.test(sn)) scores.demand += 45;
  if (/history|sales|shipment|actual|invoice|billing/.test(sn)) scores.history += 45;

  // Column signature scoring
  if (has("origin") && has("destination")) scores.lanes += 55;
  if (has("transit_days")) scores.lanes += 20;

  if (has("on_hand")) scores.location_products += 50;
  if (has("safety_stock") && has("product")) scores.location_products += 25;

  if (has("supplier") && has("product")) scores.purchasing_sources += 50;
  if (has("lead_time_days") && has("supplier")) scores.purchasing_sources += 25;

  if (has("hours_per_day")) scores.resources += 55;

  if (has("selling_price") || has("standard_cost") || has("uom")) scores.products += 35;
  if (has("region") && has("type") && !has("product")) scores.locations += 35;

  if (has("date") && has("qty") && has("product")) {
    if (/hist|actual|sold|ship|invoic/.test(sn) || nh.some((h) => /sold|shipped|actual|hist/.test(h))) {
      scores.history += 45;
    } else {
      scores.demand += 45;
    }
  }

  const ranked = (Object.entries(scores) as [Exclude<ErpEntityKey, "unknown">, number][])
    .sort((a, b) => b[1] - a[1]);
  const [bestEntity, bestScore] = ranked[0];
  if (bestScore < 25) return { entity: "unknown", confidence: 0 };
  return { entity: bestEntity, confidence: Math.min(99, bestScore) };
}

export interface DetectedSheet {
  name: string;
  entity: ErpEntityKey;
  confidence: number;
  rowCount: number;
  headers: string[];
  mappedFields: string[];
  grid: string[][];
}

export interface ErpImportPreview {
  sheets: DetectedSheet[];
  counts: Record<Exclude<ErpEntityKey, "unknown">, number>;
  bootstrappedLocations: string[];
  bootstrappedProducts: string[];
  hygieneBefore: MasterHygieneReport;
  hygieneAfter: MasterHygieneReport;
  hygieneFixesApplied: number;
  resultingDataset: Dataset;
}

function numVal(v: string | undefined, fallback = 0): number {
  if (v === undefined || v === null) return fallback;
  const cleaned = String(v).replace(/[,₹$€£\s]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

export function analyzeErpWorkbook(
  rawSheets: WorkbookSheet[],
  baseDs: Dataset,
  opts?: {
    entityOverrides?: Record<string, ErpEntityKey>;
    replaceExisting?: boolean;
    autoHygiene?: boolean;
  },
): ErpImportPreview {
  const autoHygiene = opts?.autoHygiene !== false;
  const replaceExisting = Boolean(opts?.replaceExisting);
  const start = baseDs.settings?.planning_start ?? new Date().toISOString().slice(0, 10);

  const detected: DetectedSheet[] = rawSheets.map((sh) => {
    const headers = sh.grid[0] ?? [];
    const auto = detectSheetEntity(sh.name, headers);
    const entity = opts?.entityOverrides?.[sh.name] ?? auto.entity;
    const mappedFields = Object.keys(FIELD_ALIASES).filter((f) => findColIndex(headers, f) >= 0);
    return {
      name: sh.name,
      entity,
      confidence: opts?.entityOverrides?.[sh.name] ? 100 : auto.confidence,
      rowCount: Math.max(0, sh.grid.length - 1),
      headers,
      mappedFields,
      grid: sh.grid,
    };
  });

  const ds: Dataset = JSON.parse(JSON.stringify(baseDs)) as Dataset;
  if (replaceExisting) {
    ds.locations = [];
    ds.products = [];
    ds.lanes = [];
    ds.resources = [];
    ds.purchasing_sources = [];
    ds.production_sources = [];
    ds.location_products = [];
    ds.demand = [];
    ds.history = [];
    ds.receipts = [];
  }

  const counts: Record<Exclude<ErpEntityKey, "unknown">, number> = {
    locations: 0,
    products: 0,
    lanes: 0,
    resources: 0,
    purchasing_sources: 0,
    location_products: 0,
    demand: 0,
    history: 0,
  };

  const locMap = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const prodMap = new Map((ds.products ?? []).map((p) => [p.id, p]));

  const getCell = (row: string[], headers: string[], field: string): string => {
    const idx = findColIndex(headers, field);
    return idx >= 0 ? (row[idx] ?? "").trim() : "";
  };

  // Process master tables first (locations, products, resources, lanes, purchasing_sources), then stock/demand/history
  const order: ErpEntityKey[] = [
    "locations",
    "products",
    "resources",
    "lanes",
    "purchasing_sources",
    "location_products",
    "demand",
    "history",
  ];

  for (const entity of order) {
    for (const sh of detected.filter((s) => s.entity === entity)) {
      const headers = sh.headers;
      const body = sh.grid.slice(1);
      for (const row of body) {
        if (!row.some((c) => c.trim() !== "")) continue;
        if (entity === "locations") {
          const id = getCell(row, headers, "id") || getCell(row, headers, "location") || getCell(row, headers, "name");
          if (!id) continue;
          const rawType = (getCell(row, headers, "type") || "dc").toLowerCase();
          const type = ["plant", "dc", "warehouse", "store", "supplier", "customer"].includes(rawType)
            ? rawType
            : /plant|factory|mfg/.test(rawType)
            ? "plant"
            : /sup|vend/.test(rawType)
            ? "supplier"
            : /cust|client|retail/.test(rawType)
            ? "customer"
            : "dc";
          const rec = {
            id,
            name: getCell(row, headers, "name") || id,
            type,
            region: getCell(row, headers, "region") || "",
          } as NonNullable<Dataset["locations"]>[number];
          locMap.set(id, rec);
          counts.locations++;
        } else if (entity === "products") {
          const id = getCell(row, headers, "id") || getCell(row, headers, "product") || getCell(row, headers, "name");
          if (!id) continue;
          const rawType = (getCell(row, headers, "type") || "FG").toUpperCase();
          const type = ["FG", "SFG", "RM", "PKG"].includes(rawType) ? rawType : "FG";
          const priceStr = getCell(row, headers, "selling_price");
          const costStr = getCell(row, headers, "standard_cost");
          const rec = {
            id,
            name: getCell(row, headers, "name") || id,
            type,
            base_uom: getCell(row, headers, "uom") || "EA",
            price: priceStr !== "" ? numVal(priceStr, 0) : undefined,
            standard_cost: costStr !== "" ? numVal(costStr, 0) : undefined,
          } as unknown as NonNullable<Dataset["products"]>[number];
          prodMap.set(id, rec);
          counts.products++;
        } else if (entity === "resources") {
          const id = getCell(row, headers, "id") || getCell(row, headers, "name");
          const location = getCell(row, headers, "location");
          if (!id || !location) continue;
          const list = (ds.resources ??= []);
          const existing = list.find((r) => r.id === id);
          const rec = {
            id,
            name: getCell(row, headers, "name") || id,
            location,
            kind: "machine",
            shifts_per_day: 1,
            hours_per_shift: Math.max(1, numVal(getCell(row, headers, "hours_per_day"), 8)),
            units: 1,
            oee: 0.85,
          } as unknown as NonNullable<Dataset["resources"]>[number];
          if (existing) Object.assign(existing, rec);
          else list.push(rec);
          counts.resources++;
        } else if (entity === "lanes") {
          const origin = getCell(row, headers, "origin");
          const destination = getCell(row, headers, "destination");
          if (!origin || !destination) continue;
          const id = getCell(row, headers, "id") || `${origin}-${destination}`;
          const transit = numVal(getCell(row, headers, "transit_days"), 2);
          const modeRaw = (getCell(row, headers, "mode") || "truck_ftl").toLowerCase();
          const mode = ["truck_ftl", "truck_ltl", "rail", "sea", "air", "courier", "reefer"].includes(modeRaw)
            ? modeRaw
            : "truck_ftl";
          const list = (ds.lanes ??= []);
          const existing = list.find((l) => l.id === id || (l.origin === origin && l.destination === destination));
          const rec = {
            id,
            origin,
            destination,
            modes: [{ mode, transit_days: transit, default: true }],
          } as unknown as NonNullable<Dataset["lanes"]>[number];
          if (existing) Object.assign(existing, rec);
          else list.push(rec);
          counts.lanes++;
        } else if (entity === "purchasing_sources") {
          const supplier = getCell(row, headers, "supplier");
          const product = getCell(row, headers, "product");
          const location = getCell(row, headers, "location") || [...locMap.values()].find((l) => l.type === "plant")?.id || [...locMap.keys()][0] || "";
          if (!supplier || !product) continue;
          const id = getCell(row, headers, "id") || `PS-${supplier}-${product}`;
          const lt = numVal(getCell(row, headers, "lead_time_days"), 7);
          const price = numVal(getCell(row, headers, "selling_price") || getCell(row, headers, "standard_cost"), 100);
          const list = (ds.purchasing_sources ??= []);
          const existing = list.find((p) => p.id === id);
          const rec = {
            id,
            supplier,
            location,
            product,
            lead_time_days: lt,
            price,
            currency: ds.settings?.currency ?? "USD",
          } as unknown as NonNullable<Dataset["purchasing_sources"]>[number];
          if (existing) Object.assign(existing, rec);
          else list.push(rec);
          counts.purchasing_sources++;
        } else if (entity === "location_products") {
          const location = getCell(row, headers, "location");
          const product = getCell(row, headers, "product");
          if (!location || !product) continue;
          const onHand = numVal(getCell(row, headers, "on_hand"), 0);
          const ssQty = numVal(getCell(row, headers, "safety_stock"), 0);
          const list = (ds.location_products ??= []);
          const existing = list.find((lp) => lp.location === location && lp.product === product);
          if (existing) {
            existing.on_hand = onHand;
            if (ssQty > 0) {
              existing.safety_stock = {
                method: "fixed",
                review_period_days: 0,
                distribution: "normal",
                ...(existing.safety_stock ?? {}),
                qty: ssQty,
              } as typeof existing.safety_stock;
            }
          } else {
            list.push({
              location,
              product,
              on_hand: onHand,
              safety_stock: { method: "fixed", qty: ssQty, review_period_days: 0, distribution: "normal" },
            } as unknown as NonNullable<Dataset["location_products"]>[number]);
          }
          counts.location_products++;
        } else if (entity === "demand") {
          const location = getCell(row, headers, "location");
          const product = getCell(row, headers, "product");
          const qty = numVal(getCell(row, headers, "qty"), 0);
          const rawDate = getCell(row, headers, "date");
          const date = parseDateLoose(rawDate) ?? start;
          if (!location || !product || qty <= 0) continue;
          (ds.demand ??= []).push({
            id: getCell(row, headers, "id") || `DEM-${(ds.demand?.length ?? 0) + 1}`,
            location,
            product,
            date,
            qty,
            kind: "sales_order",
            priority: 2,
          } as unknown as NonNullable<Dataset["demand"]>[number]);
          counts.demand++;
        } else if (entity === "history") {
          const location = getCell(row, headers, "location");
          const product = getCell(row, headers, "product");
          const qty = numVal(getCell(row, headers, "qty"), 0);
          const rawDate = getCell(row, headers, "date");
          const date = parseDateLoose(rawDate) ?? start;
          if (!location || !product) continue;
          (ds.history ??= []).push({
            location,
            product,
            date,
            qty,
          } as NonNullable<Dataset["history"]>[number]);
          counts.history++;
        }
      }
    }
  }

  ds.locations = [...locMap.values()];
  ds.products = [...prodMap.values()];

  // Track which master nodes are missing before hygiene bootstraps them
  const preLocs = new Set(ds.locations.map((l) => l.id));
  const preProds = new Set(ds.products.map((p) => p.id));
  const bootstrappedLocations: string[] = [];
  const bootstrappedProducts: string[] = [];

  for (const row of [...(ds.demand ?? []), ...(ds.history ?? []), ...(ds.location_products ?? [])]) {
    if (row.location && !preLocs.has(row.location) && !bootstrappedLocations.includes(row.location)) {
      bootstrappedLocations.push(row.location);
    }
    if (row.product && !preProds.has(row.product) && !bootstrappedProducts.includes(row.product)) {
      bootstrappedProducts.push(row.product);
    }
  }

  const hygieneBefore = auditMasterData(ds);
  let finalDs = ds;
  let hygieneFixesApplied = 0;

  if (autoHygiene) {
    for (let pass = 0; pass < 2; pass++) {
      const check = auditMasterData(finalDs);
      if (check.auto_fixable_count === 0) break;
      const repaired = applyMasterRepairs(finalDs);
      if (repaired.applied === 0) break;
      finalDs = repaired.dataset;
      hygieneFixesApplied += repaired.applied;
    }
  }
  const hygieneAfter = auditMasterData(finalDs);

  return {
    sheets: detected,
    counts,
    bootstrappedLocations,
    bootstrappedProducts,
    hygieneBefore,
    hygieneAfter,
    hygieneFixesApplied,
    resultingDataset: finalDs,
  };
}

/** Realistic 6-sheet messy ERP workbook export so first-time users can test 1-click multi-sheet ingestion & auto-hygiene immediately. */
export const SAMPLE_MESSY_ERP_SHEETS: WorkbookSheet[] = [
  {
    name: "SAP_Plants_Warehouses",
    grid: [
      ["Plant_Code", "Site_Name", "Site_Type", "Region"],
      ["PUNE-MFG", "Pune Valve Works", "plant", "West"],
      ["MUM-DC", "Mumbai Regional Hub", "dc", "West"],
      ["DEL-DC", "Delhi North Hub", "dc", "North"],
      ["VEND-STEEL", "Deccan Forgings Ltd", "supplier", "West"],
    ],
  },
  {
    name: "Material_Master_MARA",
    grid: [
      ["Item_No", "Description", "Item_Type", "UOM", "List_Price", "Std_Cost"],
      ["VLV-100", "2-Inch Brass Ball Valve", "FG", "EA", "1450", "720"],
      ["VLV-250", "4-Inch Industrial Gate Valve", "FG", "EA", "", "1850"], // intentionally missing selling price!
      ["FORG-BRASS", "Brass Valve Body Forging", "RM", "EA", "", "310"],
    ],
  },
  {
    name: "Transport_Routes",
    grid: [
      ["Route_ID", "From_Site", "To_Site", "Freight_Mode", "Transit_Days"],
      ["L-PUNE-MUM", "PUNE-MFG", "MUM-DC", "truck_ftl", "1"],
      ["L-PUNE-DEL", "PUNE-MFG", "DEL-DC", "truck_ftl", "4"],
    ],
  },
  {
    name: "Vendor_Info_Records",
    grid: [
      ["Vendor_ID", "Item_No", "Plant_Code", "Supplier_LT", "Unit_Cost"],
      ["VEND-STEEL", "FORG-BRASS", "PUNE-MFG", "0", "310"], // intentionally bad 0-day LT!
      ["VEND-STEEL", "VLV-100", "PUNE-MFG", "8", "680"],
      ["VEND-STEEL", "VLV-250", "PUNE-MFG", "10", "1780"],
    ],
  },
  {
    name: "MB52_Stock_OnHand",
    grid: [
      ["Plant_Code", "Item_No", "SOH_Qty", "Safety_Stock"],
      ["MUM-DC", "VLV-100", "240", "80"],
      ["DEL-DC", "VLV-250", "-14", "40"], // intentionally negative ERP stock!
      ["BLR-DC", "VLV-300", "95", "30"], // intentionally orphan DC & orphan SKU!
    ],
  },
  {
    name: "Weekly_Demand_Orders",
    grid: [
      ["Ship_To", "SKU_Code", "Delivery_Date", "Order_Qty"],
      ["MUM-DC", "VLV-100", "2026-09-10", "180"],
      ["DEL-DC", "VLV-250", "2026-09-14", "110"],
      ["BLR-DC", "VLV-300", "2026-09-18", "75"],
    ],
  },
];
