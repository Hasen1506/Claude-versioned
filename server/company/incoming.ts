/**
 * What another system sends to a company (customer orders, stock, goods movements, master data) and the orders it takes
 * back. Pure: each function takes the data and the items and gives back the changed data and one result per item. An
 * item the data does not allow is refused with the reason; the others are still taken. Rules as in the Python
 * engine's scp/connect/erp.py.
 */
import crypto from "node:crypto";
import { KEYS } from "../../scp/web/src/lib/patch.ts";
import { postActual } from "../engine/execution.ts";
import { sellingPriceOf } from "../engine/core.ts";
import { shapeErrors } from "../checkShape.ts";
import { validateDataset } from "../engine/validate.ts";
import { Refused } from "../refused.ts";
import { deliveredOn as delivered, nextOrder } from "../engine/orders.ts";
import type { Dataset } from "../types.ts";

export type Row = Record<string, unknown>;
export interface ItemResult { ref: string; status: "applied" | "unchanged" | "duplicate" | "refused"; message: string; id: string | null }
export interface Taken { dataset: Dataset; items: ItemResult[] }

const EPS = 1e-6;
const str = (x: unknown) => (typeof x === "string" ? x.trim() : typeof x === "number" ? String(x) : "");
const n = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 3 });
const isDate = (x: unknown): x is string => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(Date.parse(x)) && new Date(x).toISOString().startsWith(x);
const given = (x: unknown) => x !== undefined && x !== null && x !== "";
const no = (message: string): never => { throw new Refused(message); };

/** A number as sent: refused when it is there and is not one ("abc", NaN), never read as 0. */
function num(x: unknown, what: string): number | null {
  if (!given(x)) return null;
  const v = typeof x === "number" ? x : typeof x === "string" && /^-?\d+(\.\d+)?$/.test(x.trim()) ? Number(x) : NaN;
  return Number.isFinite(v) ? v : no(`${what} “${String(x)}” is not a number`);
}
function day(x: unknown, what: string): string | null {
  if (!given(x)) return null;
  const s = typeof x === "string" ? x.slice(0, 10) : x;
  return isDate(s) ? s : no(`${what} “${String(x)}” is not a date (2026-03-31)`);
}
const yes = (x: unknown) => x === true || /^(true|yes|y|1|x)$/i.test(str(x));

/** Each item on its own: what one refuses leaves the others as they were. */
function each<T>(ds: Dataset, items: T[], ref: (x: T, i: number) => string, take: (ds: Dataset, x: T) => { dataset: Dataset; result: Omit<ItemResult, "ref"> }): Taken {
  const out: ItemResult[] = [];
  items.forEach((x, i) => {
    try {
      const r = take(ds, x);
      ds = r.dataset;
      out.push({ ref: ref(x, i), ...r.result });
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      out.push({ ref: ref(x, i), status: "refused", message: e.message, id: null });
    }
  });
  return { dataset: ds, items: out };
}
const known = (rows: { id: string }[] | undefined, id: string) => (rows ?? []).some((r) => r.id === id);

// ---------------------------------------------------------------- customer orders
type Demand = NonNullable<Dataset["demand"]>[number];
interface OrderLine { product: string; qty: number; date: string; price: number | null }
interface Order { number: string; customer: string; order_date: string | null; customer_ref: string; note: string; cancelled: boolean; lines: () => OrderLine[] }

