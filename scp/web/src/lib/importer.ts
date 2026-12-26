// Turn spreadsheet rows into dataset records, using the engine's JSON schema for the columns, types and units, so every
// table can be uploaded the same way. Headers are matched loosely ("Qty", "quantity", "QTY" all work; a place or product
// can be given by id or by name). Cells and units are read as they are for "Bring in files" (columns.ts, server/cells.ts).
// Nothing is written until the planner has seen the preview.
import type { JsonSchema, JsonSchemaNode } from "../api/client";
import type { Dataset, DemandRecord } from "../api/types";
import { settleForecasts } from "./forecasts";
import { byKey, items, type CollectionKey } from "../model/collections";
import { humanize, unwrap } from "../schema/SchemaForm";
import { canCount, fillDown, isOpen, openBeside, readOpen, saysOpen, roughly, COME_QTY, DONE_QTY, orderedBeside, DUE, FAR_MORE, isOver, periodHeading, periodUnder, STATE, stillOpen, isWorth, ITEM, LEAD, ORDER_QTY, ORDERED, OUTPUT, PACK, PARTY as PARTIES, PERIOD, plain, PLACE, QTY, readBatch, titleFits, titleOf, surely, readDate, readHeading, readNumber, readPeriod, readShare, readUnit, says, STOCK,
  tableIn, unitsIn, unpivotPeriods, UOM, type Heading, type Table } from "./columns";
import type { Grid } from "./tabular";

export { unpivotPeriods };

type Obj = Record<string, unknown>;

export type ColKind = "string" | "number" | "integer" | "boolean" | "date" | "enum" | "list";

export interface Col {
  path: string;          // "qty", "lot_sizing.policy", "modes.0.transit_days"
  header: string;        // template header, e.g. "transit_days" or "scrap %"
  label: string;         // for people: "Transit days"
  kind: ColKind;
  required: boolean;
  enum?: string[];
  ref?: string;          // location | product | resource | calendar
  percent?: boolean;     // a 0–1 fraction written as a percentage
  whole?: boolean;       // a list or choice of whole numbers
  help?: string;
}

/** What an upload contains. Most tables are one row per record; production sources also take BOM and routing lines. */
export type ImportKind = "records" | "bom" | "routing";

const SKIP = new Set(["from_journal"]);

/** The columns of a collection's records, flattened one level into objects (lot sizing, safety stock) and, for lanes,
 *  into the first transport mode. Lists of objects (components, operations) have their own import kinds. */
export function columnsFor(schema: JsonSchema, ckey: CollectionKey, kind: ImportKind = "records"): Col[] {
  if (kind === "bom") return BOM_COLS;
  if (kind === "routing") return ROUTING_COLS;
  const def = schema.$defs?.[byKey[ckey]?.defName];
  if (!def) return [];
  const out: Col[] = [];
  const walk = (d: JsonSchemaNode, prefix: string, req: string[], depth: number) => {
    for (const [k, raw] of Object.entries(d.properties ?? {})) {
      if (SKIP.has(k)) continue;
      const { node } = unwrap(schema, raw);
      const path = prefix + k;
      const required = req.includes(k) && raw.default === undefined;
      if (node.type === "object" && node.properties && depth === 0) {
        walk(node, `${path}.`, node.required ?? [], 1);
        continue;
      }
      if (ckey === "lanes" && k === "modes") {
        const modeDef = schema.$defs.LaneMode;
        walk(modeDef, "modes.0.", modeDef.required ?? [], 1);
        continue;
      }
      const item = node.type === "array" && node.items ? unwrap(schema, node.items).node : null;
      let ck: ColKind;
      if (node.enum) ck = "enum";
      else if (node.format === "date") ck = "date";
      else if (node.type === "number") ck = "number";
      else if (node.type === "integer") ck = "integer";
      else if (node.type === "boolean") ck = "boolean";
      else if (node.type === "string") ck = "string";
      else if (item && (item.type === "string" || item.type === "integer" || item.format === "date")) ck = "list";
      else continue; // nested lists of objects, maps
      const percent = node["x-unit"] === "fraction";
      const inferredRef = node["x-ref"] ?? item?.["x-ref"] ?? inferColRef(path, ckey);
      out.push({
        path, kind: ck, required, enum: node.enum?.map(String), ref: inferredRef, percent, help: raw.description, ...((item ?? node).type === "integer" ? { whole: true } : {}),
        header: path.replace(/^modes\.0\./, "") + (percent ? " %" : ""),
        label: humanize(path.split(".").pop()!) + (percent ? " (%)" : ""),
      });
    }
  };
  walk(def, "", def.required ?? [], 0);
  // a goods movement is numbered by the journal: dispatch registers and stock reports have no id column (Q4)
  if (ckey === "movements") for (const c of out) if (c.path === "id") { c.required = false; c.help = "Leave out: new movements are numbered GM-00001, GM-00002, …"; }
  // required first, keeping the schema's order otherwise
  return [...out.filter((c) => c.required), ...out.filter((c) => !c.required)];
}

/** Fallback entity reference inference when a schema property omits explicit x-ref metadata. */
function inferColRef(path: string, _ckey: CollectionKey): string | undefined {
  const leaf = path.split(".").pop()?.toLowerCase() ?? "";
  if (leaf === "product" || leaf === "component" || leaf === "like_product" || leaf === "item") return "product";
  if (
    leaf === "location" ||
    leaf === "supplier" ||
    leaf === "customer" ||
    leaf === "origin" ||
    leaf === "destination" ||
    leaf === "ship_from" ||
    leaf === "plant" ||
    leaf === "warehouse"
  ) {
    return "location";
  }
  if (leaf === "resource" || leaf === "work_center") return "resource";
  if (leaf === "calendar") return "calendar";
  return undefined;
}

/** Tables whose date may be a month or a week (a total over it). */
const PERIODS = new Set<CollectionKey>(["demand", "history"]);

