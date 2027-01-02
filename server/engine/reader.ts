// What an assistant such as Claude may ask about a company. Every question only reads: an answer is picked from what the
// plan, Buying, Sales, Customer orders and Actual sales show, with names next to codes, and says which plan it is from.
import type { Dataset } from "../types.ts";
import { Refused } from "../refused.ts";
import { weekMessage } from "../../scp/web/src/lib/weekMessage.ts";
import { daysOld } from "../../scp/web/src/lib/newWeek.ts";
import { addDays, runPlan } from "./core.ts";
import { runActuals, runPromise, runPurchasing, runSales } from "./planning.ts";
import { dayNow } from "./stocklots.ts";
import { weekBrief } from "./weekBrief.ts";

type Args = Record<string, unknown>;
interface Field { type: "string" | "number" | "integer"; description: string; minimum?: number; maximum?: number; format?: string }
export interface Question { name: string; title: string; description: string; fields: Record<string, Field>; required: string[]; ask: (ds: Dataset, a: Args) => Record<string, unknown> }

/** As many rows as one answer carries; it says how many more there are. */
const MOST = 40;
const few = <T>(rows: T[]) => ({ rows: rows.slice(0, MOST), ...(rows.length > MOST ? { more_not_shown: rows.length - MOST } : {}) });

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
function named(ds: Dataset) {
  const goods = new Map((ds.products ?? []).map((p) => [p.id, p])), places = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  return {
    item: (id: string) => ({ product: id, product_name: goods.get(id)?.name || id, unit: goods.get(id)?.base_uom || "EA" }),
    at: (id: string | null) => (id === null ? null : { code: id, name: places.get(id)?.name || id }),
  };
}

const textOf = (a: Args, key: string) => (typeof a[key] === "string" ? (a[key] as string).trim() : "");
type Thing = { id: string; name?: string };
/** The records a person means by a code, a name or a part of one. */
function meant(rows: Thing[], said: string): Set<string> {
  const s = said.toLowerCase(), same = rows.filter((r) => r.id.toLowerCase() === s || (r.name ?? "").toLowerCase() === s);
  return new Set((same.length ? same : rows.filter((r) => r.id.toLowerCase().includes(s) || (r.name ?? "").toLowerCase().includes(s))).map((r) => r.id));
}
const shortList = (rows: Thing[]) => `${rows.slice(0, 15).map((r) => `${r.name || r.id} (${r.id})`).join(", ")}${rows.length > 15 ? ` and ${rows.length - 15} more` : ""}`;
/** The records meant, null when none was named. */
function picked(rows: Thing[], said: string, what: string): Set<string> | null {
  if (!said) return null;
  const hit = meant(rows, said);
  if (!hit.size) throw new Refused(`No ${what} is called “${said}”. There are: ${shortList(rows)}.`, 422);
  return hit;
}
function one(rows: Thing[], said: string, what: string): string {
  if (!said) throw new Refused(`Say which ${what}.`, 422);
  const hit = picked(rows, said, what)!;
  if (hit.size > 1) throw new Refused(`“${said}” can be more than one ${what}: ${shortList(rows.filter((r) => hit.has(r.id)))}. Say which one.`, 422);
  return [...hit][0];
}

/** What stops the plan, said once, instead of an answer that looks empty. */
function sound<T extends { ok: boolean; issues: { severity: string; message: string }[] }>(r: T): T {
  if (r.ok) return r;
  const wrong = r.issues.filter((i) => i.severity === "error").map((i) => i.message);
  throw new Refused(`The company's data has a problem that stops planning, so there is no figure to give: ${wrong.slice(0, 3).join(" ") || "see the Data page."}${wrong.length > 3 ? ` And ${wrong.length - 3} more, on the Data page.` : ""}`, 422);
}
const brief = (ds: Dataset) => weekBrief(ds, { plan: sound(runPlan(ds)), buying: runPurchasing(ds), sales: runSales(ds), promise: sound(runPromise(ds, "entry")), actuals: runActuals(ds) });

const PRODUCT: Field = { type: "string", description: "Only this product: its code, its name or a part of it. Leave out for all." };