/** Orders as sent: with their lines, or one row per line with the order's number repeated. */
function ordersOf(rows: Row[]): Order[] {
  const by = new Map<string, Row[]>();
  rows.forEach((r, i) => {
    const number = str(r.number) || str(r.order) || str(r.id);
    const key = number || `row ${i + 1}`;
    by.set(key, [...(by.get(key) ?? []), number ? r : { ...r, unnamed: true }]);
  });
  return [...by].map(([number, rs]) => {
    const head = rs[0];
    const first = (f: string) => rs.map((r) => str(r[f])).find(Boolean) ?? "";
    return {
      number, customer: first("customer") || first("location"), customer_ref: first("customer_ref"), note: first("note"),
      cancelled: rs.every((r) => yes(r.cancelled)),
      get order_date() { return day(first("order_date"), "order date"); },
      lines: () => {
        if (head.unnamed) no("the order has no number, so sending it again would order twice");
        const who = new Set(rs.map((r) => str(r.customer) || str(r.location)).filter(Boolean));
        if (who.size > 1) no(`the order names two customers: ${[...who].join(", ")}`);
        const lines = Array.isArray(head.lines) ? (head.lines as Row[]) : rs.filter((r) => !yes(r.cancelled));
        return lines.map((l, i) => {
          const qty = num(l.qty, `line ${i + 1}: quantity`), date = day(l.date, `line ${i + 1}: date`), price = num(l.price, `line ${i + 1}: price`);
          if (qty === null || qty <= 0) return no(`line ${i + 1}: the quantity must be more than 0`);
          if (!date) return no(`line ${i + 1}: the date wanted is missing`);
          if (price !== null && price < 0) return no(`line ${i + 1}: the price is below 0`);
          return { product: str(l.product), qty, date, price };
        });
      },
    };
  });
}

const lineIds = (ds: Dataset, order: string) => {
  const at = (id: string) => Number(id.split("/").pop());
  const open = (ds.demand ?? []).filter((d) => d.order === order && d.id).map((d) => d.id!);
  const closed = (ds.closed_orders ?? []).filter((c) => c.kind === "sales" && c.id.startsWith(`${order}/`)).map((c) => c.id);
  return [...new Set([...open, ...closed])].sort((a, b) => at(a) - at(b));
};
/** A line that will not be delivered further: out of the open demand, and kept as closed, so its number stays its own. */
const close = (ds: Dataset, d: Demand, ordered: number): NonNullable<Dataset["closed_orders"]>[number] => {
  const done = delivered(ds, d.id!);
  return { kind: "sales", id: d.id!, location: d.location, product: d.product, counterparty: d.location, ordered_qty: ordered, delivered_qty: done, due_date: d.date,
    closed_on: ds.settings.planning_start, cancelled: done < ordered - EPS, price: d.price ?? null, source_order: d as unknown as Row } as NonNullable<Dataset["closed_orders"]>[number];
};