const BOM_COLS: Col[] = [
  { path: "location", header: "plant", label: "Plant", kind: "string", required: true, ref: "location" },
  { path: "product", header: "product", label: "Product made", kind: "string", required: true, ref: "product" },
  { path: "component", header: "component", label: "Component", kind: "string", required: true, ref: "product" },
  { path: "qty", header: "qty", label: "Quantity", kind: "number", required: true, help: "for one unit made, or for as many as the “makes” column says" },
  { path: "output_qty", header: "makes", label: "How many the quantities are for", kind: "number", required: false, help: "leave out when the quantities are for one unit" },
  { path: "scrap", header: "scrap %", label: "Component scrap (%)", kind: "number", required: false, percent: true },
  { path: "source", header: "source_id", label: "Production source id (optional)", kind: "string", required: false },
];
const ROUTING_COLS: Col[] = [
  { path: "location", header: "plant", label: "Plant", kind: "string", required: true, ref: "location" },
  { path: "product", header: "product", label: "Product made", kind: "string", required: true, ref: "product" },
  { path: "seq", header: "step", label: "Step number", kind: "integer", required: true },
  { path: "resource", header: "resource", label: "Machine, line or crew", kind: "string", required: true, ref: "resource" },
  { path: "setup_hours", header: "setup_hours", label: "Setup hours per run", kind: "number", required: false },
  { path: "run_hours_per_unit", header: "run_hours_per_unit", label: "Run hours per unit", kind: "number", required: false },
  { path: "run_minutes_per_unit", header: "run_minutes_per_unit", label: "Run minutes per unit (instead of hours)", kind: "number", required: false },
  { path: "batch_qty", header: "batch_size", label: "Batch size (a process step runs in whole batches)", kind: "number", required: false },
  { path: "batch_hours", header: "hours_per_batch", label: "Hours per batch, however full", kind: "number", required: false },
  { path: "name", header: "step_name", label: "Step name", kind: "string", required: false },
  { path: "source", header: "source_id", label: "Production source id (optional)", kind: "string", required: false },
];

// ---- header matching -----------------------------------------------------------------------------------------------
const norm = (s: string) => plain(s.replace(/%/g, ""));
const SYNONYMS: Record<string, string[]> = {
  qty: QTY, location: [...PLACE, "locationname", "sitename", "plantname", ...PARTIES, "market", "account", "outlet"], product: ITEM,
  period_days: ["days", "perioddays", "spreadover"], lost_qty: ["lost", "lostsales", "lostqty", "unmet", "turnedaway", "missedsales"],
  stockout: ["outofstock", "oos", "stockedout", "soldout"], batch_qty: ["batchsize", "batch"], batch_hours: ["hoursperbatch", "batchtime", "batchhours"],
  lead_time_days: LEAD, supplier: ["vendor", "supplierid", "vendorid", "suppliercode", "vendorcode"], price: ["unitprice", "price", "rate"],
  origin: ["from"], destination: ["to"], on_hand: STOCK, id: ["code", "number", "no"], due_date: DUE, order_date: ORDERED,
  name: ["description", "desc"], type: ["kind", "category"], component: ["part", "componentid", "material"], output_qty: OUTPUT,
  transit_days: ["transit", "transittime", "days"], resource: ["workcentre", "workcenter", "machine", "line"], min_order_qty: ["moq", "moqqty", "minimumorder", "minorderqty", "minorder", "minqty"],
};
const PARTY = [...PARTIES, "supplier", "suppliername", "vendor", "vendorname", "counterparty"];
const COUNTS = /^(qty|on_hand|lost_qty|ordered_qty|min_order_qty|order_multiple|min_qty|max_qty|fixed_qty|rounding_qty|reorder_point|max_stock|min_lot|max_lot|output_qty|capacity_per_week)$/;
const PAID = /^(price|standard_cost|unit_cost|unit_value)$/;
const leaf = (c: Col) => c.path.split(".").pop()!;

/** The unit each row's quantities are in ("ctn", "pcs"): not a field of the record, but what its numbers mean. */
export const UNIT_COL: Col = { path: "~unit", header: "unit", label: "Unit", kind: "string", required: false };
const LIST_COL: Col = { path: "~pack", header: "pack_size", label: "Pack size", kind: "number", required: false };

const DONE_COL: Col = { path: "~received", header: "received_qty", label: "Received or delivered already", kind: "number", required: false };
const ORDERED_COL: Col = { path: "ordered_qty", header: "ordered_qty", label: "Ordered", kind: "number", required: false };
const STATE_COL: Col = { path: "~status", header: "status", label: "Status", kind: "string", required: false };

/** Can this heading name that column? Money for a whole row is no quantity, and an order's day is not the day it is due. */
const fits = (h: Heading, c: Col): boolean => (COUNTS.test(leaf(c)) ? canCount(h) : PAID.test(leaf(c)) ? !isWorth(h) : true);