export const QUESTIONS: Question[] = [
  { name: "week_summary", title: "This week in short", fields: {}, required: [],
    description: "The week in one look: what to order now and its value, which supplier deliveries and customer orders are late, what runs out before more comes, how last week sold, and what customers owe. Includes a ready-written message to forward. Start here for a general question.",
    ask: (ds) => {
      const b = brief(ds), n = named(ds), m = weekMessage(b, ds);
      return { orders_to_place_now: b.buy.orders, value_to_order_now: b.buy.value, orders_without_a_price: b.buy.unpriced, supplier_deliveries_late: b.suppliers_late.length,
        customer_orders: b.customer_orders, customer_orders_late: b.customers_late.length, demand_over_the_plan: b.demand, products_running_out: b.running_out.length,
        sold: b.sold && { ...b.sold, faster: b.sold.faster.map(({ product, ...r }) => ({ ...n.item(product), ...r })), slower: b.sold.slower.map(({ product, ...r }) => ({ ...n.item(product), ...r })) },
        customers_owe_overdue: b.overdue, message: m.text };
    } },
  { name: "what_to_buy", title: "What to buy", required: [],
    fields: { days: { type: "integer", minimum: 0, maximum: 365, description: "Also orders to be placed within this many days of the plan's first day. 0, the default: only what must be ordered now." }, product: PRODUCT },
    description: "The purchase orders the plan says to place: product, quantity, supplier, the day to order by, price, and why this much. Use it for “what do I buy this week?”.",
    ask: (ds, a) => {
      const days = a.days ?? 0, n = named(ds), only = picked(ds.products ?? [], textOf(a, "product"), "product");
      if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 365) throw new Refused("The days are a whole number from 0 to 365.", 422);
      sound(runPlan(ds));
      const v = runPurchasing(ds), until = addDays(ds.settings.planning_start, days);
      const rows = v.requisitions.filter((r) => (r.due_now || r.order_date <= until) && (!only || only.has(r.product))).sort((x, y) => x.order_date.localeCompare(y.order_date));
      return { orders: rows.length, ...(only ? {} : { orders_to_place_now: v.totals.due_now, value_to_order_now: v.totals.due_now_value }),
        ...few(rows.map((r) => ({ ...n.item(r.product), qty: r.qty, for_place: n.at(r.location), supplier: n.at(r.supplier), order_by: r.order_date, order_now: r.due_now, already_late: r.late, arrives: r.due_date,
          price: r.price > 0 ? r.price : null, value: r.price > 0 ? r.value : null, currency: r.currency,
          why: r.why && { in_stock: r.why.stock, on_order: r.why.on_order, for_demand: r.why.for_need, for_safety_stock: r.why.for_buffer, to_fill_the_order_size: r.why.for_lot_size } }))) };
    } },
  { name: "what_is_late", title: "What is late", fields: {}, required: [],
    description: "Supplier deliveries behind the agreed day, and customer orders that can't be delivered in full on the day wanted, with the day now expected.",
    ask: (ds) => {
      const b = brief(ds), n = named(ds);
      return { supplier_deliveries: few(b.suppliers_late.map((r) => ({ order: r.order, supplier: n.at(r.supplier), ...n.item(r.product), qty: r.qty, agreed: r.due, now_expected: r.now, days_late: r.days_late }))),
        customer_orders: few(b.customers_late.map((r) => ({ order: r.order, customer: n.at(r.customer), ...n.item(r.product), qty: r.qty, wanted: r.wanted, now_expected: r.now, qty_without_a_date: r.unconfirmed }))),
        customer_orders_in_all: b.customer_orders, demand_over_the_plan: b.demand };
    } },
  { name: "stock_and_sales", title: "Stock and actual sales", required: [],
    fields: { product: PRODUCT, place: { type: "string", description: "Only this warehouse, shop or plant: its code, its name or a part of it. Leave out for all." } },
    description: "Per product and place: what is in stock, how fast it really sells, when it runs out at that speed, and the next delivery. A change of 0.1 is 10% more than in the weeks before. Use it for “how much do we have?”, “what is running out?” and “what sells?”.",
    ask: (ds, a) => {
      const n = named(ds), goods = picked(ds.products ?? [], textOf(a, "product"), "product"), where = picked(ds.locations ?? [], textOf(a, "place"), "place");
      const v = runActuals(ds), wanted = (r: { product: string; location: string }) => (!goods || goods.has(r.product)) && (!where || where.has(r.location));
      const key = (r: { product: string; location: string }) => JSON.stringify([r.product, r.location]), pace = new Map(v.sales.rows.map((r) => [key(r), r])), held = new Map(v.stock.map((r) => [key(r), r]));
      const spots = [...new Map([...v.stock, ...v.sales.rows].map((r) => [key(r), { product: r.product, location: r.location }])).values()].filter(wanted);
      const rows = spots.map((r) => {
        const s = held.get(key(r)), p = pace.get(key(r));
        const status = !p || p.days_left === null ? "not_tracked" : !p.next_in ? "no_order" : p.next_in.late ? "next_delivery_overdue" : p.gap ? "runs_out_before_next_delivery" : "covered";
        return { ...n.item(r.product), place: n.at(r.location), in_stock: s ? s.movement_stock ?? s.master_on_hand : p?.stock ?? null, usable: s?.unrestricted ?? null, in_quality_check: s?.quality ?? 0, blocked: s?.blocked ?? 0,
          ...(p ? { sells_per_day: p.pace, change_from_the_weeks_before: p.change, trend: p.trend, sold_in_the_week_shown: p.week_sold, forecast_for_the_week_shown: p.week_forecast, days_left: p.days_left, runs_out_on: p.runs_out_on, next_delivery: p.next_in, runs_out_before_more_comes: p.gap, replenishment_status: status } : {}) };
      }).sort((x, y) => ("days_left" in x && x.days_left != null ? x.days_left : Infinity) - ("days_left" in y && y.days_left != null ? y.days_left : Infinity) || 0);
      return { sales_entered_up_to: v.sales.up_to, week_shown: v.sales.week_start && { from: v.sales.week_start, to: v.sales.week_end, over: v.sales.week_over, sold: v.sales.week_sold, forecast: v.sales.week_forecast }, ...few(rows) };
    } },
  { name: "customer_orders", title: "Customer orders", required: [],
    fields: { search: { type: "string", description: "An order number, a customer or a product: the code, the name or a part of it. Leave out for all." } },
    description: "Open customer orders with the quantity, the day wanted and the days it can be delivered. Use it for “when does this customer get their order?”.",
    ask: (ds, a) => {
      const n = named(ds), said = textOf(a, "search"), v = sound(runPromise(ds, "entry"));
      const who = said ? meant(ds.locations ?? [], said) : null, what = said ? meant(ds.products ?? [], said) : null;
      const rows = v.orders.filter((o) => !said || o.order.toLowerCase().includes(said.toLowerCase()) || who!.has(o.location) || what!.has(o.product));
      return { orders: rows.length, ...few(rows.sort((x, y) => x.requested.localeCompare(y.requested)).map((o) => ({ order: o.order, customer: n.at(o.location), ...n.item(o.product), qty: o.qty, already_shipped: o.shipped, wanted: o.requested,
        status: o.status, can_be_delivered: o.lines.map((l) => ({ date: l.date, qty: l.qty })), qty_without_a_date: o.unconfirmed, reason: o.reason }))) };
    } },
  { name: "can_we_deliver", title: "Can we deliver this?", required: ["customer", "product", "qty", "date"],
    fields: { customer: { type: "string", description: "The customer: code or name." }, product: { type: "string", description: "The product: code or name." },
      qty: { type: "number", minimum: 0, description: "How many, in the product's own unit." }, date: { type: "string", format: "date", description: "The day wanted, as YYYY-MM-DD." } },
    description: "Checks a possible customer order against stock, what is coming and what can still be made, without taking the order or keeping anything for it.",
    ask: (ds, a) => {
      const n = named(ds), places = (ds.locations ?? []).filter((l) => l.type !== "supplier"), customers = places.filter((l) => l.type === "customer"), date = textOf(a, "date"), qty = a.qty;
      const location = one(customers.length ? customers : places, textOf(a, "customer"), "customer"), product = one(ds.products ?? [], textOf(a, "product"), "product");
      if (typeof qty !== "number" || !Number.isFinite(qty) || qty <= 0) throw new Refused("The quantity must be a number more than zero.", 422);
      if (!/^\d{4}-\d\d-\d\d$/.test(date) || Number.isNaN(Date.parse(date)) || addDays(date, 0) !== date) throw new Refused("The date must be a day of the calendar, as YYYY-MM-DD.", 422);
      const order = { location, product, date, qty, kind: "sales_order", priority: 5 } as NonNullable<Dataset["demand"]>[number];
      const v = sound(runPromise(ds, "check", [order])), o = v.checked;
      if (!o) throw new Refused("The order could not be checked.", 422);
      return { only_checked: "Nothing was ordered or kept back.", customer: n.at(location), ...n.item(product), qty, wanted: date, status: o.status, on_time: o.on_time, can_be_delivered: o.lines.map((l) => ({ date: l.date, qty: l.qty })),
        qty_without_a_date: o.unconfirmed, reason: o.reason, breaks_promises_to: v.breaks.map((b) => ({ order: b.order, customer: n.at(b.location), ...n.item(b.product), qty: b.qty, promised: b.date })) };
    } },
];