export function takeOrders(ds: Dataset, rows: Row[]): Taken {
  const taken = each(ds, ordersOf(rows), (o) => o.number, (cur, o) => {
    const heads = cur.sales_orders ?? [];
    const head = heads.find((h) => h.erp_ref === o.number);
    const same = (message: string, id: string | null = null) => ({ dataset: cur, result: { status: "unchanged" as const, message, id } });
    if (!head && o.cancelled) return same(`order ${o.number} is cancelled there and was never taken here`);
    if (head && o.customer && o.customer !== head.customer) no(`${head.id} is ${head.customer}'s order. An order's customer can't change: cancel it and send a new one`);
    const customer = head?.customer ?? o.customer;
    if (!customer) no("the customer is missing");
    if (!known(cur.locations, customer)) no(`there is no customer ${customer} here`);
    const open = new Map((cur.demand ?? []).filter((d) => head && d.order === head.id).map((d) => [d.id!, d]));
    if (head && o.cancelled) {
      if (!open.size) return same(`${head.id}: nothing is open to cancel`, head.id);
      const closed = [...open.values()].map((d) => close(cur, d, d.qty + delivered(cur, d.id!)));
      return { dataset: { ...cur, demand: cur.demand!.filter((d) => !open.has(d.id!)), closed_orders: [...(cur.closed_orders ?? []), ...closed] }, result: { status: "applied", message: `${head.id}: ${open.size} open line(s) cancelled`, id: head.id } };
    }
    const lines = o.lines();
    if (!lines.length) no("the order has no lines");
    lines.forEach((l, i) => { if (!known(cur.products, l.product)) no(l.product ? `line ${i + 1}: there is no product ${l.product} here` : `line ${i + 1}: the product is missing`); });

    const order = head?.id ?? nextOrder(cur);
    const ids = head ? lineIds(cur, order) : [];
    const said: string[] = [];
    let demand = [...(cur.demand ?? [])];
    const closed = [...(cur.closed_orders ?? [])];
    let top = Math.max(0, ...ids.map((id) => Number(id.split("/").pop()) || 0));
    lines.forEach((l, i) => {
      const was = ids[i] ? open.get(ids[i]) : undefined;
      if (ids[i] && !was) {
        const c = cur.closed_orders!.find((x) => x.id === ids[i])!;
        if (c.product !== l.product || Math.abs(c.ordered_qty - l.qty) > EPS) no(`line ${i + 1} (${ids[i]}) is delivered or cancelled here and can't change`);
        return;
      }
      if (was) {
        if (was.product !== l.product) no(`line ${i + 1} (${was.id}) is for ${was.product}. A line's product can't change: send the product on a new line`);
        const gone = delivered(cur, was.id!), left = Math.round((l.qty - gone) * 1000) / 1000;
        if (left < -EPS) no(`line ${i + 1} (${was.id}): ${n(gone)} are delivered already, more than the ${n(l.qty)} now ordered`);
        const next: Demand = { ...was, qty: left, date: l.date, ...(l.price !== null ? { price: l.price } : {}) };
        const what = [Math.abs(left - was.qty) > EPS && `quantity ${n(was.qty + gone)} → ${n(l.qty)}`, l.date !== was.date && `date ${was.date} → ${l.date}`,
          l.price !== null && l.price !== (was.price ?? null) && `price ${was.price ?? "none"} → ${l.price}`].filter(Boolean);
        if (!what.length) return;
        if (was.ordered_qty != null) next.ordered_qty = l.qty;
        demand = left > EPS ? demand.map((d) => (d === was ? next : d)) : demand.filter((d) => d !== was);
        if (left <= EPS) closed.push(close(cur, next, l.qty));
        said.push(`${was.id}: ${what.join(", ")}`);
        return;
      }
      top = Math.floor(top / 10) * 10 + 10;
      const id = `${order}/${top}`;
      demand.push({ id, kind: "sales_order", order, location: customer, product: l.product, date: l.date, qty: l.qty, ordered_qty: l.qty, priority: 3,
        price: l.price ?? sellingPriceOf(cur, customer, l.product), ...(o.customer_ref ? { customer_ref: o.customer_ref } : {}) } as Demand);
      said.push(`${id}: ${n(l.qty)} ${l.product} for ${l.date}`);
    });
    for (const id of ids.slice(lines.length)) if (open.has(id)) {
      demand = demand.filter((d) => d.id !== id);
      closed.push(close(cur, open.get(id)!, open.get(id)!.qty + delivered(cur, id)));
      said.push(`${id}: no longer on the order there, cancelled`);
    }
    if (head && !said.length) return same(`${head.id} is as sent`, head.id);
    const made = head ? heads : [...heads, { id: order, customer, order_date: o.order_date ?? cur.settings.planning_start, customer_ref: o.customer_ref || o.number,
      single_delivery: false, credit_block: false, credit_note: "", note: o.note, erp_ref: o.number }];
    return { dataset: { ...cur, demand, sales_orders: made, ...(closed.length ? { closed_orders: closed } : {}) }, result: { status: "applied", message: said.join("; "), id: order } };
  });
  // what was promised to a line that is gone is free for others
  const open = new Set((taken.dataset.demand ?? []).map((d) => d.id)), had = new Set((ds.demand ?? []).map((d) => d.id));
  const confirmations = taken.dataset.confirmations?.filter((c) => open.has(c.order) || !had.has(c.order));
  return confirmations && confirmations.length < taken.dataset.confirmations!.length ? { ...taken, dataset: { ...taken.dataset, confirmations } } : taken;
}

