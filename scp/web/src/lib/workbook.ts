// Reads the files a planner already has (one Excel workbook, or a few CSV exports) into a company that can be planned.
// Two rules hold throughout: every row is either used or listed with the reason it was not, and nothing is made up. What
// the files leave open (is 01/07 the first of July? where do purchases arrive?) comes back as a question with the answer
// assumed so far, for the planner to confirm or change before anything is saved.
import type { Dataset } from "../api/types";
import { settleForecasts } from "./forecasts";
import { localToday } from "./today";
import { canCount, fillDown, isOpen, openBeside, readOpen, saysOpen, roughly, COME_QTY, DONE_QTY, SHIPPED_QTY, OPEN_QTY, orderedBeside, afterDiscount, DUE, FAR_MORE, isOver, STATE, stillOpen, isWorth, ITEM, LEAD, ORDER_QTY, ORDERED, OUTPUT, PACK, PARTY, PERIOD, periodHeading, periodUnder, rhythm, plain, PLACE, QTY, readBatch, countsIt, titleFits, titleOf, surely, readDate, readHeading, readNumber, readPeriod, readShare, readUnit, says, STOCK, tableIn,
  unitsIn, unpivotPeriods, UOM, type Heading } from "./columns";
import type { Grid, WorkbookSheet } from "./tabular";

export type Kind = "products" | "places" | "stock" | "sales" | "forecast" | "orders" | "purchases" | "suppliers" | "parts" | "routes" | "machines" | "skip";

export const KIND_LABEL: Record<Kind, string> = {
  products: "Products", places: "Places", stock: "Stock on hand", sales: "Past sales", forecast: "Demand forecast",
  orders: "Customer orders", purchases: "Open purchase orders", suppliers: "Suppliers", parts: "Parts lists (BOM)",
  routes: "Routes between places", machines: "Machines", skip: "Leave out",
};

type Field = "id" | "name" | "type" | "region" | "uom" | "price" | "cost" | "location" | "product" | "customer" | "supplier"
  | "supplier_name" | "lead_time" | "moq" | "on_hand" | "safety_stock" | "qty" | "date" | "number" | "parent" | "component"
  | "scrap" | "origin" | "destination" | "transit" | "hours" | "units" | "ordered" | "unit" | "pack" | "currency" | "output" | "received" | "state" | "discount";

export const FIELD_LABEL: Record<Field, string> = {
  id: "Code", name: "Name", type: "Type", region: "City or region", uom: "Unit", price: "Selling price", cost: "Unit cost or purchase price",
  location: "Place", product: "Product", customer: "Customer", supplier: "Supplier", supplier_name: "Supplier name",
  lead_time: "Lead time (days)", moq: "Minimum order", on_hand: "Stock on hand", safety_stock: "Safety stock", qty: "Quantity",
  date: "Date", number: "Order number", parent: "Product made", component: "Part", scrap: "Scrap %", discount: "Discount %", origin: "From", destination: "To",
  transit: "Days in transit", hours: "Hours a day", units: "Number of machines", ordered: "Ordered on",
  unit: "Unit of the quantity", pack: "How many in a pack", currency: "Currency", output: "How many the quantities are for", received: "Received or delivered already", state: "Status",
};

const NAMES = ["name", "description", "desc", "title"];
const CURRENCIES = ["currency", "curr", "ccy", "currencycode"];

/** A discount in percent, taken off the price beside it. An amount of money is something else. */
const DISCOUNT = ["discount", "discountpercent", "discountpct", "discountrate", "disc", "tradediscount"];
/** The columns each kind of file can have, with the header words that name them, best first. */
const FIELDS: Record<Exclude<Kind, "skip">, Partial<Record<Field, string[]>>> = {
  products: { id: [...ITEM.filter((w) => !/name|descr/.test(w)), "id", "code"], name: ["itemname", "productname", "itemdescription", "materialdescription", ...NAMES], type: ["itemtype", "producttype", "materialtype", "type", "category"], uom: ["uom", "baseuom", "unitofmeasure", "baseunit", "unit"], pack: PACK,
    price: ["sellingprice", "salesprice", "saleprice", "listprice", "mrp", "unitprice", "price", "rate"], cost: ["standardcost", "stdcost", "unitcost", "purchaseprice", "buyingprice", "cogs", "cost"], currency: CURRENCIES, supplier: ["supplier", "suppliercode", "vendor", "vendorcode"] },
  places: { id: [...PLACE, "id", "code"], name: ["sitename", "plantname", "locationname", ...NAMES], type: ["sitetype", "locationtype", "type", "kind", "category"], region: ["region", "city", "state", "zone", "country", "area"] },
  stock: { product: [...ITEM, "component", "componentname", "part", "partname", "ingredient"], location: PLACE, on_hand: [...STOCK, ...QTY], safety_stock: ["safetystock", "safetystockqty", "ssqty", "minstock", "minimumstock", "buffer"], unit: UOM, pack: PACK, cost: ["unitcost", "standardcost", "cost"], currency: CURRENCIES },
  sales: { date: ["date", "salesdate", "invoicedate", "billingdate", "shipdate", "dispatchdate", "despatchdate", ...PERIOD], product: ITEM, location: [...PLACE, ...PARTY], qty: QTY, unit: UOM, pack: PACK, price: ["unitprice", "sellingprice", "price", "rate"], discount: DISCOUNT, currency: CURRENCIES },
  forecast: { date: ["date", ...PERIOD, "duedate"], product: ITEM, location: [...PLACE, ...PARTY], qty: QTY, unit: UOM, pack: PACK },
  orders: { number: ["salesorder", "salesorderno", "salesordernumber", "sonumber", "sono", "orderno", "ordernumber", "orderid", "so", "order", "id"], ordered: ORDERED, date: [...DUE, "date"], product: ITEM, location: [...PARTY, ...PLACE], qty: [...OPEN_QTY, ...ORDER_QTY], unit: UOM, pack: PACK, price: ["unitprice", "sellingprice", "price", "rate"], discount: DISCOUNT, currency: CURRENCIES, received: DONE_QTY, state: STATE },
  purchases: { number: ["ponumber", "pono", "purchaseorder", "poid", "po", "orderno", "ordernumber", "documentno", "id"], supplier: ["suppliercode", "supplierid", "supplier", "vendorcode", "vendorid", "vendor"], ordered: ORDERED, date: [...DUE, "date"], product: ITEM, location: [...PLACE, "deliverto", "shipto"], qty: [...OPEN_QTY, ...ORDER_QTY], unit: UOM, pack: PACK, cost: ["unitcost", "unitprice", "purchaseprice", "price", "rate"], discount: DISCOUNT, currency: CURRENCIES, received: COME_QTY, state: STATE },
  suppliers: { supplier: ["suppliercode", "supplierid", "vendorcode", "vendorid", "supplier", "vendor", "code", "id"], supplier_name: ["suppliername", "vendorname", ...NAMES], product: ITEM, location: PLACE, region: ["city", "region", "state", "country"], lead_time: LEAD, moq: ["moq", "moqqty", "minimumorder", "minorderqty", "minimumorderqty", "minorder", "minqty"], unit: UOM, pack: PACK, cost: ["purchaseprice", "unitcost", "unitprice", "price", "cost", "rate"], discount: DISCOUNT, currency: CURRENCIES },
  parts: { parent: ["parent", "parentitem", "finishedproduct", "finishedgood", "fg", "assembly", "product"], component: ["component", "componentitem", "child", "childitem", "part", "rawmaterial", "input", "ingredient", "material"], output: OUTPUT, qty: ["qtyper", "qtyperunit", "usage", "qty", "quantity"], unit: UOM, scrap: ["scrap", "scraprate", "wastage", "loss"], location: PLACE },
  routes: { id: ["laneid", "routeid", "id"], origin: ["origin", "from", "fromsite", "fromlocation", "shipfrom", "source"], destination: ["destination", "to", "tosite", "tolocation", "shipto"], transit: ["transitdays", "transittime", "transit", "days", ...LEAD] },
  machines: { id: ["resourceid", "machineid", "machine", "workcentre", "workcenter", "resource", "line", "id", "code"], name: ["machinename", "resourcename", ...NAMES], location: PLACE, hours: ["hoursperday", "hoursaday", "dailyhours", "hours", "capacityhours", "shiftlength"], units: ["units", "count", "numberofmachines", "machines", "qty"] },
};
const NEEDS: Record<Exclude<Kind, "skip">, Field[]> = {
  products: ["id"], places: ["id"], stock: ["product", "on_hand"], sales: ["date", "product", "qty"], forecast: ["date", "product", "qty"], orders: ["date", "product", "qty"],
  purchases: ["product", "qty", "date"], suppliers: ["supplier"], parts: ["parent", "component", "qty"], routes: ["origin", "destination"], machines: ["id"],
};
/** The columns of a kind of file, for choosing them by hand. */
export const fieldsOf = (k: Kind): { field: Field; required: boolean }[] =>
  k === "skip" ? [] : (Object.keys(FIELDS[k]) as Field[]).map((field) => ({ field, required: NEEDS[k].includes(field) }));

const norm = plain;
export { readNumber };

// ---- values --------------------------------------------------------------------------------------------------------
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
const unitWord = (unit: string) => (unit === "EA" ? "pieces" : unit);
const AMOUNT = /^\s*([-+(]?[\d.,]+\)?)\s*([A-Za-z]+)\.?\s*$/;      // "10 ctn"
const isParty = (heading: string) => { const h = readHeading(heading); return PARTY.some((w) => says(h, w)) || /customer|client|shipto|dealer|distributor|buyer|party/.test(h.key); };
const swappable = (c: string) => { const m = c.trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/); return !!m && +m[1] <= 12 && +m[2] <= 12 && +m[1] !== +m[2]; };

const CURRENCY: [RegExp, string][] = [[/₹|\brs\b\.?|\binr\b/i, "INR"], [/€|\beur\b/i, "EUR"], [/£|\bgbp\b/i, "GBP"], [/\baed\b/i, "AED"], [/\$|\busd\b/i, "USD"]];

// ---- which file is which -------------------------------------------------------------------------------------------
export type Columns = Partial<Record<Field, number>>;

const COUNTED: Field[] = ["qty", "received", "on_hand", "safety_stock", "moq"], PAID: Field[] = ["price", "cost"], TIMED: Field[] = ["lead_time", "transit", "hours"];
/** Can this heading name that field? Money for a whole row ("Stock Value") is no quantity and no price; a quantity is no
 *  code; "Lead Time (Weeks)" is a time and "Stock (days)" is not a stock. */
const fits = (f: Field, h: Heading): boolean =>
  COUNTED.includes(f) ? canCount(h)
    : PAID.includes(f) ? !isWorth(h) && (h.unit === null || h.unit.of === "money")
      : TIMED.includes(f) ? !isWorth(h) && (h.unit === null || h.unit.of === "time")
        : f === "discount" ? h.unit === null || h.unit.of === "percent"
        : ["id", "product", "parent", "component", "location", "customer", "supplier", "supplier_name", "name", "origin", "destination", "number"].includes(f)
          ? !isWorth(h) && !h.words.some((w) => /^(qty|quantity|price|cost|rate|date|group|category|type|family|class|status|uom|remarks|hsn|gst|gstin)$/.test(w)) : true;

/** The column of each field: a heading that is one of its words first, then one that begins or ends with one. A column is
 *  used once. */