/** For each column of the grid's header, the matching import column (or none). The best word wins, wherever it stands. */
export function matchHeaders(header: string[], cols: Col[], rows: Grid = []): (Col | null)[] {
  const heads = header.map(readHeading), out: (Col | null)[] = header.map(() => null);
  const used = new Set<string>();
  const give = (i: number, c: Col | undefined) => { if (c && !out[i]) { out[i] = c; used.add(c.path); } };
  const free = (pred: (c: Col) => boolean) => cols.find((c) => !used.has(c.path) && pred(c));
  // a goods movement's customer or supplier is its counterparty, never the place whose stock changes (R: a
  // dispatch register's "Customer" column was dropped, and its sales counted as the warehouse's own)
  heads.forEach((h, i) => { if (PARTY.includes(h.full)) give(i, free((c) => c.path === "counterparty")); });
  const orders = cols.some((c) => c.path === "kind") && cols.some((c) => c.path === "due_date" || c.path === "priority");     // orders to come, and demand
  // what is still open of an order is its quantity, whatever was ordered at first
  if (orders) { const i = heads.findIndex((h, k) => !out[k] && isOpen(h)); if (i >= 0) give(i, free((c) => c.path === "qty")); }
  for (const pick of [(c: Col) => [norm(c.header), norm(c.path)], (c: Col) => [norm(c.label)], (c: Col) => [norm(leaf(c))]])
    for (const by of ["full", "key"] as const) heads.forEach((h, i) => { if (!out[i] && h[by]) give(i, free((c) => pick(c).includes(h[by]) && (by === "full" || fits(h, c)))); });
  const past = cols.some((c) => c.path === "lost_qty");     // past sales are dated by their invoice; a demand by the day it is wanted
  const cost = cols.some((c) => c.path === "supplier");
  for (const c of cols) {
    if (used.has(c.path)) continue;
    const words = c.path === "qty" && orders ? ORDER_QTY : c.path === "date" ? [...(past ? ["salesdate", "invoicedate", "billingdate", "orderdate", "day", ...PERIOD] : PERIOD), ...DUE]
      : c.path === "price" && cost ? [...SYNONYMS.price, "cost", "purchaseprice", "unitcost"] : SYNONYMS[leaf(c)] ?? [];
    let at = -1;
    for (const w of words) if ((at = heads.findIndex((h, i) => !out[i] && says(h, w) && fits(h, c))) >= 0) break;
    // an order's quantity is not what has gone of it, unless that is all the file has
    if (at < 0 && c.path === "qty") for (const any of orders ? [false, true] : [true]) if ((at = heads.findIndex((h, i) => !out[i] && /(qty|quantity)$/.test(h.key) && fits(h, c) && (any || !DONE_QTY.some((w) => says(h, w))))) >= 0) break;
    if (at >= 0) give(at, c);
  }
  if (cols.some((c) => COUNTS.test(leaf(c))) && !cols.some((c) => c.path === "base_uom")) {
    heads.forEach((h, i) => { if (!out[i] && UOM.includes(h.full)) give(i, used.has(UNIT_COL.path) ? undefined : UNIT_COL); });
    heads.forEach((h, i) => { if (!out[i] && PACK.includes(h.full)) give(i, used.has(LIST_COL.path) ? undefined : LIST_COL); });
  }
  if (used.has("qty") && orders) {
    const all = out.findIndex((c) => c?.path === "qty"), open = openBeside(heads, rows, all);
    if (open >= 0 && !out[open]) { out[open] = out[all]; out[all] = null; }
    heads.forEach((h, i) => { if (!out[i] && (cols.some((c) => c.path === "due_date") ? COME_QTY : DONE_QTY).some((w) => says(h, w)) && canCount(h)) give(i, used.has(DONE_COL.path) ? undefined : DONE_COL); });
    heads.forEach((h, i) => { if (!out[i] && STATE.includes(h.full)) give(i, used.has(STATE_COL.path) ? undefined : STATE_COL); });
  }
  return out;
}

/** The table in an uploaded sheet: title rows above the headings and total rows taken off, periods across the top made
 *  into rows. `note` says what was left out. */
export function tableFor(sheet: Grid, cols: Col[], ckey: CollectionKey, dayFirst: boolean, known: (product: string) => boolean = () => false): { grid: Grid; lines: number[]; above: string[]; under: Map<number, string[]>; periods: number; note: string[] } {
  const t: Table = tableIn(sheet, (h) => matchHeaders([h], cols)[0] !== null, known);
  const wide = PERIODS.has(ckey) ? unpivotPeriods(t.grid, dayFirst, t.lines) : null;
  const note: string[] = [];
  if (t.above.length) note.push(`The headings are in row ${t.lines[0]}: ${t.above.some(readBatch) ? "of what stands above them, only how much a recipe makes is" : "what stands above them is not"} read.`);
  if (t.totals.length) note.push(`${t.totals.length === 1 ? `Row ${t.totals[0].line} is a total and is` : `Rows ${t.totals.map((x) => x.line).join(", ")} are totals and are`} left out.`);
  if (wide?.left.length) note.push(`${wide.left.map((h) => `“${h}”`).join(" and ")} adds the periods up and is left out.`);
  return wide ? { grid: wide.grid, lines: wide.lines, above: t.above, under: t.under, periods: wide.periods, note } : { grid: t.grid, lines: t.lines, above: t.above, under: t.under, periods: 0, note };
}

// ---- values --------------------------------------------------------------------------------------------------------
export interface Options {
  dayFirst: boolean;
  /** The file rows' own line numbers, headings first (tableFor). */
  lines?: number[];
  /** What stands above the headings (tableFor): a recipe can say there how much it makes. */
  above?: string[];
  /** The titles each line of the file stands under (tableFor). */
  under?: Map<number, string[]>;
  /** The place of every row, for a file that has no column for it. */
  place?: string;
}

const ENUM_WORDS: Record<string, string> = {
  distributioncentre: "dc", distributioncenter: "dc", finishedgood: "FG", finished: "FG", semifinished: "SFG", subassembly: "SFG",
  rawmaterial: "RM", raw: "RM", packaging: "PKG", salesorder: "sales_order", order: "sales_order", so: "sales_order", fc: "forecast",
  lotforlot: "L4L", exact: "L4L", fixedlot: "FIXED", daysofsupply: "days_of_supply", daysofcover: "days_of_supply",
  truck: "truck_ftl", fullload: "truck_ftl", partload: "truck_ltl", ftl: "truck_ftl", ltl: "truck_ltl", reefer: "reefer",
  refrigerated: "reefer", refrigeratedtruck: "reefer", chilled: "reefer", coldchain: "reefer", frozen: "reefer", ship: "sea", ocean: "sea",
  vendor: "supplier", maketostock: "MTS", maketoorder: "MTO", assembletoorder: "ATO",
};

