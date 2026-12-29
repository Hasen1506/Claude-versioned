/** Order to cash: quotations, orders of several lines, deliveries picked, packed and shipped, invoices, payments, returns
 *  and credit notes. Every action says what it did or is refused with the reason; a refused action changes nothing. */
import { Refused } from "../refused.ts";
import type { Dataset, S, SalesView } from "../types.ts";
import { addDays, diffDays, sellingPriceOf } from "./core.ts";
import { arrivals, issueDelivery, postActual, reversedMoves, shipsFrom } from "./execution.ts";
import { moneyRounder, readDays } from "./money.ts";
import { brokenWords, deliveredOn, linesTogether, nextOrder, orderedQty, promisedWords, salesOrder, takeLine } from "./orders.ts";
import { customerRate, lineRate, priceLine, taxParts, taxSplit } from "./prices.ts";
import { readyStock } from "./stocklots.ts";
import { tupleKey } from "./reversals.ts";
import { dispatchKey, standing, thirdPartyOf, toDispatch } from "./outsideRecords.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { scheduleTransfer } from "./plan/leadtime.ts";
import { toDay, toIso } from "./plan/time.ts";
import { count, currencyOf, EPS, isDay, nameOf, no, numbered, r6, says, sum, swap, today } from "./say.ts";

type List<K extends keyof Dataset> = NonNullable<Dataset[K]> extends (infer T)[] ? T : never;
type Demand = List<"demand">;
type Invoice = List<"invoices">;
type InvoiceLine = Invoice["lines"][number];
type Delivery = List<"deliveries">;
type ReturnWithCredits = List<"returns"> & { credit_notes?: string[] };
type Report = S["SalesReport"];
export type SalesRequest = Partial<S["SalesActionRequest"]>;
type LineInput = NonNullable<SalesRequest["lines"]>[number];
type Done = [Dataset, Partial<Report> & { message: string }];

// ------------------------------------------------------------------------------------------------ prices, tax, terms
/** What an invoice or credit note comes to: tax worked out per rate, and shown in its parts. */
export function invoiceTotals(inv: Invoice, currency: string) {
  const round = moneyRounder(currency), lines = inv.lines ?? [];
  const parts = taxParts(lines.map((l) => ({ amount: l.qty * l.price, rate: l.tax_rate ?? inv.tax_rate ?? 0 })), inv.tax_split, round);
  const net = round(sum(lines, (l) => l.qty * l.price)), tax = round(sum(parts, (p) => p.amount)), total = round(net + tax);
  const paid = sum(inv.payments ?? [], (p) => p.amount + (p.discount ?? 0));
  return { net, tax, total, parts, open: inv.cancelled ? 0 : Math.max(0, round(total - paid)) };
}

interface Terms { id: string | null; net: number; discountDays: number; discount: number; text: string }
/** The payment terms that hold: the document's, else the customer's, else the company's, else 30 days. A term that is
 *  only written out ("Net 45", "Cash on delivery") is read for its days. */
export function termsFor(ds: Dataset, customer: string, own?: string | null): Terms {
  const named = own || (ds.customers ?? []).find((c) => c.customer === customer)?.payment_terms || ds.sales?.payment_terms || "";
  const t = (ds.payment_terms ?? []).find((x) => x.id === named);
  if (t) {
    const net = t.net_days ?? 0, discount = t.discount ?? 0, last = net > 0 ? `net ${net} days` : "due at once";
    return { id: t.id, net, discountDays: t.discount_days ?? 0, discount, text: discount > 0 ? `${+(discount * 100).toFixed(2)} % within ${t.discount_days} days, ${last}` : last };
  }
  return { id: named || null, net: readDays(named), discountDays: 0, discount: 0, text: named || "net 30 days" };
}

// ------------------------------------------------------------------------------------------------ order lines
const headerOf = (ds: Dataset, order?: string | null) => (order ? (ds.sales_orders ?? []).find((o) => o.id === order) : undefined);
const openLines = (ds: Dataset) => (ds.demand ?? []).filter((d) => d.kind === "sales_order" && d.id);
const isSale = (c: List<"closed_orders">) => c.kind === "sales" || c.kind === "sales_order";
const closedLine = (ds: Dataset, id: string) => (ds.closed_orders ?? []).find((c) => isSale(c) && c.id === id);
/** An order line as it was ordered, open or closed. */
function lineRecord(ds: Dataset, id: string): Demand | null {
  const open = openLines(ds).find((d) => d.id === id);
  if (open) return open;
  const c = closedLine(ds, id);
  if (!c) return null;
  const was = (c.source_order ?? {}) as Partial<Demand>;
  return { ...was, id, kind: "sales_order", location: c.location, product: c.product, date: was.date ?? c.due_date, qty: c.ordered_qty, ordered_qty: c.ordered_qty, price: was.price ?? c.price ?? null } as Demand;
}
const netPrice = (ds: Dataset, d: Demand) => d.price ?? sellingPriceOf(ds, d.location, d.product);
/** Deliveries to customers that still count: neither a reversal nor reversed. */
function salesMoves(ds: Dataset) {
  const back = reversedMoves(ds);
  return (ds.movements ?? []).filter((m) => m.type === "sale" && m.reference && !back.has(m.id));
}
const live = (ds: Dataset, kind: Invoice["kind"]) => (ds.invoices ?? []).filter((i) => i.kind === kind && !i.cancelled);
const onDeliveries = (ds: Dataset, order: string, from?: string | null) => sum((ds.deliveries ?? []).filter((d) => !d.issued_on && (from == null || d.ship_from === from)), (d) => sum(d.lines.filter((l) => l.order === order), (l) => l.qty));

/** What was shipped on an order and is not invoiced yet, per order line and day. */
export function toBill(ds: Dataset): SalesView["to_bill"] {
  const round = moneyRounder(currencyOf(ds)), done = new Set(live(ds, "invoice").flatMap((i) => i.lines.flatMap((l) => l.movements ?? [])));
  const groups = new Map<string, SalesView["to_bill"][number]>();
  const locMap = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const entityOf = (locId: string) => String((locMap.get(locId) as { entity?: string } | undefined)?.entity ?? "");
  for (const m of salesMoves(ds)) {
    if (done.has(m.id)) continue;
    const d = lineRecord(ds, m.reference!);
    if (!d) continue;
    const key = tupleKey(m.date, m.reference!, entityOf(m.location), m.location), g = groups.get(key), qty = r6((g?.qty ?? 0) + m.qty), price = netPrice(ds, d);
    groups.set(key, { order: m.reference!, customer: d.location, product: d.product, qty, price, value: price === null ? null : round(qty * price), delivered_on: m.date, movements: [...(g?.movements ?? []), m.id] });
  }
  for (const o of thirdPartyOf(ds)) standing(o).forEach(({ n, ...x }) => {   // sent to the customer by the supplier
    const key = dispatchKey(o.id, n);
    if (!done.has(key)) groups.set(tupleKey(x.date, key), { order: o.id, customer: o.customer, product: o.product, qty: x.qty, price: o.price, value: round(x.qty * o.price), delivered_on: x.date, movements: [key] });
  });
  return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, g]) => g);
}

/** What customers are still to be paid back, or owe less, for goods that came back and are not credited yet: as crediting them now would make it. */
export function creditsDue(ds: Dataset): { id: string; customer: string; amount: number }[] {
  const cur = currencyOf(ds), day = today(ds);
  let now = ds;
  return (ds.returns ?? []).filter((r) => r.received_on).flatMap((r) => {
    const had = new Set((now.invoices ?? []).map((i) => i.id));
    try { [now] = ACTIONS.credit_return(now, { action: "credit_return", id: r.id } as SalesRequest, day > r.received_on! ? day : r.received_on!); } catch (e) { if (e instanceof Refused) return []; throw e; }   // credited already
    return [{ id: r.id, customer: r.customer, amount: sum(now.invoices!.filter((i) => !had.has(i.id)), (i) => invoiceTotals(i, cur).total) }];
  });
}