export function mapColumns(kind: Kind, headers: string[], rows: Grid = []): Columns {
  if (kind === "skip") return {};
  const h = headers.map(readHeading), out: Columns = {}, taken = new Set<number>();
  const fields = Object.entries(FIELDS[kind]) as [Field, string[]][];
  const ordering = kind === "orders" || kind === "purchases", gone = (x: Heading) => DONE_QTY.some((w) => says(x, w));
  if (ordering) { const i = h.findIndex(isOpen); if (i >= 0) { out.qty = i; taken.add(i); } }
  for (const exact of [true, false]) {
    for (const [f, words] of fields) {
      if (out[f] !== undefined) continue;
      for (const w of words) {
        // “Order Date” ends with “date” and is not the day it is due: a date is taken only by its own name
        if (!exact && (w.length < (/^(qty)$/.test(w) ? 3 : 4) || f === "date" || f === "ordered" || f === "unit" || f === "output" || f === "received" || f === "state" || f === "discount")) continue;
        const i = h.findIndex((x, j) => !taken.has(j) && !!x.full && fits(f, x) && !(ordering && f === "qty" && gone(x)) && (exact ? says(x, w) : x.key.startsWith(w) || x.key.endsWith(w)));
        if (i >= 0) { out[f] = i; taken.add(i); break; }
      }
    }
  }
  if (ordering && out.qty !== undefined) { const i = openBeside(h, rows, out.qty); if (i >= 0 && !taken.has(i)) out.qty = i; }
  // a list with only what was shipped is about that. Without an order's number or the day it is due it is what was sold
  if (ordering && out.qty === undefined && (kind === "purchases" || out.number !== undefined || (out.date !== undefined && DUE.some((w) => says(h[out.date!], w)) && !/^(ship|dispatch)date$/.test(h[out.date].key)))) {
    const i = h.findIndex((x) => SHIPPED_QTY.some((w) => says(x, w))); if (i >= 0) { out.qty = i; if (out.received === i) delete out.received; }
  }
  if ((kind === "products" || kind === "places") && out.id === undefined && out.name !== undefined) out.id = out.name;
  return out;
}
const HEADINGS = Object.values(FIELDS).flatMap((f) => Object.values(f).flat());
const isHeading = (text: string) => { const h = readHeading(text); return HEADINGS.some((w) => says(h, w)) || /(qty|quantity|date|code|name|stock|onhand)$|^(name|code|description|qty|quantity)(of|on|in)/.test(h.key); };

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
  const wide = headers.filter((x) => readPeriod(x) !== null || readDate(x, true) !== null).length >= 2;
  const named = NAMED.filter(([, re]) => re.test(n)).map(([k]) => k as Exclude<Kind, "skip">);
  // what the columns can only mean
  if (any(/^(po|ponumber|pono|purchaseorder)$/) && has("purchases")) return "purchases";
  if (any(/^(salesorder|salesorderno|salesordernumber|sonumber|sono)$/) && has("orders")) return "orders";
  if (any(/^(component|childitem|child|componentitem)$/) && has("parts")) return "parts";
  if (any(/^(supplier|vendor)/) && any(/date|eta/) && has("purchases")) return "purchases";
  if (any(/sold|invoicedate|salesdate/) && has("sales")) return "sales";
  // orders without the day they are due are still orders: the date is asked for
  if (any(/^(salesorder|salesorderno|salesordernumber|sonumber|sono)$/)) { const c = mapColumns("orders", headers); if (c.product !== undefined && c.qty !== undefined) return "orders"; }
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
  /** Everything else that was asked: "question|subject" → the answer. */
  other?: Record<string, string>;
}
export type PlaceType = "plant" | "dc" | "store" | "supplier" | "customer";

export interface FileReading {
  name: string; kind: Kind; headers: string[]; columns: Columns;
  rows: number; used: number;
  /** Rows not used and cells changed, each with its line in the file. */
  skipped: { line: number; why: string }[];
  changed: { line: number; what: string }[];
  /** What was understood about the file as a whole: units turned into others, title rows, a date noted. */
  notes: string[];
  /** Columns nothing was read from. */
  ignored: string[];
  missing: Field[];
}