const MAX_ARG_TEXT = 200;
/** One question answered, or refused in words the person can act on. */
export function answerFor(ds: Dataset, name: string, args: Args): Record<string, unknown> {
  const q = QUESTIONS.find((x) => x.name === name);
  if (!q) throw new Refused(`There is no question “${name}”.`, 404);
  const extra = Object.keys(args).filter((k) => !(k in q.fields));
  if (extra.length) throw new Refused(`“${name}” does not know “${extra[0]}”.${Object.keys(q.fields).length ? ` It takes ${Object.keys(q.fields).join(", ")}.` : " It takes nothing."}`, 422);
  for (const [k, v] of Object.entries(args)) {
    if (v == null) continue;
    if ((q.fields[k].type === "string") !== (typeof v === "string")) throw new Refused(`“${k}” must be ${q.fields[k].type === "string" ? "text" : "a number"}.`, 422);
    if (typeof v === "string" && v.length > MAX_ARG_TEXT) throw new Refused(`“${k}” must be ${MAX_ARG_TEXT} characters or fewer.`, 422);
  }
  const today = dayNow(ds), old = daysOld(ds.settings.planning_start, today);
  return { company: ds.settings.company_name || "", currency: ds.settings.currency || "INR", plan_starts: ds.settings.planning_start,
    ...(old !== null ? { old_figures: `These figures are from a plan that started ${plural(old, "day")} ago. Say so, and that a new week should be started in the app first.` } : {}), ...q.ask(ds, args) };
}