/** What a customer stands for, with tax: open orders, shipped and not invoiced, and unpaid less credit notes. */
export function exposureOf(ds: Dataset, customer: string, bill = toBill(ds)) {
  const cur = currencyOf(ds), round = moneyRounder(cur), taxed = (product: string, v: number) => v * (1 + lineRate(ds, customer, product));
  const orders = round(sum(openLines(ds).filter((d) => d.location === customer), (d) => taxed(d.product, d.qty * (netPrice(ds, d) ?? 0)))
    + sum(thirdPartyOf(ds).filter((o) => o.customer === customer), (o) => taxed(o.product, toDispatch(o) * o.price)));
  const billable = round(sum(bill.filter((b) => b.customer === customer), (b) => taxed(b.product, b.value ?? 0)));
  const receivable = round(sum((ds.invoices ?? []).filter((i) => i.customer === customer), (i) => (i.kind === "credit_note" ? -1 : 1) * invoiceTotals(i, cur).open));
  return { orders, billable, receivable, total: round(orders + billable + receivable) };
}

/** Why an order worth `adding` more takes the customer over the limit; "" when it does not. */
export function overLimit(ds: Dataset, customer: string, adding: number): string {
  const limit = (ds.customers ?? []).find((c) => c.customer === customer)?.credit_limit;
  if (ds.sales?.credit_check === false || limit == null) return "";
  const e = exposureOf(ds, customer), total = e.total + adding;
  if (total <= limit + 0.005) return "";
  const parts = [["this order", adding], ["open orders", e.orders], ["shipped, not invoiced", e.billable], ["unpaid", e.receivable]] as const;
  return `${nameOf(ds, customer)} would owe ${says(ds, total)} against a credit limit of ${says(ds, limit)} (${parts.filter(([, v], i) => !i || v).map(([w, v]) => `${w} ${says(ds, v)}`).join(", ")})`;
}

/** The day goods have to leave to be with the customer on the day asked, over the usual route and on days the places work, as the promise counts it. */
function leavesOn(ds: Dataset, d: Demand, from: string | null): string {
  if (!from || from === d.location) return d.date;
  const data = (planned.get(ds) ?? planned.set(ds, canonicalPlanInput(ds)).get(ds)!), routes = data.lanes.filter((l) => l.origin === from && l.destination === d.location && (!l.products?.length || l.products.includes(d.product))).sort((a, b) => a.priority - b.priority);
  return routes.length ? toIso(scheduleTransfer(data, routes[0].id, d.product, { available: toDay(d.date) }).start_date) : d.date;
}
const planned = new WeakMap<Dataset, ReturnType<typeof canonicalPlanInput>>();

/** Order lines promised to ship within the company's delivery days and on no delivery yet; first to ship, first served. */
export function dueToShip(ds: Dataset, day = today(ds)): SalesView["to_deliver"] {
  const until = addDays(day, ds.sales?.delivery_days ?? 3), out: SalesView["to_deliver"] = [], together = new Map<string, string>();
  const orderOf = new Map(openLines(ds).map((d) => [d.id!, d.order]));
  for (const c of ds.confirmations ?? []) { const o = orderOf.get(c.order); if (o && c.ship_date > (together.get(o) ?? "")) together.set(o, c.ship_date); }
  for (const d of openLines(ds)) {
    const kept = (ds.confirmations ?? []).filter((c) => c.order === d.id).sort((a, b) => a.ship_date.localeCompare(b.ship_date));
    const home = shipsFrom(ds, d), whole = headerOf(ds, d.order)?.single_delivery;
    let left = d.qty - onDeliveries(ds, d.id!);
    // an order promised from two places is a line for each; one that nobody promised yet leaves in time for the day it is wanted
    for (const from of kept.length ? new Set(kept.map((c) => c.ship_from)) : [home]) {
      const here = kept.filter((c) => c.ship_from === from), own = here[0]?.ship_date ?? leavesOn(ds, d, from);
      // an order that ships as one waits for the last of its lines
      const ship = whole ? (together.get(d.order!) ?? own) : own;
      if (ship > until || left <= EPS) continue;
      const qty = r6(Math.min(left, kept.length ? sum(here.filter((c) => whole || c.ship_date <= until), (c) => c.qty) - onDeliveries(ds, d.id!, from) : left));
      if (qty <= EPS) continue;
      left -= qty;
      out.push({ order: d.id!, header: d.order || d.id!, customer: d.location, product: d.product, qty, ship_from: from, ship_date: ship, credit_block: !!headerOf(ds, d.order)?.credit_block, available: null });
    }
  }
  out.sort((a, b) => a.ship_date.localeCompare(b.ship_date) || a.order.localeCompare(b.order));
  const shelf = pickable(ds);
  for (const t of out) if (t.ship_from) t.available = shelf.take(t.ship_from, t.product, t.qty);
  return out;
}

/** Stock free to pick now: ready stock less what other open deliveries from there take. */
function pickable(ds: Dataset) {
  const left = new Map<string, number>(), key = (l: string, p: string) => `${l}\u0001${p}`;
  const at = (l: string, p: string) => left.get(key(l, p)) ?? readyStock(ds, l, p).ready
    - sum((ds.deliveries ?? []).filter((d) => !d.issued_on && d.ship_from === l), (d) => sum(d.lines.filter((x) => x.product === p), (x) => x.picked ?? x.qty));
  return { take: (l: string, p: string, want: number) => {
    const free = at(l, p), got = r6(Math.max(0, Math.min(want, free)));
    left.set(key(l, p), free - got);
    return got;
  } };
}

// ------------------------------------------------------------------------------------------------ orders
export function customerOf(ds: Dataset, id?: string | null): string {
  const place = (ds.locations ?? []).find((l) => l.id === id) ?? no(id ? `There is no customer ${id}.` : "Choose the customer first.");
  if (place.type === "supplier") no(`${place.name || place.id} is a supplier. An order comes from a customer.`);
  const c = (ds.customers ?? []).find((x) => x.customer === id);
  if (c?.blocked) no(`${nameOf(ds, id!)} is blocked for sales${c.block_reason ? ` (${c.block_reason})` : ""}. Lift the block first.`);
  return id!;
}
function wanted(ds: Dataset, lines: LineInput[] | null | undefined, needsDate: boolean) {
  if (!lines?.length) return no("Add at least one line.");
  return lines.map((l, i) => {
    const product = String(l.product ?? ""), qty = Number(l.qty);
    if (!(ds.products ?? []).some((p) => p.id === product)) no(`Line ${i + 1}: there is no product ${product || "chosen"}.`);
    if (!Number.isFinite(qty) || qty <= EPS) no(`Line ${i + 1}: enter a quantity above zero.`);
    if (l.price != null && !(Number(l.price) >= 0)) no(`Line ${i + 1}: a price can't be below zero.`);
    if ((needsDate || l.date) && !isDay(l.date)) no(`Line ${i + 1}: say the day it is wanted.`);
    return { ...l, product, qty, date: l.date ?? null };
  });
}