// ---------------------------------------------------------------- stock
/** Stock at the end of a day: each difference is posted as a count, so the journal says where it came from. */
export function takeStock(ds: Dataset, rows: Row[], on: string | null): Taken {
  const name = (r: Row) => [str(r.location) || "?", str(r.product) || "?"].join(" / ");
  const seen = new Set<string>();
  return each(ds, rows, name, (cur, r) => {
    const location = str(r.location), product = str(r.product), qty = num(r.qty ?? r.on_hand, "quantity");
    if (!known(cur.locations, location)) no(location ? `there is no place ${location} here` : "the place is missing");
    if (!known(cur.products, product)) no(product ? `there is no product ${product} here` : "the product is missing");
    if (qty === null) return no("the quantity is missing");
    if (qty < 0) no(`stock can't be below 0 (${n(qty)})`);
    if (given(r.batch) || (given(r.stock_type) && str(r.stock_type) !== "unrestricted")) no("stock by batch or stock type is not taken yet: send the total");
    if (seen.has(name(r))) no("listed twice in this message");
    if (!(cur.location_products ?? []).some((x) => x.location === location && x.product === product)) no(`${product} is not planned at ${location}: add it there first`);
    seen.add(name(r));
    const res = postActual(cur, { action: "count", counts: [{ location, product, qty }], date: on, sheet: false, note: `Stock sent as ${n(qty)}` });
    if (!res.report.ok || !res.dataset) return no(res.report.message);
    const id = res.report.movements[0] ?? null;
    if (!id) return { dataset: cur, result: { status: "unchanged", message: `${n(qty)} on hand, as here`, id: null } };
    const diff = res.dataset.movements!.filter((m) => res.report.movements.includes(m.id)).reduce((t, m) => t + m.qty, 0);
    return { dataset: res.dataset, result: { status: "applied", message: `${n(qty)} on hand: ${diff > 0 ? "+" : "−"}${n(Math.abs(diff))} posted`, id } };
  });
}

// ---------------------------------------------------------------- goods movements
/** Our number for the order the other system names: ours, its own, or its number and line (4500001234/10). */
export function ourOrder(ds: Dataset, ref: string): string {
  if ((ds.receipts ?? []).some((r) => r.id === ref) || (ds.demand ?? []).some((d) => d.id === ref)) return ref;
  const direct = (ds.receipts ?? []).find((r) => r.erp_ref && r.erp_ref === ref);
  if (direct) return direct.id;
  const m = /^(.+?)[/-](\d+)$/.exec(ref);
  const number = m ? m[1] : ref, item = m ? Number(m[2]) : null;
  const po = (ds.purchase_orders ?? []).find((p) => p.erp_ref && p.erp_ref === number);
  const so = (ds.sales_orders ?? []).find((s) => s.erp_ref === number);
  const lines = po ? (ds.receipts ?? []).filter((r) => r.po === po.id).map((r) => r.id) : so ? lineIds(ds, so.id) : [];
  if (item === null) return lines.length === 1 ? lines[0] : ref;
  return lines.find((id) => Number(/(\d+)$/.exec(id)?.[1]) === item) ?? ref;
}

const ACTIONS: Record<string, string> = { receive: "receive", receipt: "receive", ship: "ship", shipment: "ship", deliver: "deliver", issue: "deliver", scrap: "scrap" };

export function takePostings(ds: Dataset, rows: Row[]): Taken {
  return each(ds, rows, (r, i) => str(r.ref) || str(r.id) || `row ${i + 1}`, (cur, r) => {
    const ref = str(r.ref) || str(r.id);
    if (!ref) no("the document number is missing, so sending it again would post twice");
    const done = (cur.movements ?? []).find((m) => m.erp_ref === ref);
    if (done) return { dataset: cur, result: { status: "duplicate", message: `already posted as ${done.id}`, id: done.id } };
    const actionKey = str(r.action || r.kind);
    const action = Object.hasOwn(ACTIONS, actionKey) ? ACTIONS[actionKey] : no(`“${actionKey}” is not a movement this server posts: receive, ship, deliver or scrap`);
    const order = str(r.order) || str(r.number);
    if (action !== "scrap" && !order) no("the order is missing: name it by our number or yours. Stock without an order is sent as stock");
    const qty = num(r.qty, "quantity"), date = day(r.date, "date");
    if (qty !== null && qty <= 0) no("the quantity must be more than 0");
    const before = new Set((cur.movements ?? []).map((m) => m.id));
    const res = postActual(cur, { action, order: order ? ourOrder(cur, order) : null, qty, date, final: yes(r.final), over_reason: str(r.note) || "taken in by the system that sent this", location: str(r.location) || null, product: str(r.product) || null, note: str(r.note), batch: str(r.batch) || null, expires_on: day(r.expires_on, "expiry date"), supplier_batch: str(r.supplier_batch) || null });
    if (!res.report.ok || !res.dataset) return no(res.report.message);
    const movements = res.dataset.movements!.map((m) => (before.has(m.id) ? m : { ...m, erp_ref: ref }));
    return { dataset: { ...res.dataset, movements }, result: { status: "applied", message: res.report.message, id: res.report.movements[0] ?? null } };
  });
}

