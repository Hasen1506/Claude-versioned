// The headings planners' files use, and how a sheet becomes a plain table: title rows above the headings and total rows
// are taken off, months across the top become rows. Both ways in read their files here: "Bring in files" (workbook.ts)
// and a table's upload (importer.ts).
import { canCount, countsIt, isTotalHeading, isTotalRow, isWorth, plain, readBatch, readDate, readHeading, readNumber, readPeriod, readUnit, type Batch, type Heading } from "../../../../server/cells";
import { lineOf, type Grid } from "./tabular";

export { canCount, roughly, FAR_MORE, countsIt, titleFits, isWorth, plain, readBatch, surely, titleOf, readDate, readHeading, readNumber, readPeriod, readShare, readUnit, unitsIn, type Heading, type Unit } from "../../../../server/cells";

// ---- the words, best first -----------------------------------------------------------------------------------------
export const ITEM = ["product", "productid", "productcode", "sku", "skucode", "skuid", "itemcode", "itemno", "itemid", "item", "stockitem", "material", "materialcode", "materialnumber", "materialno", "partnumber", "partno", "article", "productname", "itemname", "itemdescription", "particulars"];
export const PLACE = ["location", "locationid", "locationcode", "site", "siteid", "sitecode", "plant", "plantcode", "warehouse", "warehousecode", "depot", "godown", "dc", "store", "branch", "stockpoint", "place"];
export const PARTY = ["customer", "customercode", "customername", "customerid", "party", "partyname", "buyer", "shipto", "soldto", "dealer", "distributor"];
export const QTY = ["qty", "quantity", "orderqty", "orderquantity", "salesqty", "qtysold", "soldqty", "billedqty", "invoicedqty", "unitssold", "soldunits", "weeklysoldunits", "salesunits", "demandqty", "forecastqty", "openqty", "shippedqty", "totalqty", "demand", "forecast", "sold", "sales", "volume", "units", "pieces", "pcs", "nos", "cases", "cartons", "boxes"];
export const STOCK = ["onhand", "onhandqty", "stockonhand", "stockqty", "sohqty", "soh", "closingqty", "closingstock", "closingbalance", "currentstock", "availableqty", "unrestricted", "inventory", "stock", "balance", "balanceqty"];
export const LEAD = ["leadtimedays", "leadtime", "supplierlt", "ltdays", "deliverydays", "deliverytime", "lt"];
export const UOM = ["uom", "baseuom", "unitofmeasure", "baseunit", "unit", "stockunit", "salesunit", "orderunit", "units"];
export const PACK = ["packsize", "unitsperpack", "unitspercase", "unitsperbox", "pcsperctn", "pcsperbox", "pcspercarton", "casepack", "cartonqty", "packqty"];
/** When a customer wants it, or a supplier delivers it. The day it was ordered is another date and never stands in. */
export const DUE = ["requesteddate", "deliverydate", "deliverby", "deliverbydate", "deliveryby", "duedate", "due", "requireddate", "requiredby", "requiredon", "needby", "needbydate", "wantedby", "wantedon", "expecteddate", "expecteddelivery", "expecteddeliverydate", "promiseddate", "promisedate", "committeddate", "commitmentdate", "confirmeddate", "arrivaldate", "eta", "etd", "shipdate", "shipby", "dispatchdate", "dispatchby"];
export const ORDERED = ["orderdate", "sodate", "podate", "ordered", "orderedon", "dateoforder", "createdon", "documentdate", "docdate", "bookingdate"];
export const PERIOD = [...["month", "week", "period"].flatMap((p) => ["", "of", "start", "starting", "startdate", "startingdate", "beginning", "commencing", "from", "date", "end", "ending", "enddate", "endingdate"].map((w) => p + w)),
  "wc", "forecastdate", "startdate", "startingdate"];