/** Put lines on an order, new or open: priced, promised one by one, and checked against the credit limit. */
function addTo(ds: Dataset, head: List<"sales_orders">, input: LineInput[] | null | undefined, from: number): Done {
  const together = head.single_delivery;
  const lines = wanted(ds, input, true).map((l, i): Demand => {
    const p = priceLine(ds, head.customer, l.product, l.qty, l.price);
    return { id: `${head.id}/${from + 10 * (i + 1)}`, order: head.id, location: head.customer, product: l.product, date: l.date!, qty: l.qty, kind: "sales_order", priority: Number(l.priority) || 3,
      complete_delivery: together || !!l.complete_delivery, price: p.net, discount: p.discount, customer_ref: head.customer_ref, ordered_qty: null, period_days: null } as Demand;
  });
  const value = moneyRounder(currencyOf(ds))(sum(lines, (l) => l.qty * (l.price ?? 0) * (1 + lineRate(ds, head.customer, l.product))));
  const why = overLimit(ds, head.customer, value);
  const kept = { ...head, credit_block: head.credit_block || !!why, credit_note: why || head.credit_note };
  let next: Dataset = { ...ds, sales_orders: headerOf(ds, head.id) ? swap(ds.sales_orders, headerOf(ds, head.id)!, kept) : [...(ds.sales_orders ?? []), kept] };
  let promises: Report["promises"] = [];
  for (const l of lines) {
    const r = takeLine(next, l);
    next = r.dataset;
    promises.push({ ...r.promise, order: l.id! });
  }
  const all = openLines(next).filter((d) => d.order === head.id);
  if (together && all.length > 1) [next, promises] = linesTogether(next, head.id);
  const each = lines.map((l) => { const p = promises.find((x) => x.order === l.id); return `${l.qty} ${nameOf(ds, l.product)} ${p ? promisedWords(p) : "not promised yet"}`; }).join("; ");
  const planned = promises.some((p) => p.lines.some((x) => x.method !== "atp")) ? " Some of it needs supply that is only planned: make that firm in the plan." : "";
  const unpriced = lines.filter((l) => l.price == null).map((l) => nameOf(ds, l.product));
  return [next, { documents: [head.id], promises, credit_block: !!why, message: `${count(lines.length, "line")}, ${says(ds, value)}${value ? " with tax" : ""}. ${each}.${together && all.length > 1 ? " They ship together." : ""}${planned}${brokenWords(ds, next)}`
    + (unpriced.length ? ` No price is known for ${unpriced.join(", ")}: enter one before you invoice.` : "")
    + (why ? ` Held for delivery: ${why}. Release it when payment is in or the limit is raised.` : "") }];
}

