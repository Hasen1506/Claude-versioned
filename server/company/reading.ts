/**
 * Reading what another system exported: CSV (comma, semicolon, tab or bar), JSON, Tally XML or a Shopify answer, into
 * rows named by the fields here. Columns are recognised by their names, or named by a mapping. A cell that cannot be
 * read stays as it was written, so the row is refused with it rather than taken as 0 or today.
 */
import { isoDate, readDate, readNumber } from "../cells.ts";
import { shapeErrors } from "../checkShape.ts";
import { Refused } from "../refused.ts";
import { RECORD_LISTS, type Row } from "./incoming.ts";

export const KINDS = ["orders", "stock", "postings", ...RECORD_LISTS.map((l) => `records:${l}`)];
export const FIELDS: Record<string, string[]> = {
  orders: ["number", "customer", "order_date", "customer_ref", "product", "qty", "date", "price", "cancelled", "note"],
  stock: ["location", "product", "qty"],
  postings: ["ref", "action", "number", "qty", "date", "final", "location", "product", "note"],
};
const NAMES: Record<string, string[]> = {
  location: ["location", "place", "plant", "site", "warehouse", "godown", "werk", "storagelocation", "loc"],
  product: ["product", "material", "item", "sku", "article", "matnr", "productid", "itemcode"],
  qty: ["qty", "quantity", "onhand", "closingqty", "stock", "unrestricted", "labst", "menge"],
  number: ["number", "order", "ordernumber", "salesorder", "orderno", "vbeln", "documentnumber", "id"],
  customer: ["customer", "soldto", "shipto", "customerid", "kunnr", "party"],
  order_date: ["orderdate", "documentdate", "created"], customer_ref: ["customerref", "customerpo", "ponumber", "bstkd"],
  date: ["date", "deliverydate", "wanted", "wantedon", "requesteddate", "postingdate", "due", "duedate"],
  price: ["price", "netprice", "unitprice", "rate"], cancelled: ["cancelled", "canceled", "deleted"],
  ref: ["ref", "document", "materialdocument", "mblnr", "reference", "docno", "id"],
  action: ["action", "kind", "movement", "movementtype", "type"], final: ["final", "complete", "last"], note: ["note", "text", "comment"],
};
const ACTIONS: Record<string, string> = { "101": "receive", gr: "receive", receipt: "receive", receive: "receive", goodsreceipt: "receive", "601": "deliver", sale: "deliver",
  deliver: "deliver", delivery: "deliver", issue: "deliver", "641": "ship", "351": "ship", ship: "ship", shipment: "ship", transfer: "ship", "551": "scrap", scrap: "scrap" };

export interface FieldMap { source?: string; value?: string | number | boolean | null; values?: Record<string, string>; factor?: number | null; date_format?: string }
export interface Mapping { items?: string; each?: string; fields?: Record<string, FieldMap> }

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const isRow = (x: unknown): x is Row => x !== null && typeof x === "object" && !Array.isArray(x);

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const year = (s: string) => (s.length <= 2 ? 2000 + Number(s) : Number(s));
/** A date written in a named way (%d-%b-%Y). */
function dateAs(text: string, format: string): string | null {
  const order: string[] = [];
  const pattern = format.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%([dmbyY])/g, (_, c: string) => {
    order.push(c);
    return c === "b" ? "([A-Za-z]{3})" : c === "Y" ? "(\\d{4})" : "(\\d{1,2})";
  });
  const m = new RegExp(`^${pattern}$`).exec(text.trim());
  if (!m) return null;
  const at = (c: string) => (order.includes(c) ? m[order.indexOf(c) + 1] : "");
  const month = at("b") ? MONTHS.indexOf(at("b").toLowerCase()) + 1 : Number(at("m"));
  return isoDate(year(at("Y") || at("y")), month, Number(at("d")));
}