/** An order's quantity is what was ordered: what has been shipped of it is another number. */
export const ORDER_QTY = ["orderedqty", "orderedquantity", "qtyordered", "quantityordered", ...QTY.filter((w) => w !== "shippedqty")];
/** What is still to come or to go. Beside what was ordered, this is an order's quantity. */
export const OPEN_QTY = ["open", "pending", "balance", "bal", "outstanding", "remaining"].flatMap((w) => [`${w}qty`, `${w}quantity`, `qty${w}`, `quantity${w}`, `${w}orderqty`]);
const STILL = "(?:open|pending|balance|bal|outstanding|remaining)", COUNT = "(?:qty|quantity)", TO_COME = "(?:still|yet)?to(?:be)?(?:receive|come|arrive|deliver|dispatch|despatch|ship|supply|supplie)(?:e?d)?", NOT_COME = "(?:un|non|not(?:yet)?)(?:received|delivered|dispatched|despatched|shipped|supplied)";
// "Pending PO Qty", "Balance Qty to Receive", "Undelivered Qty" say by themselves that they count; "Pending" and "Yet to Receive" only by their cells
const OPEN_COUNT = new RegExp(`^(?:total|net)?(?:${STILL}(?:po|so|purchase|sales|orders?|line|item)*${COUNT}(?:${TO_COME})?|(?:${STILL}|${COUNT})?(?:${TO_COME}|${NOT_COME})${COUNT}|(?:po|so|order)?${COUNT}(?:${STILL}|${TO_COME}|${NOT_COME}|due)|due${COUNT})$`);
const OPEN_ALONE = new RegExp(`^(?:(?:po|so|order)?${STILL}(?:(?:on)?(?:po|so|order))?|${STILL}?${TO_COME}|${NOT_COME})(?:nos)?$`), OWED = /^(?:po|so|order)?(?:balance|bal|outstanding)(?:(?:on)?(?:po|so|order))?$/;
/** Is this the heading of what is still to come or to go? */
export const isOpen = (h: Heading): boolean => canCount(h) && (OPEN_QTY.some((w) => says(h, w)) || OPEN_COUNT.test(h.key));
/** Does this quantity's heading say it is what is still open? */
export const saysOpen = (h: Heading): boolean => isOpen(h) || OPEN_ALONE.test(h.key);
/** A cell of what is still open. Excel's accounting format shows nothing as "-", and people write "Nil". */
export const readOpen = (cell: string): number | null => (/^\s*(?:[-–—]+|nil|none|zero)\s*$/i.test(cell) ? 0 : readNumber(cell));
/** "Order Qty | Pending": the column with what is still open beside `qty`, when its heading names no quantity and its cells are
 *  part of what was ordered. One cell that is not is that row's own matter. -1 when they are words, or more than that, and
 *  for a "Balance" that can be money: in a list with money owed, or with more than was ordered in any row. */
export const openBeside = (heads: Heading[], rows: Grid, qty: number): number =>
  isOpen(heads[qty]) ? -1 : heads.findIndex((h, i) => {
    if (i === qty || !OPEN_ALONE.test(h.key) || !canCount(h)) return false;
    const owed = OWED.test(h.key) && !heads.some((x) => DONE_QTY.some((w) => says(x, w)));
    if (owed && heads.some((x) => isWorth(x) || x.words.some((w) => /^(paid|advance|payment)$/.test(w)))) return false;
    const said = rows.filter((r) => (r[i] ?? "").trim()).map((r) => [readOpen(r[i]), readNumber(r[qty] ?? "")] as const);
    const read = said.filter(([n]) => n !== null && n >= 0), some = read.filter(([n]) => n! > 0), over = some.filter(([n, all]) => all !== null && n! > all).length;
    return read.length > 0 && read.length * 2 >= said.length && over * 2 <= some.length && !(OWED.test(h.key) && over > 0);
  });
/** The column with what was ordered at first, in a list whose quantity is what is still open. */
export const orderedBeside = (heads: Heading[], qty: number): number =>
  saysOpen(heads[qty]) ? heads.findIndex((h, i) => i !== qty && h.unit?.name === heads[qty].unit?.name && ["orderedqty", "orderedquantity", "qtyordered", "quantityordered", "orderqty", "orderquantity", "qty", "quantity"].some((w) => says(h, w))) : -1;
/** What has already come of an order: the quantity beside it is what was ordered. */
export const COME_QTY = ["receivedqty", "qtyreceived", "received", "receivedquantity", "grnqty", "grqty", "grn", "goodsreceived", "inwardqty", "deliveredqty", "qtydelivered", "delivered", "deliveredquantity", "suppliedqty"];
/** And of a customer's order what has gone. What a supplier has shipped is still to come. */
export const SHIPPED_QTY = ["dispatched", "despatched", "shipped"].flatMap((w) => [`${w}qty`, `qty${w}`, `${w}quantity`, `quantity${w}`]);
export const DONE_QTY = [...COME_QTY, ...SHIPPED_QTY];
export const STATE = ["status", "orderstatus", "postatus", "sostatus", "linestatus", "deliverystatus"];
/** What is left of an order's quantity: that itself, or what was ordered less what has come. */
export const stillOpen = (qtyHeading: string, qty: number, done: number) => (/open|pending|bal|outstanding|remaining/.test(plain(qtyHeading)) || saysOpen(readHeading(qtyHeading)) ? qty : Math.max(0, +(qty - done).toFixed(6)));
/** Does a status say nothing more is to come? What a supplier has shipped still is, and a customer's order that is received or made has yet to go. */
export const isOver = (status: string, purchase: boolean) => {
  // an order, an advance or an invoice that is received, or goods that are made, have not come yet
  const t = status.toLowerCase().replace(/\b(?:(?:po|order|advance|invoice|payment)\s+received|(?:production|manufacturing|assembly|packing|work|job|payment)\s+completed?)\b/g, " ");
  // a customer's order is over when it is completed, not when only its production, packing or testing is
  if (!purchase && /^\W*(?:(?:so|sales|order|line|item|delivery|dispatch|shipment|supply|all|fully|100)\b\W*)*completed?\b[^a-z]*$/.test(t)) return true;
  return !/part|open|pending|await|progress|\bnot\b|\bun|\bto be\b/.test(t) && (purchase ? /\b(closed|cancel+ed|completed?|received|delivered|rejected|void)\b/ : /\b(closed|cancel+ed|delivered|dispatched|despatched|shipped|invoiced|billed)\b/).test(t);
};