export interface Question {
  id: "dates" | "price" | "monthly" | "forecastIs" | "receiveAt" | "supplier" | "leadTime" | "transit" | "placeType" | "absent" | "start"
    | "where" | "twice" | "dateIs" | "salesIs" | "share" | "pack" | "rate" | "batch" | "serves";
  subject?: string;                         // the product, supplier, route or place it is about
  ask: string;
  why?: string;
  choices?: { value: string; label: string }[];   // none: a number, of days unless `unit` says of what
  unit?: string;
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

export function readWorkbook(sheets: WorkbookSheet[], base: Dataset, answers: Answers = {}, today = localToday()): WorkbookReading {
  const ds = JSON.parse(JSON.stringify(base)) as Dataset;
  if (answers.replace) {
    // a fresh start: nothing of the old company stays except its name, calendar and settings
    const { schema_version, settings, calendars } = ds as Dataset & { schema_version?: string };
    for (const k of Object.keys(ds)) delete (ds as unknown as Record<string, unknown>)[k];
    Object.assign(ds, { schema_version, settings: { ...settings, planning_start: today }, calendars, ...Object.fromEntries(EMPTY.map((k) => [k, []])) });
  }
  let start = ds.settings.planning_start;
  const locs = (ds.locations ??= []), prods = (ds.products ??= []), lps = (ds.location_products ??= []), sources = (ds.purchasing_sources ??= []);
  const questions: Question[] = [], gaps: string[] = [];
  const addedPlaces = new Set<string>(), addedProducts = new Set<string>();
  const supplierOf = new Map<string, string>(), supplyAt = new Map<string, string>();     // product → supplier; supplier|product → place

  // ---- files: what each is and which way round its dates are
  // a product that is called "Overall" in a list of products, with a code of its own, or that the company has
  let names: Set<string> | null = null;      // read when a row is called so
  const productNames = () => new Set([...(base.products ?? []).flatMap((p) => [p.id, p.name ?? ""]), ...sheets.flatMap((sh) => {
    const [head = [], ...rows] = tableIn(sh.grid, isHeading).grid, c = mapColumns("products", head);
    return c.id === undefined || c.name === undefined || c.id === c.name ? [] : rows.filter((r) => (r[c.id!] ?? "").trim()).map((r) => r[c.name!] ?? "");
  })].map((x) => x.trim().toLowerCase()).filter(Boolean));
  const isProduct = (x: string) => (names ??= productNames()).has(x.trim().toLowerCase());
  const files = sheets.map((sh) => {
    const table = tableIn(sh.grid, isHeading, isProduct), headers = table.grid[0].map((h) => h.trim());
    const kind = answers.kinds?.[sh.name] ?? detectKind(sh.name, headers);
    return { sh, table, kind, headers };
  });
  const cells = files.filter((f) => f.kind !== "skip").flatMap((f) => f.sh.grid.flat());
  const seenOrder = dayFirstIn(cells);
  // the company's own money is what its sales, stock and values are in; what a supplier asks can be in another
  const own$ = files.filter((f) => f.kind !== "skip").flatMap((f) => {
    const cost = mapColumns(f.kind, f.headers).cost;
    return f.table.grid.flatMap((row) => row.filter((_, i) => i !== cost || (f.kind !== "suppliers" && f.kind !== "purchases" && f.kind !== "products")));
  });
  const money = CURRENCY.find(([re]) => own$.some((c) => re.test(c)))?.[1];
  if (money && answers.replace) ds.settings.currency = money;
  const currency = ds.settings.currency;
  const dayFirst = answers.dayFirst ?? seenOrder ?? currency !== "USD";
  if (seenOrder === null) {
    const eg = cells.find(swappable);
    if (eg) questions.push({ id: "dates", ask: `Is ${eg.trim()} day first or month first?`, why: "No date in the files settles it.", value: dayFirst ? "day" : "month",
      choices: [{ value: "day", label: `Day first: ${nice(readDate(eg, true)!)}` }, { value: "month", label: `Month first: ${nice(readDate(eg, false)!)}` }] });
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
    const rec = { id: slug(v), name: v, type: "FG", base_uom: unitSeen.get(v.toLowerCase()) ?? "EA" } as Prod;
    prods.push(rec); addedProducts.add(rec.id);
    return rec;
  };
  const stockAt = (location: string, pid: string) => {
    let lp = lps.find((x) => x.location === location && x.product === pid);
    if (!lp) { lp = { location, product: pid, on_hand: 0 } as NonNullable<Dataset["location_products"]>[number]; lps.push(lp); }
    return lp;
  };

  type Reading = FileReading & { grid: Grid; lines: number[]; heads: Heading[]; titles: string[]; under: Map<number, string[]> };
  const said$ = (id: string, subject: string) => answers.other?.[`${id}|${subject}`];
  const readings: Reading[] = files.map(({ sh, table, kind, headers }) => {
    const wide = kind === "sales" || kind === "forecast" ? unpivotPeriods(table.grid, dayFirst, table.lines) : null;
    let grid = wide?.grid ?? table.grid;
    const heads = wide ? grid[0] : headers, notes: string[] = [];
    if (table.above.length) notes.push(`The headings are in row ${table.lines[0]}: ${table.above.some(readBatch) ? "of what stands above them, only how much a recipe makes is" : "what stands above them was not"} read`);
    const columns = { ...mapColumns(kind, heads, grid.slice(1)), ...(wide ? { date: heads.length - 2, qty: heads.length - 1 } : {}), ...answers.columns?.[sh.name] };
    for (const f of Object.keys(columns) as Field[]) if ((columns[f] ?? -1) < 0) delete columns[f];
    const full = kind === "parts" && NEEDS.parts.every((f) => columns[f] !== undefined) ? fillDown(grid, columns.parent!, [columns.component!, columns.qty!], columns.location) : null;
    if (full) { grid = full; notes.push(`“${heads[columns.parent!]}” stands only on the first row of each recipe: the rows below it are read as the same one's`); }
    // “Discount” over plain numbers can be money: it is used when the heading or the cells say percent
    if (columns.discount !== undefined && readHeading(heads[columns.discount]).unit?.of !== "percent" && !/percent|pct/i.test(heads[columns.discount]) && !grid.slice(1).some((x) => /%\s*$/.test(x[columns.discount!] ?? ""))) delete columns.discount;
    // two headings that can be read two ways: which day a plain “Date” is, and whether “Sales” are pieces or money
    const plainDate = columns.date !== undefined && norm(heads[columns.date]) === "date" && columns.ordered === undefined;
    if ((kind === "orders" || kind === "purchases") && plainDate && answers.columns?.[sh.name]?.date === undefined) {
      const v = said$("dateIs", sh.name) ?? "due";
      questions.push({ id: "dateIs", subject: sh.name, ask: `Is “${heads[columns.date!]}” in ${sh.name} the day it is due, or the day it was ordered?`, value: v, choices: [{ value: "due", label: "The day it is due" }, { value: "ordered", label: "The day it was ordered" }] });
      if (v === "ordered") { columns.ordered = columns.date; delete columns.date; }
    }
    if (kind === "sales" && !wide && columns.qty !== undefined && ["sales", "sale"].includes(norm(heads[columns.qty])) && answers.columns?.[sh.name]?.qty === undefined) {
      const v = said$("salesIs", sh.name) ?? "units";
      questions.push({ id: "salesIs", subject: sh.name, ask: `Is “${heads[columns.qty]}” in ${sh.name} a quantity or money?`, value: v, choices: [{ value: "units", label: "A quantity" }, { value: "money", label: "Money" }] });
      if (v === "money") delete columns.qty;
    }
    const usedCols = new Set(Object.values(columns));
    return { name: sh.name, kind, headers: heads, columns, rows: kind === "skip" ? 0 : table.totals.length, used: 0, skipped: kind === "skip" ? [] : [...table.totals], changed: [], notes, grid, lines: wide?.lines ?? table.lines, heads: heads.map(readHeading), titles: [...table.above, sh.name], under: table.under,
      ignored: kind === "skip" ? [] : [...heads.filter((h, i) => h && !usedCols.has(i)), ...(wide?.left ?? [])], missing: kind === "skip" ? [] : NEEDS[kind].filter((f) => columns[f] === undefined) };
  });

  // ---- units and money: everything is kept in the product's own unit and the company's money
  // a product the products file does not give a unit takes the one the other files count it in, the single piece first
  // (a pack only when every quantity of it is in packs: one without a unit is taken as pieces, so the pack's size is asked)
  const unitSeen = new Map<string, string>(), bare = new Set<string>();
  for (const f of readings) {
    const by = f.columns.product ?? f.columns.component, col = f.columns.unit, q = f.columns.qty ?? f.columns.on_hand;
    const head = q === undefined ? null : f.heads[q].unit;
    if (f.kind === "skip" || by === undefined) continue;
    for (const row of f.grid.slice(1)) {
      const id = (row[by] ?? "").trim().toLowerCase(), text = (col === undefined ? "" : (row[col] ?? "").trim()) || AMOUNT.exec(row[q ?? -1] ?? "")?.[2] || (head && head.name !== "EA" ? head.name : "");
      if (!id) continue;
      if (!text) { if (q !== undefined && (row[q] ?? "").trim()) bare.add(id); continue; }
      const u = readUnit(text), was = unitSeen.get(id);
      if (u?.of === "piece") unitSeen.set(id, "EA"); else if (!was || (was !== "EA" && u?.of !== "pack" && readUnit(was)?.of === "pack")) unitSeen.set(id, u && u.of !== "pack" ? u.name : text);
    }
  }
  for (const id of bare) if (readUnit(unitSeen.get(id) ?? "")?.of === "pack") unitSeen.set(id, "EA");
  const packOf = new Map<string, number>();       // product → pieces in a pack, from the files
  const asked = new Set<string>();
  const ask = (q: Question) => { const k = `${q.id}|${q.subject}`; if (!asked.has(k)) { asked.add(k); questions.push(q); } };
  const noteOnce = (file: FileReading, text: string) => { if (!file.notes.includes(text)) file.notes.push(text); };
  /** How many of the product's own units one `unit` is; a sentence when nothing says. */
  const each$ = (unit: string, p: Prod): number | string => {
    const base = p.base_uom || "EA", plainly = unitsIn(unit, base);
    if (plainly !== null) return plainly;
    const from = readUnit(unit), to = readUnit(base);
    const turned = to?.of === "pack" && from?.of !== "pack", big = turned ? base : unit, small = turned ? unit : base;
    const n = (from?.of === "pack" || turned ? packOf.get(p.id) : undefined) ?? Number(said$("pack", `${p.id}|${big}|${small}`) || NaN);
    if (!packOf.has(p.id) || !(from?.of === "pack" || turned)) ask({ id: "pack", subject: `${p.id}|${big}|${small}`, ask: `How many ${unitWord(small)} are in 1 ${unitWord(big)} of ${p.name}?`, value: n > 0 ? String(n) : "", unit: unitWord(small) });
    return n > 0 ? (turned ? 1 / n : n) : `it is counted in ${unit}, and nothing says how many ${unitWord(base)} that is`;
  };
  const tidyNumber = (n: number) => +n.toFixed(6);
  const rateOf = (cur: string): number | undefined => {
    const known = (ds.settings as { fx_rates?: Record<string, number> }).fx_rates?.[cur];
    if (known && known > 0) return known;
    const n = Number(said$("rate", cur) || NaN);
    ask({ id: "rate", subject: cur, ask: `How many ${currency} is 1 ${cur}?`, why: "Prices in the files are in it.", value: n > 0 ? String(n) : "", unit: currency });
    return n > 0 ? n : undefined;
  };

  // a column that only says "price" can be what customers pay or what the supplier asks
  const priceFile = readings.find((r) => r.kind === "products" && r.columns.price !== undefined && r.columns.cost === undefined && !/sell|sale|list|mrp/.test(norm(r.headers[r.columns.price])) && !answers.columns?.[r.name]);
  if (priceFile) {
    if (answers.priceIs === "cost") { priceFile.columns.cost = priceFile.columns.price; delete priceFile.columns.price; }
    questions.push({ id: "price", ask: `Is “${priceFile.headers[(priceFile.columns.price ?? priceFile.columns.cost)!]}” what you sell at or what you pay?`, value: answers.priceIs ?? "price",
      choices: [{ value: "price", label: "What customers pay" }, { value: "cost", label: "What it costs us" }] });
  }

  interface Row { line: number; get: (f: Field) => string; head: (f: Field) => Heading | undefined }
  const each = (kinds: Kind[], fn: (r: Row, file: Reading) => string | void) => {
    for (const file of readings.filter((r) => kinds.includes(r.kind))) {
      file.grid.slice(1).forEach((cellsOf, i) => {
        if (!cellsOf.some((c) => c.trim())) return;
        file.rows++;
        const line = file.lines[i + 1];
        const head = (f: Field) => (file.columns[f] === undefined ? undefined : file.heads[file.columns[f]!]);
        const get = (f: Field) => { const c = file.columns[f]; return c === undefined ? "" : (cellsOf[c] ?? "").trim(); };
        const why = file.missing.length ? `no column for ${file.missing.map((f) => FIELD_LABEL[f].toLowerCase()).join(" or ")}` : fn({ line, get, head }, file);
        if (why) file.skipped.push({ line, why }); else file.used++;
      });
    }
  };
  /** A number cell: its value, or a reason. An empty cell is not zero. Times come out in days (a machine's in hours). */
  const num = (r: Row, f: Field, file: Reading): number | undefined | string => {
    const t = r.get(f);
    if (!t) return undefined;
    const n = readNumber(t), unit = r.head(f)?.unit;
    if (n === null) return `${FIELD_LABEL[f].toLowerCase()} “${t}” is not a number`;
    if (unit?.of !== "time" || !TIMED.includes(f) || r.head(f)!.per) return n;
    const size = f === "hours" ? unit.size * 24 : unit.size;
    if (f === "hours" ? unit.name === "days" : size === 1) return n;
    noteOnce(file, `“${file.headers[file.columns[f]!]}” is in ${unit.name}, and is kept in ${f === "hours" ? "hours" : "days"}${unit.name === "months" ? ", 30 to a month" : ""}`);
    return tidyNumber(n * size);
  };
  /** A quantity in the product's own unit: the cell's ("10 ctn"), the heading's ("Stock (Dozen)") or the unit column's. */
  const count = (r: Row, f: Field, p: Prod, file: Reading): number | undefined | string => {
    // a parts list's unit column is its parts': how many of the product they make is in the product's own
    const t = r.get(f);
    if (!t) return undefined;
    const plainly = f === "qty" && saysOpen(r.head(f)!) ? readOpen(t) : readNumber(t), split = plainly === null ? AMOUNT.exec(t) : null, n = split && readUnit(split[2]) ? readNumber(split[1]) : plainly;
    if (n === null) return `${FIELD_LABEL[f].toLowerCase()} “${t}” is not a number`;
    const h = r.head(f), alone = h?.words.length === 1 ? readUnit(h.words[0]) : null, inHead = h?.unit?.name ?? (alone && alone.name !== "EA" ? alone.name : "");
    const unit = split ? split[2] : inHead && inHead !== "EA" ? inHead : f === "output" ? "" : r.get("unit");
    if (!unit) return n;
    const size = each$(unit, p);
    if (typeof size === "string") return size;
    if (size !== 1) noteOnce(file, `Quantities in ${readUnit(unit)?.name ?? unit} are kept in ${unitWord(p.base_uom || "EA")}`);
    return tidyNumber(n * size);
  };
  const optional = (r: Row, f: Field, file: Reading, p?: Prod): number | undefined => {
    const v = p ? count(r, f, p, file) : num(r, f, file);
    if (typeof v === "string") { file.changed.push({ line: r.line, what: `${v}: left empty` }); return undefined; }
    return v;
  };
  /** What an order row still brings, in the product's own unit. A row that is closed, or has all come, is over. */
  const openQty = (r: Row, p: Prod, file: Reading, buys: boolean): { qty: number; ordered: number; over: string } | string => {
    const q = count(r, "qty", p, file), done = optional(r, "received", file, p) ?? 0;
    if (typeof q !== "number") return q ?? "no quantity";
    const left = stillOpen(file.headers[file.columns.qty!], q, done), over = isOver(r.get("state"), buys) ? `“${r.get("state")}”: nothing more is to ${buys ? "come" : "go"}` : done > 0 && left <= 0 ? `all ${q} have ${buys ? "come" : "gone"}` : q === 0 && saysOpen(r.head("qty")!) ? `“${file.headers[file.columns.qty!]}” is ${r.get("qty")}: nothing more is to ${buys ? "come" : "go"}` : "";
    if (left < q && !over) noteOnce(file, `What has ${buys ? "come" : "gone"} already is taken off what was ordered`);
    // of a customer's order what has gone counts against the forecast too, also when the file gives it as ordered and open
    const at = buys ? -1 : orderedBeside(file.heads, file.columns.qty!), all = at < 0 ? null : readNumber(file.grid[file.lines.indexOf(r.line)][at] ?? ""), open = readNumber(r.get("qty"));
    return { qty: left, ordered: all && open && all > open && open > 0 ? tidyNumber(q * (all / open)) : q, over };
  };
  /** What is taken off this row's price, as a share: under “Discount %”, 5 and 5% are the same. */
  const discountOf = (r: Row, f: Field, file: Reading): number => {
    const c = file.columns.discount, t = r.get("discount");
    if (c === undefined || !t) return 0;
    // a net price has it taken off already
    if (r.head(f) && afterDiscount(r.head(f)!)) { noteOnce(file, `“${file.headers[c]}” is off “${file.headers[file.columns[f]!]}” already`); return 0; }
    const off = readShare(t, true);
    if (typeof off !== "number" || off < 0 || off > 1) { file.changed.push({ line: r.line, what: `discount ${t}: not used` }); return 0; }
    if (off > 0) noteOnce(file, `“${file.headers[c]}” is taken off the price`);
    return off;
  };
  /** A price for one of the product's own unit, and the money it is in ("" for the company's). */
  const priced = (r: Row, f: Field, file: Reading, p: Prod | null): { price: number; cur: string } | undefined => {
    const full = optional(r, f, file);
    if (full === undefined) return undefined;
    const n = full * (1 - discountOf(r, f, file));
    const h = r.head(f)!, column = r.get("currency").toUpperCase();
    const cur = readUnit(column)?.of === "money" ? readUnit(column)!.name : /^[A-Z]{3}$/.test(column) ? column : CURRENCY.find(([re]) => re.test(r.get(f)))?.[1] ?? (h.unit?.of === "money" ? h.unit.name : "");
    const unit = h.per && !["unit", "each"].includes(h.per.word) ? h.per.unit?.name ?? "" : file.columns.qty !== undefined || file.columns.on_hand !== undefined || file.columns.moq !== undefined ? r.get("unit") : "";
    const size = p && unit ? each$(unit, p) : 1;
    if (typeof size === "string") { file.changed.push({ line: r.line, what: `${FIELD_LABEL[f].toLowerCase()} ${r.get(f)}: ${size}: left empty` }); return undefined; }
    return { price: tidyNumber(n / size / (h.per?.qty ?? 1)), cur: cur === currency ? "" : cur };
  };
  /** The same in the company's money. Nothing when its rate is not known yet. */
  const atHome = (x: { price: number; cur: string } | undefined, r: Row, file: Reading): number | undefined => {
    if (!x?.cur) return x?.price;
    const rate = rateOf(x.cur);
    if (rate === undefined) { file.changed.push({ line: r.line, what: `a price in ${x.cur}: left empty until its rate is given` }); return undefined; }
    return tidyNumber(x.price * rate);
  };

  // ---- places: those the files name, for a file that names none
  const named: { id: string; name: string }[] = [];
  for (const f of readings) {
    const c = f.columns.location ?? (f.kind === "places" ? f.columns.id : undefined);
    if (c === undefined || f.kind === "skip" || isParty(f.headers[c])) continue;
    for (const row of f.grid.slice(1)) { const v = (row[c] ?? "").trim(); if (v && !named.some((x) => x.name.toLowerCase() === v.toLowerCase())) named.push({ id: slug(v), name: v }); }
  }
  const mine = () => locs.filter((l) => l.type !== "supplier" && l.type !== "customer");
  /** The place of a row that names none: the only one there is, the one that was chosen, or one made for the purpose
   *  when no file names any. */
  const unnamed = (file: Reading, otherwise: PlaceType): Loc | null => {
    const all = [...mine().map((l) => ({ id: l.id, name: l.name })), ...named.filter((n) => !find(locs, n.name))];
    if (!all.length) {
      const l = place("Main site", readings.some((f) => (f.kind === "parts" || f.kind === "machines") && !f.missing.length) ? "plant" : otherwise);
      noteOnce(file, "No file names a place, so everything is kept at one: “Main site”");
      return l;
    }
    if (all.length === 1) return place(all[0].name, otherwise);
    if (file.columns.location !== undefined) return null;
    const plants = all.filter((x) => (find(locs, x.name)?.type ?? placeType(x.name, "dc")) === "plant");
    const v = all.find((x) => x.id === said$("where", file.name)) ?? (plants.length === 1 ? plants[0] : all[0]);
    ask({ id: "where", subject: file.name, ask: `Which place is ${file.name} about?`, why: "The file has no column for it.", value: v.id, choices: all.map((x) => ({ value: x.id, label: x.name })) });
    return place(v.name, otherwise);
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
    const pack = optional(r, "pack", file);
    if (pack !== undefined && pack > 0) packOf.set(p.id, pack);
    const price = atHome(priced(r, "price", file, p), r, file), cost = atHome(priced(r, "cost", file, p), r, file);
    if (price !== undefined) p.price = price;
    if (cost !== undefined) p.standard_cost = cost;
    if (r.get("supplier")) supplierOf.set(p.id, place(r.get("supplier"), "supplier").id);
  });

