/** Customer orders one line at a time (take, change, cancel, ship a substitute), the promises kept with them, and
 *  making the plan's proposals firm. Each says what it did, or changes nothing. */
import { Refused } from "../refused.ts";
import type { Dataset, S } from "../types.ts";
import { addDays, computePlanBundle, diffDays, runPlan, sellingPriceOf } from "./core.ts";
import { createPurchaseOrders } from "./buying.ts";
import { promisedFor, reversedMoves } from "./execution.ts";
import { freeNumber, reservationsOf } from "./firm.ts";
import { suggested } from "./suggestions.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { scheduleMake } from "./plan/leadtime.ts";
import { toDay, toIso } from "./plan/time.ts";
import { runPromise } from "./planning.ts";
import { breaks, promiseInPlace, promiseSooner, shipTogether } from "./promise/run.ts";
import { reversalTarget } from "./reversals.ts";
import { isDay } from "./say.ts";

type Demand = NonNullable<Dataset["demand"]>[number];
type Promise_ = S["OrderPromise"];
const EPS = 1e-6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const no = (message: string): never => { throw new Refused(message, 422); };
const nameOf = (ds: Dataset, id: string) => ds.locations?.find((l) => l.id === id)?.name || ds.products?.find((p) => p.id === id)?.name || id;
export function deliveredOn(ds: Dataset, id: string): number {
  const back = reversedMoves(ds);
  return r3((ds.movements ?? []).filter((m) => m.type === "sale" && m.reference === id && !back.has(m.id) && !reversalTarget(m)).reduce((t, m) => t + m.qty, 0));
}

/** The plan the person looked at is still the plan: what they picked means the same orders. */
export function samePlan(ds: Dataset, seen: unknown) {
  const plan = runPlan(ds);
  if (seen !== plan.firming_sha256 && typeof seen === "string" && seen) throw new Refused("The plan has changed since you looked at it. Recalculate it and choose again.", 409);
  return plan;
}

function kept(result: { orders: Promise_[] }): NonNullable<Dataset["confirmations"]> {
  return result.orders.flatMap((o) => o.lines.map((l) => ({ order: o.order, ship_from: l.ship_from, ship_date: l.ship_date, date: l.date, qty: l.qty, method: l.method, goods_issue: l.goods_issue ?? l.ship_date })));
}
/** Keep the promises just calculated, for every open order. */
export function commitPromise(ds: Dataset, mode: "entry" | "bop") {
  const result = runPromise(ds, mode);
  if (!result.ok) return { dataset: null, patch: null, committed: 0, result };
  const confirmations = kept(result);
  return { dataset: { ...ds, confirmations }, patch: null, committed: confirmations.length, result };
}

/** Put an order line in, promised after every order already taken. */
export function takeLine(rest: Dataset, line: Demand): { dataset: Dataset; promise: Promise_ } {
  const checked = runPromise(rest, "check", [line]), promise = checked.checked;
  if (!checked.ok || !promise) return no(checked.issues.find((i) => i.severity === "error")?.message ?? "The order can't be checked against the plan.");
  return { promise, dataset: { ...rest, demand: [...(rest.demand ?? []), line], confirmations: [...(rest.confirmations ?? []), ...kept({ orders: [{ ...promise, order: line.id! }] })] } };
}
/** An open order promised with the plan that already counts on it, after every other order: `was` is the line it replaces. */
function promiseChange(ds: Dataset, was: Demand, line: Demand): { dataset: Dataset; promise: Promise_ } {
  const demand = ds.demand!.map((x) => (x === was ? line : x));
  const same = (["qty", "date", "priority"] as const).every((k) => was[k] === line[k]) && !was.complete_delivery === !line.complete_delivery;
  // nothing that decides the date changed: what was promised stays promised
  const dataset: Dataset = { ...ds, demand, confirmations: same ? ds.confirmations : (ds.confirmations ?? []).filter((c) => c.order !== line.id) };
  const checked = promiseInPlace(dataset, line.id!), promise = checked.checked;
  if (!checked.ok || !promise) return no(checked.issues.find((i) => i.severity === "error")?.message ?? "The order can't be checked against the plan.");
  return { promise, dataset: same ? dataset : { ...dataset, confirmations: [...dataset.confirmations!, ...kept({ orders: [promise] })] } };
}
/** Every open line of an order moved to the day the last of them can ship, or none promised until all can. */
export function linesTogether(ds: Dataset, order: string): [Dataset, Promise_[]] {
  const promises = shipTogether(ds, order), ids = new Set(promises.map((p) => p.order));
  return [{ ...ds, confirmations: [...(ds.confirmations ?? []).filter((c) => !ids.has(c.order)), ...kept({ orders: promises })] }, promises];
}
/** What a line was ordered for: what is open and what already went. */
export const orderedQty = (ds: Dataset, d: Demand) => d.ordered_qty ?? r3(d.qty + deliveredOn(ds, d.id!));