const DAY = 864e5, dayText = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The days a total stands for when its date is under a heading such as "Week", "Week ending" or "Month starting". A
 *  heading like "Date" says nothing about it: null. */
export function periodUnder(heading: string, date: string): { start: string; days: number } | null {
  const m = /^(week|month|wc)(.*)$/.exec(plain(heading));
  if (!m || !PERIOD.includes(m[0])) return null;
  const at = Date.parse(date), ends = m[2].startsWith("end");
  if (m[1] !== "month") return { start: dayText(ends ? at - 6 * DAY : at), days: 7 };
  const d = new Date(at), first = ends ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, d.getUTCDate()) + DAY : at;
  // the last day of a month ends that month, and a plain "Month" is the one the date is in
  const own = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  if ((!ends && !/^(start|begin|commenc|from)/.test(m[2])) || (ends && at + DAY === next)) return { start: dayText(own), days: (next - own) / DAY };
  const f = new Date(first);
  return { start: dayText(first), days: ends ? (at - first) / DAY + 1 : (Date.UTC(f.getUTCFullYear(), f.getUTCMonth() + 1, f.getUTCDate()) - first) / DAY };
}
/** The heading, when these dates can be its weeks or months: “Month” over a row a week says nothing. */
export function periodHeading(heading: string, dates: string[]): string {
  const days = [...new Set(dates)].sort(), spans = days.map((d) => periodUnder(heading, d));
  return spans.every((x, i) => x && (i === 0 || x.start >= dayText(Date.parse(spans[i - 1]!.start) + spans[i - 1]!.days * DAY))) ? heading : "";
}
/** Whether dates come once a week, or once a month on the same day or its last: then each may be a whole period's total. */
export function rhythm(dates: string[]): "week" | "month" | null {
  const days = [...new Set(dates)].sort();
  if (days.length < 2) return null;
  const last = (d: string) => dayText(Date.parse(d) + DAY).endsWith("-01");
  const monthly = new Set(days.map((d) => d.slice(0, 7))).size === days.length && (days.every(last) || new Set(days.map((d) => d.slice(8))).size === 1);
  return monthly ? "month" : days.every((d) => (Date.parse(d) - Date.parse(days[0])) % (7 * DAY) === 0) ? "week" : null;
}
/** How many the quantities of a parts list are for. */
export const OUTPUT = ["makes", "batchsize", "batchqty", "batchquantity", "outputqty", "output", "baseqty", "basequantity", "standardbatch", "batchoutput", "yieldqty", "parentqty", "fgqty"];

/** Is this price what is left after the discount? "Net Rate" and "Price after discount" are; "Rate (net of GST)" only has the tax off. */
export const afterDiscount = (h: Heading): boolean => {
  const t = h.words.join(" ");
  return !/\bbefore\b.*\bdisc/.test(t) && (/\bdiscounted\b/.test(t) || /\b(after|nett?|less)\b.*\bdisc/.test(t) || /\bnett?\b(?! (of|gst|cgst|sgst|igst|vat|tax|taxes|duty|duties|cess|freight)\b)/.test(t));
};

/** The columns that say what a row is about: the item, the place, the customer, a recipe's product and its part. */
const NAMED = [ITEM, PLACE, PARTY, ["id", "code"], ["parent", "parentitem", "finishedproduct", "finishedgood", "fg", "assembly"],
  ["component", "componentitem", "componentname", "child", "childitem", "part", "partname", "rawmaterial", "input", "ingredient"]];

const QTY_PER = ["qtyper", "qtyperunit", "usage", "qty", "quantity"];

