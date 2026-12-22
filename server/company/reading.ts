/**
 * Reading what another system exported: CSV (comma, semicolon, tab or bar), JSON, Tally XML or a Shopify answer, into
 * rows named by the fields here. Columns are recognised by their names, or named by a mapping. A cell that cannot be
 * read stays as it was written, so the row is refused with it rather than taken as 0 or today.
 */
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

/** 1,500 · 1,50,000 · 1.234,5 · 12,5 · 40- (as SAP writes a minus). Anything else is not a number. */
export function readNumber(text: string): number | null {
  let s = text.trim().replace(/[\s\u00a0]/g, "");
  if (/^\d.*-$/.test(s)) s = `-${s.slice(0, -1)}`;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (/^-?[1-9]\d{0,2}(,\d{2,3})*,\d{3}(\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ""));
  if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(s) || /^-?\d{1,3}(\.\d{3}){2,}$/.test(s) || /^-?\d+,\d+$/.test(s)) return Number(s.replace(/\./g, "").replace(",", "."));
  return null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const iso = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
};
const year = (s: string) => (s.length <= 2 ? 2000 + Number(s) : Number(s));
export function readDate(text: string, dayFirst: boolean): string | null {
  const s = text.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(s) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})$/.exec(s);
  if (m) return dayFirst ? iso(year(m[3]), +m[2], +m[1]) : iso(year(m[3]), +m[1], +m[2]);
  m = /^(\d{1,2})[ ./-]([A-Za-z]{3})[a-z]*[ ./-](\d{4}|\d{2})$/.exec(s);
  return m && MONTHS.includes(m[2].toLowerCase()) ? iso(year(m[3]), MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]) : null;
}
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
  return iso(year(at("Y") || at("y")), month, Number(at("d")));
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

/** A Tally Prime export: closing stock per item and godown, or one row per item line of each voucher. What the export
 *  does not say (the place, a date) stays empty, so the row is refused instead of being given one. */
export function parseTallyXmlImport(xml: string): { kind: "stock" | "orders"; rows: Row[] } {
  const plain = (s: string | undefined) => (s ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();
  const blocks = (src: string, tag: string) => src.match(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}>`, "gi")) ?? [];
  const tag = (src: string, name: string) => plain(new RegExp(`<${name}\\b[^>]*>([^<]*)</${name}>`, "i").exec(src)?.[1]);
  /** "1,500 Nos" → 1500 */
  const quantity = (s: string) => readNumber(/-?[\d.,]*\d/.exec(s)?.[0] ?? "") ?? s;
  const stock = blocks(xml, "STOCKITEM");
  if (stock.length) return {
    kind: "stock",
    rows: stock.map((b) => ({ product: plain(/\bNAME="([^"]*)"/i.exec(b)?.[1]) || tag(b, "NAME"), qty: quantity(tag(b, "CLOSINGBALANCE") || "0"), location: tag(b, "GODOWNNAME") }))
      .filter((r) => r.product).map(({ location, ...r }) => (location ? { ...r, location } : r)),
  };
  const rows = blocks(xml, "VOUCHER").flatMap((v) => {
    const raw = tag(v, "DATE");
    return blocks(v, "ALLINVENTORYENTRIES\\.LIST").map((l) => ({ number: tag(v, "VOUCHERNUMBER"), customer: tag(v, "PARTYLEDGERNAME"), product: tag(l, "STOCKITEMNAME"),
      date: readDate(raw, true) ?? raw, qty: quantity(tag(l, "ACTUALQTY") || tag(l, "BILLEDQTY")) })).filter((r) => r.product);
  });
  return { kind: "orders", rows };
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
  const items = m?.items ? dig(data, m.items) : Array.isArray(data) ? data : isRow(data) ? data[key] ?? data[key.replace("records", kind.slice(8))] ?? data.items : null;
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
  if (field === "action") return ACTIONS[norm(v)] ?? v;
  return v;
}

/** One row per record, named by the fields of its kind. */
export function rowsFor(kind: string, records: Row[], m: Mapping | null, dayFirst: boolean): Row[] {
  const list = kind.startsWith("records:") ? kind.slice(8) : null;
  if (!KINDS.includes(kind)) throw new Refused(`An import is one of ${KINDS.join(", ")}.`, 422);
  const fields = FIELDS[kind] ?? [];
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
        if (f.values) v = f.values[String(v).trim()] ?? f.values["*"] ?? v;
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