export const promisedWords = (p: Promise_) => p.status === "on_time" ? "all on the date asked"
  : p.lines.length ? `promised ${p.lines.map((l) => `${r3(l.qty)} on ${l.date}`).join(", ")}${p.unconfirmed > EPS ? `; ${r3(p.unconfirmed)} not promised yet` : ""}`
    : `nothing can be promised yet${p.reason ? ` (${p.reason})` : ""}`;

/** Whose saved promise the plan no longer keeps once this is in: said in the same breath, not found out later. */
export function brokenWords(ds: Dataset, then: Dataset): string {
  const list = breaks(ds, then);
  return list.length ? ` This makes ${list.map((b) => `${b.order} late (${r3(b.qty)} of ${nameOf(ds, b.product)} for ${nameOf(ds, b.location)}, promised for ${b.date})`).join(", ")}: ` +
    "expedite, or tell the customer." : "";
}

export type OrderChange = Partial<S["SalesOrderChange"]>;
export interface OrderRequest { action: string; order?: Partial<Demand> | null; id?: string | null; changes?: OrderChange | null; date?: string | null; reason?: string; product?: string | null; qty?: number | null }

export function salesOrder(ds: Dataset, req: OrderRequest): S["SalesOrderResponse"] {
  const done = (dataset: Dataset, order: string, message: string, promise: Promise_ | null = null): S["SalesOrderResponse"] =>
    ({ dataset, patch: null, report: { ok: true, order, message, promise, firmed: [] } });
  const put = takeLine;
  const supply = (p: Promise_) => (p.lines.some((l) => l.method !== "atp") ? " It needs supply that is only planned: make that firm once the plan is recalculated." : "");
  const open = (): Demand => (ds.demand ?? []).find((d) => d.kind === "sales_order" && d.id === req.id) ?? no(`${req.id || "No order"} is not an open sales order.`);
  const without = (d: Demand): Dataset => ({ ...ds, demand: ds.demand!.filter((x) => x !== d), confirmations: (ds.confirmations ?? []).filter((c) => c.order !== d.id) });

  if (req.action === "accept") {
    const o = req.order ?? no("There is no order to take.");
    const place = ds.locations?.find((l) => l.id === o.location) ?? no(`There is no customer ${o.location || "named"}.`);
    if (place.type === "supplier") no(`${place.name || place.id} is a supplier. An order comes from a customer.`);
    if (!ds.products?.some((p) => p.id === o.product)) no(`There is no product ${o.product || "named"}.`);
    if (!(Number.isFinite(Number(o.qty)) && Number(o.qty) > 0)) no("An order needs a quantity above zero.");
    if (!isDay(o.date)) no("An order needs the date it is wanted.");
    const id = o.id || nextOrder(ds);
    if (usedIds(ds).has(id)) no(`${id} is an order number already. Leave it empty to get the next one.`);
    const line = { priority: 3, ...o, id, qty: Number(o.qty), kind: "sales_order", ordered_qty: null, period_days: null } as Demand;
    const r = put(ds, line);
    return done(r.dataset, id, `${id} taken: ${line.qty} ${nameOf(ds, line.product)} for ${nameOf(ds, line.location)}, asked for ${line.date}; ${promisedWords(r.promise)}.${supply(r.promise)}${brokenWords(ds, r.dataset)}`, r.promise);
  }
  if (req.action === "change") {
    const d = open(), c = req.changes ?? {}, ordered = orderedQty(ds, d), sent = deliveredOn(ds, d.id!), line: Demand = { ...d };
    if (c.qty != null) {
      const qty = Number(c.qty);
      if (!(Number.isFinite(qty) && qty > 0)) no("An order needs a quantity above zero.");
      if (qty <= Math.max(sent, ordered - d.qty) + EPS && ordered - d.qty > EPS) no(`${r3(ordered - d.qty)} of ${d.id} are delivered already. To stop there, cancel the rest.`);
      line.qty = r3(qty - (ordered - d.qty));
      if (d.ordered_qty != null) line.ordered_qty = qty;
    }
    if (c.date != null) line.date = isDay(c.date) ? c.date : no(`“${c.date}” is not a date.`);
    if (c.priority != null) line.priority = c.priority;
    if (c.price !== undefined) line.price = c.price === null || (typeof c.price === "number" && Number.isFinite(c.price) && c.price >= 0) ? c.price : no("A price must be a finite number of zero or more.");
    if (c.complete_delivery != null) line.complete_delivery = c.complete_delivery;
    if (c.customer_ref != null) line.customer_ref = c.customer_ref;
    const r = promiseChange(ds, d, line);
    return done(r.dataset, d.id!, `${d.id} changed; ${promisedWords(r.promise)}.${supply(r.promise)}${brokenWords(ds, r.dataset)}`, r.promise);
  }
  if (req.action === "sooner") {
    const d = open(), r = promiseSooner(ds, d.id!) ?? no(`${d.id} can't be promised sooner as things are, so its promise stays.`);
    if ("later" in r) return no(`Promised sooner, ${d.id} would make ${r.later.join(", ")} later, so its promise stays.`);
    return done(r.dataset, d.id!, `${d.id} is promised sooner: ${promisedWords(r.promise)}. No other order gets later.`, r.promise);
  }
  if (req.action === "cancel") {
    const d = open(), ordered = orderedQty(ds, d);
    return done(cancelled(without(d), ds, d, isDay(req.date) ? req.date : ds.settings.planning_start), d.id!,
      `${d.id} cancelled: ${r3(ordered - d.qty) > 0 ? `${r3(ordered - d.qty)} delivered, ` : ""}${d.qty} ${nameOf(ds, d.product)} no longer wanted${req.reason ? ` (${req.reason})` : ""}. Its promised stock is free for other orders.`);
  }
  if (req.action === "substitute") {
    const d = open(), product = req.product ?? "", qty = req.qty == null ? d.qty : Number(req.qty);
    const ok = (ds.substitutions ?? []).some((s) => s.product === d.product && s.substitute === product && (!s.customers?.length || s.customers.includes(d.location))
      && (!s.valid_from || s.valid_from <= d.date) && (!s.valid_to || d.date <= s.valid_to));
    if (!ok) no(`${nameOf(ds, product)} is not a substitute for ${nameOf(ds, d.product)} for ${nameOf(ds, d.location)} on ${d.date}. Add it under Substitutions.`);
    if (!(qty > 0) || qty > d.qty + EPS) no(`${d.id} has ${d.qty} open. Between 0 and that can ship as a substitute.`);
    const whole = qty >= d.qty - EPS, ordered = orderedQty(ds, d);
    let rest = without(d);
    if (whole) rest = cancelled(rest, ds, d, ds.settings.planning_start);
    else rest = promiseChange(ds, d, { ...d, qty: r3(d.qty - qty), ...(d.ordered_qty != null ? { ordered_qty: r3(ordered - qty) } : {}) }).dataset;
    const id = d.order ? nextLine(rest, d.order) : nextOrder({ ...rest, demand: ds.demand });
    const r = put(rest, { id, location: d.location, product, date: d.date, qty: r3(qty), kind: "sales_order", priority: d.priority, complete_delivery: d.complete_delivery,
      price: d.price ?? sellingPriceOf(ds, d.location, d.product), customer_ref: d.customer_ref, order: d.order, discount: d.discount, substitute_for: d.id } as Demand);
    return done(r.dataset, id, `${id}: ${r3(qty)} ${nameOf(ds, product)} ship in place of ${nameOf(ds, d.product)}; ${promisedWords(r.promise)}. ${whole ? `${d.id} is closed` : `${d.id} keeps ${r3(d.qty - qty)}`}.${supply(r.promise)}${brokenWords(ds, r.dataset)}`, r.promise);
  }
  return no(`This server cannot do '${req.action}' with an order. Nothing was changed.`);
}