  // ---- suppliers: their terms, and which products they supply
  interface Terms { lead?: number; moq?: number; cost?: number; cur?: string }
  const packs = (r: Row, file: Reading, p: Prod) => { const n = optional(r, "pack", file); if (n !== undefined && n > 0 && !packOf.has(p.id)) packOf.set(p.id, n); };
  const terms = new Map<string, Terms>();                 // "supplier" and "supplier|product"
  each(["suppliers"], (r, file) => {
    const code = r.get("supplier") || r.get("supplier_name");
    if (!code) return "no supplier";
    const s = place(code, "supplier");
    s.type = "supplier"; addedPlaces.delete(s.id);
    if (r.get("supplier_name")) s.name = r.get("supplier_name");
    if (r.get("region")) s.region = r.get("region");
    const p = r.get("product") ? product(r.get("product")) : undefined;
    if (p) packs(r, file, p);
    const ask$ = priced(r, "cost", file, p ?? null);
    if (ask$?.cur && rateOf(ask$.cur) === undefined) file.changed.push({ line: r.line, what: `a price in ${ask$.cur}: left empty until its rate is given` });
    const cost$ = ask$?.cur && rateOf(ask$.cur) === undefined ? undefined : ask$;
    const t: Terms = { lead: optional(r, "lead_time", file), moq: optional(r, "moq", file, p), cost: cost$?.price, ...(cost$?.cur ? { cur: cost$.cur } : {}) };
    if (t.lead !== undefined && t.lead <= 0) { file.changed.push({ line: r.line, what: `lead time ${t.lead} days: left empty` }); t.lead = undefined; }
    const pid = p?.id ?? "";
    terms.set(pid ? `${s.id}|${pid}` : s.id, t);
    if (pid) { if (!supplierOf.has(pid)) supplierOf.set(pid, s.id); if (r.get("location")) supplyAt.set(`${s.id}|${pid}`, place(r.get("location"), "plant").id); }
  });

  // ---- stock
  const stockRows = new Map<string, number>(), counted = new Map<unknown, number[]>();
  each(["stock"], (r, file) => {
    if (!r.get("product")) return "no product";
    if (!r.get("on_hand")) return "no quantity";
    const l = r.get("location") ? place(r.get("location"), "dc") : unnamed(file, "dc");
    if (!l) return "no place, and the files name more than one";
    const p = product(r.get("product"));
    packs(r, file, p);
    const v = count(r, "on_hand", p, file);
    if (typeof v !== "number") return v ?? "no quantity";
    const lp = stockAt(l.id, p.id), before = counted.get(lp) ?? [];
    // two rows of the same product and place are two lots of it, or the same count given twice: only the planner knows
    const twice = said$("twice", file.name) ?? "add", all = twice === "add" || !before.length ? [...before, v] : twice === "last" ? [v] : before;
    if (before.length) ask({ id: "twice", subject: file.name, ask: `${file.name} has some products more than once at the same place. Add their quantities up?`, why: `${p.id} at ${l.name}: ${before.map((n) => n.toLocaleString("en-IN")).join(" and ")} and ${v.toLocaleString("en-IN")}.`, value: twice,
      choices: [{ value: "add", label: "Yes, add them up" }, { value: "first", label: "No, use the first row" }, { value: "last", label: "No, use the last row" }] });
    counted.set(lp, all);
    const sum = tidyNumber(all.reduce((x, y) => x + y, 0));
    if (sum < 0) file.changed.push({ line: r.line, what: `${p.id} at ${l.name} shows ${sum}: planned as 0 until it is counted` });
    lp.on_hand = Math.max(0, sum);
    const ss = optional(r, "safety_stock", file, p), cost = atHome(priced(r, "cost", file, p), r, file);
    if (ss !== undefined && ss > 0) lp.safety_stock = { method: "fixed", qty: ss } as typeof lp.safety_stock;
    if (cost !== undefined) lp.unit_cost = cost;
    stockRows.set(l.id, (stockRows.get(l.id) ?? 0) + 1);
  });