// ---------------------------------------------------------------- master data
export const RECORD_LISTS = ["locations", "products", "calendars", "resources", "location_products", "production_sources", "purchasing_sources", "lanes",
  "customers", "vendors", "customer_prices", "payment_terms", "history", "substitutions", "variant_options", "changeovers", "carriers", "budgets", "stock_targets"];

/** Records of lists of master data, each added, or changed in the fields sent when one with the same key is here. What
 *  would leave the company's data contradicting itself is not taken at all. */
export function takeRecords(ds: Dataset, lists: Record<string, Row[]>): Taken {
  const items: ItemResult[] = [];
  let next = ds as unknown as Record<string, unknown>;
  for (const [name, rows] of Object.entries(lists)) {
    if (!RECORD_LISTS.includes(name)) throw new Refused(`“${name}” is not a list this server takes. It takes ${RECORD_LISTS.join(", ")}.`, 422);
    const fields = KEYS[name];
    const keyOf = (r: Row) => JSON.stringify(fields.map((f) => r[f] ?? null));
    const all = [...((next[name] as Row[] | undefined) ?? [])];
    const at = new Map(all.map((r, i) => [keyOf(r), i]));
    for (const sent of rows) {
      const ref = fields.map((f) => str(sent[f]) || "?").join(" / ");
      const refuse = (message: string) => items.push({ ref, status: "refused", message, id: null });
      if (fields.some((f) => !given(sent[f]))) { refuse(`a record of ${name} is named by ${fields.join(", ")}`); continue; }
      const i = at.get(keyOf(sent));
      const old = i === undefined ? undefined : all[i];
      if (name === "location_products" && given(sent.on_hand) && Number(sent.on_hand) !== Number(old?.on_hand ?? 0)) { refuse("stock on hand is sent as stock, so the difference is posted"); continue; }
      const merged = { ...old, ...sent };
      const bad = shapeErrors({ settings: ds.settings, [name]: [merged] }).find((e) => e.loc[0] === name);
      if (bad) { refuse([bad.loc.slice(2).join("."), bad.msg].filter(Boolean).join(": ")); continue; }
      const changed = Object.keys(sent).filter((f) => JSON.stringify(old?.[f]) !== JSON.stringify(sent[f]));
      if (old && !changed.length) { items.push({ ref, status: "unchanged", message: "as here", id: ref }); continue; }
      if (i === undefined) { at.set(keyOf(sent), all.length); all.push(merged); } else all[i] = merged;
      items.push({ ref, status: "applied", message: old ? `changed: ${changed.join(", ")}` : "added", id: ref });
    }
    next = { ...next, [name]: all };
  }
  if (!items.some((x) => x.status === "applied")) return { dataset: ds, items };
  const wrong = (d: Dataset) => new Map(validateDataset(d).issues.filter((x) => x.severity === "error" || x.code === "SET_ASIDE").map((x) => [`${x.code}|${x.object_type}|${x.object_id}`, x.message]));
  const before = wrong(ds), after = wrong(next as unknown as Dataset);
  const fresh = [...after].filter(([k]) => !before.has(k)).map(([, m]) => m);
  if (fresh.length) {
    const why = `not taken, because then ${fresh.slice(0, 3).join("; ")}${fresh.length > 3 ? `; and ${fresh.length - 3} more` : ""}`;
    return { dataset: ds, items: items.map((x) => (x.status === "applied" ? { ...x, status: "refused", message: why, id: null } : x)) };
  }
  return { dataset: next as unknown as Dataset, items };
}

