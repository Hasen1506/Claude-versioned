// Reads the files a planner already has (one Excel workbook, or a few CSV exports) into a company that can be planned.
// Two rules hold throughout: every row is either used or listed with the reason it was not, and nothing is made up. What
// the files leave open (is 01/07 the first of July? where do purchases arrive?) comes back as a question with the answer
// assumed so far, for the planner to confirm or change before anything is saved.
import type { Dataset } from "../api/types";
import { parseDate, parsePeriod, unpivotPeriods } from "./importer";
import type { Grid, WorkbookSheet } from "./tabular";

export type Kind = "products" | "places" | "stock" | "sales" | "forecast" | "orders" | "purchases" | "suppliers" | "parts" | "routes" | "machines" | "skip";

export const KIND_LABEL: Record<Kind, string> = {
  products: "Products", places: "Places", stock: "Stock on hand", sales: "Past sales", forecast: "Demand forecast",
  orders: "Customer orders", purchases: "Open purchase orders", suppliers: "Suppliers", parts: "Parts lists (BOM)",
  routes: "Routes between places", machines: "Machines", skip: "Leave out",
};

type Field = "id" | "name" | "type" | "region" | "uom" | "price" | "cost" | "location" | "product" | "customer" | "supplier"
  | "supplier_name" | "lead_time" | "moq" | "on_hand" | "safety_stock" | "qty" | "date" | "number" | "parent" | "component"
  | "scrap" | "origin" | "destination" | "transit" | "hours" | "units" | "ordered";

export const FIELD_LABEL: Record<Field, string> = {
  id: "Code", name: "Name", type: "Type", region: "City or region", uom: "Unit", price: "Selling price", cost: "Unit cost or purchase price",
  location: "Place", product: "Product", customer: "Customer", supplier: "Supplier", supplier_name: "Supplier name",
  lead_time: "Lead time (days)", moq: "Minimum order", on_hand: "Stock on hand", safety_stock: "Safety stock", qty: "Quantity",
  date: "Date", number: "Order number", parent: "Product made", component: "Part", scrap: "Scrap %", origin: "From", destination: "To",
  transit: "Days in transit", hours: "Hours a day", units: "Number of machines", ordered: "Ordered on",
};

const ITEM = ["product", "productid", "productcode", "sku", "skucode", "itemcode", "itemno", "itemid", "item", "material", "materialcode", "materialnumber", "materialno", "partnumber", "partno", "article"];
const PLACE = ["location", "locationid", "locationcode", "site", "siteid", "sitecode", "plant", "plantcode", "warehouse", "depot", "godown", "dc", "store", "branch", "stockpoint"];
const QTY = ["qty", "quantity", "orderqty", "salesqty", "qtysold", "soldqty", "unitssold", "soldunits", "weeklysoldunits", "demandqty", "forecastqty", "openqty", "shippedqty", "demand", "forecast", "sold", "sales", "volume", "units", "pieces"];
const LEAD = ["leadtimedays", "leadtime", "supplierlt", "ltdays", "deliverydays", "lt"];
const NAMES = ["name", "description", "desc", "title"];