  // ---- past sales, forecasts and customer orders
  // a week's or month's total under a heading that doesn't say so is due bit by bit too, unless the planner says otherwise
  const everyRow = new Map<FileReading, string>();
  for (const f of readings) {
    if ((f.kind !== "forecast" && f.kind !== "sales") || f.columns.date === undefined) continue;
    const dates = f.grid.slice(1).map((row) => readDate(row[f.columns.date!] ?? "", dayFirst)).filter((d) => d !== null);
    const head = periodHeading(f.headers[f.columns.date], dates), each = head || f.kind === "sales" ? null : rhythm(dates);
    if (head) everyRow.set(f, head);
    if (!each) continue;
    const value = said$("forecastIs", f.name) ?? each, days = [...new Set(dates)].sort();
    ask({ id: "forecastIs", subject: f.name, ask: `Is each row of ${f.name} a whole ${each}'s total?`, why: `There is one date a ${each}, ${nice(days[0])} to ${nice(days[days.length - 1])}.`, value,
      choices: [{ value: each, label: `Yes, a ${each}'s total` }, { value: "day", label: "No, wanted on that day" }] });
    if (value === each) everyRow.set(f, each === "week" ? "week" : days.every((d) => +d.slice(8) === daysInMonth(d)) ? "monthending" : "monthstarting");
  }
  const dated = (r: Row, file: FileReading): { date: string; days?: number } | null => {
    const t = r.get("date"), d = readDate(t, dayFirst);
    const over = d && periodUnder(everyRow.get(file) ?? "", d);
    if (over) return { date: over.start, days: over.days };
    if (d) return { date: d };
    const p = readPeriod(t);
    return p && { date: p.start, days: p.days };
  };
  const sold: NonNullable<Dataset["history"]> = [];
  const demandWas = structuredClone(ds.demand ?? []);
  const touched = new Set<unknown>(), had = new Set<unknown>([...(ds.demand ?? []), ...(ds.receipts ?? [])]);   // had: the company's before these files
  /** A line that is over, with goods posted on it: closed as the app closes one, since they can still be to bill. */
  const close = (kind: "sales" | "purchase", line: { id?: string | null; location: string; product: string; qty: number; ordered_qty?: number | null; price?: number | null; source?: string | null; po?: string | null }, due: string) => {
    const on = (ds.movements ?? []).filter((m) => m.reference === line.id && m.product === line.product && m.type === (kind === "sales" ? "sale" : "receipt"));
    if (!line.id || !on.length) return;
    const ordered = line.ordered_qty ?? line.qty, done = tidyNumber(Math.max(0, ordered - line.qty));
    (ds.closed_orders ??= []).push({ kind, id: line.id, location: line.location, product: line.product, counterparty: (kind === "sales" ? line.location : line.source) ?? null, ...(line.po ? { po: line.po } : {}), price: line.price ?? null,
      ordered_qty: ordered, delivered_qty: done, due_date: due, last_delivery: on.map((m) => m.date).sort().at(-1), closed_on: start, cancelled: done < ordered, source_order: { ...line } } as unknown as NonNullable<Dataset["closed_orders"]>[number]);
  };
  each(["sales", "forecast", "orders"], (r, file) => {
    if (!r.get("product")) return "no product";
    if (!r.get("qty")) return "no quantity";
    const d = dated(r, file);
    if (!d) return r.get("date") ? `“${r.get("date")}” is not a date` : "no date";
    if (file.kind === "orders" && d.days) return "a customer order needs its day, not a month or week";
    const customer = !!r.get("location") && isParty(file.headers[file.columns.location!]);
    const l = r.get("location") ? place(r.get("location"), customer ? "customer" : "dc") : unnamed(file, "dc");
    if (!l) return "no place, and the files name more than one";
    const p = product(r.get("product"));
    packs(r, file, p);
    const order = file.kind === "orders", open$ = order ? openQty(r, p, file, false) : null, q = open$ === null ? count(r, "qty", p, file) : typeof open$ === "string" ? open$ : open$.qty;
    if (typeof q !== "number") return q ?? "no quantity";
    const of = open$ && typeof open$ !== "string" ? open$ : null, begun = of && of.ordered > q && !of.over ? { ordered_qty: of.ordered } : {};
    if (file.kind !== "sales" && q <= 0 && !of?.over) return `quantity ${q}`;
    const price = atHome(priced(r, "price", file, p), r, file), off = order && price !== undefined ? discountOf(r, "price", file) : 0, cut = off > 0 ? { discount: tidyNumber(off) } : {};
    if (file.kind === "sales") {
      if (q < 0) return `a return of ${-q}; returns are not taken off sales`;
      sold.push({ location: l.id, product: p.id, date: d.date, qty: q, ...(d.days ? { period_days: d.days } : {}), ...(price !== undefined ? { price } : {}) } as (typeof sold)[number]);
      return;
    }
    const list = (ds.demand ??= []), no = r.get("number");
    // the lines of a customer's order hang on the order itself, which says whose it is and when it came
    if (order && no && l.type === "customer" && !of?.over) {
      const heads = (ds.sales_orders ??= []), head = heads.find((h) => h.id === no), on = readDate(r.get("ordered"), dayFirst);
      if (head && head.customer !== l.id) return `order ${no} is ${locs.find((x) => x.id === head.customer)?.name ?? head.customer}'s`;
      if (!head) {
        heads.push({ id: no, customer: l.id, order_date: on ?? (start < d.date ? start : d.date), customer_ref: "" } as (typeof heads)[number]);
        if (!on) noteOnce(file, `The file has no date for when an order came: ${nice(start)} is noted, and changes nothing in the plan`);
      } else if (on) head.order_date = on;
    }
    // a line is known again by its order number, or without one by who wants what on which day
    const open = list.filter((x) => had.has(x) && !touched.has(x) && x.product === p.id && x.location === l.id && (x.kind === "sales_order") === order);
    const same = order ? (no ? open.find((x) => (x.order ?? x.id) === no) ?? open.find((x) => x.id === no) : open.find((x) => x.date === d.date && x.qty === q) ?? open.find((x) => x.date === d.date)) : open.find((x) => x.date === d.date);
    if (of?.over) { if (same) { list.splice(list.indexOf(same), 1); close("sales", same, same.date); } return of.over; }
    const link = order && no && l.type === "customer" ? { order: no } : {};
    if (same) { touched.add(same); Object.assign(same, { date: d.date, qty: q, ...(order ? {} : { period_days: d.days ?? null }), ...begun, ...link, ...(price !== undefined ? { price, ...cut } : {}) }); return; }
    const ids = new Set(list.map((x) => x.id)), stem = no || (order ? "SO" : "FC"), lined = !!no && order;
    let k = lined ? 10 : list.length + 1;
    let id = lined ? `${stem}/${k}` : no || `${stem}-${k}`;
    while (ids.has(id)) { k += lined ? 10 : 1; id = lined || no ? `${stem}/${k}` : `${stem}-${k}`; }
    list.push({ id, location: l.id, product: p.id, date: d.date, qty: q, kind: order ? "sales_order" : "forecast", priority: order ? 2 : 5,
      ...(d.days ? { period_days: d.days } : {}), ...begun, ...link, ...(price !== undefined ? { price, ...cut } : {}) } as (typeof list)[number]);
  });
  const past = settleForecasts(ds, demandWas, true);
  if (past) for (const f of readings) if (f.kind === "forecast" && f.used) { noteOnce(f, `${past === 1 ? "A forecast is" : `${past} forecasts are`} for weeks before ${nice(start)}, the plan's first day: left out`); break; }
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
  const poLines: { rec: NonNullable<Dataset["receipts"]>[number]; supplier: string; price?: number; cur: string }[] = [];
  each(["purchases"], (r, file) => {
    if (!r.get("product")) return "no product";
    if (!r.get("qty")) return "no quantity";
    const d = dated(r, file);
    if (!d) return r.get("date") ? `“${r.get("date")}” is not a date` : "no delivery date";
    const at = r.get("location") ? place(r.get("location"), "dc") : hub ?? unnamed(file, "dc");
    if (!at) return "the files name no place it could arrive at";
    const p = product(r.get("product"));
    packs(r, file, p);
    const of = openQty(r, p, file, true);
    if (typeof of === "string") return of;
    const q = of.qty;
    if (q <= 0 && !of.over) return `quantity ${q}`;
    const s = r.get("supplier") ? place(r.get("supplier"), "supplier") : null;
    if (s) { if (s.type !== "supplier") s.type = "supplier"; if (!supplierOf.has(p.id)) supplierOf.set(p.id, s.id); }
    const list = (ds.receipts ??= []), no = r.get("number"), ids = new Set(list.map((x) => x.id));
    const cost = priced(r, "cost", file, p), price = atHome(cost, r, file), ordered = readDate(r.get("ordered"), dayFirst);
    const open = list.filter((x) => had.has(x) && !touched.has(x) && x.kind === "purchase" && x.product === p.id);
    const same = no ? open.find((x) => (x.po ?? x.erp_ref ?? x.id) === no) : open.find((x) => x.due_date === d.date && x.location === at.id && x.qty === q) ?? open.find((x) => x.due_date === d.date && x.location === at.id);
    if (of.over) { if (same) { list.splice(list.indexOf(same), 1); close("purchase", same, same.due_date); } return of.over; }
    const foreign = cost?.cur ? { price: cost.price, cur: cost.cur } : { price, cur: "" };
    if (same) { touched.add(same); Object.assign(same, { qty: q, due_date: d.date, ...(r.get("location") ? { location: at.id } : {}), ...(price !== undefined ? { price } : {}) }); poLines.push({ rec: same, supplier: s?.id ?? "", ...foreign }); return; }
    let id = no || `PO-${list.length + 1}`;
    for (let k = 2; ids.has(id); k++) id = `${no || "PO"}/${k}`;
    const rec = { id, kind: "purchase", location: at.id, product: p.id, qty: q, due_date: d.date, ...(no ? { erp_ref: no } : {}), ...(ordered ? { start_date: ordered } : {}), ...(price !== undefined ? { price } : {}) } as (typeof list)[number];
    list.push(rec); stockAt(at.id, p.id);
    poLines.push({ rec, supplier: s?.id ?? "", ...foreign });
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
      if (move) start = ds.settings.planning_start = today;
    }
  }