const ACTIONS: Record<string, (ds: Dataset, q: SalesRequest, day: string) => Done> = {
  create_order(ds, q, day) {
    const customer = customerOf(ds, q.customer), id = nextOrder(ds);
    if (q.payment_terms && !(ds.payment_terms ?? []).some((t) => t.id === q.payment_terms)) no(`There are no payment terms ${q.payment_terms}.`);
    const head = { id, customer, order_date: day, customer_ref: (q.customer_ref ?? "").slice(0, 64), payment_terms: q.payment_terms || null, quotation: null, single_delivery: !!q.single_delivery,
      credit_block: false, credit_note: "", confirmation_sent_on: null, note: (q.note ?? "").slice(0, 400), erp_ref: "" };
    const [next, r] = addTo(ds, head, q.lines, 0);
    return [next, { ...r, message: `${id} taken for ${nameOf(ds, customer)}: ${r.message}` }];
  },
  add_lines(ds, q) {
    const head = headerOf(ds, q.id) ?? no(`${q.id || "That"} is an order of one line. Take a new order for more.`);
    customerOf(ds, head.customer);
    const used = [...openLines(ds).map((d) => d.id!), ...(ds.closed_orders ?? []).map((c) => c.id)].filter((x) => x.startsWith(`${head.id}/`));
    const [next, r] = addTo(ds, head, q.lines, Math.max(0, ...used.map((x) => Number(x.slice(head.id.length + 1)) || 0)));
    return [next, { ...r, message: `Added to ${head.id}: ${r.message}` }];
  },
  release_credit(ds, q) {
    const head = headerOf(ds, q.id) ?? no(`There is no order ${q.id ?? ""} to release.`);
    if (!head.credit_block) no(`${head.id} is not held.`);
    const was = head.credit_note ? ` (was: ${head.credit_note})` : "";
    return [{ ...ds, sales_orders: swap(ds.sales_orders, head, { ...head, credit_block: false, credit_note: `Released${q.by ? ` by ${q.by}` : ""}${was}`.slice(0, 200) }) }, { documents: [head.id], message: `${head.id} can be delivered now.` }];
  },
  send_confirmation(ds, q, day) {
    const head = headerOf(ds, q.id) ?? no(`${q.id || "That"} is an order of one line, with no confirmation of its own.`);
    return [{ ...ds, sales_orders: swap(ds.sales_orders, head, { ...head, confirmation_sent_on: day }) }, { documents: [head.id], message: `Noted: the confirmation of ${head.id} went to ${nameOf(ds, head.customer)} on ${day}.` }];
  },
  cancel_order(ds, q, day) {
    const open = openLines(ds).filter((d) => (q.id ? d.order === q.id || d.id === q.id : false));
    if (!open.length) no(`Nothing is open on ${q.id || "that order"}.`);
    const waiting = (ds.deliveries ?? []).find((d) => !d.issued_on && d.lines.some((l) => open.some((o) => o.id === l.order)));
    if (waiting) no(`${q.id} is on delivery ${waiting.id}, which has not shipped. Cancel the delivery first.`);
    let next = ds;
    for (const d of open) next = salesOrder(next, { action: "cancel", id: d.id, date: day, reason: q.reason }).dataset!;
    return [next, { documents: [q.id!], message: `${q.id} cancelled: ${count(open.length, "open line")} no longer wanted${q.reason ? ` (${q.reason})` : ""}. The stock promised is free for other orders.` }];
  },

  // ---------------------------------------------------------------------------------------------- quotations
  create_quotation(ds, q, day) {
    const customer = customerOf(ds, q.customer), id = numbered((ds.quotations ?? []).map((x) => x.id), "QT");
    const lines = wanted(ds, q.lines, false).map((l, i) => {
      const p = priceLine(ds, customer, l.product, l.qty, l.price);
      return { product: l.product, qty: l.qty, date: l.date ?? addDays(day, 7), price: p.net ?? no(`Line ${i + 1}: ${nameOf(ds, l.product)} has no price for ${nameOf(ds, customer)}. Enter one.`), list_price: p.list };
    });
    const valid_to = q.valid_to || addDays(day, ds.sales?.quotation_days ?? 30);
    if (!isDay(valid_to) || valid_to < day) no("A quotation is valid until a day still to come.");
    const quote = { id, customer, quote_date: day, valid_to, customer_ref: (q.customer_ref ?? "").slice(0, 64), payment_terms: q.payment_terms || null, lines, status: "open" as const, order: null, lost_reason: "", note: (q.note ?? "").slice(0, 400) };
    const value = moneyRounder(currencyOf(ds))(sum(lines, (l) => l.qty * l.price));
    return [{ ...ds, quotations: [...(ds.quotations ?? []), quote] }, { documents: [id], message: `Quotation ${id} for ${nameOf(ds, customer)}: ${count(lines.length, "line")}, ${says(ds, value)} before tax, valid until ${valid_to}. It reserves no stock.` }];
  },
  win_quotation(ds, q, day) {
    const quote = openQuote(ds, q.id);
    if (quote.valid_to < day) no(`${quote.id} ran out on ${quote.valid_to}. Make a new quotation, or take the order directly.`);
    const [next, r] = ACTIONS.create_order(ds, { customer: quote.customer, lines: quote.lines as LineInput[], customer_ref: q.customer_ref || quote.customer_ref, payment_terms: quote.payment_terms }, day), order = r.documents![0];
    return [{ ...next, sales_orders: next.sales_orders!.map((o) => (o.id === order ? { ...o, quotation: quote.id } : o)), quotations: swap(ds.quotations, quote, { ...quote, status: "won", order }) }, { ...r, documents: [order, quote.id], message: `${quote.id} won. ${r.message}` }];
  },
  lose_quotation(ds, q) {
    const quote = openQuote(ds, q.id);
    return [{ ...ds, quotations: swap(ds.quotations, quote, { ...quote, status: "lost", lost_reason: (q.reason ?? "").slice(0, 200) }) }, { documents: [quote.id], message: `${quote.id} lost${q.reason ? ` (${q.reason})` : ""}.` }];
  },

  // ---------------------------------------------------------------------------------------------- deliveries
  create_deliveries(ds, q, day) {
    const list = dueToShip(ds, day), due = { size: list.length, get: (id: string, from?: string | null) => list.find((t) => t.order === id && (!from || t.ship_from === from)) };
    const asked: LineInput[] = q.lines?.length ? q.lines : list.filter((t) => !t.credit_block).map((t) => ({ order: t.order, ship_from: t.ship_from }));
    if (!asked.length) no(due.size ? "Everything due to ship is held by the credit check. Release those orders first." : "Nothing is due to ship.");
    const shelf = ds.sales?.delivery_check === false ? { take: (_l: string, _p: string, want: number) => want } : pickable(ds), made = new Map<string, Delivery>(), short: string[] = [], ids = (ds.deliveries ?? []).map((d) => d.id), used = new Map<string, number>();
    for (const a of asked) {
      const d = openLines(ds).find((x) => x.id === a.order) ?? no(`${a.order || "That"} is not an open order line.`), id = d.id!;
      if (headerOf(ds, d.order)?.credit_block) no(`${d.order} is held by the credit check. Release it first.`);
      const left = r6(d.qty - onDeliveries(ds, id) - (used.get(id) ?? 0)), want = a.qty != null ? Number(a.qty) : Math.min(due.get(id, a.ship_from)?.qty ?? left, left);
      if (left <= EPS) no(`${id} is already on a delivery.`);
      if (!Number.isFinite(want) || want <= EPS) no(`${id}: enter a quantity above zero.`);
      if (want > left + EPS) no(`${id}: only ${left} are still to deliver.`);
      const from = a.ship_from || due.get(id)?.ship_from || shipsFrom(ds, d) || no(`${id} has no place to ship from. Add a route from a plant or warehouse to ${nameOf(ds, d.location)}.`);
      const got = shelf.take(from, d.product, want);
      if (got < want - EPS) {
        const { inspection, blocked, expired } = readyStock(ds, from, d.product), held = [inspection ? `${inspection} in inspection` : "", blocked ? `${blocked} blocked: release it first` : "", expired ? `${expired} past the expiry date` : ""].filter(Boolean).join(", ");
        short.push(`${id}: ${got || "none"} of ${want} ${nameOf(ds, d.product)} can be picked at ${nameOf(ds, from)}${held ? ` (${held})` : ""}`);
      }
      if (got <= EPS) continue;
      used.set(id, (used.get(id) ?? 0) + got);
      const key = `${d.location}\u0001${from}`, planned = [day, due.get(id, from)?.ship_date ?? day].sort()[1];
      let dl = made.get(key);
      if (!dl) {
        const did = numbered(ids, "DL");
        ids.push(did);
        made.set(key, dl = { id: did, customer: d.location, ship_from: from, created_on: day, planned_on: planned, lines: [], packages: null, gross_kg: null, issued_on: null, movements: [], pod_on: null, pod_by: "", pod_note: "", note: "" });
      }
      dl.planned_on = [dl.planned_on, planned].sort()[0];
      dl.lines.push({ order: id, product: d.product, qty: got, picked: null, batch: a.batch ?? null, final: false, received: null });
    }
    if (!made.size) no(`Nothing can be picked. ${short.join("; ")}. Receive the stock first.`);
    const all = [...made.values()];
    return [{ ...ds, deliveries: [...(ds.deliveries ?? []), ...all] }, { documents: all.map((d) => d.id), message: `${all.map((d) => `${d.id} to ${nameOf(ds, d.customer)} from ${nameOf(ds, d.ship_from)}: ${count(d.lines.length, "line")}`).join("; ")}. Pick, pack and ship ${all.length > 1 ? "them" : "it"}.${short.length ? ` Not enough stock: ${short.join("; ")}. The rest stays to deliver.` : ""}` }];
  },
  pick(ds, q) {
    const dl = delivery(ds, q.id), got = new Map((q.lines ?? []).map((l) => [l.order, l]));
    for (const o of got.keys()) if (!dl.lines.some((l) => l.order === o)) no(`${o} is not on ${dl.id}.`);
    const lines = dl.lines.map((l) => {
      const g = got.get(l.order);
      if (q.lines && !g) return l;
      const picked = g?.picked != null ? Number(g.picked) : l.qty;
      if (!Number.isFinite(picked) || picked < -EPS || picked > l.qty + EPS) no(`${l.order}: pick between 0 and ${l.qty}.`);
      return { ...l, picked: r6(Math.max(0, picked)), batch: g?.batch || l.batch };
    });
    const short = lines.filter((l) => l.picked != null && l.picked < l.qty - EPS);
    return [{ ...ds, deliveries: swap(ds.deliveries, dl, { ...dl, lines }) }, { documents: [dl.id], message: short.length ? `${dl.id} picked: ${short.map((l) => `${l.picked} of ${l.qty} ${nameOf(ds, l.product)}`).join(", ")}. What was picked ships; the rest stays to deliver.` : `${dl.id} picked in full.` }];
  },
  pack(ds, q) {
    const dl = delivery(ds, q.id), packages = Number(q.packages);
    if (!Number.isInteger(packages) || packages < 1) no("A delivery is packed in at least one package.");
    if (q.gross_kg != null && !(Number(q.gross_kg) >= 0)) no("The weight can't be below zero.");
    const weights = dl.lines.map((l) => ({ kg: (ds.products ?? []).find((p) => p.id === l.product)?.weight_kg, qty: l.picked ?? l.qty }));
    const gross_kg = q.gross_kg != null ? Number(q.gross_kg) : weights.every((w) => w.kg) ? r6(sum(weights, (w) => w.kg! * w.qty)) : null;
    return [{ ...ds, deliveries: swap(ds.deliveries, dl, { ...dl, packages, gross_kg }) }, { documents: [dl.id], message: `${dl.id} packed: ${count(packages, "package")}${gross_kg ? `, ${gross_kg} kg` : ""}.` }];
  },
  issue(ds, q, day) {
    if (!q.id && q.order) {   // one order shipped straight away, without a delivery document
      const r = postActual(ds, { action: "deliver", order: q.order, qty: q.qty ?? undefined, date: day });
      return r.dataset && r.report.ok ? [r.dataset, { documents: [q.order], movements: r.report.movements, message: `${r.report.message} It can be invoiced now.` }] : no(r.report.message);
    }
    const dl = delivery(ds, q.id), open = (ds.warehouse_tasks ?? []).filter((t) => t.kind === "pick" && t.delivery === dl.id && t.status === "open");
    if (open.length) no(`${dl.id} has ${count(open.length, "pick")} still open in the warehouse (${open.slice(0, 5).map((t) => t.id).join(", ")}). Confirm or cancel ${open.length === 1 ? "it" : "them"} first.`);
    const gone = dl.lines.find((l) => !openLines(ds).some((d) => d.id === l.order));
    if (gone) no(`${gone.order} is not open any more. Cancel ${dl.id} and make a new delivery.`);
    const r = issueDelivery(ds, dl.id, day);
    if (!r.dataset || !r.report.ok) return no(r.report.message);
    const sent = dl.lines.filter((l) => (l.picked ?? l.qty) > EPS).map((l) => `${l.picked ?? l.qty} ${nameOf(ds, l.product)}`).join(", ");
    return [r.dataset, { documents: [dl.id], movements: r.report.movements, message: `${dl.id} shipped to ${nameOf(ds, dl.customer)} on ${day}: ${sent}. It can be invoiced now.` }];
  },
  proof(ds, q, day) {
    const dl = delivery(ds, q.id, false), left = dl.issued_on ?? no(`${dl.id} has not been shipped yet.`), got = new Map((q.lines ?? []).map((l) => [l.order, l]));
    if (day < left) no(`${dl.id} left on ${left}: it can't arrive before.`);
    const short: string[] = [];
    const lines = dl.lines.map((l) => {
      const sent = l.picked ?? l.qty, received = got.get(l.order)?.received ?? null;
      if (received != null && !(Number(received) >= 0 && Number(received) <= sent + EPS)) no(`${l.order}: signed for between 0 and ${sent}.`);
      if (received != null && received < sent - EPS) short.push(`${r6(sent - received)} ${nameOf(ds, l.product)} on ${l.order}`);
      return { ...l, received };
    });
    const next = { ...ds, deliveries: swap(ds.deliveries, dl, { ...dl, lines, pod_on: day, pod_by: (q.by ?? "").slice(0, 120), pod_note: (q.note ?? "").slice(0, 200) }) };
    // on time is judged by the day the customer signed, where it is known
    const came = arrivals(next);
    next.closed_orders = (ds.closed_orders ?? []).map((c) => {
      const all = isSale(c) && lines.some((l) => l.order === c.id) ? came.get(c.id) : undefined;
      return all ? { ...c, first_delivery: all[0].on, last_delivery: all.at(-1)!.on } : c;
    });
    return [next, { documents: [dl.id], message: `${dl.id} delivered on ${day}${q.by ? `, signed by ${q.by}` : ""}.${short.length ? ` Signed for less: ${short.join(", ")}. Agree a return and credit it, or send the rest on a new order.` : ""}` }];
  },
  cancel_delivery(ds, q) {
    const dl = delivery(ds, q.id);
    return [{ ...ds, deliveries: ds.deliveries!.filter((d) => d !== dl), ...(ds.warehouse_tasks ? { warehouse_tasks: ds.warehouse_tasks.map((t) => (t.delivery === dl.id && t.status === "open" ? { ...t, status: "cancelled" as const } : t)) } : {}) },
      { documents: [dl.id], message: `${dl.id} cancelled: its lines are due to deliver again.` }];
  },

  // ---------------------------------------------------------------------------------------------- invoices and payments
  create_invoices(ds, q, day) {
    const groups = new Map<string, { customer: string; terms: string | null; entity: string | null; lines: InvoiceLine[] }>();
    const put = (customer: string, terms: string | null, entity: string | null, l: InvoiceLine) => {
      const key = [customer, terms ?? "", entity ?? ""].join("\u0001"), g = groups.get(key) ?? { customer, terms, entity, lines: [] };
      groups.set(key, g);
      const same = g.lines.find((x) => x.order && x.order === l.order && x.price === l.price);
      if (same) Object.assign(same, { qty: r6(same.qty + l.qty), movements: [...(same.movements ?? []), ...(l.movements ?? [])] });
      else g.lines.push(l);
    };
    const rated = (customer: string, l: InvoiceLine): InvoiceLine => {
      const rate = lineRate(ds, customer, l.product);
      return rate === customerRate(ds, customer) ? l : { ...l, tax_rate: rate };
    };
    if (q.customer && q.lines?.length) {   // written by hand, without an order behind it
      const customer = customerOf(ds, q.customer);
      for (const l of wanted(ds, q.lines, false)) {
        const price = priceLine(ds, customer, l.product, l.qty, l.price).net ?? no(`${nameOf(ds, l.product)} has no price. Enter one.`);
        put(customer, null, null, rated(customer, { order: null, product: l.product, qty: l.qty, price, movements: [] }));
      }
    } else {
      const only = q.orders?.length ? new Set(q.orders) : null;
      const open = toBill(ds).filter((b) => (!q.customer || b.customer === q.customer) && (!only || only.has(b.order) || only.has(lineRecord(ds, b.order)?.order ?? "")));
      const due = open.filter((b) => b.delivered_on <= day);
      if (only) {
        const later = open.filter((b) => b.delivered_on > day);
        if (later.length) {
          const first = later.reduce((a, b) => (a.delivered_on <= b.delivered_on ? a : b));
          const ids = [...new Set(later.map((b) => b.order))];
          no(`${ids.join(", ")} left on ${first.delivered_on} or later: an invoice can't be dated ${day}, before the goods went. Choose ${first.delivered_on} or a later date, or leave those orders out.`);
        }
      }
      if (!due.length && open.length) no(`What waits for an invoice left on ${open[0].delivered_on} or later: an invoice can't be dated ${day}, before the goods went. Choose ${open[0].delivered_on} or a later date.`);
      if (!due.length) no("Nothing shipped is waiting for an invoice.");
      for (const b of due) {
        const price = b.price ?? no(`${b.order} has no price. Give the order line or the product a price first.`);
        const from = (ds.movements ?? []).find((m) => m.id === b.movements[0])?.location, entity = (ds.locations ?? []).find((l) => l.id === from)?.entity || null;
        put(b.customer, headerOf(ds, lineRecord(ds, b.order)?.order)?.payment_terms ?? null, entity, rated(b.customer, { order: b.order, product: b.product, qty: b.qty, price, movements: b.movements }));
      }
    }
    const ids = (ds.invoices ?? []).map((i) => i.id), made: Invoice[] = [];
    for (const g of groups.values()) {
      const id = numbered(ids, "INV"), t = termsFor(ds, g.customer, g.terms);
      ids.push(id);
      made.push({ id, kind: "invoice", customer: g.customer, date: day, due_date: addDays(day, t.net), entered_by: q.by || "Planner", entity: g.entity, discount_date: t.discount > 0 ? addDays(day, t.discountDays) : null, discount: t.discount, payment_terms: t.id,
        lines: g.lines, tax_rate: customerRate(ds, g.customer), tax_split: taxSplit(ds, g.customer), payments: [], reference: null, sent_on: null, cancelled: false, cancelled_on: null, note: q.note ?? "", reminder_level: 0, reminded_on: null });
    }
    const untaxed = made.some((i) => !invoiceTotals(i, currencyOf(ds)).tax) && ds.sales?.tax_rate == null;
    return [{ ...ds, invoices: [...(ds.invoices ?? []), ...made] }, { documents: made.map((i) => i.id), message: `${made.map((i) => `${i.id} to ${nameOf(ds, i.customer)}: ${says(ds, invoiceTotals(i, currencyOf(ds)).total)}, due ${i.due_date}`).join("; ")}.${untaxed ? " No tax rate is set, so no tax was added. Set it under Selling → Customers → Selling settings." : ""}` }];
  },
  pay(ds, q, day) {
    const inv = invoice(ds, q.id), cur = currencyOf(ds), round = moneyRounder(cur), { total, open } = invoiceTotals(inv, cur);
    if (open <= 0.005) no(`${inv.id} is already paid.`);
    if (day < inv.date) no(`${inv.id} was made on ${inv.date}: it can't be paid before.`);
    const early = discountOpen(inv, day), withDiscount = early ? round(total * (1 - inv.discount)) : open, amount = q.amount == null ? withDiscount : round(Number(q.amount));
    if (!Number.isFinite(amount) || amount <= 0) no("Enter an amount above zero.");
    if (amount > open + 0.005) no(`${inv.id} has ${says(ds, open)} left to pay. Enter that or less.`);
    const discount = early && amount >= withDiscount - 0.005 ? round(open - amount) : 0;
    const paid = { ...inv, payments: [...(inv.payments ?? []), { date: day, amount, reference: (q.reference || "").slice(0, 64), discount }] }, rest = invoiceTotals(paid, cur).open;
    return [{ ...ds, invoices: swap(ds.invoices, inv, paid) }, { documents: [inv.id], message: `${says(ds, amount)} ${inv.kind === "credit_note" ? "paid out" : "received"} for ${inv.id} on ${day}${discount ? `, cash discount ${says(ds, discount)}` : ""}${rest <= 0.005 ? "; settled." : `; ${says(ds, rest)} still open.`}` }];
  },
  cancel_invoice(ds, q, day) {
    const inv = invoice(ds, q.id), credit = live(ds, "credit_note").find((i) => i.reference === inv.id);
    if (day < inv.date) no(`${inv.id} was made on ${inv.date}: it can't be cancelled before.`);
    if (inv.payments?.length) no(`${inv.id} has a payment on it, so it cannot be cancelled. Put it right with a credit note.`);
    if (credit) no(`${inv.id} has credit note ${credit.id}. Cancel that first.`);
    const back = new Set(inv.kind === "credit_note" ? inv.lines.map((l) => l.ret).filter(Boolean) : []);
    return [{ ...ds, invoices: swap(ds.invoices, inv, { ...inv, cancelled: true, cancelled_on: day, note: [inv.note, `Cancelled${q.reason ? `: ${q.reason}` : ""}`].filter(Boolean).join(" · ").slice(0, 400) }),
      ...(back.size ? {
        returns: (ds.returns ?? []).map((r) => {
          if (!back.has(r.id)) return r;
          const rr = r as ReturnWithCredits;
          const rest = (rr.credit_notes ?? (rr.credit_note ? [rr.credit_note] : [])).filter((id) => id !== inv.id);
          return { ...r, credit_note: rest[0] ?? null, ...(rr.credit_notes ? { credit_notes: rest } : {}) } as List<"returns">;
        }),
      } : {}) },
    { documents: [inv.id], message: `${inv.id} cancelled${q.reason ? ` (${q.reason})` : ""}${inv.kind === "invoice" && inv.lines.some((l) => l.movements?.length) ? ": its goods are waiting to be billed again." : "."}` }];
  },
  remind(ds, q, day) {
    const cur = currencyOf(ds), due = (ds.invoices ?? []).map((i) => ({ i, level: i.customer === q.customer ? reminderDue(ds, i, day) : 0 })).filter((x) => x.level);
    if (!due.length) no(`No invoice of ${nameOf(ds, q.customer ?? "")} is due a payment reminder on ${day}.`);
    return [{ ...ds, invoices: ds.invoices!.map((i) => { const x = due.find((d) => d.i === i); return x ? { ...i, reminder_level: x.level, reminded_on: day } : i; }) },
      { documents: due.map((x) => x.i.id), message: `Noted: payment reminder ${Math.max(...due.map((x) => x.level))} to ${nameOf(ds, q.customer!)} on ${day}, for ${due.map(({ i }) => `${i.id} (${count(diffDays(i.due_date, day), "day")} overdue, ${says(ds, invoiceTotals(i, cur).open)})`).join("; ")}.` }];
  },

  // ---------------------------------------------------------------------------------------------- returns
  create_return(ds, q, day) {
    const customer = (ds.locations ?? []).find((l) => l.id === q.customer)?.id ?? no("Choose the customer first."), qty = Number(q.qty), line = q.order ? lineRecord(ds, q.order) : null, product = q.product ?? line?.product ?? "";
    if (!(ds.products ?? []).some((p) => p.id === product)) no("Choose the product that comes back.");
    if (!Number.isFinite(qty) || qty <= EPS) no("Enter how many come back, above zero.");
    if (q.order && (!line || line.location !== customer || line.product !== product)) no(`${q.order} is not an order line of ${nameOf(ds, product)} for ${nameOf(ds, customer)}.`);
    const sold = q.order ? salesMoves(ds).filter((m) => m.reference === q.order) : [];
    if (q.order) {
      const left = r6(sum(sold, (m) => m.qty) - sum((ds.returns ?? []).filter((r) => r.order === q.order), (r) => r.received_qty ?? r.qty));
      if (qty > left + EPS) no(`${left} of ${q.order} were shipped and not returned yet.`);
    }
    // it comes back in the batch it was sold in, so it doesn't keep any longer than it did
    const lots = [...new Set(sold.map((m) => m.batch).filter(Boolean) as string[])], batch = q.batch || (lots.length === 1 ? lots[0] : null);
    if (lots.length > 1 && !batch) no(`${q.order} was sold in batches ${lots.join(", ")}. Say which one comes back.`);
    if (batch && lots.length && !lots.includes(batch)) no(`${q.order} had nothing of batch ${batch}: it was sold in ${lots.join(", ")}.`);
    const price = (line ? netPrice(ds, line) : sellingPriceOf(ds, customer, product)) ?? no(`${nameOf(ds, product)} has no price, so there is nothing to pay back. Give it a price first.`);
    const at = q.location || sold[0]?.location, place = (ds.locations ?? []).find((l) => l.id === at && l.type !== "supplier" && l.type !== "customer") ?? no("Say which plant or warehouse the goods come back to.");
    const id = numbered((ds.returns ?? []).map((r) => r.id), "RET");
    const r = { id, customer, order: q.order || null, product, qty, price, location: place.id, reason: (q.reason ?? "").slice(0, 200), created_on: day, stock_type: q.stock_type ?? "quality", batch, received_on: null, received_qty: null, movements: [], credit_note: null, note: q.note ?? "" };
    return [{ ...ds, returns: [...(ds.returns ?? []), r as List<"returns">] }, { documents: [id], message: `Return ${id}: ${qty} ${nameOf(ds, product)} from ${nameOf(ds, customer)} expected at ${nameOf(ds, place.id)}${q.reason ? ` (${q.reason})` : ""}.` }];
  },
  receive_return(ds, q, day) {
    const r = returned(ds, q.id), qty = q.qty != null ? Number(q.qty) : r.qty, into = q.stock_type ?? r.stock_type;
    if (r.received_on) no(`${r.id} came back on ${r.received_on} already.`);
    if (!Number.isFinite(qty) || qty <= EPS || qty > r.qty + EPS) no(`Receive between 0 and ${r.qty}.`);
    const p = postActual(ds, { action: "take_back", order: r.id, location: r.location, product: r.product, qty, date: day, stock_type: into, batch: q.batch || r.batch || undefined, note: `Customer return ${r.id}${r.reason ? `: ${r.reason}` : ""}` });
    if (!p.dataset || !p.report.ok) return no(p.report.message);
    const next = { ...p.dataset, returns: p.dataset.returns!.map((x) => (x.id === r.id ? { ...x, received_on: day, received_qty: r6(qty), stock_type: into, movements: p.report.movements } : x)) };
    return [next, { documents: [r.id], movements: p.report.movements, message: `${r.id}: ${qty} ${nameOf(ds, r.product)} back at ${nameOf(ds, r.location)} into ${into === "quality" ? "quality inspection" : into === "blocked" ? "blocked stock" : "stock ready to sell"}. Credit it to pay the customer back.` }];
  },
  credit_return(ds, q, day) {
    const r = returned(ds, q.id);
    if (!r.received_on) no(`${r.id} has not come back yet. Receive it first.`);
    if (!q.date && day < r.received_on!) day = r.received_on!;
    if (day < r.received_on!) no(`${r.id} came back on ${r.received_on}: its credit note can't be dated before that.`);
    const credits = live(ds, "credit_note").filter((i) => i.customer === r.customer), same = (l: InvoiceLine) => !!r.order && l.order === r.order && l.product === r.product;
    let left = r6((r.received_qty ?? r.qty) - sum(credits, (i) => sum(i.lines.filter((l) => l.ret === r.id), (l) => l.qty)));
    const rr = r as ReturnWithCredits;
    if (left <= EPS) no(`${r.id} has already been credited (${rr.credit_notes?.length ? rr.credit_notes.join(", ") : r.credit_note}).`);
    // paid back on the invoices the goods were billed on, never more than was billed there
    const parts: { lines: InvoiceLine[]; like: Pick<Invoice, "tax_rate" | "tax_split" | "entity">; reference: string | null }[] = [];
    let billed = 0;
    for (const inv of live(ds, "invoice").filter((i) => i.customer === r.customer)) {
      let used = sum(credits.filter((c) => c.reference === inv.id), (c) => sum(c.lines.filter(same), (l) => l.qty));
      const lines: InvoiceLine[] = [];
      for (const l of inv.lines.filter(same)) {
        billed += l.qty;
        const take = r6(Math.min(left, Math.max(0, l.qty - used)));
        used = Math.max(0, used - l.qty);
        if (take <= EPS) continue;
        lines.push({ order: r.order, product: r.product, qty: take, price: l.price, ret: r.id, tax_rate: l.tax_rate ?? null, movements: [] });
        left = r6(left - take);
      }
      if (lines.length) parts.push({ lines, like: inv, reference: inv.id });
    }
    if (left > EPS) {
      if (r.order) {
        const shipped = sum(salesMoves(ds).filter((m) => m.reference === r.order), (m) => m.qty), loose = sum(credits.filter((c) => !c.reference), (c) => sum(c.lines.filter(same), (l) => l.qty));
        if (left > Math.max(0, shipped - billed - loose) + EPS) no(`${r.id}: the goods billed have already been credited.`);
      }
      parts.push({ lines: [{ order: r.order, product: r.product, qty: left, price: r.price, ret: r.id, tax_rate: lineRate(ds, r.customer, r.product), movements: [] }], like: { tax_rate: customerRate(ds, r.customer), tax_split: taxSplit(ds, r.customer), entity: null }, reference: null });
    }
    const ids = (ds.invoices ?? []).map((i) => i.id);
    const made = parts.map((p): Invoice => {
      const id = numbered(ids, "CN");
      ids.push(id);
      return { id, kind: "credit_note", customer: r.customer, date: day, due_date: day, entered_by: q.by || "Planner", entity: p.like.entity ?? null, discount_date: null, discount: 0, payment_terms: null, lines: p.lines, tax_rate: p.like.tax_rate, tax_split: p.like.tax_split,
        payments: [], reference: p.reference, sent_on: null, cancelled: false, cancelled_on: null, note: `Return ${r.id}`, reminder_level: 0, reminded_on: null };
    });
    const prevNotes = rr.credit_notes ?? (rr.credit_note ? [rr.credit_note] : []);
    const allNotes = [...new Set([...prevNotes, ...made.map((i) => i.id)])];
    return [{ ...ds, invoices: [...(ds.invoices ?? []), ...made], returns: swap(ds.returns, r, { ...r, credit_note: allNotes[0], credit_notes: allNotes } as List<"returns">) }, { documents: [...made.map((i) => i.id), r.id], message: `${made.map((i) => `Credit note ${i.id} for ${nameOf(ds, r.customer)}: ${says(ds, invoiceTotals(i, currencyOf(ds)).total)}${i.reference ? ` against ${i.reference}` : ""}`).join("; ")}.` }];
  },
};