/** The columns each kind of file can have, with the header words that name them, best first. */
const FIELDS: Record<Exclude<Kind, "skip">, Partial<Record<Field, string[]>>> = {
  products: { id: [...ITEM, "id", "code"], name: ["itemname", "productname", "materialdescription", ...NAMES], type: ["itemtype", "producttype", "materialtype", "type", "category"], uom: ["uom", "baseuom", "unitofmeasure", "baseunit", "unit"],
    price: ["sellingprice", "salesprice", "saleprice", "listprice", "mrp", "unitprice", "price", "rate"], cost: ["standardcost", "stdcost", "unitcost", "purchaseprice", "buyingprice", "cogs", "cost"], supplier: ["supplier", "suppliercode", "vendor", "vendorcode"] },
  places: { id: [...PLACE, "id", "code"], name: ["sitename", "plantname", "locationname", ...NAMES], type: ["sitetype", "locationtype", "type", "kind", "category"], region: ["region", "city", "state", "zone", "country", "area"] },
  stock: { product: ITEM, location: PLACE, on_hand: ["onhand", "stockonhand", "stockqty", "sohqty", "soh", "closingstock", "currentstock", "availableqty", "unrestricted", "inventory", "stock", "balance", ...QTY], safety_stock: ["safetystock", "ssqty", "minstock", "minimumstock", "buffer"], cost: ["unitcost", "standardcost", "cost"] },
  sales: { date: ["date", "salesdate", "invoicedate", "billingdate", "shipdate", "month", "week", "weekof", "period"], product: ITEM, location: [...PLACE, "customer", "customercode", "shipto"], qty: QTY, price: ["unitprice", "sellingprice", "price", "rate"] },
  forecast: { date: ["date", "month", "week", "weekof", "period", "duedate"], product: ITEM, location: [...PLACE, "customer", "customercode", "shipto"], qty: QTY },
  orders: { number: ["salesorder", "sonumber", "sono", "orderno", "ordernumber", "orderid", "so", "order", "id"], date: ["requesteddate", "deliverydate", "duedate", "requireddate", "shipdate", "date", "orderdate"], product: ITEM, location: ["customer", "customercode", "customername", "shipto", ...PLACE], qty: ["openqty", ...QTY], price: ["unitprice", "sellingprice", "price", "rate"] },
  purchases: { number: ["ponumber", "pono", "purchaseorder", "poid", "po", "orderno", "ordernumber", "documentno", "id"], supplier: ["suppliercode", "supplierid", "supplier", "vendorcode", "vendorid", "vendor"], date: ["deliverydate", "duedate", "expecteddate", "arrivaldate", "eta", "promiseddate", "confirmeddate", "date"], ordered: ["orderdate", "podate", "ordered", "orderedon", "createdon", "documentdate"], product: ITEM, location: [...PLACE, "deliverto", "shipto"], qty: ["openqty", "pendingqty", "balanceqty", ...QTY], cost: ["unitcost", "unitprice", "purchaseprice", "price", "rate"] },
  suppliers: { supplier: ["suppliercode", "supplierid", "vendorcode", "vendorid", "supplier", "vendor", "code", "id"], supplier_name: ["suppliername", "vendorname", ...NAMES], product: ITEM, location: PLACE, region: ["city", "region", "state", "country"], lead_time: LEAD, moq: ["moq", "moqqty", "minimumorder", "minorderqty", "minimumorderqty", "minorder", "minqty"], cost: ["purchaseprice", "unitcost", "unitprice", "price", "cost", "rate"] },
  parts: { parent: ["parent", "parentitem", "finishedproduct", "finishedgood", "fg", "assembly", "makes", "product"], component: ["component", "componentitem", "child", "childitem", "part", "rawmaterial", "input", "material"], qty: ["qtyper", "qtyperunit", "usage", "qty", "quantity"], scrap: ["scrap", "scrappercent", "wastage"], location: PLACE },
  routes: { id: ["laneid", "routeid", "id"], origin: ["origin", "from", "fromsite", "fromlocation", "shipfrom", "source"], destination: ["destination", "to", "tosite", "tolocation", "shipto"], transit: ["transitdays", "transittime", "transit", "days", ...LEAD] },
  machines: { id: ["resourceid", "machineid", "machine", "workcentre", "workcenter", "resource", "line", "id", "code"], name: ["machinename", "resourcename", ...NAMES], location: PLACE, hours: ["hoursperday", "dailyhours", "hours", "capacityhours", "shiftlength"], units: ["units", "count", "numberofmachines", "machines", "qty"] },
};
const NEEDS: Record<Exclude<Kind, "skip">, Field[]> = {
  products: ["id"], places: ["id"], stock: ["product", "on_hand"], sales: ["date", "product", "qty"], forecast: ["date", "product", "qty"], orders: ["date", "product", "qty"],
  purchases: ["product", "qty", "date"], suppliers: ["supplier"], parts: ["parent", "component", "qty"], routes: ["origin", "destination"], machines: ["id"],
};
/** The columns of a kind of file, for choosing them by hand. */
export const fieldsOf = (k: Kind): { field: Field; required: boolean }[] =>
  k === "skip" ? [] : (Object.keys(FIELDS[k]) as Field[]).map((field) => ({ field, required: NEEDS[k].includes(field) }));

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// ---- values --------------------------------------------------------------------------------------------------------
/** A number as people type it: "Rs 2,450", "1,00,000", "₹640/-", "(25)", "25-", "1.234,56". Null when it isn't one. */
export function readNumber(text: string): number | null {
  let s = text.trim().replace(/^(rs\.?|inr|usd|eur|gbp|aed|₹|\$|€|£)\s*/i, "").replace(/\s*(\/-|rs\.?|inr|usd|eur|gbp|aed|₹|\$|€|£)$/i, "").replace(/[\s\u00a0]/g, "");
  let sign = 1;
  if (/^\(.*\)$/.test(s)) { sign = -1; s = s.slice(1, -1); }
  if (/^-/.test(s)) { sign = -sign; s = s.slice(1).replace(/^(rs\.?|₹|\$|€|£)/i, ""); } else if (/-$/.test(s)) { sign = -sign; s = s.slice(0, -1); }
  if (/^\d{1,3}(\.\d{3})+,\d+$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(",", ".");
  else if (/^\d{1,3}(,\d{2,3})*(,\d{3})(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  return /^(\d+\.?\d*|\.\d+)$/.test(s) ? sign * Number(s) : null;
}

/** Which way round 01/07 is in these cells: decided by any date that can only be read one way, else null. */
export function dayFirstIn(cells: string[]): boolean | null {
  let day = 0, month = 0;
  for (const c of cells) {
    const m = c.trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
    if (!m) continue;
    if (+m[1] > 12) day++;
    if (+m[2] > 12) month++;
  }
  return day > month ? true : month > day ? false : null;
}
const swappable = (c: string) => { const m = c.trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/); return !!m && +m[1] <= 12 && +m[2] <= 12 && +m[1] !== +m[2]; };

const CURRENCY: [RegExp, string][] = [[/₹|\brs\b\.?|\binr\b/i, "INR"], [/€|\beur\b/i, "EUR"], [/£|\bgbp\b/i, "GBP"], [/\baed\b/i, "AED"], [/\$|\busd\b/i, "USD"]];

// ---- which file is which -------------------------------------------------------------------------------------------
export type Columns = Partial<Record<Field, number>>;

/** The column of each field: an exact header word first, then a header that contains one. A column is used once. */
export function mapColumns(kind: Kind, headers: string[]): Columns {
  if (kind === "skip") return {};
  const h = headers.map(norm), out: Columns = {}, taken = new Set<number>();
  const fields = Object.entries(FIELDS[kind]) as [Field, string[]][];
  for (const exact of [true, false]) {
    for (const [f, words] of fields) {
      if (out[f] !== undefined) continue;
      for (const w of words) {
        if (!exact && w.length < 4) continue;
        const i = h.findIndex((x, j) => !taken.has(j) && !!x && (exact ? x === w : x.startsWith(w) || x.endsWith(w)));
        if (i >= 0) { out[f] = i; taken.add(i); break; }
      }
    }
  }
  return out;
}

const NAMED: [Kind, RegExp][] = [
  ["purchases", /purchaseorder|openpo|openorders?$|inbound|^pos?$|receipt|ekpo|me2m/], ["parts", /bom|partslist|recipe|component/], ["stock", /stock|inventory|onhand|soh|mb52|balance/],
  ["sales", /history|salesdata|pastsales|actual|invoice|billing|sold/], ["forecast", /forecast|demandplan/], ["orders", /salesorder|customerorder|backlog|vbap|demand|orders?$/],
  ["suppliers", /supplier|vendor|sourcing|inforecord/], ["routes", /lane|route|transport|transit/], ["machines", /machine|resource|workcent|capacity|equipment/],
  ["products", /product|sku|item|material|catalog|article|mara/], ["places", /location|plant|site|warehouse|place|depot/], ["sales", /sales|shipment/],
];

export function detectKind(name: string, headers: string[]): Kind {
  const n = norm(name), h = headers.map(norm);
  const has = (k: Exclude<Kind, "skip">) => { const c = mapColumns(k, headers); return NEEDS[k].every((f) => c[f] !== undefined); };
  const any = (re: RegExp) => h.some((x) => re.test(x));
  const wide = headers.filter((x) => parsePeriod(x) !== null || parseDate(x, true) !== null).length >= 2;
  const named = NAMED.filter(([, re]) => re.test(n)).map(([k]) => k as Exclude<Kind, "skip">);
  // what the columns can only mean
  if (any(/^(po|ponumber|pono|purchaseorder)$/) && has("purchases")) return "purchases";
  if (any(/^(salesorder|sonumber|sono)$/) && has("orders")) return "orders";
  if (any(/^(component|childitem|child|componentitem)$/) && has("parts")) return "parts";
  if (any(/^(supplier|vendor)/) && any(/date|eta/) && has("purchases")) return "purchases";
  if (any(/sold|invoicedate|salesdate/) && has("sales")) return "sales";
  for (const k of named) {
    if (k === "purchases" && any(/customer|shipto/) && !any(/supplier|vendor/)) continue;
    if (has(k) || (wide && (k === "sales" || k === "forecast" || k === "orders") && mapColumns(k, headers).product !== undefined)) return k === "orders" && wide ? "forecast" : k;
  }
  if (wide && mapColumns("sales", headers).product !== undefined) return "sales";
  if (has("routes")) return "routes";
  if (any(/^(supplier|vendor)/) && any(/lead|moq|price|cost/)) return "suppliers";
  if (any(/onhand|soh|stock/) && has("stock")) return "stock";
  if (any(/customer/) && has("orders")) return "orders";
  if (has("sales")) return "sales";
  if (any(/^(uom|unitofmeasure|itemtype|producttype)$|price|cost/) && has("products")) return "products";
  if (any(/region|city|sitetype|locationtype/) && has("places")) return "places";
  return "skip";
}

// ---- the reading ---------------------------------------------------------------------------------------------------
export interface Answers {
  replace?: boolean;
  kinds?: Record<string, Kind>;
  columns?: Record<string, Columns>;
  dayFirst?: boolean;
  priceIs?: "price" | "cost";
  salesAre?: "monthly" | "asDated";
  receiveAt?: string;
  suppliers?: Record<string, string>;     // product → supplier
  leadTimes?: Record<string, number>;     // supplier → days
  transit?: Record<string, number>;       // "from>to" → days
  placeTypes?: Record<string, PlaceType>;
  /** Open orders, or stock, that the company has and the new files don't list: gone, or simply not in the file. */
  absent?: Partial<Record<"purchases" | "orders" | "stock", "keep" | "clear">>;
  moveStart?: boolean;
}
export type PlaceType = "plant" | "dc" | "store" | "supplier" | "customer";

export interface FileReading {
  name: string; kind: Kind; headers: string[]; columns: Columns;
  rows: number; used: number;
  /** Rows not used and cells changed, each with its line in the file. */
  skipped: { line: number; why: string }[];
  changed: { line: number; what: string }[];
  /** Columns nothing was read from. */
  ignored: string[];
  missing: Field[];
}

export interface Question {
  id: "dates" | "price" | "monthly" | "receiveAt" | "supplier" | "leadTime" | "transit" | "placeType" | "absent" | "start";
  subject?: string;                         // the product, supplier, route or place it is about
  ask: string;
  why?: string;
  choices?: { value: string; label: string }[];   // none: a number of days
  value: string;                            // "" when there is nothing to assume
}

export interface WorkbookReading {
  files: FileReading[];
  questions: Question[];
  added: { places: { id: string; name: string; type: PlaceType }[]; products: string[] };
  /** What the plan cannot do with what the files hold. */
  gaps: string[];
  currency: string;
  dataset: Dataset;
}

type Loc = NonNullable<Dataset["locations"]>[number];
type Prod = NonNullable<Dataset["products"]>[number];
const EMPTY = ["locations", "products", "location_products", "resources", "production_sources", "purchasing_sources", "lanes", "demand", "receipts", "history", "events", "npi", "overrides"] as const;

const addTo = (iso: string, days: number) => new Date(Date.parse(iso + "T00:00:00Z") + days * 864e5).toISOString().slice(0, 10);
const nice = (iso: string) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const daysInMonth = (iso: string) => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7), 0)).getUTCDate();
const some = (names: string[]) => (names.length <= 3 ? names.join(", ").replace(/, ([^,]*)$/, " and $1") : `${names.length} products`);
const slug = (s: string) => (/\s/.test(s) ? s.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) : s);
const placeType = (text: string, otherwise: PlaceType): PlaceType =>
  /suppl|vendor/i.test(text) ? "supplier" : /customer|client/i.test(text) ? "customer" : /plant|factory|works|mfg|mill/i.test(text) ? "plant"
    : /\b(dc|cfa)\b|warehouse|depot|godown|hub|distribution|(^|[^a-z])dc([^a-z]|$)/i.test(text) ? "dc" : /store|shop|outlet|retail/i.test(text) ? "store" : otherwise;