/** CSV with quoted cells: a quote doubled inside one is a quote, and a comma or line break inside one is text. */
export function readGrid(text: string): string[][] {
  const src = text.replace(/^\ufeff/, "");
  const first = src.split(/\r?\n/, 1)[0];
  const sep = [",", ";", "\t", "|"].reduce((a, b) => (first.split(b).length > first.split(a).length ? b : a));
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const endCell = () => { row.push(cell); cell = ""; };
  const endRow = () => { endCell(); if (row.some((x) => x.trim())) rows.push(row); row = []; };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) { if (ch !== '"') cell += ch; else if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (ch === '"' && !cell.trim()) { quoted = true; cell = ""; }
    else if (ch === sep) endCell();
    else if (ch === "\n") endRow();
    else if (ch !== "\r") cell += ch;
  }
  if (quoted) throw new Refused("The file can't be read as CSV: a quoted cell is never closed.", 422);
  endRow();
  return rows;
}

export function dig(obj: unknown, path: string): unknown {
  for (const part of path ? path.split(".") : []) {
    if (Array.isArray(obj)) obj = obj.at(/^-?\d+$/.test(part) ? Number(part) : obj.length);
    else if (isRow(obj) && Object.hasOwn(obj, part)) obj = obj[part];
    else return undefined;
  }
  return obj;
}
const pick = (r: Row, source: string) => {
  if (Object.hasOwn(r, source)) return r[source];
  const v = dig(r, source);
  if (v !== undefined && v !== null) return v;
  const k = Object.keys(r).find((x) => norm(x) === norm(source));
  return k === undefined ? undefined : r[k];
};

const isSpace = (ch: string) => ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f";
const isBoundary = (ch: string | undefined) => ch === undefined || ch === ">" || ch === "/" || isSpace(ch);
function lowerAscii(s: string): string {
  const low = s.toLowerCase();
  return low.length === s.length ? low : s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

function skipSpecial(src: string, lt: number): number | null {
  if (src.startsWith("<!--", lt)) {
    const end = src.indexOf("-->", lt + 4);
    return end < 0 ? src.length : end + 3;
  }
  if (src.startsWith("<![CDATA[", lt)) {
    const end = src.indexOf("]]>", lt + 9);
    return end < 0 ? src.length : end + 3;
  }
  if (src.startsWith("<?", lt)) {
    const end = src.indexOf("?>", lt + 2);
    return end < 0 ? src.length : end + 2;
  }
  return null;
}

function findTagEnd(src: string, from: number): { end: number; selfClosing: boolean } | null {
  let i = from;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const close = src.indexOf(ch, i + 1);
      if (close < 0) return null;
      i = close + 1;
      continue;
    }
    if (ch === ">") {
      let k = i - 1;
      while (k >= from && isSpace(src[k])) k--;
      return { end: i, selfClosing: src[k] === "/" };
    }
    i++;
  }
  return null;
}

function findCloseTag(lower: string, closeNeedle: string, from: number): { start: number; end: number } | null {
  let search = from;
  while (search < lower.length) {
    const idx = lower.indexOf(closeNeedle, search);
    if (idx < 0) return null;
    let p = idx + closeNeedle.length;
    while (p < lower.length && isSpace(lower[p])) p++;
    if (lower[p] === ">") return { start: idx, end: p };
    search = idx + closeNeedle.length;
  }
  return null;
}

function xmlBlocks(src: string, tagName: string): { attrs: string; body: string }[] {
  const lower = lowerAscii(src);
  const openNeedle = `<${tagName.toLowerCase()}`;
  const closeNeedle = `</${tagName.toLowerCase()}`;
  const out: { attrs: string; body: string }[] = [];
  let cursor = 0;
  while (cursor < src.length) {
    const lt = src.indexOf("<", cursor);
    if (lt < 0) break;
    const special = skipSpecial(src, lt);
    if (special !== null) { cursor = special; continue; }
    if (!lower.startsWith(openNeedle, lt) || !isBoundary(lower[lt + openNeedle.length])) { cursor = lt + 1; continue; }
    const openEnd = findTagEnd(src, lt + openNeedle.length);
    if (!openEnd) break;
    if (openEnd.selfClosing) { cursor = openEnd.end + 1; continue; }
    const close = findCloseTag(lower, closeNeedle, openEnd.end + 1);
    if (!close) break; // No closing tag remains anywhere in `src`.
    out.push({ attrs: src.slice(lt + openNeedle.length, openEnd.end), body: src.slice(openEnd.end + 1, close.start) });
    cursor = close.end + 1;
  }
  return out;
}