function openQuote(ds: Dataset, id?: string | null) {
  const q = (ds.quotations ?? []).find((x) => x.id === id) ?? no(`There is no quotation ${id ?? ""}.`);
  if (q.status !== "open") no(`${q.id} is already ${q.status}${q.order ? ` (order ${q.order})` : ""}.`);
  return q;
}
function delivery(ds: Dataset, id?: string | null, toShip = true) {
  const d = (ds.deliveries ?? []).find((x) => x.id === id) ?? no(`There is no delivery ${id ?? ""}.`);
  if (toShip && d.issued_on) no(`${d.id} left on ${d.issued_on} already.`);
  return d;
}
function invoice(ds: Dataset, id?: string | null) {
  const i = (ds.invoices ?? []).find((x) => x.id === id) ?? no(`There is no invoice ${id ?? ""}.`);
  if (i.cancelled) no(`${i.id} is cancelled.`);
  return i;
}
const returned = (ds: Dataset, id?: string | null) => (ds.returns ?? []).find((x) => x.id === id) ?? no(`There is no return ${id ?? ""}.`);
const discountOpen = (i: Invoice, day: string) => !i.cancelled && (i.discount ?? 0) > 0 && !!i.discount_date && day <= i.discount_date && !i.payments?.length;
/** The payment reminder an unpaid invoice has reached and not had yet (0: none due). */
function reminderDue(ds: Dataset, i: Invoice, day: string): number {
  if (i.kind !== "invoice" || i.cancelled || i.due_date >= day || invoiceTotals(i, currencyOf(ds)).open <= 0.005) return 0;
  const reached = (ds.sales?.reminder_days ?? [7, 21, 35]).filter((d) => diffDays(i.due_date, day) >= d).length;
  return reached > (i.reminder_level ?? 0) ? reached : 0;
}