export function readWorkbook(sheets: WorkbookSheet[], base: Dataset, answers: Answers = {}, today = new Date().toISOString().slice(0, 10)): WorkbookReading {
  const ds = JSON.parse(JSON.stringify(base)) as Dataset;
  if (answers.replace) {
    // a fresh start: nothing of the old company stays except its name, calendar and settings
    const { schema_version, settings, calendars } = ds as Dataset & { schema_version?: string };
    for (const k of Object.keys(ds)) delete (ds as unknown as Record<string, unknown>)[k];
    Object.assign(ds, { schema_version, settings: { ...settings, planning_start: today }, calendars, ...Object.fromEntries(EMPTY.map((k) => [k, []])) });
  }
  const start = ds.settings.planning_start;
  const locs = (ds.locations ??= []), prods = (ds.products ??= []), lps = (ds.location_products ??= []), sources = (ds.purchasing_sources ??= []);
  const questions: Question[] = [], gaps: string[] = [];
  const addedPlaces = new Set<string>(), addedProducts = new Set<string>();
  const supplierOf = new Map<string, string>(), supplyAt = new Map<string, string>();     // product → supplier; supplier|product → place

  // ---- files: what each is and which way round its dates are
  const files = sheets.map((sh) => {
    const headers = (sh.grid[0] ?? []).map((h) => h.trim());
    const kind = answers.kinds?.[sh.name] ?? detectKind(sh.name, headers);
    return { sh, kind, headers };
  });
  const cells = files.filter((f) => f.kind !== "skip").flatMap((f) => f.sh.grid.flat());
  const seenOrder = dayFirstIn(cells);
  const money = CURRENCY.find(([re]) => cells.some((c) => re.test(c)))?.[1];
  if (money && answers.replace) ds.settings.currency = money;
  const currency = ds.settings.currency;
  const dayFirst = answers.dayFirst ?? seenOrder ?? currency !== "USD";
  if (seenOrder === null) {
    const eg = cells.find(swappable);
    if (eg) questions.push({ id: "dates", ask: `Is ${eg.trim()} day first or month first?`, why: "No date in the files settles it.", value: dayFirst ? "day" : "month",
      choices: [{ value: "day", label: `Day first: ${nice(parseDate(eg, true)!)}` }, { value: "month", label: `Month first: ${nice(parseDate(eg, false)!)}` }] });
  }

  const find = <T extends { id: string; name?: string }>(list: T[], v: string) =>
    list.find((x) => x.id === v) ?? list.find((x) => x.id.toLowerCase() === v.toLowerCase()) ?? list.find((x) => (x.name ?? "").toLowerCase() === v.toLowerCase());
  const place = (v: string, otherwise: PlaceType): Loc => {
    const hit = find(locs, v);
    if (hit) return hit;
    const id = slug(v);
    const rec = { id, name: v, type: answers.placeTypes?.[id] ?? (otherwise === "customer" || otherwise === "supplier" ? otherwise : placeType(v, otherwise)), region: "" } as Loc;
    locs.push(rec); addedPlaces.add(id);
    return rec;
  };
  const product = (v: string): Prod => {
    const hit = find(prods, v);
    if (hit) return hit;
    const rec = { id: slug(v), name: v, type: "FG", base_uom: "EA" } as Prod;
    prods.push(rec); addedProducts.add(rec.id);
    return rec;
  };
  const stockAt = (location: string, pid: string) => {
    let lp = lps.find((x) => x.location === location && x.product === pid);
    if (!lp) { lp = { location, product: pid, on_hand: 0 } as NonNullable<Dataset["location_products"]>[number]; lps.push(lp); }
    return lp;
  };

  const readings: FileReading[] = files.map(({ sh, kind, headers }) => {
    let grid: Grid = sh.grid;
    if (kind === "sales" || kind === "forecast") grid = unpivotPeriods(sh.grid, dayFirst)?.grid ?? grid;
    const heads = grid === sh.grid ? headers : grid[0];
    const columns = { ...mapColumns(kind, heads), ...answers.columns?.[sh.name] };
    for (const f of Object.keys(columns) as Field[]) if ((columns[f] ?? -1) < 0) delete columns[f];
    const usedCols = new Set(Object.values(columns));
    return { name: sh.name, kind, headers: heads, columns, rows: 0, used: 0, skipped: [], changed: [], grid,
      ignored: kind === "skip" ? [] : heads.filter((h, i) => h && !usedCols.has(i)), missing: kind === "skip" ? [] : NEEDS[kind].filter((f) => columns[f] === undefined) } as FileReading & { grid: Grid };
  });

  // a column that only says "price" can be what customers pay or what the supplier asks
  const priceFile = readings.find((r) => r.kind === "products" && r.columns.price !== undefined && r.columns.cost === undefined && !/sell|sale|list|mrp/.test(norm(r.headers[r.columns.price])) && !answers.columns?.[r.name]);
  if (priceFile) {
    if (answers.priceIs === "cost") { priceFile.columns.cost = priceFile.columns.price; delete priceFile.columns.price; }
    questions.push({ id: "price", ask: `Is “${priceFile.headers[(priceFile.columns.price ?? priceFile.columns.cost)!]}” what you sell at or what you pay?`, value: answers.priceIs ?? "price",
      choices: [{ value: "price", label: "What customers pay" }, { value: "cost", label: "What it costs us" }] });
  }

  interface Row { line: number; get: (f: Field) => string }
  const each = (kinds: Kind[], fn: (r: Row, file: FileReading) => string | void) => {
    for (const file of readings.filter((r) => kinds.includes(r.kind)) as (FileReading & { grid: Grid })[]) {
      const wide = file.grid !== sheets.find((s) => s.name === file.name)?.grid;
      file.grid.slice(1).forEach((cellsOf, i) => {
        if (!cellsOf.some((c) => c.trim())) return;
        file.rows++;
        const line = i + 2;
        const get = (f: Field) => { const c = file.columns[f]; return c === undefined ? "" : (cellsOf[c] ?? "").trim(); };
        const why = file.missing.length ? `no column for ${file.missing.map((f) => FIELD_LABEL[f].toLowerCase()).join(" or ")}` : fn({ line, get }, file);
        if (why) file.skipped.push({ line: wide ? 0 : line, why }); else file.used++;
      });
    }
  };
  /** A number cell: its value, or a reason. An empty cell is not zero. */
  const num = (r: Row, f: Field): number | undefined | string => {
    const t = r.get(f);
    if (!t) return undefined;
    return readNumber(t) ?? `${FIELD_LABEL[f].toLowerCase()} “${t}” is not a number`;
  };
  const optional = (r: Row, f: Field, file: FileReading): number | undefined => {
    const v = num(r, f);
    if (typeof v === "string") { file.changed.push({ line: r.line, what: `${v}: left empty` }); return undefined; }
    return v;
  };

  // ---- places and products first, so that every other file can name them
  each(["places"], (r) => {
    const id = r.get("id") || r.get("name");
    if (!id) return "no code or name";
    const p = place(id, "dc");
    addedPlaces.delete(p.id);
    if (r.get("name")) p.name = r.get("name");
    if (r.get("type")) p.type = answers.placeTypes?.[p.id] ?? placeType(r.get("type"), placeType(p.name, "dc"));
    if (r.get("region")) p.region = r.get("region");
  });
  const seenProducts = new Map<string, string>();
  const said = new Map<string, string>();
  each(["products"], (r, file) => {
    const id = r.get("id") || r.get("name");
    if (!id) return "no code or name";
    const text = file.headers.map((_, i) => i).map((i) => (Object.values(file.columns).includes(i) ? r.get((Object.keys(file.columns) as Field[]).find((f) => file.columns[f] === i)!) : "")).join("|");
    const before = seenProducts.get(id.toLowerCase());
    if (before !== undefined) return before === text ? "the same row appears twice; used once" : `${id} is listed twice with different values; the first was used`;
    seenProducts.set(id.toLowerCase(), text);
    const p = product(id);
    addedProducts.delete(p.id);
    if (r.get("name")) p.name = r.get("name");
    if (r.get("uom")) p.base_uom = r.get("uom");
    if (r.get("type")) said.set(p.id, r.get("type"));
    const price = optional(r, "price", file), cost = optional(r, "cost", file);
    if (price !== undefined) p.price = price;
    if (cost !== undefined) p.standard_cost = cost;
    if (r.get("supplier")) supplierOf.set(p.id, place(r.get("supplier"), "supplier").id);
  });

  // ---- suppliers: their terms, and which products they supply
  interface Terms { lead?: number; moq?: number; cost?: number }
  const terms = new Map<string, Terms>();                 // "supplier" and "supplier|product"
  each(["suppliers"], (r, file) => {
    const code = r.get("supplier") || r.get("supplier_name");
    if (!code) return "no supplier";
    const s = place(code, "supplier");
    s.type = "supplier"; addedPlaces.delete(s.id);
    if (r.get("supplier_name")) s.name = r.get("supplier_name");
    if (r.get("region")) s.region = r.get("region");
    const t: Terms = { lead: optional(r, "lead_time", file), moq: optional(r, "moq", file), cost: optional(r, "cost", file) };
    if (t.lead !== undefined && t.lead <= 0) { file.changed.push({ line: r.line, what: `lead time ${t.lead} days: left empty` }); t.lead = undefined; }
    const pid = r.get("product") ? product(r.get("product")).id : "";
    terms.set(pid ? `${s.id}|${pid}` : s.id, t);
    if (pid) { if (!supplierOf.has(pid)) supplierOf.set(pid, s.id); if (r.get("location")) supplyAt.set(`${s.id}|${pid}`, place(r.get("location"), "plant").id); }
  });

  // ---- stock
  const stockRows = new Map<string, number>(), counted = new Set<unknown>();
  each(["stock"], (r, file) => {
    if (!r.get("product")) return "no product";
    const v = num(r, "on_hand");
    if (v === undefined) return "no quantity";
    if (typeof v === "string") return v;
    const where = r.get("location") || onlyPlace();
    if (!where) return "no place, and the files name more than one";
    const l = place(where, "dc"), p = product(r.get("product")), lp = stockAt(l.id, p.id);
    if (v < 0) file.changed.push({ line: r.line, what: `${p.id} at ${l.name} shows ${v}: planned as 0 until it is counted` });
    lp.on_hand = Math.max(0, v);
    counted.add(lp);
    const ss = optional(r, "safety_stock", file), cost = optional(r, "cost", file);
    if (ss !== undefined && ss > 0) lp.safety_stock = { method: "fixed", qty: ss } as typeof lp.safety_stock;
    if (cost !== undefined) lp.unit_cost = cost;
    stockRows.set(l.id, (stockRows.get(l.id) ?? 0) + 1);
  });

  // ---- past sales, forecasts and customer orders
  const dated = (r: Row): { date: string; days?: number } | null => {
    const t = r.get("date"), d = parseDate(t, dayFirst);
    if (d) return { date: d };
    const p = parsePeriod(t);
    return p && { date: p.start, days: p.days };
  };
  const sold: NonNullable<Dataset["history"]> = [];
  const touched = new Set<unknown>(), had = new Set<unknown>([...(ds.demand ?? []), ...(ds.receipts ?? [])]);   // had: the company's before these files
  each(["sales", "forecast", "orders"], (r, file) => {
    if (!r.get("product")) return "no product";
    const q = num(r, "qty");
    if (q === undefined) return "no quantity";
    if (typeof q === "string") return q;
    const d = dated(r);
    if (!d) return r.get("date") ? `“${r.get("date")}” is not a date` : "no date";
    const where = r.get("location") || onlyPlace();
    if (!where) return "no place, and the files name more than one";
    if (file.kind !== "sales" && q <= 0) return `quantity ${q}`;
    const customer = /customer|shipto|client/.test(norm(file.headers[file.columns.location ?? -1] ?? ""));
    const l = place(where, customer ? "customer" : "dc"), p = product(r.get("product"));
    const price = optional(r, "price", file);
    if (file.kind === "sales") {
      if (q < 0) return `a return of ${-q}; returns are not taken off sales`;
      sold.push({ location: l.id, product: p.id, date: d.date, qty: q, ...(d.days ? { period_days: d.days } : {}), ...(price !== undefined ? { price } : {}) } as (typeof sold)[number]);
      return;
    }
    if (file.kind === "orders" && d.days) return "a customer order needs its day, not a month or week";
    const list = (ds.demand ??= []);
    const no = r.get("number"), ids = new Set(list.map((x) => x.id));
    const same = list.find((x) => had.has(x) && !touched.has(x) && x.product === p.id && x.location === l.id
      && (file.kind === "orders" ? !!no && x.order === no : x.kind === "forecast" && x.date === d.date));
    if (same) { touched.add(same); Object.assign(same, { date: d.date, qty: q, ...(price !== undefined ? { price } : {}) }); return; }
    let id = no || `${file.kind === "orders" ? "SO" : "FC"}-${list.length + 1}`;
    for (let k = 2; ids.has(id); k++) id = `${no || id.split("/")[0]}/${k}`;
    list.push({ id, location: l.id, product: p.id, date: d.date, qty: q, kind: file.kind === "orders" ? "sales_order" : "forecast", priority: file.kind === "orders" ? 2 : 5,
      ...(d.days ? { period_days: d.days } : {}), ...(no ? { order: no } : {}), ...(price !== undefined ? { price } : {}) } as (typeof list)[number]);
  });
  // one row a month on the same day is a month's total, not one day's sales
  const undated = sold.filter((h) => !h.period_days), dates = [...new Set(undated.map((h) => h.date))].sort();
  const months = new Set(dates.map((d) => d.slice(0, 7)));
  const monthEnd = dates.every((d) => +d.slice(8) === daysInMonth(d));
  if (dates.length >= 3 && months.size === dates.length && (monthEnd || new Set(dates.map((d) => d.slice(8))).size === 1)) {
    const monthly = answers.salesAre !== "asDated";
    questions.push({ id: "monthly", ask: "Is each sales row a whole month's total?", why: `There is one date a month, ${nice(dates[0])} to ${nice(dates[dates.length - 1])}.`, value: monthly ? "monthly" : "asDated",
      choices: [{ value: "monthly", label: "Yes, a month's total" }, { value: "asDated", label: "No, sold on that day" }] });
    if (monthly) for (const h of undated) { h.date = h.date.slice(0, 8) + "01"; h.period_days = daysInMonth(h.date); }
  }
  // sales brought in again replace the same product, place and date rather than adding to them
  const fresh = new Set(sold.map((h) => `${h.location}|${h.product}|${h.date}`));
  ds.history = [...(ds.history ?? []).filter((h) => !fresh.has(`${h.location}|${h.product}|${h.date}`)), ...sold];

  // ---- where bought goods arrive
  const own = () => locs.filter((l) => l.type !== "supplier" && l.type !== "customer");
  const hubs = own();
  const guess = hubs.filter((l) => l.type === "plant").length === 1 ? hubs.find((l) => l.type === "plant")! : [...hubs].sort((a, b) => (stockRows.get(b.id) ?? 0) - (stockRows.get(a.id) ?? 0))[0];
  const hub = hubs.find((l) => l.id === answers.receiveAt) ?? guess;
  const buys = readings.some((r) => (r.kind === "purchases" && r.columns.location === undefined) || r.kind === "suppliers");
  if (hub && hubs.length > 1 && buys) questions.push({ id: "receiveAt", ask: "Where do purchases arrive?", why: "The files don't say.", value: hub.id, choices: hubs.map((l) => ({ value: l.id, label: l.name })) });

  // ---- open purchase orders
  const poLines: { rec: NonNullable<Dataset["receipts"]>[number]; supplier: string }[] = [];
  each(["purchases"], (r, file) => {
    if (!r.get("product")) return "no product";
    const q = num(r, "qty");
    if (q === undefined) return "no quantity";
    if (typeof q === "string") return q;
    if (q <= 0) return `quantity ${q}`;
    const d = dated(r);
    if (!d) return r.get("date") ? `“${r.get("date")}” is not a date` : "no delivery date";
    const at = r.get("location") ? place(r.get("location"), "dc") : hub;
    if (!at) return "the files name no place it could arrive at";
    const p = product(r.get("product"));
    const s = r.get("supplier") ? place(r.get("supplier"), "supplier") : null;
    if (s) { if (s.type !== "supplier") s.type = "supplier"; if (!supplierOf.has(p.id)) supplierOf.set(p.id, s.id); }
    const list = (ds.receipts ??= []), no = r.get("number"), ids = new Set(list.map((x) => x.id));
    const price = optional(r, "cost", file), ordered = parseDate(r.get("ordered"), dayFirst);
    const same = no ? list.find((x) => had.has(x) && !touched.has(x) && x.kind === "purchase" && (x.po ?? x.erp_ref ?? x.id) === no && x.product === p.id) : undefined;
    if (same) { touched.add(same); Object.assign(same, { qty: q, due_date: d.date, ...(r.get("location") ? { location: at.id } : {}), ...(price !== undefined ? { price } : {}) }); return; }
    let id = no || `PO-${list.length + 1}`;
    for (let k = 2; ids.has(id); k++) id = `${no || "PO"}/${k}`;
    const rec = { id, kind: "purchase", location: at.id, product: p.id, qty: q, due_date: d.date, ...(no ? { erp_ref: no } : {}), ...(ordered ? { start_date: ordered } : {}), ...(price !== undefined ? { price } : {}) } as (typeof list)[number];
    list.push(rec); stockAt(at.id, p.id);
    poLines.push({ rec, supplier: s?.id ?? "" });
  });

  // ---- a fresh list of open orders: what it no longer names may be finished, or may just not be in the file
  const brought = (k: Kind) => readings.some((x) => x.kind === k && x.used > 0);
  const absent = (what: "purchases" | "orders" | "stock", n: number, ask: string, clear: () => void, cleared: string) => {
    if (!n) return;
    const value = answers.absent?.[what] ?? "keep";
    questions.push({ id: "absent", subject: what, ask, value, choices: [{ value: "keep", label: "Leave as it is" }, { value: "clear", label: cleared }] });
    if (value === "clear") clear();
  };
  const gone = (list: unknown[] | undefined, kind: string) => ((list ?? []) as { kind: string }[]).filter((x) => x.kind === kind && had.has(x) && !touched.has(x));
  if (brought("purchases")) { const g = gone(ds.receipts, "purchase"); absent("purchases", g.length, `${g.length} open purchase order${g.length === 1 ? " is" : "s are"} in the company but not in these files.`, () => { ds.receipts = ds.receipts!.filter((x) => !g.includes(x)); }, "Received or cancelled: remove"); }
  if (brought("orders")) { const g = gone(ds.demand, "sales_order"); absent("orders", g.length, `${g.length} customer order line${g.length === 1 ? " is" : "s are"} in the company but not in these files.`, () => { ds.demand = ds.demand!.filter((x) => !g.includes(x)); }, "Delivered or cancelled: remove"); }
  if (brought("stock")) {
    const g = lps.filter((lp) => stockRows.has(lp.location) && !counted.has(lp) && lp.on_hand > 0);
    absent("stock", g.length, `${g.length} product${g.length === 1 ? " has" : "s have"} stock in the company but no row in the stock file.`, () => { for (const lp of g) lp.on_hand = 0; }, "None left: set to 0");
    if (!answers.replace && start < today) {
      const move = answers.moveStart !== false;
      questions.push({ id: "start", ask: `Start the plan today, ${nice(today)}?`, why: `It starts on ${nice(start)} now, and this stock is newer.`, value: move ? "today" : "keep", choices: [{ value: "today", label: "Yes, from today" }, { value: "keep", label: `Keep ${nice(start)}` }] });
      if (move) ds.settings.planning_start = today;
    }
  }

  // ---- parts lists, machines, routes
  const makes = new Map<string, NonNullable<Dataset["production_sources"]>[number]>();
  each(["parts"], (r, file) => {
    if (!r.get("parent") || !r.get("component")) return "no product or part";
    const q = num(r, "qty");
    if (q === undefined) return "no quantity";
    if (typeof q === "string") return q;
    if (q <= 0) return `quantity ${q}`;
    const at = r.get("location") ? place(r.get("location"), "plant") : hubs.find((l) => l.type === "plant") ?? hub;
    if (!at) return "the files name no place to make it at";
    const p = product(r.get("parent")), c = product(r.get("component")), key = `${at.id}|${p.id}`;
    let src = makes.get(key);
    if (!src) {
      const list = (ds.production_sources ??= []);
      const old = list.findIndex((x) => x.location === at.id && x.product === p.id);
      src = { id: old >= 0 ? list[old].id : `MAKE-${p.id}`, location: at.id, product: p.id, components: [] } as unknown as NonNullable<Dataset["production_sources"]>[number];
      if (old >= 0) list[old] = src; else list.push(src);
      makes.set(key, src);
    }
    const scrap = optional(r, "scrap", file);
    src.components!.push({ product: c.id, qty: q, ...(scrap ? { scrap: scrap > 1 ? scrap / 100 : scrap } : {}) } as NonNullable<typeof src.components>[number]);
    stockAt(at.id, p.id); stockAt(at.id, c.id);
  });
  each(["machines"], (r, file) => {
    const id = r.get("id") || r.get("name");
    if (!id) return "no code or name";
    const at = r.get("location") ? place(r.get("location"), "plant") : hubs.find((l) => l.type === "plant") ?? hub;
    if (!at) return "the files name no place it stands at";
    const hours = optional(r, "hours", file), units = optional(r, "units", file);
    if (hours === undefined || hours <= 0) return "no hours a day";
    const list = (ds.resources ??= []), rec = { id: slug(id), name: r.get("name") || id, location: at.id, kind: "machine", shifts_per_day: 1, hours_per_shift: Math.min(24, hours), units: units && units > 0 ? units : 1 } as (typeof list)[number];
    const old = list.findIndex((x) => x.id === rec.id);
    if (old >= 0) Object.assign(list[old], rec); else list.push(rec);
  });
  const lanes = (ds.lanes ??= []);
  const link = (from: string, to: string, days: number, id = `${from}-${to}`) => {
    const old = lanes.find((l) => l.origin === from && l.destination === to);
    if (old) { if (old.modes[0]) old.modes[0].transit_days = days; return; }
    lanes.push({ id, origin: from, destination: to, modes: [{ mode: "truck_ltl", transit_days: days, default: true }] } as unknown as (typeof lanes)[number]);
  };
  each(["routes"], (r) => {
    if (!r.get("origin") || !r.get("destination")) return "no from or to";
    const d = num(r, "transit");
    if (d === undefined) return "no days in transit";
    if (typeof d === "string") return d;
    link(place(r.get("origin"), "dc").id, place(r.get("destination"), "dc").id, Math.max(0, d), r.get("id") || undefined);
  });

  // ---- how each product is supplied
  const wanted = new Set<string>();       // place|product with demand, sales or parts
  for (const d of [...(ds.demand ?? []), ...sold]) wanted.add(`${d.location}|${d.product}`);
  const askedOf = new Set([...wanted].map((k) => k.slice(k.indexOf("|") + 1)));
  for (const p of prods) {
    const t = said.get(p.id);
    if (t) p.type = (/raw|component|part|rm\b/i.test(t) ? "RM" : /semi|sfg|wip/i.test(t) ? "SFG" : /pack|pkg/i.test(t) ? "PKG" : askedOf.has(p.id) || !/purchas|bought/i.test(t) ? "FG" : "RM") as Prod["type"];
    else if (addedProducts.has(p.id) && !askedOf.has(p.id) && [...makes.values()].some((m) => m.components?.some((c) => c.product === p.id))) p.type = "RM";
  }
  const made = new Set((ds.production_sources ?? []).map((s) => s.product));
  const used = new Set([...askedOf, ...[...makes.values()].flatMap((m) => (m.components ?? []).map((c) => c.product))]);
  const suppliers = locs.filter((l) => l.type === "supplier");
  for (const src of sources) {
    const t = { ...terms.get(src.supplier), ...Object.fromEntries(Object.entries(terms.get(`${src.supplier}|${src.product}`) ?? {}).filter(([, v]) => v !== undefined)) } as Terms;
    if (t.lead !== undefined) src.lead_time_days = t.lead;
    if (t.moq !== undefined) src.moq = t.moq;
    if (t.cost !== undefined) src.price = t.cost;
  }
  const leadAsked = new Set<string>(), noPrice: string[] = [], noSupplier: string[] = [], noLead: string[] = [];
  if (hub) for (const p of prods) {
    if (made.has(p.id) || (!used.has(p.id) && !supplierOf.has(p.id)) || sources.some((s) => s.product === p.id)) continue;
    const sid = answers.suppliers?.[p.id] ?? supplierOf.get(p.id) ?? (suppliers.length === 1 ? suppliers[0].id : "");
    if (!supplierOf.has(p.id) && suppliers.length !== 0) questions.push({ id: "supplier", subject: p.id, ask: `Who supplies ${p.name}?`, value: sid, choices: [{ value: "", label: "Not known yet" }, ...suppliers.map((s) => ({ value: s.id, label: s.name }))] });
    if (!sid) { noSupplier.push(p.name); continue; }
    const s = locs.find((l) => l.id === sid)!, own1 = terms.get(`${sid}|${p.id}`) ?? {}, all = terms.get(sid) ?? {};
    const lead = own1.lead ?? all.lead ?? answers.leadTimes?.[sid];
    if (own1.lead === undefined && all.lead === undefined && !leadAsked.has(sid)) {
      leadAsked.add(sid);
      questions.push({ id: "leadTime", subject: sid, ask: `How many days does ${s.name} take to deliver?`, value: lead === undefined ? "" : String(lead) });
    }
    if (lead === undefined) { noLead.push(p.name); continue; }
    const price = own1.cost ?? all.cost ?? poLines.find((x) => x.rec.product === p.id && x.rec.price != null)?.rec.price ?? p.standard_cost;
    if (price == null) noPrice.push(p.name);
    const at = supplyAt.get(`${sid}|${p.id}`) ?? hub.id, moq = own1.moq ?? all.moq;
    sources.push({ id: `BUY-${p.id}`, supplier: sid, product: p.id, location: at, price: price ?? 0, lead_time_days: lead, ...(moq ? { moq } : {}) } as (typeof sources)[number]);
    stockAt(at, p.id);
  }
  if (noSupplier.length) gaps.push(`${some(noSupplier)} ${noSupplier.length === 1 ? "has" : "have"} no supplier or parts list, so the plan can't replenish ${noSupplier.length === 1 ? "it" : "them"}.`);
  if (noLead.length) gaps.push(`${some(noLead)} can't be bought until the supplier's lead time is known.`);
  if (noPrice.length) gaps.push(`No purchase price for ${some(noPrice)}: orders and stock will show no cost until you add one.`);
  for (const { rec, supplier } of poLines) { const src = sources.find((s) => s.product === rec.product && s.supplier === supplier && s.location === rec.location); if (src) rec.source = src.id; }

  // ---- how it reaches the places that sell it
  const comesIn = new Map<string, string>();
  for (const s of sources) comesIn.set(s.product, s.location);
  for (const m of ds.production_sources ?? []) comesIn.set(m.product, m.location);
  const reached = (from: string, to: string) => {
    const seen = new Set([from]), queue = [from];
    for (let x = queue.pop(); x; x = queue.pop()) for (const l of lanes) if (l.origin === x && !seen.has(l.destination)) { seen.add(l.destination); queue.push(l.destination); }
    return seen.has(to);
  };
  for (const key of wanted) {
    const [to, pid] = [key.slice(0, key.indexOf("|")), key.slice(key.indexOf("|") + 1)];
    const l = locs.find((x) => x.id === to)!;
    if (l.type !== "customer") stockAt(to, pid);
    const from = comesIn.get(pid);
    if (!from || from === to || reached(from, to)) continue;
    const route = `${from}>${to}`, days = answers.transit?.[route] ?? 2;
    link(from, to, days);
  }
  const filed = new Set((base.lanes ?? []).map((l) => `${l.origin}>${l.destination}`));
  for (const l of lanes) {
    const route = `${l.origin}>${l.destination}`;
    if (l.id !== `${l.origin}-${l.destination}` || (!answers.replace && filed.has(route)) || readings.some((r) => r.kind === "routes" && r.used)) continue;
    const nameOf = (id: string) => locs.find((x) => x.id === id)?.name ?? id;
    questions.push({ id: "transit", subject: route, ask: `How many days from ${nameOf(l.origin)} to ${nameOf(l.destination)}?`, why: "2 days is a guess: the files have no route between them.", value: String(l.modes[0].transit_days) });
  }
  for (const id of addedPlaces) {
    const l = locs.find((x) => x.id === id)!;
    if (l.type !== "supplier") questions.push({ id: "placeType", subject: id, ask: `What is ${l.name}?`, value: l.type, choices: [{ value: "plant", label: "A plant: goods are made here" }, { value: "dc", label: "A warehouse" }, { value: "store", label: "A shop" }, { value: "customer", label: "A customer" }] });
  }

  if (!sold.length && !(ds.history ?? []).length && !(ds.demand ?? []).length) gaps.push("No past sales, forecast or customer orders: there is nothing to plan for yet.");
  if (sold.length && sold.every((h) => addTo(h.date, h.period_days ?? 1) < addTo(start, -120))) gaps.push(`The latest sales are from ${nice(sold.map((h) => h.date).sort().at(-1)!)}, more than four months before the plan starts.`);
  if (askedOf.size && [...askedOf].every((id) => prods.find((p) => p.id === id)?.price == null)) gaps.push("No selling prices: revenue and margin will be empty.");

  return {
    files: readings.map(({ grid: _g, ...r }: FileReading & { grid?: Grid }) => r), questions, gaps, currency, dataset: ds,
    added: { places: [...addedPlaces].map((id) => { const l = locs.find((x) => x.id === id)!; return { id, name: l.name, type: l.type as PlaceType }; }), products: [...addedProducts] },
  };

  function onlyPlace(): string { const o = locs.filter((l) => l.type !== "supplier" && l.type !== "customer"); return o.length === 1 ? o[0].id : ""; }
}