export const says = (h: Heading, word: string) => !!word && (h.full === word || h.key === word);

/** Merged cells: a parts list that names its product on the first row of each recipe only. The rows below are that
 *  product's, made at the same place. Where any product stands on two rows running the cells are not merged, and an empty one is a mistake. */
export const merged = (rows: Grid, product: number): boolean => rows.some((r) => !(r[product] ?? "").trim()) && !rows.some((r, i) => i > 0 && !!(r[product] ?? "").trim() && r[product].trim() === (rows[i - 1][product] ?? "").trim());
export function fillDown(grid: Grid, product: number, needs: number[], place = -1): Grid | null {
  const [head = [], ...rows] = grid, part = (r: string[]) => needs.every((k) => (r[k] ?? "").trim());
  if (!merged(rows, product)) return null;
  let last = "", at = "", filled = false;
  const out = rows.map((r) => {
    const own = (r[product] ?? "").trim();
    if (own) { last = r[product]; at = r[place] ?? ""; return r; }
    if (!last || !part(r)) return r;
    filled = true;
    const row = [...r]; row[product] = last;
    if (place >= 0 && !(r[place] ?? "").trim()) row[place] = at;
    return row;
  });
  return filled ? [head, ...out] : null;
}

// ---- the table inside a sheet --------------------------------------------------------------------------------------
export interface Table {
  /** Headings first. */
  grid: Grid;
  /** The line in the file of each row of the grid, the headings' own first. */
  lines: number[];
  /** Rows above the headings, and rows that only add up the others. */
  above: string[];
  /** The line of a row below the headings → the titles it stands under. A sheet can hold one recipe after the other. */
  under: Map<number, string[]>;
  totals: { line: number; why: string }[];
}

