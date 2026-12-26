// The headings planners' files use, and how a sheet becomes a plain table: title rows above the headings and total rows
// are taken off, months across the top become rows. Both ways in read their files here: "Bring in files" (workbook.ts)
// and a table's upload (importer.ts).
import { isTotalHeading, isTotalRow, isWorth, plain, readBatch, readDate, readHeading, readNumber, readPeriod, type Heading } from "../../../../server/cells";
import { lineOf, type Grid } from "./tabular";

export { callsIt, canCount, roughly, FAR_MORE, titleFits, isWorth, plain, readBatch, readDate, readHeading, readNumber, readPeriod, readShare, readUnit, unitsIn, type Heading, type Unit } from "../../../../server/cells";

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
/** How many the quantities of a parts list are for. */
export const OUTPUT = ["makes", "batchsize", "batchqty", "batchquantity", "outputqty", "output", "baseqty", "basequantity", "standardbatch", "batchoutput", "yieldqty", "parentqty", "fgqty"];

/** The columns that say what a row is about: the item, the place, the customer, a recipe's product and its part. */
const NAMED = [ITEM, PLACE, PARTY, ["id", "code"], ["parent", "parentitem", "finishedproduct", "finishedgood", "fg", "assembly"],
  ["component", "componentitem", "componentname", "child", "childitem", "part", "partname", "rawmaterial", "input", "ingredient"]];

export const says = (h: Heading, word: string) => !!word && (h.full === word || h.key === word);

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
export function tableIn(grid: Grid, known: (heading: string) => boolean): Table {
  const line = (i: number) => lineOf(grid, i);
  const hits = (row: string[]) => row.filter((c) => c.trim() && readNumber(c) === null && (known(c) || readPeriod(c) !== null || readDate(c, true) !== null)).length;
  const first = grid.slice(0, 15).map(hits), most = Math.max(0, ...first);
  const head = first[0] >= 2 && first[0] * 2 >= most ? 0 : Math.max(0, most >= 2 ? first.findIndex((n) => n >= 2 && n * 2 >= most) : 0);
  const out: Table = { grid: [grid[head] ?? []], lines: [line(head)], above: grid.slice(0, head).map((r) => r.filter((c) => c.trim()).join(" ")), under: new Map(), totals: [] };
  const seen = new Set<string>(), heads = (grid[head] ?? []).map(readHeading);
  const names = NAMED.map((words) => heads.flatMap((h, i) => (words.some((w) => says(h, w)) ? [i] : [])));
  let under = out.above;
  const top = (grid[head] ?? []).map(plain), wide = (grid[head] ?? []).filter((c) => c.trim()).length;
  grid.slice(head + 1).forEach((row, i) => {
    const cells = row.filter((c) => c.trim());
    if (!cells.length || top.every((h, k) => h === plain(row[k] ?? ""))) return;
    // the next recipe's own title, and its headings once more
    if (wide > 2 && cells.length <= 2 && readBatch(cells.join(" "))) { under = [cells.join(" ")]; return; }
    out.under.set(line(head + 1 + i), under);
    if (isTotalRow(row, (v, c) => seen.has(`${c}|${v.toLowerCase()}`), names)) { out.totals.push({ line: line(head + 1 + i), why: "a total of the rows above" }); return; }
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