// ---- rows → records ------------------------------------------------------------------------------------------------
export interface RowResult {
  line: number;          // spreadsheet row number (header = 1)
  record: Obj | null;    // null when the row has a problem
  key: string | null;    // the record's key when it is keyed (for "updates")
  action: "add" | "update" | "skip";
  /** For records with no code of their own: where in the table the one it updates stands. */
  at?: number;
  /** The record already says all of this. */
  same?: boolean;
  problems: string[];
}

function lookup(ds: Dataset, kind: string, v: string, extra: Obj[]): string | null {
  const list = ((kind === "location" ? ds.locations : kind === "product" ? ds.products : kind === "resource" ? ds.resources
    : kind === "calendar" ? ds.calendars : (ds as unknown as Record<string, unknown>)[({ entity: "entities", family: "families", payment_terms: "payment_terms" } as Record<string, string>)[kind] ?? `${kind}s`]) ?? []) as { id: string; name?: string }[];
  const all = [...list, ...(extra as { id: string; name?: string }[])];
  const lv = v.toLowerCase();
  return all.find((x) => x.id === v)?.id ?? all.find((x) => x.id.toLowerCase() === lv)?.id
    ?? all.find((x) => (x.name ?? "").toLowerCase() === lv)?.id ?? null;
}

function setPath(o: Obj, path: string, v: unknown) {
  const parts = path.split(".");
  let cur: Obj | unknown[] = o;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i], nextIsIndex = /^\d+$/.test(parts[i + 1]);
    const c = cur as Record<string, unknown>;
    if (c[k] === undefined) c[k] = nextIsIndex ? [] : {};
    cur = c[k] as Obj;
  }
  (cur as Record<string, unknown>)[parts[parts.length - 1]] = v;
}

const AMOUNT = /^\s*([-+(]?[\d.,]+\)?)\s*([A-Za-z]+)\.?\s*$/;      // "10 ctn"
const SIGN = /₹|\brs\b|\binr\b|€|\beur\b|£|\bgbp\b|\baed\b|\$|\busd\b/i;