// ---- what saving would change --------------------------------------------------------------------------------------
export interface Change { what: string; added: number; changed: number; removed: number }

/** What differs between the company now and with the files in it, list by list. */
export function changesOf(before: Dataset, after: Dataset): Change[] {
  const lists: [keyof Dataset, string, (x: Record<string, unknown>) => string][] = [
    ["products", "Products", (x) => String(x.id)], ["locations", "Places, suppliers and customers", (x) => String(x.id)],
    ["location_products", "Products at places", (x) => `${x.location}|${x.product}`], ["history", "Past sales", (x) => `${x.location}|${x.product}|${x.date}`],
    ["demand", "Forecast and customer orders", (x) => String(x.id ?? `${x.location}|${x.product}|${x.date}`)], ["receipts", "Open orders", (x) => String(x.id)],
    ["purchasing_sources", "Who supplies what", (x) => String(x.id)], ["production_sources", "What is made, and from what", (x) => String(x.id)],
    ["lanes", "Routes", (x) => String(x.id)], ["resources", "Machines", (x) => String(x.id)],
  ];
  return lists.map(([k, what, key]) => {
    const group = (ds: Dataset) => {
      const m = new Map<string, string[]>();
      for (const x of (ds[k] ?? []) as unknown as Record<string, unknown>[]) { const id = key(x); m.set(id, [...(m.get(id) ?? []), JSON.stringify(x)]); }
      return m;
    };
    const a = group(before), b = group(after), out = { what, added: 0, changed: 0, removed: 0 };
    for (const [id, rows] of b) {
      const old = a.get(id) ?? [];
      rows.forEach((r, i) => { if (old[i] === undefined) out.added++; else if (old[i] !== r) out.changed++; });
      out.removed += Math.max(0, old.length - rows.length);
    }
    for (const [id, rows] of a) if (!b.has(id)) out.removed += rows.length;
    return out;
  }).filter((c) => c.added || c.changed || c.removed);
}