function xmlTag(src: string, name: string): string {
  const lower = lowerAscii(src);
  const openNeedle = `<${name.toLowerCase()}`;
  const closeNeedle = `</${name.toLowerCase()}`;
  let cursor = 0;
  while (cursor < src.length) {
    const lt = src.indexOf("<", cursor);
    if (lt < 0) break;
    const special = skipSpecial(src, lt);
    if (special !== null) { cursor = special; continue; }
    if (!lower.startsWith(openNeedle, lt) || !isBoundary(lower[lt + openNeedle.length])) { cursor = lt + 1; continue; }
    const openEnd = findTagEnd(src, lt + openNeedle.length);
    if (!openEnd) return "";
    if (openEnd.selfClosing) { cursor = openEnd.end + 1; continue; }
    const nextLt = src.indexOf("<", openEnd.end + 1);
    if (nextLt < 0) return "";
    if (lower.startsWith(closeNeedle, nextLt)) {
      let p = nextLt + closeNeedle.length;
      while (p < lower.length && isSpace(lower[p])) p++;
      if (lower[p] === ">") return src.slice(openEnd.end + 1, nextLt);
    }
    cursor = nextLt;
  }
  return "";
}

function xmlAttr(attrs: string, name: string): string {
  const want = name.toLowerCase();
  let i = 0;
  while (i < attrs.length) {
    while (i < attrs.length && isSpace(attrs[i])) i++;
    const keyStart = i;
    while (i < attrs.length && !isSpace(attrs[i]) && attrs[i] !== "=" && attrs[i] !== "/" && attrs[i] !== ">") i++;
    const key = attrs.slice(keyStart, i).toLowerCase();
    while (i < attrs.length && isSpace(attrs[i])) i++;
    if (attrs[i] !== "=") { if (i === keyStart) i++; continue; }
    i++;
    while (i < attrs.length && isSpace(attrs[i])) i++;
    const q = attrs[i];
    if (q === '"' || q === "'") {
      const end = attrs.indexOf(q, i + 1);
      if (end < 0) return "";
      if (key === want) return attrs.slice(i + 1, end);
      i = end + 1;
    } else {
      const valStart = i;
      while (i < attrs.length && !isSpace(attrs[i]) && attrs[i] !== ">") i++;
      if (key === want) return attrs.slice(valStart, i);
    }
  }
  return "";
}

function scanNumber(s: string): string {
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if ((ch >= "0" && ch <= "9") || ch === "-") {
      const start = i;
      if (ch === "-") i++;
      let lastDigit = -1;
      while (i < s.length) {
        const c = s[i];
        if (c >= "0" && c <= "9") lastDigit = i;
        else if (c !== "." && c !== ",") break;
        i++;
      }
      if (lastDigit >= 0) return s.slice(start, lastDigit + 1);
    } else i++;
  }
  return "";
}

/** A Tally Prime export: closing stock per item and godown, or one row per item line of each voucher. What the export
 *  does not say (the place, a date) stays empty, so the row is refused instead of being given one. */