/** Parse the grid (first row = headers) into records for `ckey`, each with what will happen to it. */
export function readRows(grid: Grid, cols: Col[], ds: Dataset, ckey: CollectionKey, kind: ImportKind, opt: Options):
  { mapped: (Col | null)[]; rows: RowResult[]; missing: Col[] } {
  const header = grid[0] ?? [], mapped = matchHeaders(header, cols, grid.slice(1)), at = (path: string) => mapped.findIndex((c) => c?.path === path);
  // merged cells name the product, and the place, on a recipe's first row only
  const body = ((kind === "bom" && at("product") >= 0 && at("component") >= 0 && at("qty") >= 0 && fillDown(grid, at("product"), [at("component"), at("qty")], at("location"))) || grid).slice(1), heads = header.map(readHeading);
  const placeCol = cols.find((c) => c.path === "location" && c.ref === "location");
  const placed = !!placeCol && !mapped.includes(placeCol) && !!opt.place;
  const missing = cols.filter((c) => c.required && !mapped.includes(c) && !(placed && c === placeCol));
  const def = byKey[ckey];
  const list = items(ds, ckey);
  const existing = new Map(list.map((o, i) => [def.keyOf(o, i), o]));
  // places and products uploaded in this same file can be referred to by later rows
  const self = kind === "records" && (ckey === "locations" || ckey === "products" || ckey === "resources") ? [] as Obj[] : null;
  const selfKind = ckey === "locations" ? "location" : ckey === "products" ? "product" : "resource";
  const seen = new Set<string>(), matched = new Set<number>(), makes = new Map<string, unknown>();
  let above = "";
  // a share column counts in percent when its heading says so, or when one of its cells can be nothing else
  const inPercent = mapped.map((c, i) => !!c?.percent && (heads[i].unit?.of === "percent" || heads[i].words.includes("percentage") || body.some((r) => (readNumber(r[i] ?? "") ?? 0) > 1)));
  const productOf = (id: unknown) => (ds.products ?? []).find((p) => p.id === id);
  const cellOf = (cells: string[], path: string) => (cells[mapped.findIndex((c) => c?.path === path)] ?? "").trim(), named = (said: string) => { const id = lookup(ds, "product", said, []) ?? said; return `${id} ${productOf(id)?.name ?? ""}`; };
  const batchAt = (line: number, cells: string[]) => (kind === "bom" ? titleOf([...(opt.under?.get(line) ?? []), ...(opt.above ?? [])], named(cellOf(cells, "product")), () => [...new Set(body.map((r) => cellOf(r, "product")))].map(named))?.batch ?? null : null);
  /** What this recipe puts in by the piece. */
  const piecesIn = (cells: string[]) => body.filter((r) => cellOf(r, "product") === cellOf(cells, "product") && ["piece", "pack", undefined].includes(readUnit(String(productOf(lookup(ds, "product", cellOf(r, "component"), []))?.base_uom || "EA"))?.of)).map((r) => readNumber(cellOf(r, "qty")) ?? 0);
  const byTitle = new Set<Obj>();
  const dateAt = PERIODS.has(ckey) ? mapped.findIndex((c) => c?.path === "date") : -1;
  const spread = dateAt < 0 ? "" : periodHeading(header[dateAt], body.map((r) => readDate(r[dateAt] ?? "", opt.dayFirst)).filter((d) => d !== null));
  const company = ds.settings.currency, rates = (ds.settings as { fx_rates?: Record<string, number> }).fx_rates ?? {};

  const rows: RowResult[] = body.map((cells, bi) => {
    const rec: Obj = {};
    const problems: string[] = [];
    const counted: { c: Col; n: number; unit: string }[] = [], paid: { c: Col; n: number; cur: string; per: Heading["per"] }[] = [];
    let period = 0, rowUnit = "", pack: number | null = null, done = 0;
    mapped.forEach((c, i) => {
      if (!c) return;
      const raw = (cells[i] ?? "").trim();
      if (raw === "") { if (kind !== "records" && !c.required) setPath(rec, c.path, null); return; }
      if (c === UNIT_COL) { rowUnit = raw; return; }
      if (c === DONE_COL) { done = readNumber(raw) ?? 0; if (readNumber(raw) === null) problems.push(`${c.label}: “${raw}” is not a number`); return; }
      if (c === STATE_COL) { if (isOver(raw, ckey === "receipts")) problems.push(`“${raw}”: nothing more is to ${ckey === "receipts" ? "come" : "go"}. If the order is here, delete it`); return; }
      if (c === LIST_COL) { pack = readNumber(raw); return; }
      const h = heads[i];
      let v: unknown = raw;
      switch (c.kind) {
        case "number": case "integer": {
          if (c.percent) {
            const s = readShare(raw, inPercent[i]);
            if (s === null) { problems.push(`${c.label}: “${raw}” is not a number`); return; }
            if (s === "unclear") { problems.push(`${c.label}: “${raw}” can be ${+(readNumber(raw)! * 100).toFixed(4)} % or ${raw} %. Write the % sign, or head the column “${c.header}”`); return; }
            v = s;
            break;
          }
          const f = leaf(c), split = COUNTS.test(f) && readNumber(raw) === null ? AMOUNT.exec(raw) : null;
          const open = f === "qty" && (ckey === "receipts" || ckey === "demand") && saysOpen(h), n = open && !split ? readOpen(raw) : readNumber(split ? split[1] : raw);
          if (open && n === 0) { problems.push(`“${(header[i] ?? "").trim()}” is ${raw}: nothing more is to ${ckey === "receipts" ? "come" : "go"}. If the order is here, delete it`); return; }
          if (n === null || (split && !readUnit(split[2]))) { problems.push(`${c.label}: “${raw}” is not a number`); return; }
          v = n;
          if (COUNTS.test(f)) {
            const alone = h.words.length === 1 ? readUnit(h.words[0]) : null;
            counted.push({ c, n, unit: split ? split[2] : h.unit?.name ?? (alone && alone.name !== "EA" ? alone.name : "") });
          } else if (PAID.test(f)) {
            const cur = h.unit?.of === "money" ? h.unit.name : SIGN.test(raw) ? readUnit(SIGN.exec(raw)![0])?.name ?? "" : "";
            paid.push({ c, n, cur, per: h.per });
          } else if (h.unit?.of === "time" && !h.per) {
            const to = /days$/.test(f) ? 1 : /hours|hours_per_unit$/.test(f) ? 1 / 24 : /minutes/.test(f) ? 1 / 1440 : 0;
            if (to) v = +(n * (h.unit.size / to)).toFixed(6);
          }
          if (c.kind === "integer" && !Number.isInteger(v)) { problems.push(`${c.label}: “${raw}” must be a whole number`); return; }
          break;
        }
        case "date": {
          const d = readDate(raw, opt.dayFirst);
          const per = d || !PERIODS.has(ckey) || c.path !== "date" ? null : readPeriod(raw);
          if (!d && !per) { problems.push(`${c.label}: “${raw}” is not a date${PERIODS.has(ckey) ? " or a month" : ""}`); return; }
          if (per) period = per.days;
          // a total under “Week” or “Month” is due bit by bit over those days
          const over = d && i === dateAt ? periodUnder(spread, d) : null;
          if (over) period = over.days;
          v = over?.start ?? d ?? per!.start;
          break;
        }
        case "boolean": {
          const b = raw.toLowerCase();
          if (["yes", "y", "true", "1", "x"].includes(b)) v = true;
          else if (["no", "n", "false", "0", ""].includes(b)) v = false;
          else { problems.push(`${c.label}: “${raw}” should be yes or no`); return; }
          break;
        }
        case "enum": {
          const e = c.enum ?? [];
          const n = norm(raw);
          const hit = e.find((x) => x === raw) ?? e.find((x) => norm(x) === n) ?? (ENUM_WORDS[n] && e.includes(ENUM_WORDS[n]) ? ENUM_WORDS[n] : undefined);
          if (!hit) { problems.push(`${c.label}: “${raw}” should be one of ${e.join(", ")}`); return; }
          v = /^\d+$/.test(hit) && c.whole ? Number(hit) : hit;
          break;
        }
        case "list": {
          const parts = raw.split(/[;|]/).map((x) => x.trim()).filter(Boolean);
          v = c.ref ? parts.map((x) => lookup(ds, c.ref!, x, self && c.ref === selfKind ? self : []) ?? x) : c.whole ? parts.map(Number) : parts;
          break;
        }
        default:
          if (c.ref) {
            // an open order's source is how it is bought, moved or made, or the place it comes from
            const way = ckey === "receipts" && c.path === "source" ? [...(ds.purchasing_sources ?? []), ...(ds.lanes ?? []), ...(ds.production_sources ?? [])].find((x) => x.id === raw)?.id : undefined;
            const id = way ?? lookup(ds, c.ref, raw, self && c.ref === selfKind ? self : []);
            if (!id) { problems.push(`${c.label}: there is no ${c.ref} “${raw}”${c.ref === "location" ? " (add the place first)" : c.ref === "product" ? " (add the product first)" : ""}`); return; }
            v = id;
          }
      }
      setPath(rec, c.path, v);
    });
    if (placed) rec.location = opt.place;
    for (const c of cols) if (c.required && getPath(rec, c.path) === undefined && mapped.includes(c) && !problems.some((p) => p.startsWith(c.label))) problems.push(`${c.label} is empty`);

    // quantities and prices are kept in the product's own unit and the company's money
    const partBase = String((kind === "bom" ? productOf(rec.component) : productOf(rec.product))?.base_uom || (ckey === "products" ? rec.base_uom : "") || "EA");
    // what has come or gone already is taken off, while both are in the file's own unit
    const asked = counted.find((x) => x.c.path === "qty");
    if (done > 0 && asked && problems.length === 0) {
      const left = stillOpen(header[mapped.indexOf(asked.c)], asked.n, done);
      if (left <= 0) problems.push(`all ${asked.n} have ${ckey === "receipts" ? "come" : "gone"}. If the order is here, delete it`);
      else if (left !== asked.n) {
        // of a customer's order what has gone counts against the forecast too
        if (ckey === "demand") { counted.push({ c: ORDERED_COL, n: asked.n, unit: asked.unit }); setPath(rec, "ordered_qty", asked.n); }
        setPath(rec, "qty", (asked.n = left));
      }
    }
    // "Ordered Qty" beside "Open Qty": the rest of it has gone, and counts against the forecast
    const first = ckey === "demand" && asked && problems.length === 0 && rec.ordered_qty === undefined ? orderedBeside(heads, mapped.indexOf(asked.c)) : -1, all = first < 0 ? null : readNumber(cells[first] ?? "");
    if (all !== null && all > asked!.n) { counted.push({ c: ORDERED_COL, n: all, unit: asked!.unit }); setPath(rec, "ordered_qty", all); }
    const times = (unit: string, base: string): number | null => {
      if (!unit || (readUnit(unit)?.name === "EA" && !rowUnit)) return 1;
      return unitsIn(unit, base) ?? (pack && readUnit(unit)?.of === "pack" ? pack : null);
    };
    for (const { c, n, unit } of counted) {
      const own = leaf(c) === "output_qty", from = unit || (own ? "" : rowUnit), base = own ? String(productOf(rec.product)?.base_uom || "EA") : partBase, f = times(from, base);
      if (f === null) problems.push(`${c.label}: ${n} ${from}, and nothing says how many ${base} that is. Give the quantity in ${base}`);
      else if (f !== 1) setPath(rec, c.path, +(n * f).toFixed(6));
    }
    for (const { c, n, cur, per } of paid) {
      const each = per && !(per.word === "unit" || per.word === "each") ? per.qty * ((per.unit ? unitsIn(per.unit.name, partBase) : 1) ?? NaN) : times(rowUnit, partBase) ?? 1;
      if (Number.isNaN(each)) { problems.push(`${c.label}: the price is per ${per!.word}, and nothing says how many ${partBase} that is`); continue; }
      let price = n / each;
      const given = typeof rec.currency === "string" ? rec.currency : "";
      if (cur && cur !== company && !given) {
        if (cols.some((x) => x.path === "currency")) rec.currency = cur;
        else if (rates[cur] > 0) price *= rates[cur];
        else { problems.push(`${c.label}: “${n}” is in ${cur}, and the company has no exchange rate for it (Company settings)`); continue; }
      }
      setPath(rec, c.path, price === n ? n : +price.toFixed(6));
    }
    if (kind === "bom") {
      const h = heads[mapped.findIndex((c) => c?.path === "qty")], batch = batchAt(opt.lines?.[bi + 1] ?? bi + 2, cells);
      if (h?.per && rec.output_qty == null && !["unit", "each", "piece", "pc", "fg", "product", "ea", "nos", ""].includes(h.per.word) || (h?.per && h.per.qty !== 1 && rec.output_qty == null)) {
        const made = String(productOf(rec.product)?.base_uom || "EA"), f = h!.per!.unit ? unitsIn(h!.per!.unit.name, made) : /^(batch|lot)$/.test(h!.per!.word) ? null : 1;
        if (f === null) problems.push(`${header[mapped.findIndex((c) => c?.path === "qty")]}: say how many ${made} that makes, in a “makes” column`);
        else rec.output_qty = h!.per!.qty * f;
      } else if (batch && !h?.per && rec.output_qty == null) {
        const made = String(productOf(rec.product)?.base_uom || "EA"), f = batch.bare ? 1 : unitsIn(batch.unit.name, made), counted = ["piece", "pack", undefined].includes(readUnit(made)?.of);
        if (batch.word) {
          if (!counted) { /* "for 100 pumps" says nothing of the grease, which is weighed */ }
          else if (surely(batch, `${rec.product} ${productOf(rec.product)?.name ?? ""}`, piecesIn(cells))) { rec.output_qty = batch.qty; byTitle.add(rec); }
          else problems.push(`the title says “${batch.qty} ${batch.word}”: say how many ${made} of ${rec.product} the recipe makes, in a “makes” column (1 if it is for 1)`);
        }
        // "for 100 kg" is not about a pouch in the same file: its quantities are for 1
        else if (f === null && (!counted || ["piece", "pack"].includes(batch.unit.of))) problems.push(`the recipe is for ${batch.qty} ${batch.unit.name}, and nothing says how many ${made} that is: say it in a “makes” column`);
        else if (f !== null) { rec.output_qty = +(batch.qty * f).toFixed(6); byTitle.add(rec); }
      }
      const src = `${rec.source ?? ""}|${rec.location}|${rec.product}`;
      // merged cells give how much is made on the first row only
      if (rec.output_qty == null && src === above && mapped.some((c) => c?.path === "output_qty")) rec.output_qty = makes.get(src) ?? null;
      above = src;
      if (!makes.has(src)) makes.set(src, rec.output_qty ?? null);
      else if ((rec.output_qty ?? null) !== makes.get(src)) problems.push("the rows of one parts list must be for the same quantity made");
    }
    // a month (or week) is a total over its days: a forecast spread over them, history spread when forecasting
    if (period && rec.period_days === undefined) {
      if (ckey === "demand" && rec.kind !== undefined && rec.kind !== "forecast") problems.push("a customer order needs its day, not a month");
      else rec.period_days = period;
    }
    if (kind === "routing" && rec.run_minutes_per_unit != null) rec.run_hours_per_unit = (rec.run_minutes_per_unit as number) / 60;
    if (kind === "routing") delete rec.run_minutes_per_unit;
    let key: string | null = null, action: RowResult["action"] = "add", at: number | undefined, same = false;
    if (!problems.length && kind === "records") {
      key = ["demand", "history", "overrides", "family_overrides", "confirmations", "changeovers", "movements", "accuracy", "rolled_weeks"].includes(ckey) && !rec.id
        ? null : def.keyOf(rec, -1);
      if (key && key.startsWith("#")) key = null;
      if (key && seen.has(key)) problems.push(`the same ${def.singular} appears twice in the file`);
      if (key) seen.add(key);
      if (key && existing.has(key)) action = "update";
      // a record without a code is the one that says the same about the same thing, or the table's own download would double it
      if (!key && !problems.length && ckey !== "movements") {
        at = list.findIndex((o, i) => !matched.has(i) && !(o as Obj).id && sameThing(o as Obj, rec, cols, ckey));
        if (at >= 0) { matched.add(at); action = "update"; } else at = undefined;
      }
      const old = key ? existing.get(key) : at !== undefined ? list[at] : undefined;
      if (old && action === "update") same = JSON.stringify(deepMerge(old as Obj, rec)) === JSON.stringify(old);
      if (self && rec.id) self.push(rec);
    }
    return { line: opt.lines?.[bi + 1] ?? bi + 2, record: problems.length ? null : rec, key, action: problems.length ? "skip" : action, problems, ...(at !== undefined ? { at } : {}), ...(same ? { same } : {}) };
  });
  if (kind === "bom") farMore(rows, productOf, byTitle);
  return { mapped, rows, missing };
}