/** Find the headings (a report often has its name and dates above them) and leave out the rows that are totals. */
export function tableIn(grid: Grid, known: (heading: string) => boolean, product: (name: string) => boolean = () => false): Table {
  const line = (i: number) => lineOf(grid, i);
  // "Batch Size | 50 | Nos" are words of a heading with a number between them: a title in cells of its own
  const titled = (cells: string[]) => (cells.length <= 2 || (cells.length === 3 && readNumber(cells[1]) !== null && !!readUnit(cells[2]))) ? readBatch(cells.join(" ")) : null;
  const hits = (row: string[]) => (titled(row.filter((c) => c.trim())) ? 0 : row.filter((c) => c.trim() && readNumber(c) === null && (known(c) || readPeriod(c) !== null || readDate(c, true) !== null)).length);
  const first = grid.slice(0, 15).map(hits), most = Math.max(0, ...first);
  const head = first[0] >= 2 && first[0] * 2 >= most ? 0 : Math.max(0, most >= 2 ? first.findIndex((n) => n >= 2 && n * 2 >= most) : 0);
  const out: Table = { grid: [grid[head] ?? []], lines: [line(head)], above: grid.slice(0, head).map((r) => r.filter((c) => c.trim()).join(" ")), under: new Map(), totals: [] };
  const seen = new Set<string>(), heads = (grid[head] ?? []).map(readHeading);
  const names = NAMED.map((words) => heads.flatMap((h, i) => (words.some((w) => says(h, w)) ? [i] : [])));
  // what each column adds up to: all rows so far, and those since the last total
  const all: number[] = [], part: number[] = [], numbers = (row: string[]) => row.flatMap((c, k) => { const n = readNumber(c); return n === null ? [] : [[k, n] as const]; });
  const sum = (row: string[]) => numbers(row).some(([k, n]) => n !== 0 && [all[k], part[k]].some((s) => s !== undefined && Math.abs(s - n) < 0.005 * Math.abs(n)));
  let under = out.above;
  const top = (grid[head] ?? []).map(plain), wide = (grid[head] ?? []).filter((c) => c.trim()).length;
  // the column of the product a recipe is of
  const made = names[4][0] ?? names[0].find((i) => !names[5].includes(i)) ?? -1;
  const perQty = heads.flatMap((h, i) => (QTY_PER.some((w) => says(h, w)) ? [i] : []));
  let last = "";
  const same = (r: string[]) => top.every((h, k) => h === plain(r[k] ?? "")), body = made < 0 ? [] : grid.slice(head + 1).filter((r) => r.some((c) => c.trim()) && !same(r)), loose = body.length > 0 && merged(body, made);
  /** "Water Pump | 100 | Nos" in the part's column, right above the pump's own rows: its title and no part of the recipe
   *  above. With merged cells it can be such a part, so there the pump's quantities have to be for a hundred. */
  const isAbove = (batch: Batch, at: number, next: string): boolean => {
    if (!next || next === last || !countsIt(batch, next)) return false;
    if (!loose) return true;
    const from = grid.slice(at + 1).filter((r) => r.some((c) => c.trim()) && !same(r)), q = heads.findIndex((h) => QTY_PER.some((w) => says(h, w))), end = from.findIndex((r, k) => k > 0 && !!(r[made] ?? "").trim());
    const parts = (end < 0 ? from : from.slice(0, end)).map((r) => readNumber(r[q] ?? ""));
    return batch.qty >= 10 && parts.length > 0 && parts.every((n) => n !== null && n > 0 && Number.isInteger(+(n / batch.qty).toFixed(6)));
  };
  // "Water Pump | 100 | Nos" from the product's column on: its number stands in the part's column and its unit under the quantity, so it is no part
  const counts = (row: string[], part: number) => (row[made] ?? "").trim() !== "" && readNumber(row[part]) !== null && perQty.some((q) => q !== part && !!readUnit(row[q] ?? ""));
  grid.slice(head + 1).forEach((row, i) => {
    const cells = row.filter((c) => c.trim());
    if (!cells.length || same(row)) return;
    // the next recipe's own title, and its headings once more; only a parts list has recipes
    if (wide > 2 && names[names.length - 1].length) {
      // BOLT | 400 | Nos in the columns of a parts list is a part with how much there is of it, not a title in cells of its own
      const isPart = cells.length > 1 && names[5].includes(row.findIndex((c) => c.trim())), read = titled(cells), below = read?.last ? grid.slice(head + 2 + i).find((r) => r.filter((c) => c.trim()).length > 2 && !same(r)) : null;
      const title = isPart && read?.last && ((row[made] ?? "").trim() || !isAbove(read, head + 1 + i, (below?.[made] ?? "").trim())) ? null : read;
      // "PUMP - 100 Nos" is a title when the pump's parts follow, or those of another product than above: its rows may only
      // have codes. Between two rows of one recipe "Fasteners - 12 nos" is no title, and "BOLT | 12 nos" is a part
      const next = (below?.[made] ?? "").trim(), other = next && next !== last && names[5].every((k) => !(row[k] ?? "").trim() || cells.length === 1 || counts(row, k));
      if (title && (!title.last || other || below?.some((c) => countsIt(title, c)))) { under = [cells.join(" ")]; return; }
    }
    last = (row[made] ?? "").trim() || last;
    out.under.set(line(head + 1 + i), under);
    if (isTotalRow(row, (v, c) => seen.has(`${c}|${v.toLowerCase()}`), names, () => sum(row), product)) { part.length = 0; out.totals.push({ line: line(head + 1 + i), why: "a total of the rows above" }); return; }
    for (const [k, n] of numbers(row)) { all[k] = (all[k] ?? 0) + n; part[k] = (part[k] ?? 0) + n; }
    row.forEach((c, k) => seen.add(`${k}|${c.trim().toLowerCase()}`));
    out.grid.push(row); out.lines.push(line(head + 1 + i));
  });
  return out;
}

/** A sales sheet with the months (or weeks, or days) across the top: one row per product and customer, one column per
 *  period. Turned into one row per period with a date and a quantity; null when the grid isn't laid out that way. A
 *  column that adds the periods up is left out, or its sales would be counted twice. */
export function unpivotPeriods(grid: Grid, dayFirst: boolean, lines?: number[]): { grid: Grid; periods: number; lines: number[]; left: string[] } | null {
  const [header = [], ...body] = grid;
  const isPeriod = header.map((h) => !!h.trim() && (readPeriod(h) !== null || readDate(h, dayFirst) !== null));
  const n = isPeriod.filter(Boolean).length;
  if (n < 2) return null;
  const sums = header.map((h, i) => !isPeriod[i] && !!h.trim() && (isTotalHeading(h) || QTY.includes(readHeading(h).key) || isWorth(readHeading(h))));
  const keep = header.map((_, i) => i).filter((i) => !isPeriod[i] && !sums[i]);
  const out: Grid = [[...keep.map((i) => header[i]), "date", "qty"]], at = [lines?.[0] ?? 1];
  body.forEach((row, r) => {
    header.forEach((h, i) => {
      if (!isPeriod[i]) return;
      const q = (row[i] ?? "").trim();
      if (q === "") return;
      out.push([...keep.map((k) => row[k] ?? ""), h, q]);
      at.push(lines?.[r + 1] ?? r + 2);
    });
  });
  return { grid: out, periods: n, lines: at, left: header.filter((_, i) => sums[i]) };
}