// ---------------------------------------------------------------- orders back
export type OutKind = "purchase_order" | "production_order" | "transfer_order";
const RECEIPT_KIND = { purchase_order: "purchase", production_order: "production", transfer_order: "transfer" } as const;
/** What the other system needs of an order, fingerprinted: a new one means the order changed. */
const version = (x: unknown) => crypto.createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 16);

export function ordersOut(ds: Dataset, kind: OutKind, everything = false) {
  const name = (id: string | null) => (ds.locations ?? []).find((l) => l.id === id)?.name ?? id;
  const mine = (ds.receipts ?? []).filter((r) => r.kind === RECEIPT_KIND[kind]);
  const out = kind === "purchase_order"
    ? (ds.purchase_orders ?? []).filter((p) => p.approved).map((p) => {
      const lines = mine.filter((r) => r.po === p.id).map((r) => ({ id: r.id, product: r.product, qty: r.ordered_qty ?? r.qty, open: r.qty, date: r.due_date, price: r.price ?? null }));
      const v = version([p.supplier, p.location, p.currency ?? ds.settings.currency, lines.map(({ open: _open, ...l }) => l)]);
      return { id: p.id, version: v, erp_ref: p.erp_ref ?? "", sent: p.erp_sent ?? "", location: p.location, supplier: p.supplier as string | null, supplier_name: name(p.supplier), order_date: p.order_date, currency: p.currency ?? ds.settings.currency, sent_on: p.sent_on ?? null, lines };
    }).filter((p) => p.lines.length)
    : mine.map((r) => {
      const from = kind === "transfer_order" ? (ds.lanes ?? []).find((l) => l.id === r.source)?.origin ?? (known(ds.locations, r.source ?? "") ? r.source! : null) : null;
      const qty = r.ordered_qty ?? r.qty;
      return { id: r.id, version: version([r.product, r.location, qty, r.start_date, r.due_date, r.source]), erp_ref: r.erp_ref ?? "", sent: r.erp_sent ?? "", location: r.location,
        supplier: from, supplier_name: name(from), product: r.product, qty, start: r.start_date ?? null, due: r.due_date, source: r.source ?? null };
    });
  return out.map(({ sent, ...o }) => ({ kind, ...o, change: sent === o.version ? "taken" : sent ? "changed" : "new" }))
    .filter((o) => everything || o.change !== "taken");
}

/** The other system took these orders: keep the number it gave each and the version it took. */
export function takeAcknowledgements(ds: Dataset, rows: Row[]): Taken {
  const kinds = Object.keys(RECEIPT_KIND) as OutKind[];
  const now = new Map(kinds.flatMap((k) => ordersOut(ds, k, true)).map((o) => [o.id, o]));
  return each(ds, rows, (r) => str(r.id) || "?", (cur, r) => {
    const id = str(r.id), erp_ref = str(r.erp_ref);
    const o = now.get(id) ?? no(`there is no order ${id} to acknowledge`);
    if (given(r.kind) && r.kind !== o.kind) no(`${id} is a ${o.kind.replace("_", " ")}`);
    if (!erp_ref) no("the number the order got there (erp_ref) is missing");
    if (o.erp_ref && o.erp_ref !== erp_ref) no(`${id} is ${o.erp_ref} there already, not ${erp_ref}`);
    const erp_sent = str(r.version) || o.version;
    const list = o.kind === "purchase_order" ? "purchase_orders" as const : "receipts" as const;
    const rows0 = (cur[list] ?? []) as { id: string; erp_ref?: string; erp_sent?: string }[];
    const was = rows0.find((x) => x.id === id)!;
    if (was.erp_ref === erp_ref && was.erp_sent === erp_sent) return { dataset: cur, result: { status: "unchanged", message: `${id} was taken as ${erp_ref} already`, id } };
    const later = erp_sent === o.version ? "" : ". It changed since that version, so it is offered again";
    return { dataset: { ...cur, [list]: rows0.map((x) => (x === was ? { ...x, erp_ref, erp_sent } : x)) } as Dataset, result: { status: "applied", message: `${id} is ${erp_ref} there${later}`, id } };
  });
}