/** A recipe that puts far more kg into 1 kg than comes out is one for a batch: it has to say how much it makes. */
function farMore(rows: RowResult[], productOf: (id: unknown) => { base_uom?: string } | undefined, byTitle: Set<Obj>) {
  const inside = new Map<string, number>(), key = (rec: Obj) => `${rec.source ?? ""}|${rec.location}|${rec.product}`;
  const size = (rec: Obj): number | null => {
    const made = String(productOf(rec.product)?.base_uom || "EA"), of = readUnit(made)?.of;
    return (rec.output_qty == null || byTitle.has(rec)) && (of === "mass" || of === "volume") ? roughly(String(productOf(rec.component)?.base_uom || "EA"), made) : null;
  };
  // with a part measured another way (litres in a recipe in kg) the sum is only about right
  const partly = new Set(rows.flatMap((r) => (r.record && readUnit(String(productOf(r.record.component)?.base_uom || "EA"))?.of !== readUnit(String(productOf(r.record.product)?.base_uom || "EA"))?.of && ["mass", "volume"].includes(readUnit(String(productOf(r.record.component)?.base_uom || "EA"))?.of ?? "") ? [key(r.record)] : [])));
  for (const r of rows) if (r.record) inside.set(key(r.record), (inside.get(key(r.record)) ?? 0) + Number(r.record.qty ?? 0) * (size(r.record) ?? 0));
  for (const r of rows) {
    if (!r.record) continue;
    const n = +(inside.get(key(r.record)) ?? 0).toFixed(6), made = String(productOf(r.record.product)?.base_uom || "EA"), said = byTitle.has(r.record) ? Number(r.record.output_qty) : 1;
    if (!["mass", "volume"].includes(readUnit(made)?.of ?? "")) continue;
    const wrong = said === 1 ? n > FAR_MORE : partly.has(key(r.record)) ? titleFits(n, said) === "no" : titleFits(n, said) !== "yes";
    if (wrong) Object.assign(r, { record: null, action: "skip", problems: [`${n} ${made} go into ${said} ${made}: say how many ${made} the recipe makes, in a “makes” column (${said} if this is right)`] });
  }
}