export function salesAction(ds: Dataset, req: SalesRequest): S["SalesActionResponse"] {
  const report = (r: Partial<Report>): Report => ({ ok: true, message: "", documents: [], movements: [], promises: [], firmed: [], credit_block: false, ...r });
  try {
    const act = Object.hasOwn(ACTIONS, req.action ?? "") ? ACTIONS[req.action!] : no(`This server cannot do '${req.action}' yet. Nothing was changed.`);
    if (req.date && !isDay(req.date)) no(`“${req.date}” is not a date.`);
    const [dataset, r] = act(ds, req, req.date || today(ds));
    return { dataset, patch: null, report: report(r) };
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return { dataset: null, patch: null, report: report({ ok: false, message: e.message }) };
  }
}

// ------------------------------------------------------------------------------------------------ the view
type OrderLine = SalesView["orders"][number]["lines"][number];
function statusOf(lines: OrderLine[], held: boolean): string {
  if (lines.length && lines.every((l) => l.cancelled && l.delivered <= EPS)) return "cancelled";
  if (held && lines.some((l) => !l.closed)) return "credit block";
  const shipped = sum(lines, (l) => l.delivered);
  if (lines.length && lines.every((l) => l.closed || l.open <= EPS)) return shipped > EPS && lines.every((l) => l.invoiced >= l.delivered - EPS) ? "invoiced" : "delivered";
  return shipped > EPS ? "partly delivered" : "open";
}