export function parseTallyXmlImport(xml: string): { kind: "stock" | "orders"; rows: Row[] } {
  const plain = (s: string | undefined) => (s ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();
  const tag = (src: string, name: string) => plain(xmlTag(src, name));
  /** "1,500 Nos" → 1500 */
  const quantity = (s: string) => readNumber(scanNumber(s)) ?? s;
  const stock = xmlBlocks(xml, "STOCKITEM");
  if (stock.length) return {
    kind: "stock",
    rows: stock.map((b) => ({ product: plain(xmlAttr(b.attrs, "NAME")) || tag(b.body, "NAME"), qty: quantity(tag(b.body, "CLOSINGBALANCE") || "0"), location: tag(b.body, "GODOWNNAME") }))
      .filter((r) => r.product).map(({ location, ...r }) => (location ? { ...r, location } : r)),
  };
  const rows = xmlBlocks(xml, "VOUCHER").flatMap((v) => {
    const raw = tag(v.body, "DATE");
    return xmlBlocks(v.body, "ALLINVENTORYENTRIES.LIST").map((l) => ({ number: tag(v.body, "VOUCHERNUMBER"), customer: tag(v.body, "PARTYLEDGERNAME"), product: tag(l.body, "STOCKITEMNAME"),
      date: readDate(raw, true) ?? raw, qty: quantity(tag(l.body, "ACTUALQTY") || tag(l.body, "BILLEDQTY")) })).filter((r) => r.product);
  });
  return { kind: "orders", rows };
}

export interface TallyAmount { qty: number | null; unit: string; said: string }
export interface TallyItem extends TallyAmount { name: string }
export interface TallySale extends TallyAmount { voucher: string; date: string; customer: string; item: string; cancelled: boolean }
/** " 1,500 Nos" is 1,500 of Nos; "24 Nos (2 Box)" too. "2 Box 5 Nos" is two amounts in one, and is no number here. */
function tallyAmount(said: string): TallyAmount {
  const m = /^(-?)\s*([\d,]+(?:\.\d+)?)\s*([^\d(=]*?)\s*(?:[(=].*)?$/.exec(said);
  if (!said) return { qty: 0, unit: "", said };
  return m ? { qty: (m[1] ? -1 : 1) * Number(m[2].replace(/,/g, "")), unit: m[3].trim(), said } : { qty: null, unit: "", said };
}
const NON_SALE_VOUCHER = /\b(order|quotation|pro ?forma|delivery ?note|receipt ?note|material (?:in|out)|stock ?journal|physical ?stock|rejection (?:in|out)|purchase|debit ?note|credit ?note|journal|payment|receipt|contra|memorandum|reversing)\b/i;
/** What Tally answers over its own port (`scp/web/public/tally-link.ps1` asks): stock items with their closing balance, or
 *  sales vouchers. An answer that is an error, or is none of these, is refused instead of being read as "nothing". */
export function tallyAnswer(xml: string): { items: TallyItem[]; sales: TallySale[] } {
  const fromCode = (cp: number) => (cp === 9 || cp === 10 || cp === 13 ? " " : cp < 32 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "" : String.fromCodePoint(cp));
  const plain = (s: string | undefined) => (s ?? "").replace(/&#x([0-9a-fA-F]+);/g, (_, h) => fromCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_, n) => fromCode(Number(n))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const tag = (src: string, name: string) => plain(xmlTag(src, name)), is = (src: string, name: string) => /^yes$/i.test(tag(src, name));
  const wrong = tag(xml, "LINEERROR");
  if (wrong) throw new Refused(`Tally answered: ${wrong.slice(0, 200)}`, 422);
  if (!/<ENVELOPE[\s>]/i.test(xml) || /^0$/.test(tag(xml, "STATUS"))) throw new Refused(`Tally did not give its list: ${plain(xml.replace(/<[^>]*>/g, " ")).slice(0, 200) || "the answer is empty"}.`, 422);
  return {
    items: xmlBlocks(xml, "STOCKITEM").map((b) => ({ name: plain(xmlAttr(b.attrs, "NAME")) || tag(b.body, "NAME"), ...tallyAmount(tag(b.body, "CLOSINGBALANCE")) })).filter((x) => x.name),
    sales: xmlBlocks(xml, "VOUCHER").filter((v) => !is(v.body, "ISOPTIONAL") && !is(v.body, "ISDELETED") && !NON_SALE_VOUCHER.test(tag(v.body, "VOUCHERTYPENAME") || plain(xmlAttr(v.attrs, "VCHTYPE")))).flatMap((v) => {
      const all = xmlBlocks(v.body, "ALLINVENTORYENTRIES.LIST"), lines = all.length ? all : xmlBlocks(v.body, "INVENTORYENTRIES.LIST"), raw = tag(v.body, "DATE");
      // goods that come in (a purchase) are marked so, and are no sale
      return lines.filter((l) => !is(l.body, "ISDEEMEDPOSITIVE")).map((l) => ({ voucher: tag(v.body, "VOUCHERNUMBER"), date: /^\d{8}$/.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}` : readDate(raw, true) ?? raw,
        customer: tag(v.body, "PARTYLEDGERNAME") || tag(v.body, "PARTYNAME"), item: tag(l.body, "STOCKITEMNAME"), cancelled: is(v.body, "ISCANCELLED"), ...tallyAmount(tag(l.body, "ACTUALQTY") || tag(l.body, "BILLEDQTY")) })).filter((r) => r.item);
    }),
  };
}

/** Shopify's orders.json: one row per line. The customer (the place the shop's orders are delivered from here) is set by
 *  a mapping: Shopify does not know it. */
export function normalizeShopifyOrders(payload: unknown): Row[] {
  const orders = isRow(payload) && Array.isArray(payload.orders) ? payload.orders.filter(isRow) : [];
  return orders.flatMap((o) => (Array.isArray(o.line_items) ? o.line_items.filter(isRow) : []).map((l) => {
    const price = l.price === undefined || l.price === null ? null : readNumber(String(l.price));
    return { number: String(o.name ?? o.id ?? "").replace(/^#/, ""), customer_ref: String(o.name ?? ""), order_date: String(o.created_at ?? "").slice(0, 10), date: String(o.created_at ?? "").slice(0, 10),
      product: String(l.sku ?? "").trim(), qty: l.quantity, ...(price === null ? {} : { price }), ...(o.cancelled_at ? { cancelled: true } : {}) };
  }));
}

/** The records a file or answer holds, before their columns are named. */
export function recordsIn(text: string, format: string, kind: string, m: Mapping | null): Row[] {
  const src = text.replace(/^\ufeff/, "").trim();
  if (!src) return [];
  if (src.startsWith("<")) {
    const t = parseTallyXmlImport(src);
    if (!t.rows.length) throw new Refused("The file is XML, but not a Tally list of stock items or vouchers.", 422);
    if (t.kind !== kind) throw new Refused(`The file holds ${t.kind}, and this import reads ${kind}.`, 422);
    return t.rows;
  }
  if (format !== "json") {
    const [head, ...rows] = readGrid(src);
    return rows.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? "").trim()]).filter(([h]) => h)));
  }
  let data: unknown;
  try { data = JSON.parse(src); } catch { throw new Refused("The file is not JSON.", 422); }
  if (!m?.items && kind === "orders" && isRow(data) && Array.isArray(data.orders) && data.orders.some((o) => isRow(o) && Array.isArray(o.line_items))) return normalizeShopifyOrders(data);
  const key = kind.startsWith("records:") ? "records" : kind;
  const altKey = key.replace("records", kind.slice(8));
  const own = (obj: Row, k: string) => (Object.hasOwn(obj, k) ? obj[k] : undefined);
  const items = m?.items ? dig(data, m.items) : Array.isArray(data) ? data : isRow(data) ? own(data, key) ?? own(data, altKey) ?? own(data, "items") : null;
  if (!Array.isArray(items) || !items.every(isRow)) throw new Refused(m?.items ? `The answer has no list of records at “${m.items}”.` : `The file is not a list of records: a JSON list, or an object with “${key}”: [ … ].`, 422);
  return items;
}

export function columnsOf(rows: Row[], each = ""): string[] {
  const out = new Set<string>();
  const walk = (x: unknown, path: string, depth: number) => {
    if (out.size >= 80) return;
    if (isRow(x) && depth < 4) for (const [k, v] of Object.entries(x)) walk(v, path ? `${path}.${k}` : k, depth + 1);
    else if (Array.isArray(x) && x.length && depth < 4) walk(x[0], `${path}.0`, depth + 1);
    else if (path) out.add(path);
  };
  for (const r of rows.slice(0, 5)) {
    walk(r, "", 0);
    const inner = each ? dig(r, each) : null;
    if (Array.isArray(inner)) for (const el of inner.slice(0, 3)) walk(el, "line", 1);
  }
  return [...out];
}

function cell(field: string, v: unknown, dayFirst: boolean): unknown {
  if (typeof v !== "string") return v;
  if (field === "date" || field === "order_date") return readDate(v, dayFirst) ?? v;
  if (field === "qty" || field === "price") return v.trim() === "" ? v : readNumber(v) ?? v;
  if (field === "cancelled" || field === "final") return /^(1|x|yes|y|true|ja)$/i.test(v.trim());
  if (field === "action") {
    const k = norm(v);
    return Object.hasOwn(ACTIONS, k) ? ACTIONS[k] : v;
  }
  return v;
}

/** One row per record, named by the fields of its kind. */
export function rowsFor(kind: string, records: Row[], m: Mapping | null, dayFirst: boolean): Row[] {
  const list = kind.startsWith("records:") ? kind.slice(8) : null;
  if (!KINDS.includes(kind)) throw new Refused(`An import is one of ${KINDS.join(", ")}.`, 422);
  const fields = Object.hasOwn(FIELDS, kind) ? FIELDS[kind] : [];
  const mapped = Object.entries(m?.fields ?? {});
  if (!list) for (const [f] of mapped) if (!fields.includes(f)) throw new Refused(`“${f}” is not a field of ${kind}. It is one of ${fields.join(", ")}.`, 422);
  const put = (row: Row, target: string, v: unknown) => {
    const path = list ? target.split(".") : [target];
    if (path.some((p) => p === "__proto__" || p === "constructor" || p === "prototype")) throw new Refused(`“${target}” is not a field.`, 422);
    let at = row;
    for (const p of path.slice(0, -1)) at = (isRow(at[p]) ? at[p] : (at[p] = {})) as Row;
    at[path.at(-1)!] = v;
  };
  if (mapped.length) return records.flatMap((r) => {
    const inner = m?.each ? dig(r, m.each) : null;
    const from: Row[] = Array.isArray(inner) && inner.length ? inner.map((line) => ({ ...r, line })) : [r];
    return from.map((src) => {
      const row: Row = {};
      for (const [target, f] of mapped) {
        let v = f.source ? pick(src, f.source) : undefined;
        if (typeof v === "string") v = v.trim();
        if (v === undefined || v === null || v === "") v = f.value;
        if (v === undefined || v === null || v === "") continue;
        if (f.values) {
          const vk = String(v).trim();
          v = Object.hasOwn(f.values, vk) ? f.values[vk] : Object.hasOwn(f.values, "*") ? f.values["*"] : v;
        }
        v = f.date_format && typeof v === "string" ? dateAs(v, f.date_format) ?? v : cell(target.split(".").at(-1)!, v, dayFirst);
        if (typeof f.factor === "number" && typeof v === "string") v = readNumber(v) ?? v;
        put(row, target, typeof f.factor === "number" && typeof v === "number" ? v * f.factor : v);
      }
      return row;
    });
  });
  if (list) return records.map((r) => {
    const row: Row = {};
    for (const [k, v] of Object.entries(r)) if (v !== "" && v !== null) put(row, k.trim(), typeof v === "string" && /\d[./-]\d/.test(v) && !/^-?[\d.,]+$/.test(v) ? readDate(v, dayFirst) ?? v : v);
    return typed(list, row);
  });
  const known = new Set(records.flatMap((r) => Object.keys(r)));
  const taken = new Set<string>(), named = new Map<string, string>();
  for (const f of fields) {
    const col = [...known].find((k) => !taken.has(k) && k === f) ?? NAMES[f]?.map((s) => [...known].find((k) => !taken.has(k) && norm(k) === s)).find(Boolean);
    if (col) { taken.add(col); named.set(f, col); }
  }
  return records.map((r) => {
    const row: Row = Object.fromEntries([...named].filter(([, col]) => r[col] !== undefined && r[col] !== "" && r[col] !== null).map(([f, col]) => [f, cell(f, r[col], dayFirst)]));
    if (kind === "orders" && Array.isArray(r.lines)) row.lines = r.lines;
    return row;
  });
}

/** A file's cells are all text: where the field wants a number or yes/no, the text is read as one. */
function typed(list: string, row: Row): Row {
  for (const { loc } of shapeErrors({ settings: { planning_start: "2026-01-05" }, [list]: [row] })) {
    const path = loc.slice(2), last = path.at(-1);
    const at = loc[0] === list ? dig(row, path.slice(0, -1).join(".")) : null;
    if (!isRow(at) || last === undefined || typeof at[last] !== "string") continue;
    const s = (at[last] as string).trim();
    at[last] = readNumber(s) ?? (/^(true|yes)$/i.test(s) ? true : /^(false|no)$/i.test(s) ? false : s);
  }
  return row;
}