/** Do these say something about the same thing? Everything but the numbers and yes/no answers agrees. */
function sameThing(o: Obj, rec: Obj, cols: Col[], ckey: CollectionKey): boolean {
  const kindOf = (x: Obj) => (ckey === "demand" ? x.kind ?? "forecast" : x.kind);
  return kindOf(o) === kindOf(rec) && cols.every((c) => {
    if (c.path === "kind" || c.kind === "number" || c.kind === "integer" || c.kind === "boolean") return true;
    const v = getPath(rec, c.path);
    return v === undefined || String(v) === String(getPath(o, c.path) ?? "");
  });
}

/** Write the good rows into the dataset. `replace` leaves only the file's rows in the table (records only); what the
 *  company knows of them beyond the file's columns stays. */
export function applyRows(d: Dataset, ckey: CollectionKey, kind: ImportKind, rows: RowResult[], replace: boolean) {
  const coll = d as unknown as Record<string, Obj[] | undefined>;
  const good = rows.filter((r) => r.record);
  if (kind === "records") {
    const def = byKey[ckey];
    const old = coll[ckey] ?? [];
    const list = (coll[ckey] = replace ? [] : old), was = ckey === "demand" ? structuredClone(old) : [];
    const spot = new Map(old.map((o, i) => [def.keyOf(o, i), i]));
    let gm = ckey === "movements" ? Math.max(0, ...old.map((m) => Number(/^GM-(\d+)$/.exec(String(m.id ?? ""))?.[1] ?? 0))) : 0;
    for (const r of good) {
      if (ckey === "movements" && !r.record!.id) r.record!.id = `GM-${String(++gm).padStart(5, "0")}`;
      const at = r.at ?? (r.key ? spot.get(r.key) : undefined);
      const next = at === undefined ? r.record! : deepMerge(old[at], r.record!);
      if (at !== undefined && !replace) list[at] = next; else list.push(next);
    }
    if (ckey === "demand") settleForecasts(d, was as unknown as DemandRecord[], false);
    return;
  }
  // BOM or routing lines: group by production source (id, or plant + product), replacing that list on each source. What
  // the file has no column for (a step's crew, a part's dates) stays as it was on that part or step.
  const ps = (coll.production_sources ??= []);
  const groups = new Map<string, Obj[]>();
  for (const r of good) {
    const rec = r.record!;
    const k = rec.source ? `id:${rec.source}` : `${rec.location}|${rec.product}`;
    groups.set(k, [...(groups.get(k) ?? []), rec]);
  }
  for (const [k, recs] of groups) {
    const first = recs[0];
    let src = k.startsWith("id:") ? ps.find((x) => x.id === first.source)
      : ps.find((x) => x.location === first.location && x.product === first.product);
    if (!src) {
      const taken = new Set(ps.map((x) => String(x.id)));
      let id = (first.source as string) || `${first.product}-${first.location}`.toUpperCase().replace(/[^A-Z0-9_.-]+/g, "-"), n = 2;
      while (taken.has(id)) id = `${first.source || `${first.product}-${first.location}`}-${n++}`;
      src = { id, location: first.location, product: first.product, components: [], operations: [] };
      ps.push(src);
    }
    const left = [...((kind === "bom" ? src.components : src.operations) as Obj[] | undefined ?? [])];
    const was = (same: (o: Obj) => boolean): Obj => { const i = left.findIndex(same); return i < 0 ? {} : left.splice(i, 1)[0]; };
    /** The line as it was, with what the file says of it: an emptied cell empties the field. */
    const over = (o: Obj, r: Obj, fields: string[]): Obj => {
      const out = { ...o };
      for (const f of fields) if (r[f] === null) delete out[f]; else if (r[f] !== undefined) out[f] = r[f];
      return out;
    };
    if (kind === "bom") {
      if (first.output_qty != null) src.output_qty = first.output_qty;
      src.components = recs.map((r) => ({ ...over({ ...was((c) => c.product === r.component), product: r.component }, r, ["qty", "scrap"]) }));
    } else src.operations = [...recs].sort((a, b) => (a.seq as number) - (b.seq as number)).map((r) =>
      over(was((x) => x.seq === r.seq), r, ["seq", "resource", "name", "setup_hours", "run_hours_per_unit", "batch_qty", "batch_hours"]));
  }
}

