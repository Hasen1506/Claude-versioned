// The week in one message: what to buy, what is late, what runs out, what sold, what to collect. Nothing is worked out
// here that a page does not show: it picks from the answers of the plan, Buying, Sales, Customer orders and Actual sales.
import type { ActualsView, Dataset, PlanResult, PromiseResult, PurchasingView, SalesView } from "../types.ts";
import { dayNum } from "./periods.ts";

/** How far ahead a product that runs out is worth a line. */
export const RUNS_OUT_WITHIN = 14;

export interface WeekBrief {
  company: string;
  currency: string;
  /** The first day of the plan these figures come from. */
  as_of: string;
  /** Orders to place now, those for the same product, place and supplier together. `value` is without the `unpriced` ones. */
  buy: { orders: number; value: number; unpriced: number; rows: { product: string; location: string; supplier: string; orders: number; qty: number; order_by: string; late: boolean }[] };
  /** Supplier deliveries behind the day agreed. `now` is null when that day has passed and no new one is known. */
  suppliers_late: { order: string; supplier: string | null; product: string; qty: number; due: string; now: string | null; days_late: number }[];
  customer_orders: number;
  /** Customer orders that can't be delivered in full on the day wanted. `now`: when the last of what can be promised comes. */
  customers_late: { order: string; customer: string; product: string; qty: number; wanted: string; now: string | null; unconfirmed: number }[];
  /** What customers want over the whole plan, orders and forecast, and how much of it comes late or short. */
  demand: { qty: number; late: number };
  /** Gone, at the speed it really sells, before the next delivery. */
  running_out: { product: string; location: string; stock: number; days_left: number; runs_out_on: string; next_in: { date: string; qty: number; late: boolean } | null }[];
  /** Null when no sale was ever entered. */
  sold: { from: string; to: string; week_over: boolean; qty: number; forecast: number | null; faster: { product: string; change: number }[]; slower: { product: string; change: number }[] } | null;
  overdue: { invoices: number; amount: number };
}

const EPS = 1e-6;
const r3 = (x: number) => Math.round(x * 1000) / 1000, r2 = (x: number) => Math.round(x * 100) / 100;

/** The week, from answers that are already there (a page has them, and then shows the same figures). */
export function weekBrief(ds: Dataset, from: { plan: Pick<PlanResult, "kpis">; buying: PurchasingView; sales: SalesView; promise: PromiseResult; actuals: ActualsView }): WeekBrief {
  const { plan, buying, sales, promise } = from, pace = from.actuals.sales, as_of = ds.settings.planning_start;

  const now = buying.requisitions.filter((r) => r.due_now), rows = new Map<string, WeekBrief["buy"]["rows"][number]>();
  for (const r of now) {
    const k = JSON.stringify([r.product, r.location, r.supplier]), had = rows.get(k), late = r.late || r.order_date < as_of;
    if (!had) rows.set(k, { product: r.product, location: r.location, supplier: r.supplier, orders: 1, qty: r.qty, order_by: r.order_date, late });
    else rows.set(k, { ...had, orders: had.orders + 1, qty: r3(had.qty + r.qty), order_by: r.order_date < had.order_by ? r.order_date : had.order_by, late: had.late || late });
  }

  const ends = dayNum(as_of) + RUNS_OUT_WITHIN;
  const changed = (trend: "up" | "down") => pace.rows.filter((r) => r.trend === trend && r.change !== null).map((r) => ({ product: r.product, change: r.change! }))
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  const owed = sales.invoices.filter((i) => i.kind !== "credit_note" && i.status === "overdue");
  return {
    company: ds.settings.company_name || "", currency: ds.settings.currency || "INR", as_of,
    buy: { orders: now.length, value: buying.totals.due_now_value, unpriced: now.filter((r) => !(r.price > 0)).length,
      rows: [...rows.values()].sort((a, b) => a.order_by.localeCompare(b.order_by) || b.qty - a.qty) },
    suppliers_late: buying.orders.flatMap((o) => o.lines.filter((l) => l.open > EPS && l.days_late > 0).map((l) => ({
      order: l.id, supplier: o.supplier, product: l.product, qty: l.open, due: l.due_date, now: l.expected_date < as_of ? null : l.expected_date, days_late: l.days_late })))
      .sort((a, b) => b.days_late - a.days_late),
    customer_orders: promise.kpis.orders,
    customers_late: promise.orders.filter((o) => o.status !== "on_time").map((o) => ({ order: o.order, customer: o.location, product: o.product, qty: o.qty, wanted: o.requested,
      now: o.lines.reduce<string | null>((t, l) => (t === null || l.date > t ? l.date : t), null), unconfirmed: o.unconfirmed }))
      .sort((a, b) => a.wanted.localeCompare(b.wanted)),
    demand: { qty: r3(plan.kpis.independent_demand), late: Math.max(0, r3(plan.kpis.independent_demand - plan.kpis.on_time_qty)) },
    running_out: pace.rows.flatMap((r) => (r.gap && r.stock !== null && r.days_left !== null && r.runs_out_on !== null && dayNum(r.runs_out_on) < ends
      ? [{ product: r.product, location: r.location, stock: r.stock, days_left: r.days_left, runs_out_on: r.runs_out_on, next_in: r.next_in }] : []))
      .sort((a, b) => a.runs_out_on.localeCompare(b.runs_out_on) || a.days_left - b.days_left),
    sold: pace.up_to && pace.week_start && pace.week_end ? { from: pace.week_start, to: pace.week_over ? pace.week_end : pace.up_to, week_over: pace.week_over, qty: pace.week_sold, forecast: pace.week_forecast,
      faster: changed("up"), slower: changed("down") } : null,
    overdue: { invoices: owed.length, amount: r2(owed.reduce((t, i) => t + i.open, 0)) },
  };
}