/** Everything sold: orders with their lines, quotations, deliveries, invoices, returns, what is due to ship and to bill,
 *  and what each customer stands for against the credit limit. */
export function buildSalesView(ds: Dataset, asOf?: string): SalesView {
  const day = asOf || today(ds), currency = currencyOf(ds), round = moneyRounder(currency), moves = salesMoves(ds), bill = toBill(ds);
  const invoiced = new Map<string, number>();
  for (const l of live(ds, "invoice").flatMap((i) => i.lines)) if (l.order) invoiced.set(l.order, r6((invoiced.get(l.order) ?? 0) + l.qty));
  const closed = new Map((ds.closed_orders ?? []).filter(isSale).map((c) => [c.id, c]));
  const view = (d: Demand): OrderLine => {
    const id = d.id!, c = closed.get(id), delivered = c && !moves.some((m) => m.reference === id) ? c.delivered_qty : deliveredOn(ds, id), qty = c ? c.ordered_qty : orderedQty(ds, d);
    const price = netPrice(ds, d), kept = (ds.confirmations ?? []).filter((x) => x.order === id).map((x) => x.date).sort(), off = d.discount ?? 0;
    return { id, product: d.product, qty, delivered, invoiced: invoiced.get(id) ?? 0, returned: r6(sum((ds.returns ?? []).filter((r) => r.order === id), (r) => r.received_qty ?? 0)), open: c ? 0 : r6(d.qty), on_delivery: r6(onDeliveries(ds, id)),
      date: d.date, promised: kept[kept.length - 1] ?? c?.promised_date ?? null, ship_from: c ? null : shipsFrom(ds, d), price, list_price: price === null ? null : r6(off > 0 && off < 1 ? price / (1 - off) : price), discount: off,
      value: price === null ? null : round(qty * price), closed: !!c, cancelled: !!c?.cancelled };
  };
  const total = (lines: OrderLine[]) => (lines.some((l) => l.value === null) ? null : round(sum(lines, (l) => l.value!)));
  const open = openLines(ds), number = (id: string) => Number(id.slice(id.lastIndexOf("/") + 1)) || 0;
  const orders: SalesView["orders"] = (ds.sales_orders ?? []).map((h) => {
    const was = [...closed.values()].filter((c) => (c.source_order as Partial<Demand> | null)?.order === h.id).map((c) => lineRecord(ds, c.id)!);
    const lines = [...open.filter((d) => d.order === h.id), ...was].sort((a, b) => number(a.id!) - number(b.id!)).map(view);
    return { id: h.id, customer: h.customer, order_date: h.order_date, customer_ref: h.customer_ref ?? "", payment_terms: termsFor(ds, h.customer, h.payment_terms).text, quotation: h.quotation ?? null, credit_block: !!h.credit_block, credit_note: h.credit_note ?? "",
      confirmation_sent_on: h.confirmation_sent_on ?? null, lines, value: total(lines), status: statusOf(lines, !!h.credit_block), header: true };
  });
  // orders of one line, taken without a header; a closed one still shows while its delivery is on record here
  const single = [...open.filter((d) => !headerOf(ds, d.order)), ...[...closed.values()].filter((c) => !headerOf(ds, (c.source_order as Partial<Demand> | null)?.order) && moves.some((m) => m.reference === c.id)).map((c) => lineRecord(ds, c.id)!)];
  for (const d of single) {
    const l = view(d);
    orders.push({ id: d.id!, customer: d.location, order_date: d.date, customer_ref: d.customer_ref ?? "", payment_terms: termsFor(ds, d.location).text, quotation: null, credit_block: false, credit_note: "", confirmation_sent_on: null, lines: [l], value: l.value, status: statusOf([l], false), header: false });
  }

  const billed = new Set(live(ds, "invoice").flatMap((i) => i.lines.flatMap((l) => l.movements ?? [])));
  const deliveries: SalesView["deliveries"] = (ds.deliveries ?? []).map((d) => ({ id: d.id, customer: d.customer, ship_from: d.ship_from, planned_on: d.planned_on, qty: r6(sum(d.lines, (l) => l.picked ?? l.qty)), lines: d.lines.length,
    status: d.pod_on ? "delivered" : d.issued_on ? "shipped" : d.packages ? "packed" : d.lines.every((l) => l.picked != null) ? "picked" : "to pick", packages: d.packages ?? null, gross_kg: d.gross_kg ?? null, issued_on: d.issued_on ?? null, pod_on: d.pod_on ?? null,
    short: r6(sum(d.lines, (l) => (l.received == null ? 0 : (l.picked ?? l.qty) - l.received))), invoiced: !!d.movements?.length && d.movements.every((m) => billed.has(m)) }));
  const invoices: SalesView["invoices"] = (ds.invoices ?? []).map((i) => {
    const t = invoiceTotals(i, currency), late = t.open > 0.005 && i.kind === "invoice" && i.due_date < day ? diffDays(i.due_date, day) : 0, early = discountOpen(i, day);
    return { id: i.id, kind: i.kind, customer: i.customer, date: i.date, due_date: i.due_date, net: t.net, tax: t.tax, total: t.total, open: t.open, status: i.cancelled ? "cancelled" : t.open <= 0.005 ? "paid" : late ? "overdue" : i.payments?.length ? "part paid" : "open",
      days_overdue: late, discount_until: early ? i.discount_date! : null, discount_amount: early ? round(t.total * i.discount) : 0, reminder_level: i.reminder_level ?? 0, reminded_on: i.reminded_on ?? null, reminder_due: reminderDue(ds, i, day), tax_parts: t.parts };
  });
  const names = new Set([...(ds.locations ?? []).filter((l) => l.type === "customer").map((l) => l.id), ...(ds.customers ?? []).map((c) => c.customer), ...orders.map((o) => o.customer), ...invoices.map((i) => i.customer)]);
  const customers: SalesView["customers"] = [...names].sort().map((customer) => {
    const c = (ds.customers ?? []).find((x) => x.customer === customer), e = exposureOf(ds, customer, bill), mine = invoices.filter((i) => i.customer === customer);
    return { customer, credit_limit: c?.credit_limit ?? null, open_orders: e.orders, to_bill: e.billable, receivable: e.receivable, exposure: e.total, overdue: round(sum(mine.filter((i) => i.status === "overdue"), (i) => i.open)), headroom: c?.credit_limit == null ? null : round(c.credit_limit - e.total),
      payment_terms: termsFor(ds, customer).text, blocked: !!c?.blocked, reminder_due: Math.max(0, ...mine.map((i) => i.reminder_due)) };
  });
  const last = <T extends { id: string }>(v: T[]) => v.sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
  return { currency, as_of: day, orders: last(orders), deliveries: last(deliveries), to_deliver: dueToShip(ds, day), to_bill: bill, customers,
    quotations: last((ds.quotations ?? []).map((q) => ({ id: q.id, customer: q.customer, quote_date: q.quote_date, valid_to: q.valid_to, status: q.status === "open" && q.valid_to < day ? "expired" : q.status, value: round(sum(q.lines, (l) => l.qty * l.price)), lines: q.lines.length, order: q.order ?? null }))),
    invoices: invoices.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id, "en", { numeric: true })),
    returns: last((ds.returns ?? []).map((r) => ({ id: r.id, customer: r.customer, product: r.product, qty: r.qty, received_qty: r.received_qty ?? null, status: r.credit_note ? "credited" : r.received_on ? "received" : "expected", value: round((r.received_qty ?? r.qty) * r.price), order: r.order ?? null, credit_note: r.credit_note ?? null }))) };
}

/** The view with the day the customer has all of a line by the plan, and the day its goods leave when that is later than the list says. */
export function withPlanDates(ds: Dataset, view: SalesView, days: [string, string | null][]): SalesView {
  const byId = new Map((ds.demand ?? []).map((d) => [d.id, d])), at = new Map<string, string>();
  for (const [part, day] of days) {
    const id = byId.has(part) ? part : part.replace(/~\d+$/, ""); // an order planned in parts is there with the last of them
    if (day && day > (at.get(id) ?? "")) at.set(id, day);
  }
  return { ...view,
    orders: view.orders.map((o) => ({ ...o, lines: o.lines.map((l) => ({ ...l, planned: l.open > EPS ? at.get(l.id) ?? null : null })) })),
    to_deliver: view.to_deliver.map((t) => {
      const day = at.get(t.order), leaves = day ? leavesOn(ds, { ...byId.get(t.order)!, date: day }, t.ship_from) : null;
      return { ...t, planned: leaves && leaves > t.ship_date ? leaves : null };
    }) };
}