function deepMerge(a: Obj, b: Obj): Obj {
  const out: Obj = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object" && !Array.isArray(a[k])
      ? deepMerge(a[k] as Obj, v as Obj) : Array.isArray(v) && Array.isArray(a[k]) && k === "modes"
      ? Array.from({ length: Math.max(v.length, (a[k] as Obj[]).length) }, (_, i) =>
          ({ ...((a[k] as Obj[])[i] ?? {}), ...((v as Obj[])[i] ?? {}) })) : v;
  }
  return out;
}

// ---- templates and export ----------------------------------------------------------------------------------------------
function getPath(o: Obj, path: string): unknown {
  return path.split(".").reduce<unknown>((cur, k) => (cur && typeof cur === "object" ? (cur as Obj)[k] : undefined), o);
}

function cell(c: Col, v: unknown): string | number {
  if (v === null || v === undefined) return "";
  if (c.percent && typeof v === "number") return +(v * 100).toFixed(6);
  if (Array.isArray(v)) return v.join(";");
  if (typeof v === "boolean") return v ? "yes" : "no";
  return v as string | number;
}

/** The table as rows (header first): the current records, or for BOM / routing their lines. */
export function exportRows(ds: Dataset, ckey: CollectionKey, cols: Col[], kind: ImportKind): (string | number)[][] {
  const head = cols.map((c) => c.header);
  if (kind === "bom") {
    return [head, ...(ds.production_sources ?? []).flatMap((p) => (p.components ?? []).map((c) =>
      [p.location, p.product, c.product, c.qty, (p as { output_qty?: number }).output_qty ?? "", cell(cols[5], c.scrap), p.id]))];
  }
  if (kind === "routing") {
    return [head, ...(ds.production_sources ?? []).flatMap((p) => (p.operations ?? []).map((o) =>
      [p.location, p.product, o.seq, o.resource ?? "", o.setup_hours ?? "", o.run_hours_per_unit ?? "", "",
        o.batch_qty ?? "", o.batch_hours ?? "", o.name ?? "", p.id]))];
  }
  return [head, ...items(ds, ckey).map((o) => cols.map((c) => cell(c, getPath(o, c.path))))];
}

/** A template: the header, plus an example row made from the company's own places and products where it has them. */
export function templateRows(ds: Dataset, ckey: CollectionKey, cols: Col[], kind: ImportKind): (string | number)[][] {
  const loc = (types: string[]) => (ds.locations ?? []).find((l) => types.includes(l.type))?.id;
  const prod = (types: string[]) => (ds.products ?? []).find((p) => types.includes(p.type))?.id;
  const start = ds.settings.planning_start;
  const example = (c: Col): string | number => {
    const f = c.path.split(".").pop()!;
    if (c.ref === "location") return (f === "supplier" ? loc(["supplier"]) : f === "customer" ? loc(["customer"]) : f === "destination" ? loc(["dc", "warehouse", "store", "customer"]) : loc(["plant", "dc", "warehouse"])) ?? "PLANT-1";
    if (c.ref === "product") return (kind === "bom" && f === "component" ? prod(["RM", "PKG", "SFG"]) : prod(["FG"])) ?? "PRODUCT-1";
    if (c.ref === "resource") return (ds.resources ?? [])[0]?.id ?? "LINE-1";
    if (c.kind === "date") return start;
    if (c.kind === "enum") return c.enum?.[0] ?? "";
    if (c.kind === "boolean") return "no";
    if (c.kind === "number" || c.kind === "integer") return f === "qty" ? 100 : f === "seq" ? 10 : f.includes("days") ? 7 : 1;
    if (f === "id") return `${byKey[ckey].singular.split(" ").map((w) => w[0]).join("").toUpperCase()}-1`;
    return "";
  };
  return [cols.map((c) => c.header), cols.map((c) => (c.required || ["qty", "date", "kind"].includes(c.path) ? example(c) : ""))];
}