const usedIds = (ds: Dataset) => new Set([...(ds.sales_orders ?? []).map((o) => o.id), ...(ds.demand ?? []).map((d) => d.id ?? ""), ...(ds.closed_orders ?? []).map((c) => c.id)]);
export const nextOrder = (ds: Dataset) => `SO-${String(Math.max(0, ...[...usedIds(ds)].map((id) => Number(/^SO-(\d+)/.exec(id)?.[1] ?? 0))) + 1).padStart(5, "0")}`;
export const nextLine = (ds: Dataset, order: string) => `${order}/${Math.max(0, ...[...usedIds(ds)].filter((id) => id.startsWith(`${order}/`)).map((id) => Number(id.slice(order.length + 1)) || 0)) + 10}`;
/** `rest` with the line logged as closed: what was delivered, and that the remainder was cancelled. */
function cancelled(rest: Dataset, ds: Dataset, d: Demand, on: string): Dataset {
  const ordered = orderedQty(ds, d);
  const closed = { kind: "sales", id: d.id, location: d.location, product: d.product, counterparty: null, ordered_qty: ordered, delivered_qty: deliveredOn(ds, d.id!), due_date: d.date, ...promisedFor(d),
    closed_on: on, cancelled: true, price: d.price ?? null, source_order: d } as unknown as NonNullable<Dataset["closed_orders"]>[number];
  return { ...rest, closed_orders: [...(rest.closed_orders ?? []), closed] };
}