  // ---- parts lists, machines, routes
  const makes = new Map<string, NonNullable<Dataset["production_sources"]>[number]>();
  const batched = (file: Reading) => [file.columns.output, file.columns.qty].some((c) => c !== undefined && /batch|lot/i.test(file.headers[c]));
  const byTitle = new Set<string>();       // products whose recipe is for what its title says
  /** The title a row stands under that says how much of its product is made. */
  const titled = (file: Reading, r: Row, p: Prod) => titleOf([...(file.under.get(r.line) ?? []), ...file.titles], `${p.id} ${p.name ?? ""}`, () => [...new Set(file.grid.slice(1).map((x) => x[file.columns.parent!] ?? ""))].map((x) => { const o = find(prods, x); return `${x} ${o?.name ?? ""}`; }));
  /** What a parts file puts into a product: the part, how much, and in which unit. */
  const partsOf = (file: Reading, parent: string) => file.grid.slice(1).flatMap((row) => {
    const cell = (f: Field) => (file.columns[f] === undefined ? "" : (row[file.columns[f]!] ?? "").trim());
    if (cell("parent").toLowerCase() !== parent.toLowerCase()) return [];
    const amount = AMOUNT.exec(cell("qty")), c = find(prods, cell("component")), base = c?.base_uom || "EA", unit = cell("unit") || amount?.[2] || file.heads[file.columns.qty!]?.unit?.name || base, q = readNumber(amount?.[1] ?? cell("qty")) ?? 0;
    return [{ id: c?.id ?? "", unit, qty: q, own: tidyNumber(q * (roughly(unit, base) ?? 1)), counted: ["piece", "pack"].includes(readUnit(base)?.of ?? "piece") }];
  });
  /** What to propose when it has to be asked: how many the company's recipe of it makes. */
  const lastAnswer = (product: string, now: { product: string; qty: number }[]): number | undefined => {
    // one part changed, or came or went: the rest of it is written for as many as before. Not when every quantity is another
    const was = base.production_sources?.find((x) => x.product === product && x.components?.length);
    return was && now.some((x) => was.components!.some((c) => c.product === x.product && c.qty > 0 && x.qty / c.qty > 0.5 && x.qty / c.qty < 2)) ? was.output_qty ?? 1 : undefined;
  };
  /** How many the company's recipe of it makes, when this file has the same one: that was answered when it first came. */
  const settled = (product: string, now: { product: string; qty: number }[]): number | undefined => {
    if (said$("batch", product) !== undefined) return undefined;
    const was = base.production_sources?.find((x) => x.product === product && x.components?.length);
    const same = was && was.components!.length === now.length && now.every((x) => was.components!.some((c) => c.product === x.product && Math.abs(c.qty - x.qty) < 1e-6));
    return same ? was.output_qty ?? 1 : undefined;
  };
  /** How much goes into a product by a parts file, in this unit; what is not weighed or measured is left out. */
  const goesInto = (file: Reading, parent: string, unit: string) => partsOf(file, parent).reduce((sum, x) => sum + x.qty * (roughly(x.unit, unit) ?? 0), 0);
  /** How many of the product a parts list's quantities are for: a column of its own, or its heading ("Qty per 100 kg"). */
  const madeBy = (r: Row, p: Prod, c: Prod, file: Reading): number | string => {
    if (r.get("output")) {
      const n = count(r, "output", p, file);
      return typeof n === "number" && n > 0 ? n : typeof n === "string" ? n : `“${r.get("output")}” is not how many it makes`;
    }
    const per = r.head("qty")?.per;
    if (!per) {
      const at = titled(file, r, p);
      if (!at) return 1;
      const { title } = at, bare = at.batch.bare, batch = bare ? { ...at.batch, unit: readUnit(p.base_uom || "EA") ?? at.batch.unit } : at.batch;
      const kindOf = (unit: string) => readUnit(unit)?.of, weighs = (of: string | undefined) => !!of && of !== "piece" && of !== "pack", weighed = batch.unit.of !== "piece" && batch.unit.of !== "pack", own = kindOf(p.base_uom || "EA");
      // a product no file gives a unit is counted in what goes into it, when that is about as much as the title says
      if (weighed && addedProducts.has(p.id) && !unitSeen.has(p.id.toLowerCase()) && !unitSeen.has((p.name ?? "").toLowerCase()) && own === "piece" && titleFits(goesInto(file, r.get("parent"), batch.unit.name), batch.qty) !== "no") p.base_uom = c.base_uom && kindOf(c.base_uom) === batch.unit.of ? c.base_uom : batch.unit.name;
      else if (weighed && (own === "piece" || own === "pack" || own === undefined)) {
        noteOnce(file, `“${title}” is not about ${p.name}, which is counted in ${p.base_uom || "EA"}: its quantities are for 1`);
        return 1;
      }
      if (batch.word && weighs(own)) return 1;      // "for 100 pumps" says nothing of the grease, which is weighed
      // "Batch size: 50" of something no file gives a unit, with kilograms in it: 50 of what?
      const unknown = bare && addedProducts.has(p.id) && !unitSeen.has(p.id.toLowerCase()) && !unitSeen.has((p.name ?? "").toLowerCase()) && partsOf(file, r.get("parent")).some((x) => !x.counted);
      if (unknown || !surely(batch, `${p.id} ${p.name ?? ""}`, partsOf(file, r.get("parent")).filter((x) => x.counted).map((x) => x.own))) {
        const now = partsOf(file, r.get("parent")).map((x) => ({ product: x.id, qty: x.own })), before = settled(p.id, now);
        if (before !== undefined) return before;
        // the title's words are not in a code: 50 motors and 150 blades under "Ceiling Fan - 50 Nos" are for 50, though
        const evenly = batch.last && !countsIt(batch, `${p.id} ${p.name ?? ""}`) && partsOf(file, r.get("parent")).every((x) => x.counted && x.own > 0 && Number.isInteger(tidyNumber(x.own / batch.qty)));
        const last = lastAnswer(p.id, now), n = Number(said$("batch", p.id) || (last ?? (evenly ? batch.qty : 1)));
        ask({ id: "batch", subject: p.id, ask: `How many ${unitWord(p.base_uom || "EA")} of ${p.name} does this recipe make?`, why: `“${title}” may be about it. It is read as for ${tidyNumber(n)}${last === undefined ? "" : last === n ? ", as the company's recipe is now" : `. The company's recipe is for ${tidyNumber(last)} now`}.`, value: String(n), unit: unitWord(p.base_uom || "EA") });
        return n > 0 ? n : 1;
      }
      const size = batch.word ? 1 : each$(batch.unit.name, p);
      if (typeof size === "string") return size;
      noteOnce(file, `“${title}”: the quantities are for ${tidyNumber(batch.qty * size)} ${p.base_uom || "EA"}`);
      byTitle.add(p.id);
      return tidyNumber(batch.qty * size);
    }
    if (/^(batch|lot)$/.test(per.word)) {
      const last = lastAnswer(p.id, partsOf(file, r.get("parent")).map((x) => ({ product: x.id, qty: x.own }))), n = Number(said$("batch", p.id) || (last ?? NaN));
      ask({ id: "batch", subject: p.id, ask: `How many ${unitWord(p.base_uom || "EA")} of ${p.name} does one batch make?`, why: `“${file.headers[file.columns.qty!]}” is for a batch.${last === undefined ? "" : ` The company's recipe is for ${tidyNumber(last)} now.`}`, value: n > 0 ? String(n) : "", unit: unitWord(p.base_uom || "EA") });
      return n > 0 ? n : "the quantities are for a batch, and nothing says how many one batch makes";
    }
    const size = per.unit && per.unit.name !== "EA" ? each$(per.unit.name, p) : 1;
    return typeof size === "string" ? size : tidyNumber(per.qty * size);
  };
  /** Scrap as a share. Under “Scrap %”, 0.5 is half a percent; under “Scrap” alone it is asked. */
  const shareOf = (r: Row, file: Reading): number | undefined => {
    const t = r.get("scrap"), h = r.head("scrap");
    if (!t || !h) return undefined;
    const percent = h.unit?.of === "percent" || /percent|pct/.test(h.full) || file.grid.slice(1).some((x) => (readNumber(x[file.columns.scrap!] ?? "") ?? 0) > 1);
    let v = readShare(t, percent);
    if (v === "unclear") {
      const n = readNumber(t)!, as = said$("share", file.name) ?? "share";
      ask({ id: "share", subject: file.name, ask: `“${file.headers[file.columns.scrap!]}” ${t} in ${file.name}: is it ${tidyNumber(n * 100)} % or ${n} %?`, value: as, choices: [{ value: "share", label: `${tidyNumber(n * 100)} %` }, { value: "percent", label: `${n} %` }] });
      v = as === "share" ? n : n / 100;
    }
    if (v === null || v < 0 || v >= 1) { file.changed.push({ line: r.line, what: `scrap “${t}”: left empty` }); return undefined; }
    return tidyNumber(v);
  };
  const puts = new Map<string, { file: Reading; line: number; qty: number | null; rough: boolean }[]>(), most = new Map<string, number>();
  const above = new Map<Reading, { of: string; output: string }>();
  each(["parts"], (row, file) => {
    // merged cells give how much is made on a recipe's first row only
    const was = above.get(file), of = row.get("parent"), output = row.get("output") || (was && was.of === of ? was.output : ""), r: Row = { ...row, get: (f) => (f === "output" ? output : row.get(f)) };
    above.set(file, { of, output });
    if (!r.get("parent") || !r.get("component")) return "no product or part";
    if (!r.get("qty")) return "no quantity";
    const at = r.get("location") ? place(r.get("location"), "plant") : hubs.find((l) => l.type === "plant") ?? hub ?? unnamed(file, "plant");
    if (!at) return "the files name no place to make it at";
    const p = product(r.get("parent")), c = product(r.get("component")), key = `${at.id}|${p.id}`;
    const q = count(r, "qty", c, file);
    if (typeof q !== "number") return q ?? "no quantity";
    if (q <= 0) return `quantity ${q}`;
    const makes$ = madeBy(r, p, c, file);
    if (typeof makes$ === "string") return makes$;
    const into = roughly(c.base_uom || "EA", p.base_uom || "EA"), kindOf = readUnit(p.base_uom || "EA")?.of;
    const other = readUnit(c.base_uom || "EA")?.of;
    if (!r.get("output") && (makes$ === 1 || byTitle.has(p.id)) && (into !== null || other === "mass" || other === "volume") && (kindOf === "mass" || kindOf === "volume")) puts.set(key, [...(puts.get(key) ?? []), { file, line: r.line, qty: into === null ? null : q * into, rough: other !== kindOf }]);
    if (byTitle.has(p.id) && (kindOf === "piece" || kindOf === "pack") && (other === "piece" || other === "pack")) most.set(key, Math.max(most.get(key) ?? 0, q));
    let src = makes.get(key);
    if (src && src.output_qty !== undefined && src.output_qty !== makes$) return `the rows above are for ${src.output_qty} ${p.base_uom} of ${p.id}, this one for ${makes$}`;
    if (!src) {
      const list = (ds.production_sources ??= []);
      const old = list.findIndex((x) => x.location === at.id && x.product === p.id);
      // what the file does not say of it (its steps on the machines, its lead time) stays
      src = { ...(old >= 0 ? list[old] : { id: `MAKE-${p.id}`, location: at.id, product: p.id, ...(makes$ !== 1 && !batched(file) ? { full_batches: false } : {}) }), components: [], output_qty: makes$ } as unknown as NonNullable<Dataset["production_sources"]>[number];
      if (old >= 0) list[old] = src; else list.push(src);
      makes.set(key, src);
    }
    const scrap = shareOf(r, file);
    src.components!.push({ product: c.id, qty: q, ...(scrap ? { scrap } : {}) } as NonNullable<typeof src.components>[number]);
    stockAt(at.id, p.id); stockAt(at.id, c.id);
  });
  // far more goes into 1 kg than comes out of it: the quantities are for a batch, and the file doesn't say of how much.
  // Or far too little for what the title says: it is about another recipe
  for (const [key, rows] of puts) {
    const inside = tidyNumber(rows.reduce((t, x) => t + (x.qty ?? 0), 0)), src = makes.get(key)!, p = prods.find((x) => x.id === src.product)!, unit = p.base_uom!;
    const said = byTitle.has(p.id) ? src.output_qty ?? 1 : 1, fits = said === 1 ? (inside > FAR_MORE ? "no" : "yes") : titleFits(inside, said), rough = rows.some((x) => x.rough);
    if (fits === "yes" || (fits === "ask" && rough) || (inside < said && rows.some((x) => x.qty === null))) continue;
    const before = settled(p.id, src.components ?? []);
    if (before !== undefined) { src.output_qty = before; continue; }
    const last = lastAnswer(p.id, src.components ?? []), n = Number(said$("batch", p.id) || (last ?? (fits === "ask" ? said : NaN)));
    ask({ id: "batch", subject: p.id, ask: `How many ${unit} of ${p.name} does this recipe make?`, why: said === 1 ? `It puts ${inside} ${unit} into 1 ${unit}. Answer 1 if that is right.` : `The title says ${said} ${unit}, and ${inside} ${unit} go into it.${last === undefined ? "" : ` The company's recipe is for ${tidyNumber(last)} now.`}`, value: n > 0 ? String(n) : "", unit });
    if (n > 0) { src.output_qty = n; if (n !== 1) src.full_batches ??= false; continue; }
    // nothing is kept of a recipe that is probably a hundred times too large
    const list = ds.production_sources!, was = base.production_sources?.find((x) => x.id === src.id), at = list.indexOf(src);
    if (was && !answers.replace) list[at] = structuredClone(was); else list.splice(at, 1);
    makes.delete(key);
    for (const { file, line } of rows) { file.used--; file.skipped.push({ line, why: `${inside} ${unit} go into ${said} ${unit} of ${p.name}: say how many ${unit} the recipe makes` }); }
  }
  // one lid and one body can't make the 12 cookers of the title: it says how many are made at a time, perhaps
  for (const [key, n] of most) {
    const src = makes.get(key), p = prods.find((x) => x.id === src?.product), said = src?.output_qty ?? 1;
    if (!src || !p || n >= said) continue;
    const before = settled(p.id, src.components ?? []);
    if (before !== undefined) { src.output_qty = before; continue; }
    const last = lastAnswer(p.id, src.components ?? []), value = Number(said$("batch", p.id) || (last ?? said)), unit = unitWord(p.base_uom || "EA");
    ask({ id: "batch", subject: p.id, ask: `How many ${unit} of ${p.name} does this recipe make?`, why: `The title says ${said}, and there are at most ${tidyNumber(n)} of any part in it.${last === undefined ? "" : ` The company's recipe is for ${tidyNumber(last)} now.`}`, value: String(value), unit });
    if (value > 0) src.output_qty = value;
  }
  each(["machines"], (r, file) => {
    const id = r.get("id") || r.get("name");
    if (!id) return "no code or name";
    const at = r.get("location") ? place(r.get("location"), "plant") : hubs.find((l) => l.type === "plant") ?? hub ?? unnamed(file, "plant");
    if (!at) return "the files name no place it stands at";
    const hours = optional(r, "hours", file), units = optional(r, "units", file);
    if (hours === undefined || hours <= 0) return "no hours a day";
    const list = (ds.resources ??= []), rec = { id: slug(id), name: r.get("name") || id, location: at.id, kind: "machine", shifts_per_day: 1, hours_per_shift: Math.min(24, hours), units: units && units > 0 ? units : 1 } as (typeof list)[number];
    const old = list.findIndex((x) => x.id === rec.id);
    if (old >= 0) Object.assign(list[old], rec); else list.push(rec);
  });
  const lanes = (ds.lanes ??= []);
  const link = (from: string, to: string, days: number, id = `${from}-${to}`, priority?: number) => {
    const old = lanes.find((l) => l.origin === from && l.destination === to);
    if (old) { if (old.modes[0]) old.modes[0].transit_days = days; return; }
    lanes.push({ id, origin: from, destination: to, ...(priority ? { priority } : {}), modes: [{ mode: "truck_ltl", transit_days: days, default: true }] } as unknown as (typeof lanes)[number]);
  };
  each(["routes"], (r, file) => {
    if (!r.get("origin") || !r.get("destination")) return "no from or to";
    const d = num(r, "transit", file);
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
    if (t.cost !== undefined) { src.price = t.cost; if (t.cur) src.currency = t.cur; }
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
    const lastPo = poLines.find((x) => x.rec.product === p.id && x.rec.price != null);
    const [price, cur] = own1.cost !== undefined ? [own1.cost, own1.cur] : all.cost !== undefined ? [all.cost, all.cur] : lastPo ? [lastPo.price, lastPo.cur] : [p.standard_cost, ""];
    if (price == null) noPrice.push(p.name);
    const at = supplyAt.get(`${sid}|${p.id}`) ?? hub.id, moq = own1.moq ?? all.moq;
    sources.push({ id: `BUY-${p.id}`, supplier: sid, product: p.id, location: at, price: price ?? 0, ...(cur ? { currency: cur } : {}), lead_time_days: lead, ...(moq ? { moq } : {}) } as (typeof sources)[number]);
    stockAt(at, p.id);
  }
  if (noSupplier.length) gaps.push(`${some(noSupplier)} ${noSupplier.length === 1 ? "has" : "have"} no supplier or parts list, so the plan can't replenish ${noSupplier.length === 1 ? "it" : "them"}.`);
  if (noLead.length) gaps.push(`${some(noLead)} can't be bought until the supplier's lead time is known.`);
  if (noPrice.length) gaps.push(`No purchase price for ${some(noPrice)}: orders and stock will show no cost until you add one.`);
  for (const { rec, supplier, price, cur } of poLines) {
    const src = sources.find((s) => s.product === rec.product && s.supplier === supplier && s.location === rec.location);
    if (!src) continue;
    if (!had.has(rec)) rec.source = src.id;
    // an order line's price is in its supplier's money
    if (cur && src.currency === cur && rec.price != null) rec.price = price;
  }
  const rates = Object.fromEntries([...asked].filter((k) => k.startsWith("rate|")).map((k) => k.slice(5)).flatMap((c) => { const n = Number(said$("rate", c) || NaN); return n > 0 ? [[c, n]] : []; }));
  if (Object.keys(rates).length) Object.assign(ds.settings, { fx_rates: { ...(ds.settings as { fx_rates?: Record<string, number> }).fx_rates, ...rates } });

  // ---- how it reaches the places that sell it
  const comesIn = new Map<string, string>();
  for (const s of sources) comesIn.set(s.product, s.location);
  for (const m of ds.production_sources ?? []) comesIn.set(m.product, m.location);
  const carries = (l: (typeof lanes)[number], pid: string) => !l.products?.length || l.products.includes(pid);
  let out$: Map<string, typeof lanes> | null = null;     // the routes from each place, put together again when one is added
  const reached = (from: string, to: string, pid: string) => {
    if (!out$) { out$ = new Map(); for (const l of lanes) { const list = out$.get(l.origin); if (list) list.push(l); else out$.set(l.origin, [l]); } }
    const seen = new Set([from]), queue = [from];
    for (let x = queue.pop(); x && !seen.has(to); x = queue.pop()) for (const l of out$.get(x) ?? []) if (carries(l, pid) && !seen.has(l.destination)) { seen.add(l.destination); queue.push(l.destination); }
    return seen.has(to);
  };
  // who serves a customer when no file says: chosen by the planner with these files or earlier ones, else worked out each time
  const earlier = new Map<string, (typeof lanes)[number]>(), chose = new Map<string, string>();
  for (const l of [...lanes].sort((a, b) => (b.priority ?? 1) - (a.priority ?? 1))) if (l.decided_by === "answer") chose.set(l.destination, l.origin);
  const choice = (to: string) => { const v = said$("serves", to) ?? chose.get(to); return v && v !== "each" && locs.some((x) => x.id === v) ? v : undefined; };
  const guessed = new Map<string, { lane: (typeof lanes)[number]; products: Set<string> }>();
  const guess$ = (from: string, to: string, pid: string) => {
    const route = `${from}>${to}`, into = lanes.filter((x) => x.destination === to), there = into.find((x) => x.origin === from);
    if (there) {   // a route kept to some products takes this one too
      if (!carries(there, pid)) there.products = [...there.products!, pid].sort();
      guessed.get(route)?.products.add(pid);
      return;
    }
    out$ = null;
    const last = into.length ? Math.min(9, Math.max(...into.map((x) => x.priority ?? 1)) + 1) : undefined, was = earlier.get(route);
    if (was) { // the same way as with the files before, in the place it has now
      earlier.delete(route);
      const { priority: _p, products: _q, ...rest } = was;
      if (answers.transit?.[route] !== undefined && rest.modes[0]) rest.modes[0].transit_days = answers.transit[route];
      lanes.push({ ...rest, ...(last ? { priority: last } : {}) } as (typeof lanes)[number]);
    } else link(from, to, answers.transit?.[route] ?? 2, undefined, last);
    const made$ = lanes.find((x) => x.origin === from && x.destination === to)!;
    if (locs.find((x) => x.id === to)?.type === "customer") made$.decided_by = choice(to) ? "answer" : "guess";
    guessed.set(route, { lane: lanes.find((x) => x.origin === from && x.destination === to)!, products: new Set([pid]) });
  };
  // A customer is served from the warehouses that hold the product, the fullest first and those from where it comes in,
  // unless another place that holds it gets more of the orders there in time: the plan sends from the first way only.
  const name$ = (id: string) => locs.find((x) => x.id === id)?.name ?? id;
  // What a place has of a product and from when: its stock, what is on order, and any quantity once it can be bought or made
  const supply = new Map<string, [string, number][]>(), comes = (at: string, pid: string, date: string, qty: number) => { if (qty > 0) supply.set(`${at}|${pid}`, [...(supply.get(`${at}|${pid}`) ?? []), [date, qty]]); };
  for (const x of ds.location_products!) comes(x.location, x.product, start, x.on_hand ?? 0);
  for (const x of ds.receipts ?? []) if (x.location) comes(x.location, x.product, x.due_date > start ? x.due_date : start, x.qty);
  const wantedOf = new Map<string, number>();
  for (const d of ds.demand ?? []) wantedOf.set(d.product, (wantedOf.get(d.product) ?? 0) + d.qty);
  /** Days until more of it can be there: bought, or made of parts that are there or bought first. */
  const daysFor = (pid: string, within: string[] = []): number => {
    const buys = sources.filter((s) => s.product === pid).map((s) => s.lead_time_days ?? 0);
    const makes$ = within.includes(pid) ? [] : (ds.production_sources ?? []).filter((m) => m.product === pid).map((m) => Math.max(1, m.fixed_lead_time_workdays ?? 1) + Math.max(0, ...(m.components ?? []).map((c) =>
      (lps.find((x) => x.location === m.location && x.product === c.product)?.on_hand ?? 0) >= (c.qty * (wantedOf.get(pid) ?? 0)) / (m.output_qty || 1) ? 0 : daysFor(c.product, [...within, pid]))));
    return Math.min(...buys, ...makes$);
  };
  for (const s of sources) if (wantedOf.has(s.product)) comes(s.location, s.product, addTo(start, s.lead_time_days ?? 0), Infinity);
  for (const m of ds.production_sources ?? []) if (wantedOf.has(m.product)) { const n = daysFor(m.product); if (Number.isFinite(n)) comes(m.location, m.product, addTo(start, n), Infinity); }
  for (const list of supply.values()) list.sort((a, b) => a[0].localeCompare(b[0]));
  const whole = new Map(supply);
  const daysTo = (a: string, b: string) => lanes.find((l) => l.origin === a && l.destination === b)?.modes[0]?.transit_days ?? earlier.get(`${a}>${b}`)?.modes[0]?.transit_days ?? answers.transit?.[`${a}>${b}`] ?? 2;
  /** The next day a place sends goods out: its working days, Monday to Friday unless its calendar says other days. */
  const sendDay = new Map<string, string>();
  const sends = (at: string, on: string) => {
    const key = `${at}|${on}`, had$ = sendDay.get(key);
    if (had$) return had$;
    const cal = (ds.calendars ?? []).find((c) => c.id === (locs.find((x) => x.id === at)?.calendar || ds.settings.default_calendar)), days: number[] = cal?.workdays?.length ? cal.workdays : [0, 1, 2, 3, 4], off = new Set(cal?.holidays ?? []);
    let day = on;
    for (let n = 0; n < 60 && (!days.includes((new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7) || off.has(day)); n++) day = addTo(day, 1);
    sendDay.set(key, day);
    return day;
  };
  /** The orders `at` can serve in time, from what is or comes there and what `from` can send on, and what that leaves. */
  const serve = (at: string, from: string | undefined, to: string, pid: string, orders: { qty: number; date: string }[]) => {
    const there = (x: string, on: string) => addTo(sends(at, x === at ? on : addTo(sends(x, on), daysTo(x, at))), daysTo(at, to));
    const left = new Map([at, from ?? at].map((x) => [x, (supply.get(`${x}|${pid}`) ?? []).map((s): [string, number] => [...s])]));
    let onTime = 0;
    for (const o of orders) {
      let need = o.qty;
      for (const [x, has] of left) {
        for (const s of has) {
          if (need <= 0 || there(x, s[0]) > o.date) break;
          const got = Math.min(need, s[1]);
          need -= got; onTime += got; s[1] -= got;
        }
      }
      // what comes too late for it is its own all the same, before an order that is wanted later
      for (const s of [...left].flatMap(([x, has]) => has.map((l) => ({ l, on: there(x, l[0]) }))).sort((a, b) => a.on.localeCompare(b.on))) {
        const got = Math.min(need, s.l[1]);
        need -= got; s.l[1] -= got;
      }
    }
    return { onTime, left };
  };
  const ways$ = new Map<string, string[]>(), firstFor = new Map<string, Map<string, string>>(), toAsk = new Map<string, Set<string>>();
  const ordersOf = new Map([...wanted].map((key) => [key, [] as { qty: number; date: string }[]]));
  for (const d of [...(ds.demand ?? [])].sort((a, b) => a.date.localeCompare(b.date))) ordersOf.get(`${d.location}|${d.product}`)!.push({ qty: d.qty, date: d.date });
  for (const key of [...wanted].sort((a, b) => (ordersOf.get(a)![0]?.date ?? "~").localeCompare(ordersOf.get(b)![0]?.date ?? "~"))) {
    const [to, pid] = [key.slice(0, key.indexOf("|")), key.slice(key.indexOf("|") + 1)], from = comesIn.get(pid), orders = ordersOf.get(key)!;
    if (locs.find((x) => x.id === to)!.type !== "customer") continue;
    // a route that a file or a person gave says who serves it
    const known = lanes.filter((l) => l.destination === to && !l.decided_by && carries(l, pid)).sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1)).map((l) => l.origin);
    if (known.length) {
      ways$.set(key, known);
      for (const [x, n] of serve(known[0], from, to, pid, orders).left) supply.set(`${x}|${pid}`, n);
      continue;
    }
    for (const l of lanes.filter((x) => x.destination === to && x.decided_by && !guessed.has(`${x.origin}>${to}`))) { earlier.set(`${l.origin}>${to}`, l); lanes.splice(lanes.indexOf(l), 1); }
    const held = ds.location_products!.filter((x) => x.product === pid && (x.on_hand ?? 0) > 0).sort((a, b) => (b.on_hand ?? 0) - (a.on_hand ?? 0)).map((x) => locs.find((y) => y.id === x.location)!);
    const depots = held.filter((x) => x.type === "dc").sort((a, b) => Number(b.id === from) - Number(a.id === from)).map((x) => x.id);
    const plants = held.filter((x) => x.type === "plant").map((x) => x.id);
    let first = depots.length ? depots : from ? [from] : plants;
    const due = locs.filter((x) => (x.type === "dc" || x.type === "plant") && supply.has(`${x.id}|${pid}`)).map((x) => x.id);
    const chosen = choice(to); // (it counts when it has run empty as well)
    const all = [...new Set([...first, ...(from ? [from] : []), ...plants, ...due, ...(chosen ? [chosen] : [])])], total = orders.reduce((t, o) => t + o.qty, 0);
    const can = new Map(all.map((x) => [x, serve(x, from, to, pid, orders)]));
    if (all.length > 1 && can.get(all[0])!.onTime < total - 1e-9) {
      const best = all.reduce((a, b) => (can.get(b)!.onTime > can.get(a)!.onTime + 1e-9 ? b : a));
      first = [best, ...first.filter((x) => x !== best)];
      // it makes a difference who serves them, so it is asked
      if (all.some((x) => can.get(x)!.onTime < can.get(best)!.onTime - 1e-9)) toAsk.set(to, new Set([...(toAsk.get(to) ?? []), ...all]));
    }
    if (all.length > 1 && (chosen || chose.has(to))) toAsk.set(to, new Set([...(toAsk.get(to) ?? []), ...all]));
    if (chosen) first = [chosen, ...first.filter((x) => x !== chosen)];
    ways$.set(key, first);
    if (!first.length) continue;
    firstFor.set(to, (firstFor.get(to) ?? new Map<string, string>()).set(pid, first[0]));
    for (const [x, n] of (can.get(first[0]) ?? serve(first[0], from, to, pid, orders)).left) supply.set(`${x}|${pid}`, n);
  }
  for (const key of wanted) {
    const [to, pid] = [key.slice(0, key.indexOf("|")), key.slice(key.indexOf("|") + 1)];
    const l = locs.find((x) => x.id === to)!;
    if (l.type !== "customer") stockAt(to, pid);
    const from = comesIn.get(pid);
    if (l.type !== "customer") {
      if (from && from !== to && !reached(from, to, pid)) guess$(from, to, pid);
      continue;
    }
    const first = ways$.get(key)!;
    for (const d of first) {
      // the place that serves them sends straight to them, not by way of one that serves them something else
      const there = d === first[0] ? lanes.some((l) => l.origin === d && l.destination === to && carries(l, pid)) : reached(d, to, pid);
      if (!there) guess$(d, to, pid);
      else for (const g of guessed.values()) if (g.lane.destination === to && reached(d, g.lane.origin, pid)) g.products.add(pid);
      if (from && from !== d && !reached(from, d, pid) && !(first.includes(from) && locs.find((x) => x.id === from)!.type === "dc")) guess$(from, d, pid);
    }
  }
  // a way of the last time that is not one now comes after the others: a load on its way may still go by it
  for (const l of earlier.values()) {
    const into = lanes.filter((x) => x.destination === l.destination);
    lanes.push(into.length ? { ...l, priority: Math.min(9, Math.max(...into.map((x) => x.priority ?? 1)) + 1) as typeof l.priority } : l);
  }
  // two guessed ways to one customer: each carries what its place can supply, not everything
  for (const to of new Set([...guessed.values()].map((g) => g.lane.destination))) {
    const ways = [...guessed.values()].filter((g) => g.lane.destination === to).sort((a, b) => (a.lane.priority ?? 1) - (b.lane.priority ?? 1));
    // a way is one of all its products: where they start from different places, each keeps to its own and what comes after
    for (const [pid, at] of firstFor.get(to) ?? []) {
      const own = ways.findIndex((g) => g.lane.origin === at);
      for (const g of ways.slice(0, Math.max(0, own))) g.products.delete(pid);
    }
    if (locs.find((x) => x.id === to)?.type === "customer" && lanes.filter((x) => x.destination === to).length > 1) for (const g of ways) if (ways.some((o) => o !== g && [...o.products].some((p) => !g.products.has(p)))) g.lane.products = [...g.products].sort();
  }
  const filed = new Set((base.lanes ?? []).map((l) => `${l.origin}>${l.destination}`));
  for (const l of lanes) {
    const route = `${l.origin}>${l.destination}`;
    if (l.id !== `${l.origin}-${l.destination}` || (!answers.replace && filed.has(route)) || readings.some((r) => r.kind === "routes" && r.used)) continue;
    questions.push({ id: "transit", subject: route, ask: `How many days from ${name$(l.origin)} to ${name$(l.destination)}?`, why: "2 days is a guess: the files have no route between them.", value: String(l.modes[0].transit_days) });
  }
  /** What of a product gets to `to` in time from `at`, at least and at most. The plan decides who is served first and what is
   *  sent on between the places, which the files can't tell: so it is worked out with everybody served by the date they
   *  want it, `to` before all others and after them, each with and without goods sent on from where they come in, and with
   *  nothing more bought or made of what is on order already. In a very large file it stays unknown, and nothing is said. */
  const together = new Map<string, [number, number]>(), ordered$ = new Map<string, NonNullable<Dataset["demand"]>>();
  for (const d of [...(ds.demand ?? [])].sort((a, b) => a.date.localeCompare(b.date))) (ordered$.get(d.product) ?? ordered$.set(d.product, []).get(d.product)!).push(d);
  const onOrder = new Set((ds.receipts ?? []).map((x) => x.product));
  let steps = 0;
  const inTime = (to: string, pid: string, at: string): [least: number, most: number] => {
    const key = `${to}|${pid}|${at}`, had$ = together.get(key);
    if (had$) return had$;
    const from = comesIn.get(pid), all = ordered$.get(pid) ?? [], found: number[] = [];
    if ((steps += all.length) > 300_000) return [0, Infinity];
    for (const more of onOrder.has(pid) ? [true, false] : [true]) for (const turn of [0, -1, 1]) for (const sentOn of [true, false]) {
      const left = new Map<string, [string, number][]>(), stock = (x: string) => { if (!left.has(x)) left.set(x, (whole.get(`${x}|${pid}`) ?? []).filter((l) => more || l[1] < Infinity).map((l) => [...l])); return left.get(x)!; };
      let onTime = 0;
      for (const o of [...all].sort((a, b) => turn * (Number(b.location === to) - Number(a.location === to)))) {
        const by = o.location === to ? at : firstFor.get(o.location)?.get(pid) ?? ways$.get(`${o.location}|${pid}`)?.[0] ?? o.location, days = by === o.location ? 0 : daysTo(by, o.location);
        const ways = [...new Set([by, ...(sentOn && from ? [from] : [])])].flatMap((x) => stock(x).map((l) => ({ l, on: addTo(sends(by, x === by ? l[0] : addTo(sends(x, l[0]), daysTo(x, by))), days) })));
        let need = o.qty;
        for (const late of [false, true]) for (const s of late ? ways.sort((a, b) => a.on.localeCompare(b.on)) : ways) {
          if (need <= 0 || (!late && s.on > o.date)) continue;
          const got = Math.min(need, s.l[1]);
          need -= got; s.l[1] -= got;
          if (!late && o.location === to) onTime += got;
        }
      }
      found.push(onTime);
    }
    const is: [number, number] = [Math.min(...found), Math.max(...found)];
    together.set(key, is);
    return is;
  };
  for (const [to, places] of toAsk) {
    if (![...guessed.values()].some((g) => g.lane.destination === to)) continue;
    const mine = [...firstFor.get(to)!], pids = mine.map(([pid]) => pid), firsts = new Set(mine.map(([, x]) => x)), chosen = choice(to), each = firsts.size > 1 && !chosen, all = [...new Set([...places, ...firsts])];
    // what is said of the places holds whichever way the plan shares the goods out, or it is not said
    const least = (pid: string, x: string) => inTime(to, pid, x)[0], most = (pid: string, x: string) => inTime(to, pid, x)[1], called = (list: string[]) => some(list.map((p) => prods.find((x) => x.id === p)?.name ?? p));
    const better = mine.flatMap(([pid, x]) => { const y = all.reduce((a, b) => (least(pid, b) > least(pid, a) ? b : a)); return least(pid, y) > most(pid, x) + 1e-9 ? [{ pid, y }] : []; });
    const none = pids.filter((pid) => all.every((x) => most(pid, x) <= 1e-9)), best = mine.every(([pid, x]) => all.every((y) => y === x || least(pid, x) >= most(pid, y) - 1e-9));
    const same = pids.every((pid) => all.every((x) => all.every((y) => least(pid, x) >= most(pid, y) - 1e-9))), sure = best && mine.every(([pid, x]) => none.includes(pid) || least(pid, x) > 1e-9) && all.some((y) => mine.some(([pid, x]) => least(pid, x) > most(pid, y) + 1e-9));
    const said = none.length === mine.length ? "nothing gets there in time from any of these places." : same ? "as much gets there in time from any of these places."
      : sure ? `${each ? "each product comes from the place that gets" : `${chosen ? "it" : name$([...firsts][0])} gets`} the most there in time.${none.length ? ` Of ${called(none)} nothing does, from any of them.` : ""}` : "";
    const open = "Whether another place gets more there in time, the plan will show.";
    const why = !chosen ? `The files don't say. ${said ? `By our estimate from these files, ${said}` : `${each ? "Each product is proposed from a place that has it or gets it" : `${name$([...firsts][0])} is proposed because it has the goods or gets them`}. ${open}`}`
      : `You chose ${name$(chosen)}${said$("serves", to) ? "" : " with earlier files"}. ${better.length ? `${[...new Set(better.map((x) => x.y))].map(name$).join(" and ")} would by our estimate get more ${better.length < mine.length ? `of ${called(better.map((x) => x.pid))} ` : ""}there in time.` : said ? `By our estimate ${said}` : open}`;
    questions.push({ id: "serves", subject: to, ask: `Who serves ${name$(to)}?`, why, value: each ? "each" : [...firsts][0],
      choices: [...(firsts.size > 1 || said$("serves", to) === "each" ? [{ value: "each", label: "The place that has each product" }] : []), ...all.map((x) => ({ value: x, label: name$(x) })), ...(chosen ? [{ value: "", label: "Whichever gets the most there in time" }] : [])] });
  }
  for (const id of addedPlaces) {
    const l = locs.find((x) => x.id === id)!;
    if (l.type !== "supplier") questions.push({ id: "placeType", subject: id, ask: `What is ${l.name}?`, value: l.type, choices: [{ value: "plant", label: "A plant: goods are made here" }, { value: "dc", label: "A warehouse" }, { value: "store", label: "A shop" }, { value: "customer", label: "A customer" }] });
  }

  if (!sold.length && !(ds.history ?? []).length && !(ds.demand ?? []).length) gaps.push("No past sales, forecast or customer orders: there is nothing to plan for yet.");
  if (sold.length && sold.every((h) => addTo(h.date, h.period_days ?? 1) < addTo(start, -120))) gaps.push(`The latest sales are from ${nice(sold.map((h) => h.date).sort().at(-1)!)}, more than four months before the plan starts.`);
  if (askedOf.size && [...askedOf].every((id) => prods.find((p) => p.id === id)?.price == null)) gaps.push("No selling prices: revenue and margin will be empty.");

  return {
    files: readings.map(({ grid: _g, lines: _l, heads: _h, ...r }) => r), questions, gaps, currency, dataset: ds,
    added: { places: [...addedPlaces].map((id) => { const l = locs.find((x) => x.id === id)!; return { id, name: l.name, type: l.type as PlaceType }; }), products: [...addedProducts] },
  };
}

// ---- what saving would change --------------------------------------------------------------------------------------
export interface Change { what: string; added: number; changed: number; removed: number }

/** What differs between the company now and with the files in it, list by list. */
export function changesOf(before: Dataset, after: Dataset): Change[] {
  const lists: [keyof Dataset, string, (x: Record<string, unknown>) => string][] = [
    ["products", "Products", (x) => String(x.id)], ["locations", "Places, suppliers and customers", (x) => String(x.id)],
    ["location_products", "Products at places", (x) => `${x.location}|${x.product}`], ["history", "Past sales", (x) => `${x.location}|${x.product}|${x.date}`],
    ["demand", "Forecast and customer orders", (x) => String(x.id ?? `${x.location}|${x.product}|${x.date}`)], ["sales_orders", "Customers' order numbers", (x) => String(x.id)], ["receipts", "Open orders", (x) => String(x.id)],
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