/** Make planned orders firm: production and transfers as open orders, purchases as purchase orders grouped by supplier. */
export function firmOrders(ds: Dataset, b: { ids?: string[] | null; within_days?: number | null; starts?: Record<string, string> | null; plan_sha256?: unknown }): S["FirmResponse"] {
  samePlan(ds, b.plan_sha256);
  const { plan, requirements, deliveries, placed } = computePlanBundle(ds), data = canonicalPlanInput(ds), first = ds.settings.planning_start, wanted = b.ids?.length ? new Set(b.ids) : null;
  const picked = plan.orders.filter((o) => (wanted ? wanted.has(o.id) : b.within_days != null && diffDays(ds.settings.planning_start, o.start_date) <= b.within_days));
  const skipped: Record<string, string> = {}, notes: string[] = [];
  for (const id of wanted ?? []) if (!picked.some((o) => o.id === id)) skipped[id] = "not in the plan any more";
  const firmed: S["FirmedOrder"][] = [];
  const made = picked.filter((o) => o.kind !== "buy"), from = suggested(plan.orders);
  const next: Dataset = { ...ds, receipts: [...(ds.receipts ?? [])] };
  for (const o of made) {
    const kind = o.kind === "make" ? "production" : "transfer", moved = b.starts?.[o.id];
    if (!o.convertible) { skipped[o.id] = "it covers a forecast of a product assembled to order: the customer's order makes it firm"; continue; }
    if (ds.locations?.find((l) => l.id === o.location)?.type === "customer") { skipped[o.id] = "it is a delivery to a customer: promise and ship it instead"; continue; }
    let start_date = o.start_date, due_date = o.due_date;
    if (moved) {
      const source = kind === "production" ? data.productionSourceById.get(o.source_id ?? "") : null;
      if (!isDay(moved)) { skipped[o.id] = `“${moved}” is not a date`; continue; }
      if (!source) { skipped[o.id] = "only a production run can be moved to another day here"; continue; }
      if (moved < first) { skipped[o.id] = `a run can't be moved to before ${first}`; continue; }
      const run = scheduleMake(data, source, o.qty, { start: toDay(moved) });
      start_date = toIso(run.start_date); due_date = toIso(run.due_date);
    }
    // what the order still has to draw, a run's parts or a transfer's goods where they leave from: planned until issued
    const shift = diffDays(o.start_date, start_date);
    const reservations = reservationsOf(requirements, o.id, (q) => addDays(q.date, shift), first);
    const receipt_id = freeNumber(next, kind === "production" ? "WO" : "STO"), steps = start_date === o.start_date ? placed.get(o.id)?.steps ?? [] : []; // it keeps its hour with its day
    const start_hour = steps.length ? Math.round((Math.min(...steps.map((s) => s.start)) - diffDays(first, start_date) * 24) * 1e4) / 1e4 : null;
    next.receipts!.push({ id: receipt_id, kind, location: o.location, product: o.product, qty: o.qty, ordered_qty: o.qty, start_date, ...(start_hour === null ? {} : { start_hour }), due_date, source: o.source_id,
      reservations, step_resources: { ...o.step_resources }, sales_order: o.sales_order ?? null, ...(deliveries.has(o.id) ? { confirmations: deliveries.get(o.id) } : {}), ...from(o) } as NonNullable<Dataset["receipts"]>[number]);
    firmed.push({ planned_id: o.id, receipt_id, kind, location: o.location, product: o.product, qty: o.qty, start_date, due_date, reservations: reservations.length });
  }
  let dataset = next;
  const buys = picked.filter((o) => o.kind === "buy"), purchase_orders: string[] = [];
  if (buys.length) {
    const po = createPurchaseOrders(ds, buys.map((o) => ({ requisition_id: o.id })));
    Object.assign(skipped, po.report.skipped);
    if (po.dataset) {
      const had = new Set((ds.receipts ?? []).map((r) => r.id));
      dataset = { ...next, purchase_orders: po.dataset.purchase_orders, receipts: [...next.receipts!, ...po.dataset.receipts!.filter((r) => !had.has(r.id))] };
      purchase_orders.push(...po.report.created.map((c) => c.id));
      notes.push(...po.report.created.flatMap((c) => c.notes));
      for (const o of buys) {
        const r = po.dataset.receipts!.find((x) => x.id === po.report.lines[o.id]);
        if (r) firmed.push({ planned_id: o.id, receipt_id: r.id, kind: "purchase", location: r.location, product: r.product, qty: r.qty, start_date: r.start_date ?? o.start_date, due_date: r.due_date, reservations: 0 });
      }
    }
  }
  return { dataset: firmed.length ? dataset : null, patch: null, report: { ok: firmed.length > 0, firmed, skipped, purchase_orders, notes, sent: [] } } as S["FirmResponse"];
}
