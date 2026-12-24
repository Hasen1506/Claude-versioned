// Control tower: what is wrong (from the plan, the promises and the open documents), what leaving it costs, what to do
// about it, and the measures. A fix is tried on a copy of the company and planned again; no saving is estimated.
import { measured } from "./accuracy.ts";
import crypto from "node:crypto";
import { addDays, carryingRate, computePlanBundle, diffDays, toCompanyCurrency, validateDataset } from "./core.ts";
import { BUCKETS, capitalAt, CREDIT, stockOnStart, TREND_WEEKS, type Capital } from "./capital.ts";
import { arrivals } from "./execution.ts";
import { stillToCome } from "./purchases.ts";
import { buildSalesView } from "./selling.ts";
import { costToServe } from "./ledger.ts";
import { runPromise, runPurchasing } from "./planning.ts";
import { sellingPrice } from "./promise/engine.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { overtimeExtra } from "./plan/costing.ts";
import { grBefore, resourceCalendar } from "./plan/leadtime.ts";
import { nodeKey, type Data, type PurchasingSource } from "./plan/model.ts";
import { dayCapacity, hoursBetween, overtimeBetween, toDay, toIso, weekday } from "./plan/time.ts";
import type { Dataset, FixEdit, FixResult, Kpi, PlanResult, S, TowerResult, WorkItem } from "../types.ts";

type Action = NonNullable<WorkItem["action"]>;
type Closed = NonNullable<Dataset["closed_orders"]>[number];
type Receipt = NonNullable<Dataset["receipts"]>[number];
type Row = S["KpiRow"];
const EPS = 1e-9;
const num = (n: number, digits = 0) => n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const short = (n: number) => num(n, Number.isInteger(n) ? 0 : 1);
const groupBy = <T, K>(list: Iterable<T>, key: (x: T) => K): Map<K, T[]> => {
  const out = new Map<K, T[]>();
  for (const x of list) {
    const k = key(x);
    const g = out.get(k);
    if (g) g.push(x);
    else out.set(k, [x]);
  }
  return out;
};
const cent = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const share = (n: number) => `${num(n * 100)}%`;
const lines = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// ---- settings ------------------------------------------------------------------------------------------------------
const SLA: Record<string, number> = { coverage: 2, capacity: 5, inventory: 10, orders: 3, delivery: 1, demand: 7 };
const TARGETS: Record<string, number> = {
  forecast_accuracy: 0.7, forecast_bias: 0.1, confirmation_rate: 0.9, otif_confirmed: 0.95, otif_requested: 0.9,
  supplier_reliability: 0.95, schedule_adherence: 0.9, excess_obsolete: 0.1, plan_stability: 0.8,
  exception_ageing: 3, perfect_order: 0.9,
};
function config(ds: Dataset) {
  const t: Partial<NonNullable<Dataset["tower"]>> = ds.tower ?? {};
  return {
    defaultOwner: t.default_owner || "Unassigned", owners: t.owners ?? [], sla: t.sla_days ?? SLA,
    targets: t.targets ?? TARGETS, window: t.kpi_window_days ?? 91, excessDays: t.excess_cover_days ?? 90,
    slowDays: t.slow_moving_days ?? 90, biasAlert: t.bias_alert ?? 0.2, lateShare: t.late_revenue_factor ?? 1,
  };
}

// ---- what is wrong -------------------------------------------------------------------------------------------------
const CATEGORY: Record<string, string> = {
  STOCKOUT: "coverage", BELOW_SAFETY_STOCK: "coverage", DEMAND_AT_RISK: "coverage",
  CAPACITY_OVERLOAD: "capacity", CAPACITY_OVERTIME: "capacity", CAPACITY_DAY_OVERLOAD: "capacity", SUPPLIER_CAPACITY: "capacity",
  LANE_CAPACITY: "capacity", OVERTIME_PLANNED: "capacity", SUPPLY_SPLIT: "capacity",
  EXCESS_STOCK: "inventory", SHELF_LIFE_RISK: "inventory", STOCK_EXPIRES: "inventory", LOT_EXPIRES: "inventory",
  FOLLOW_UP: "inventory", NO_DEMAND_STOCK: "inventory",
  ORDER_OVERDUE: "delivery", PROMISE_AT_RISK: "delivery", PROMISE_LATE: "delivery", FORECAST_BIAS: "demand",
  INVOICE_BLOCKED: "payables", PAYABLE_OVERDUE: "payables", CREDIT_BLOCK: "receivables", RECEIVABLE_OVERDUE: "receivables",
};

export interface Problem {
  key: string; code: string; category: string; severity: "error" | "warning" | "info"; message: string;
  location: string | null; product: string | null; resource: string | null; order_id: string | null;
  date: string | null; qty: number | null;
}

/** Forecast against sales per series, over the weeks that touch the measuring window. */
function accuracy(ds: Dataset) {
  const start = ds.settings.planning_start;
  const since = addDays(start, -config(ds).window);
  const by = new Map<string, { location: string; product: string; forecast: number; actual: number; error: number; weeks: number }>();
  let records = 0;
  for (const r of measured(ds)) {
    if (r.end <= since || r.start >= start) continue;
    const k = nodeKey(r.location, r.product);
    const s = by.get(k) ?? { location: r.location, product: r.product, forecast: 0, actual: 0, error: 0, weeks: 0 };
    s.forecast += r.forecast;
    s.actual += r.actual;
    s.error += Math.abs(r.forecast - r.actual);
    s.weeks += 1;
    by.set(k, s);
    records += 1;
  }
  return { series: [...by.values()], records };
}

/** Everything that needs someone, each with a key that stays the same from one run to the next. */
export function findProblems(ds: Dataset): Problem[] {
  const out = new Map<string, Problem>();
  const add = (code: string, severity: Problem["severity"], message: string, about: Partial<Problem> = {}) => {
    const p: Problem = { code, severity, message, category: CATEGORY[code] ?? "orders", location: null, product: null,
      resource: null, order_id: null, date: null, qty: null, key: "", ...about };
    p.key = [code, p.location, p.product, p.resource, p.order_id].map((x) => x ?? "").join("|");
    if (!out.has(p.key)) out.set(p.key, p);
  };
  const cfg = config(ds);
  const start = ds.settings.planning_start;
  const cur = ds.settings.currency;
  const { plan } = computePlanBundle(ds);
  if (plan.ok) {
    for (const e of plan.exceptions) {
      if (e.severity === "info" || e.code === "EOQ_FALLBACK") continue; // a note for whoever keeps the data
      add(e.code, e.severity, e.message, { location: e.location, product: e.product, resource: e.resource, order_id: e.order_id, date: e.date, qty: e.qty });
    }
    for (const n of plan.nodes) {
      if (n.on_hand > 0 && n.unit_value > 0 && n.buckets.every((b) => b.gross_independent + b.gross_dependent <= 0)) {
        add("NO_DEMAND_STOCK", "warning", `${num(n.on_hand)} on hand (${num(n.on_hand * n.unit_value)} ${cur}) with no requirement in the horizon`,
          { location: n.location, product: n.product, qty: n.on_hand });
      }
    }
    for (const o of runPromise(ds).orders) {
      const about = { location: o.location, product: o.product, order_id: o.order, date: o.requested };
      if (o.at_risk) add("PROMISE_AT_RISK", "error", `The promise for ${o.order} is no longer covered by supply`, { ...about, qty: o.qty });
      else if (o.status !== "on_time" && o.qty > 0) {
        add("PROMISE_LATE", "warning", `${o.order}: ${num(o.on_time)} of ${num(o.qty)} can be confirmed on the requested date`, { ...about, qty: o.qty - o.on_time });
      }
    }
  }
  for (const r of ds.receipts ?? []) {
    if (r.due_date < start) {
      add("RECEIPT_OVERDUE", "warning", `${r.kind} ${r.id} due ${r.due_date} still has ${num(r.qty)} open`,
        { location: r.location, product: r.product, order_id: r.id, date: r.due_date, qty: r.qty });
    }
  }
  for (const d of ds.demand ?? []) {
    if (d.kind === "sales_order" && d.date < start && d.qty > 0) {
      add("ORDER_OVERDUE", "error", `Sales order ${d.id ?? "?"} requested ${d.date} still has ${num(d.qty)} to deliver`,
        { location: d.location, product: d.product, order_id: d.id ?? null, date: d.date, qty: d.qty });
    }
  }
  if (ds.supplier_invoices?.length) {
    for (const i of runPurchasing(ds).payables?.invoices ?? []) {
      if (i.status === "cancelled" || i.open <= 0.005 || i.kind === "credit_memo" || i.kind === "subsequent_credit") continue;
      const about = { order_id: i.id, qty: i.open * i.fx_rate };
      if (i.still.length) add("INVOICE_BLOCKED", "warning", `Supplier invoice ${i.id} from ${i.supplier} is blocked for payment: ${i.still.join("; ")}`, { ...about, date: i.date });
      else if (i.due_date < start) add("PAYABLE_OVERDUE", "warning", `Supplier invoice ${i.id} from ${i.supplier} was due ${i.due_date}: ${num(i.open, 2)} ${i.currency} unpaid`, { ...about, date: i.due_date });
    }
  }
  const openOrders = new Set((ds.demand ?? []).filter((d) => d.order && d.qty > 0).map((d) => d.order));
  for (const o of ds.sales_orders ?? []) {
    if (o.credit_block && openOrders.has(o.id)) {
      add("CREDIT_BLOCK", "warning", `Sales order ${o.id} for ${o.customer} is held by the credit check${o.credit_note ? `: ${o.credit_note}` : ""}`,
        { location: o.customer, order_id: o.id, date: o.order_date });
    }
  }
  if (ds.invoices?.length) {
    for (const i of buildSalesView(ds).invoices) {
      if (i.kind !== "invoice" || i.open <= 0.005 || i.due_date >= start) continue;
      add("RECEIVABLE_OVERDUE", "warning", `Invoice ${i.id} to ${i.customer} was due ${i.due_date}: ${num(i.open, 2)} ${cur} unpaid`,
        { location: i.customer, order_id: i.id, date: i.due_date, qty: i.open });
    }
  }
  for (const s of accuracy(ds).series) {
    const bias = s.actual > EPS ? (s.forecast - s.actual) / s.actual : null;
    if (bias !== null && s.weeks >= 4 && Math.abs(bias) > cfg.biasAlert) {
      add("FORECAST_BIAS", "warning", `${bias > 0 ? "Over" : "Under"}-forecast by ${share(Math.abs(bias))} over ${s.weeks} weeks`,
        { location: s.location, product: s.product, qty: s.forecast - s.actual });
    }
  }
  return [...out.values()];
}

// ---- the worklist, kept from run to run -----------------------------------------------------------------------------
export interface ItemRecord {
  id: string; problem: Problem; status: "open" | "acknowledged" | "resolved" | "cleared";
  owner: string | null; rule: { owner: string; owner_source: "rule" | "default" }; note: string; first_seen: string; last_seen: string; resolved_on: string | null; reopened: number;
  log: { at: string; by: string; action: string; detail: string }[];
}
export type ItemRecords = Map<string, ItemRecord>;

export const itemId = (key: string) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 12);

/** Records this run: new problems open, known ones refresh (or reopen), missing ones clear. Changes `records`. */
export function recordProblems(ds: Dataset, records: ItemRecords): ItemRecord[] {
  const today = ds.settings.planning_start;
  const seen = new Set<string>();
  for (const problem of findProblems(ds)) {
    const id = itemId(problem.key);
    seen.add(id);
    const old = records.get(id);
    if (!old) {
      records.set(id, { id, problem, status: "open", owner: null, rule: ownerFor(ds, problem), note: "", first_seen: today, last_seen: today,
        resolved_on: null, reopened: 0, log: [{ at: today, by: "", action: "opened", detail: "" }] });
      continue;
    }
    old.problem = problem;
    old.rule = ownerFor(ds, problem);
    if (today > old.last_seen) old.last_seen = today;
    if (old.status === "cleared" || (old.status === "resolved" && old.resolved_on !== null && today > old.resolved_on)) {
      Object.assign(old, { status: "open", first_seen: today, resolved_on: null, reopened: old.reopened + 1 });
      old.log.push({ at: today, by: "", action: "reopened", detail: "" });
    }
  }
  const cleared: ItemRecord[] = [];
  for (const r of records.values()) {
    if (seen.has(r.id) || r.status === "cleared") continue;
    r.status = "cleared";
    r.resolved_on = today;
    r.log.push({ at: today, by: "", action: "cleared", detail: "no longer detected" });
    cleared.push(r);
  }
  return cleared;
}

export class ItemRefused extends Error {}

/** A person assigns, acknowledges, resolves or annotates an item. An empty owner goes back to the owner rules. */
export function changeItem(r: ItemRecord, change: { owner?: string; status?: string; note?: string }, by: string): void {
  const log = (action: string, detail = "") => r.log.push({ at: new Date().toISOString(), by, action, detail });
  if (change.status !== undefined && change.status !== r.status) {
    if (change.status !== "open" && change.status !== "acknowledged" && change.status !== "resolved") throw new ItemRefused("Choose open, acknowledged or resolved.");
    if (r.status === "cleared") throw new ItemRefused("This problem is no longer found. It reopens if it comes back.");
    r.status = change.status;
    r.resolved_on = change.status === "resolved" ? r.last_seen : null;
    log(change.status);
  }
  if (change.owner !== undefined) {
    r.owner = change.owner.trim().slice(0, 60) || null;
    log("assigned", r.owner ?? "(by the owner rules)");
  }
  if (change.note !== undefined) {
    r.note = change.note.slice(0, 500);
    log("note", r.note.slice(0, 120));
  }
}

function ownerFor(ds: Dataset, p: Problem): { owner: string; owner_source: "rule" | "default" } {
  const cfg = config(ds);
  const family = p.product ? (ds.products ?? []).find((x) => x.id === p.product)?.family : undefined;
  const fits = (list: string[] | undefined, value: string | null | undefined) => !list?.length || (value != null && list.includes(value));
  const rule = cfg.owners.find((r) => fits(r.categories, p.category) && fits(r.locations, p.location) && fits(r.products, p.product) && fits(r.families, family));
  return rule ? { owner: rule.owner, owner_source: "rule" } : { owner: cfg.defaultOwner, owner_source: "default" };
}

export function workItem(ds: Dataset, p: Problem, r: ItemRecord | undefined): WorkItem {
  const today = ds.settings.planning_start;
  const first = r?.first_seen ?? today;
  const age = Math.max(0, diffDays(first, r?.resolved_on ?? today));
  const sla = config(ds).sla[p.category] ?? null;
  return {
    ...p, id: itemId(p.key), ...(r?.owner ? { owner: r.owner, owner_source: "manual" as const } : ownerFor(ds, p)),
    status: r?.status ?? "open", first_seen: first, last_seen: r?.last_seen ?? today, resolved_on: r?.resolved_on ?? null,
    age_days: age, sla_days: sla, breached: sla !== null && age > sla, reopened: r?.reopened ?? 0, note: r?.note ?? "",
    money_at_risk: 0, adds: 0, money_basis: "", customer: null, action: null,
  };
}

const live = (w: WorkItem) => w.status === "open" || w.status === "acknowledged";

// ---- what it costs to leave it --------------------------------------------------------------------------------------
// Late supply is worth the customer demand that waits for it, and nothing when no demand does. The same late order shows
// up as a stockout, an overdue transfer and a missing part, so each amount is kept per demand line and the total counts
// every line once (`WorkItem.adds`).
const ORDER_LATE = new Set(["PROMISE_LATE", "PROMISE_AT_RISK", "ORDER_OVERDUE"]);
const LATE_DEMAND = new Set(["DEMAND_AT_RISK", "STOCKOUT", ...ORDER_LATE]);
/** The plan counts an overdue receipt as arriving today, so what it feeds is late only if nobody chases it. An order that
 *  is wanted sooner stays on its own date in the plan: what it makes late is late there already. */
const COUNTED_ON = new Set(["RECEIPT_OVERDUE"]);
type Amounts = Map<string, number>;
const byDemand = new WeakMap<WorkItem, Amounts>();
const totalOf = (m: Amounts | undefined) => [...(m?.values() ?? [])].reduce((a, b) => a + b, 0);

/** Follows the pegging between supply and the customer demand (forecast and sales orders) it serves. */
function followDemand({ requirements, pegs, reqCoverage, plan }: ReturnType<typeof computePlanBundle>) {
  const reqs = new Map(requirements.map((r) => [r.id, r]));
  const pegsOf = groupBy(pegs, (p) => p.requirement_id);
  const pegsBy = groupBy(pegs, (p) => p.supply_id);
  const inputs = groupBy(requirements, (r) => r.parent_order ?? "");
  const orders = new Map(plan.orders.map((o) => [o.id, o]));
  const arrives = new Map(plan.receipts.map((r) => [r.id, r.date]));
  const late = (id: string) => reqCoverage.get(id)?.lateQty ?? 0;
  const bySupply = new Map<string, Set<string>>();
  const byNode = new Map<string, Set<string>>();
  const mark = (m: Map<string, Set<string>>, k: string, root: string) => {
    const set = m.get(k) ?? new Set<string>();
    if (set.has(root)) return false;
    m.set(k, set.add(root));
    return true;
  };
  const down = (r: (typeof requirements)[number], root: string) => {
    mark(byNode, nodeKey(r.location, r.product), root);
    for (const p of pegsOf.get(r.id) ?? []) {
      const o = orders.get(p.supply_id);
      const day = o ? o.projected_available_date : arrives.get(p.supply_id);
      const isLate = o ? !day || day > r.date : day != null && day > r.date;
      if (isLate && mark(bySupply, p.supply_id, root)) for (const c of inputs.get(p.supply_id) ?? []) if (late(c.id) > 1e-6) down(c, root);
    }
  };
  const customer = (r: (typeof requirements)[number]) => r.kind === "forecast" || r.kind === "sales_order";
  for (const r of requirements) if (customer(r) && late(r.id) > 1e-6) down(r, r.id);
  const lateOf = (roots: Set<string> | undefined): Amounts => new Map([...(roots ?? [])].map((id) => [id, late(id)]));
  /** Units of customer demand that a supply feeds, through whatever is made or moved with it. */
  const feeds = (supply: string, part = 1, out: Amounts = new Map(), depth = 0): Amounts => {
    for (const p of depth < 12 ? pegsBy.get(supply) ?? [] : []) {
      const r = reqs.get(p.requirement_id);
      if (!r) continue;
      if (customer(r)) out.set(r.id, (out.get(r.id) ?? 0) + p.qty * part);
      else if (r.parent_order && r.qty > 0) feeds(r.parent_order, (part * p.qty) / r.qty, out, depth + 1);
    }
    return out;
  };
  return { reqs, bySupply: (id: string) => lateOf(bySupply.get(id)), byNode: (k: string) => lateOf(byNode.get(k)), feeds };
}

const OVER_CAPACITY = new Set(["CAPACITY_OVERLOAD", "CAPACITY_OVERTIME", "CAPACITY_DAY_OVERLOAD", "SUPPLIER_CAPACITY", "LANE_CAPACITY"]);
const EXCESS = new Set(["EXCESS_STOCK", "NO_DEMAND_STOCK", "RESCHEDULE_OUT", "RECEIPT_NOT_NEEDED"]);
const EXPIRY = new Set(["SHELF_LIFE_RISK", "STOCK_EXPIRES", "LOT_EXPIRES"]);
const OWED = new Set(["INVOICE_BLOCKED", "PAYABLE_OVERDUE", "RECEIVABLE_OVERDUE"]);

const perUnit = (ds: Dataset, data: Data, s: PurchasingSource) => toCompanyCurrency(ds, s.price, data.priceCurrency(s));

/** Sources of a product at the place that needs it; for a customer, wherever it is bought. */
function sourcesFor(data: Data, location: string | null, product: string | null): PurchasingSource[] {
  const all = data.purchasing_sources.filter((s) => s.product === product && !data.sourceBlocked(s));
  const here = all.filter((s) => s.location === location);
  return here.length ? here : all;
}
/** The supplier in use (the cheapest) and the quickest other one, when that one is quicker. */
function quicker(ds: Dataset, data: Data, sources: PurchasingSource[]) {
  if (sources.length < 2) return null;
  const by = (f: (s: PurchasingSource) => number[]) => (a: PurchasingSource, b: PurchasingSource) => {
    const [x, y] = [f(a), f(b)];
    return x[0] - y[0] || x[1] - y[1];
  };
  const now = sources.find((s) => s.fixed) ?? [...sources].sort(by((s) => [perUnit(ds, data, s), s.lead_time_days]))[0];
  const other = sources.filter((s) => s !== now && s.location === now.location).sort(by((s) => [s.lead_time_days, perUnit(ds, data, s)]))[0];
  return other && other.lead_time_days < now.lead_time_days ? { now, other } : null;
}

/** Fills in each item's money at risk, how it was worked out, its customer and the one thing to do about it. */
function price(ds: Dataset, bundle: ReturnType<typeof computePlanBundle>, items: WorkItem[]): void {
  const { plan } = bundle;
  const follow = followDemand(bundle);
  const data = canonicalPlanInput(ds);
  const cfg = config(ds);
  const cur = ds.settings.currency;
  const rate = carryingRate(ds);
  const unitValue = new Map(plan.nodes.filter((n) => n.unit_value > 0).map((n) => [nodeKey(n.location, n.product), n.unit_value]));
  const demand = new Map<string, NonNullable<Dataset["demand"]>[number]>();
  for (const d of ds.demand ?? []) for (const k of [d.id, d.order]) if (k && !demand.has(k)) demand.set(k, d);
  const kinds = new Map(plan.orders.map((o) => [o.id, String(o.kind)]));
  for (const r of ds.receipts ?? []) if (!kinds.has(r.id)) kinds.set(r.id, { purchase: "buy", production: "make", transfer: "transfer" }[String(r.kind)] ?? "");
  const isCustomer = (l: string | null) => data.locationById.get(l ?? "")?.type === "customer";
  const nameOf = (id: string) => (ds.locations ?? []).find((l) => l.id === id)?.name || id;

  const cost = (w: WorkItem): number | null => {
    const here = unitValue.get(nodeKey(w.location ?? "", w.product ?? ""));
    if (here !== undefined) return here;
    const elsewhere = plan.nodes.filter((n) => n.product === w.product && n.unit_value > 0).map((n) => n.unit_value);
    if (elsewhere.length) return Math.max(...elsewhere);
    const bought = data.purchasing_sources.filter((s) => s.product === w.product && !s.blocked).map((s) => perUnit(ds, data, s));
    return bought.length ? Math.min(...bought) : null;
  };
  const sells = (w: WorkItem): number | null => {
    if (!w.product) return null;
    const d = demand.get(w.order_id ?? "");
    if (d?.product === w.product) return sellingPrice(ds, d.location, d.product, d.price ?? null);
    return sellingPrice(ds, w.location ?? "", w.product, null);
  };
  const supply = (w: WorkItem, protects: number): Action => {
    const act = (kind: Action["kind"], label: string, href: string, costs: number | null = null): Action =>
      ({ kind, label, protects, costs, href, one_click: false, why_not: "" });
    const kind = kinds.get(w.order_id ?? "");
    if (kind === "transfer") return act("expedite", "Ship the transfer now", "#/execution");
    if (kind === "make") return act("expedite", "Bring the production order forward", "#/execution");
    const sources = sourcesFor(data, w.location, w.product);
    const swap = quicker(ds, data, sources);
    if (swap) {
      const qty = Math.abs(w.qty ?? 0);
      return act("switch_supplier", `Buy ${num(qty)} from ${nameOf(swap.other.supplier)} (${short(swap.other.lead_time_days)} days instead of ${short(swap.now.lead_time_days)})`,
        "#/buying", cent((perUnit(ds, data, swap.other) - perUnit(ds, data, swap.now)) * qty));
    }
    if (sources.length) return act("expedite", "Expedite the purchase order", "#/buying");
    if (data.production_sources.some((s) => s.product === w.product)) return act("expedite", "Bring the production order forward", "#/execution");
    return act("review", "Look at the plan for this product", "#/plan");
  };

  for (const w of items) {
    const qty = Math.abs(w.qty ?? 0);
    let amount = 0;
    let basis = "";
    let action: Action | null = null;
    const simple = (kind: Action["kind"], label: string, href: string, costs: number | null = null) => {
      action = { kind, label, protects: amount, costs, href, one_click: false, why_not: "" };
    };
    const d = demand.get(w.order_id ?? "");
    const header = (ds.sales_orders ?? []).find((o) => o.id === (d?.order ?? w.order_id));
    w.customer = header?.customer ?? (isCustomer(d?.location ?? null) ? d!.location : null)
      ?? (ds.invoices ?? []).find((i) => i.id === w.order_id)?.customer ?? (isCustomer(w.location) ? w.location : null);

    /** Prices late units per demand line and keeps them, so that the total can count each line once. */
    const waiting = (units: Amounts, words: (n: number) => string, idle: string) => {
      const worth: Amounts = new Map();
      let qtyAll = 0, unpriced = 0;
      for (const [id, n] of units) {
        const r = follow.reqs.get(id);
        const line = demand.get(id.replace(/^D:/, ""));
        const product = r?.product ?? line?.product ?? w.product ?? "";
        const v = sellingPrice(ds, r?.location ?? line?.location ?? w.location ?? "", product, line?.price ?? null)
          ?? cost({ ...w, location: r?.location ?? w.location, product });
        qtyAll += n;
        if (v === null) unpriced += n;
        else worth.set(id, n * v * cfg.lateShare);
      }
      byDemand.set(w, worth);
      amount = totalOf(worth);
      basis = qtyAll <= EPS ? idle : amount <= 0 ? "no price or cost for the product that is late"
        : `${words(qtyAll)} at ${num(amount / cfg.lateShare / (qtyAll - unpriced), 2)} ${cur} each${cfg.lateShare === 1 ? "" : ` × ${short(cfg.lateShare)} late-sale share`}${unpriced ? ` (${num(unpriced)} more without a price)` : ""}`;
      action = supply(w, amount);
    };
    if (ORDER_LATE.has(w.code)) {
      waiting(new Map([[`D:${w.order_id}`, qty]]), (n) => `${short(n)} late for the customer`, "");
    } else if (w.code === "DEMAND_AT_RISK" || w.code === "STOCKOUT" || w.code === "BELOW_SAFETY_STOCK") {
      waiting(follow.byNode(nodeKey(w.location ?? "", w.product ?? "")), (n) => `${short(n)} of customer demand late`, "no customer demand is late because of it");
    } else if (COUNTED_ON.has(w.code)) {
      waiting(follow.feeds(w.order_id ?? ""), (n) => `feeds ${short(n)} of customer demand`, "it feeds no customer demand in the horizon");
    } else if (OVER_CAPACITY.has(w.code)) {
      const r = data.resourceById.get(w.resource ?? "");
      const hour = r ? (r.overtime_cost_per_hour ? overtimeExtra(r) : r.cost_per_hour) : 0;
      const label = (ds.resources ?? []).find((x) => x.id === w.resource)?.name || w.resource;
      if (r && hour && qty) {
        amount = qty * hour;
        basis = `${num(qty, 1)} h over × ${num(hour, 2)} ${cur}/h ${r.overtime_cost_per_hour ? "on top of a normal hour" : "machine cost"}`;
        simple("overtime", `Add ${num(qty, 1)} h of overtime on ${label}`, "#/capacity", cent(amount));
      } else {
        basis = r?.overtime_cost_per_hour ? "overtime costs no more than a normal hour here" : r ? "no hourly cost on this machine" : "no machine cost known";
        if (r) simple("overtime", "Add overtime or move load", "#/capacity");
        else simple("review", w.code === "SUPPLIER_CAPACITY" ? "Share the volume with another supplier" : "Look at the plan for this lane", "#/plan");
      }
    } else if (EXCESS.has(w.code)) {
      const c = cost(w);
      const receipt = w.code === "RESCHEDULE_OUT" ? (ds.receipts ?? []).find((r) => r.id === w.order_id) : undefined;
      if (c !== null && qty && receipt && w.date) { // held only for the days it comes early, not a year
        const days = Math.max(0, diffDays(expected(receipt), dueFor(ds, receipt, w.date)));
        amount = (qty * c * rate * days) / 365;
        basis = `${num(qty)} early × ${num(c, 2)} ${cur} × ${share(rate)} a year × ${days} days`;
        simple("push_out", "Push out the receipt", "#/buying");
      } else if (c !== null && qty) {
        amount = qty * c * rate;
        basis = `${num(qty)} excess × ${num(c, 2)} ${cur} × ${share(rate)} a year to hold`;
        simple("push_out", "Push out or cancel open receipts", "#/buying");
      }
    } else if (EXPIRY.has(w.code)) {
      const c = cost(w);
      if (c !== null && qty) {
        amount = qty * c;
        basis = `${num(qty)} may expire × ${num(c, 2)} ${cur}`;
        simple("sell_first", "Sell or use it first", "#/inventory");
      }
    } else if (OWED.has(w.code)) {
      amount = qty;
      basis = `${num(qty, 2)} ${cur} open`;
      if (w.code === "RECEIVABLE_OVERDUE") simple("chase", "Chase the payment", "#/selling");
      else simple("pay", "Clear and pay it", "#/buying");
    } else if (w.code === "CREDIT_BLOCK") {
      const held = (ds.demand ?? []).filter((x) => x.order === w.order_id && x.qty > 0);
      amount = held.reduce((s, x) => s + x.qty * (sellingPrice(ds, x.location, x.product, x.price ?? null) ?? 0), 0);
      basis = amount ? `${lines(held.length, "open line")} at their price` : "the order's lines have no price";
      simple("release", "Review the credit block", "#/selling");
    } else if (w.code === "FORECAST_BIAS") {
      const p = sells(w);
      if (p !== null && qty) {
        amount = qty * p;
        basis = `${num(qty)} forecast gap × ${num(p, 2)} ${cur}`;
      }
      simple("review", "Review the forecast", "#/demand");
    } else if (w.product) { // supply that starts, arrives or finishes late
      waiting(w.order_id && kinds.has(w.order_id) ? follow.bySupply(w.order_id) : follow.byNode(nodeKey(w.location ?? "", w.product)),
        (n) => `${short(n)} of customer demand waits for it`, "no customer demand is late because of it");
    }
    w.money_at_risk = cent(amount);
    w.money_basis = basis || "not priced: no quantity or price to work it out from";
    w.action = action;
  }
}

/** Open and acknowledged items, the most money at risk first, then past their time limit, then oldest. */
const ranked = (items: WorkItem[]) => items.filter(live).sort((a, b) =>
  b.money_at_risk - a.money_at_risk || Number(b.breached) - Number(a.breached) || b.age_days - a.age_days || (a.key < b.key ? -1 : 1));

/** Fills in what each item adds to the total, in the order given, and returns the total: no demand line counts twice. */
function addUp(items: WorkItem[]): number {
  const counted: Amounts = new Map();
  for (const w of items) {
    const lines = byDemand.get(w);
    if (!lines) w.adds = w.money_at_risk;
    else {
      let more = 0;
      for (const [id, v] of lines) {
        more += Math.max(0, v - (counted.get(id) ?? 0));
        counted.set(id, Math.max(v, counted.get(id) ?? 0));
      }
      w.adds = cent(more);
    }
  }
  return cent(items.reduce((s, w) => s + w.adds, 0));
}

// ---- fixes ----------------------------------------------------------------------------------------------------------
class NoFix extends Error {}
const expected = (r: Receipt) => r.confirmed_date ?? r.due_date;
const expectedQty = stillToCome;

/** The latest delivery date that has the goods checked in and usable on `need`, never before the planning start. */
function dueFor(ds: Dataset, r: Receipt, need: string): string {
  const due = toIso(grBefore(canonicalPlanInput(ds), r.location, r.product, toDay(need)));
  return due > ds.settings.planning_start ? due : ds.settings.planning_start;
}

function redate(r: Receipt, when: string, why: string): FixEdit[] {
  const out: FixEdit[] = [{ collection: "receipts", id: r.id, field: "due_date", before: r.due_date, value: when,
    note: `${r.id}: due ${when} instead of ${expected(r)} (${why})` }];
  if (r.confirmed_date) out.push({ collection: "receipts", id: r.id, field: "confirmed_date", before: r.confirmed_date, value: when, note: `${r.id}: the supplier confirms ${when}` });
  if (r.confirmations?.length) out.push({ collection: "receipts", id: r.id, field: "confirmations", before: r.confirmations, value: [], note: `${r.id}: one delivery instead of ${r.confirmations.length}` });
  return out;
}

function expedite(ds: Dataset, w: WorkItem): FixEdit[] {
  const start = ds.settings.planning_start;
  const latest = (d: string) => (d > start ? d : start);
  const named = w.order_id ? (ds.receipts ?? []).find((r) => r.id === w.order_id) : undefined;
  if (named) {
    if (w.code === "PO_CONFIRMED_LATE" && named.confirmed_date && named.confirmed_date > named.due_date) return redate(named, latest(named.due_date), "the date asked for");
    if (w.code === "RESCHEDULE_IN" && w.date && w.date < expected(named)) return redate(named, dueFor(ds, named, w.date), `it is needed ${w.date}`);
    if (expected(named) < start) throw new NoFix(`${named.id} is already overdue. The plan counts it as arriving today, so chase it instead.`);
    throw new NoFix(`${named.id} is not late against a date the plan needs it.`);
  }
  if (!w.product || !w.date || !w.qty) throw new NoFix("This problem names no product, date and quantity to expedite for.");
  const need = w.date;
  let left = Math.abs(w.qty);
  const found: { here: boolean; r: Receipt; target: string; lead: number }[] = [];
  for (const r of ds.receipts ?? []) {
    if (r.product !== w.product || expectedQty(r) <= 0) continue;
    const here = r.location === w.location;
    const days = here ? [0] : (ds.lanes ?? []).filter((l) => l.origin === r.location && l.destination === w.location).flatMap((l) => (l.modes ?? []).map((m) => m.transit_days ?? 0));
    if (!days.length) continue; // no route from there to the place that needs it
    const lead = Math.ceil(Math.min(...days));
    const target = dueFor(ds, r, addDays(need, -lead));
    if (expected(r) > target) found.push({ here, r, target, lead });
  }
  if (!found.length) {
    throw new NoFix(`No firm order of ${w.product} arrives after ${need}. The late quantity is on planned orders, which already start as early as their lead time allows.`);
  }
  found.sort((a, b) => Number(b.here) - Number(a.here) || (expected(a.r) < expected(b.r) ? -1 : expected(a.r) > expected(b.r) ? 1 : a.r.id < b.r.id ? -1 : 1));
  const out: FixEdit[] = [];
  for (const { r, target, lead } of found) {
    const arrives = addDays(target, lead);
    out.push(...redate(r, target, `needed ${need}${arrives > need ? `; the earliest it can reach ${w.location} is ${arrives}` : ""}`));
    left -= expectedQty(r);
    if (left <= EPS) break;
  }
  return out;
}

function pushOut(ds: Dataset, w: WorkItem): FixEdit[] {
  const named = w.order_id ? (ds.receipts ?? []).find((r) => r.id === w.order_id) : undefined;
  if (!named || w.code !== "RESCHEDULE_OUT") throw new NoFix("Cancel or move the open orders on their own page.");
  const due = w.date ? dueFor(ds, named, w.date) : "";
  if (due <= expected(named)) throw new NoFix(`${named.id} is not early against the date the plan first needs it.`);
  return redate(named, due, `it is first needed ${w.date}`);
}

function switchSupplier(ds: Dataset, w: WorkItem): FixEdit[] {
  const data = canonicalPlanInput(ds);
  const sources = sourcesFor(data, w.location, w.product);
  if (sources.length < 2) throw new NoFix(`${w.product ?? "This product"} has no second supplier to switch to.`);
  const swap = quicker(ds, data, sources);
  if (!swap) throw new NoFix(`No other supplier of ${w.product} is quicker.`);
  const { now, other } = swap;
  const raw = new Map((ds.purchasing_sources ?? []).map((s) => [s.id, s]));
  const out: FixEdit[] = [{ collection: "purchasing_sources", id: other.id, field: "fixed", before: raw.get(other.id)?.fixed ?? false, value: true,
    note: `${other.supplier} becomes the fixed source of ${other.product} at ${other.location} (${short(other.lead_time_days)} days instead of ${short(now.lead_time_days)})` }];
  for (const s of data.purchasing_sources) {
    if (s !== other && s.fixed && s.product === other.product && s.location === other.location) {
      out.push({ collection: "purchasing_sources", id: s.id, field: "fixed", before: true, value: false, note: `${s.supplier} is no longer the fixed source` });
    }
  }
  return out;
}

function overtime(ds: Dataset, plan: PlanResult, w: WorkItem): FixEdit[] {
  if (w.code !== "CAPACITY_OVERLOAD" && w.code !== "CAPACITY_DAY_OVERLOAD") throw new NoFix("The plan already counts on this overtime. It needs someone to approve the hours, not a change.");
  const data = canonicalPlanInput(ds);
  const r = data.resourceById.get(w.resource ?? "");
  const load = plan.resources.find((x) => x.resource === w.resource);
  if (!r || !load) throw new NoFix("This machine is not in the plan.");
  const cal = resourceCalendar(data, r.id);
  const one = { ...r, overtime_hours_per_day: 1 };
  const spans = w.code === "CAPACITY_OVERLOAD"
    ? load.buckets.flatMap((b) => plan.buckets.filter((k) => k.index === b.bucket).map((k) => [toDay(k.start), toDay(k.end), b.load_hours]))
    : Object.entries(load.daily_load).map(([d, h]) => [toDay(d), toDay(d) + 1, h]);
  let need = 0;
  let busiest = 0;
  for (const [a, b, hours] of spans) {
    const over = hours - hoursBetween(r, cal, a, b) - overtimeBetween(r, cal, a, b);
    const each = overtimeBetween(one, cal, a, b); // what one hour a day of overtime gives in the span
    if (over > 1e-6 && each > 0) {
      need = Math.max(need, over / each);
      for (let d = a; d < b; d++) busiest = Math.max(busiest, dayCapacity(r, cal, d).clockHours);
    }
  }
  if (need <= 0) throw new NoFix(`Nothing on ${r.id} is over capacity and overtime any more.`);
  const before = r.overtime_hours_per_day;
  const value = Math.min(24 - busiest, Math.ceil((before + need) * 2) / 2);
  if (value <= before + EPS) throw new NoFix(`${r.id} has no hours left in its day for more overtime. Move load or add a machine.`);
  const part = value < before + need - EPS ? " (all that is left of its day; it does not cover the whole overload)" : "";
  return [{ collection: "resources", id: r.id, field: "overtime_hours_per_day", before, value,
    note: `${(ds.resources ?? []).find((x) => x.id === r.id)?.name || r.id}: ${short(value)} h overtime a day instead of ${short(before)} h${part}` }];
}

/** The edits that carry out an action, or NoFix with the reason in plain words. */
function editsFor(ds: Dataset, plan: PlanResult, w: WorkItem, kind = w.action?.kind): FixEdit[] {
  if (kind === "expedite") return expedite(ds, w);
  if (kind === "push_out") return pushOut(ds, w);
  if (kind === "switch_supplier") return switchSupplier(ds, w);
  if (kind === "overtime") return overtime(ds, plan, w);
  throw new NoFix("This needs a person. It has no one-click version.");
}

export function applyEdits(ds: Dataset, edits: FixEdit[]): Dataset {
  const copy = structuredClone(ds);
  for (const e of edits) {
    const rows = (copy as unknown as Record<string, Record<string, unknown>[] | undefined>)[e.collection];
    const hit = rows?.find((x) => x.id === e.id);
    if (!hit) throw new NoFix(`There is no ${e.collection} record ${e.id}.`);
    hit[e.field] = e.value;
  }
  return copy;
}

function pricedItems(ds: Dataset, records?: ItemRecords): { plan: PlanResult; items: WorkItem[] } {
  const bundle = computePlanBundle(ds);
  const { plan } = bundle;
  const items = findProblems(ds).map((p) => workItem(ds, p, records?.get(itemId(p.key))));
  price(ds, bundle, items);
  return { plan, items };
}

const RANKED_FIXES = ["expedite", "switch_supplier", "overtime", "push_out"] as const;

/** Tries an item's action on a copy, plans it again and compares. Nothing is kept. */
export function tryFix(ds: Dataset, key: string, records?: ItemRecords, kind?: Action["kind"]): FixResult & { tried: PlanResult | null } {
  const { plan, items } = pricedItems(ds, records);
  const before = ranked(items);
  const w = before.find((x) => x.key === key || x.id === key);
  const risk = addUp(before);
  const out: FixResult & { tried: PlanResult | null } = {
    key: w?.key ?? key, action: kind ?? w?.action?.kind ?? "review", label: w?.action?.label ?? "", edits: [], before_total: risk,
    after_total: risk, before_item: w?.money_at_risk ?? 0, after_item: w?.money_at_risk ?? null, costs: w?.action?.costs ?? null,
    cleared: [], opened: [], plan_ok: plan.ok, note: "", tried: null,
  };
  if (!w) return { ...out, note: "This problem is no longer open. Refresh the list." };
  try {
    out.edits = editsFor(ds, plan, w, kind);
  } catch (e) {
    if (!(e instanceof NoFix)) throw e;
    return { ...out, note: e.message };
  }
  const next = pricedItems(applyEdits(ds, out.edits), records);
  const after = ranked(next.items);
  const cur = ds.settings.currency;
  const words = (x: WorkItem) => `${x.message} (${num(x.money_at_risk)} ${cur})`;
  const still = after.find((x) => x.key === w.key);
  const [was, now] = [new Set(before.map((x) => x.key)), new Set(after.map((x) => x.key))];
  out.tried = next.plan;
  out.plan_ok = next.plan.ok;
  out.after_total = addUp(after);
  out.after_item = still?.money_at_risk ?? null;
  out.cleared = before.filter((x) => !now.has(x.key) && x.key !== w.key).map(words);
  out.opened = after.filter((x) => !was.has(x.key)).map(words);
  if (!next.plan.ok) out.note = `The plan is blocked with this change: ${next.plan.issues.filter((i) => i.severity === "error").slice(0, 2).map((i) => i.message).join("; ")}`;
  else if (still && still.money_at_risk >= w.money_at_risk - 0.005) {
    out.note = LATE_DEMAND.has(w.code) ? "What this pulls in does not reach the demand in time, so it stays late." : "This change does not lower what the problem puts at risk.";
  }
  return out;
}

export function runTowerFix(ds: Dataset, key: string, records?: ItemRecords): FixResult {
  const { tried: _, ...result } = tryFix(ds, key, records);
  return result;
}

/** The most costly problems, each with every action that can be tried, planned one by one. */
export function compareFixes(ds: Dataset, most = 4, records?: ItemRecords): S["FixComparison"] {
  const { plan, items } = pricedItems(ds, records);
  const open = ranked(items);
  const problems: S["FixComparison"]["problems"] = [];
  for (const w of open) {
    if (problems.length >= most) break;
    const options: S["FixOption"][] = [];
    const seen = new Set<string>();
    for (const kind of RANKED_FIXES) {
      const t = tryFix(ds, w.key, records, kind);
      const same = JSON.stringify(t.edits);
      if (!t.edits.length || !t.tried?.ok || seen.has(same)) continue;
      seen.add(same);
      options.push({
        kind, edits: t.edits, risk_before: t.before_total, risk_after: t.after_total, item_after: t.after_item ?? 0,
        on_time_before: plan.kpis.on_time_fill_rate, on_time_after: t.tried.kpis.on_time_fill_rate,
        cost_change: cent(t.tried.kpis.total_cost - plan.kpis.total_cost), cleared: t.cleared.length + (t.after_item === null ? 1 : 0), opened: t.opened.length, note: t.note,
      });
    }
    if (!options.length) continue;
    options.sort((a, b) => a.risk_after - b.risk_after || a.cost_change - b.cost_change);
    problems.push({ item: w, options });
  }
  return {
    currency: ds.settings.currency, money_at_risk: addUp(open),
    on_time: plan.kpis.on_time_fill_rate, open: open.length, problems,
  };
}

// ---- measures -------------------------------------------------------------------------------------------------------
export function grade(value: number | null, target: number | null, direction: Kpi["direction"], unit: Kpi["unit"]): Kpi["status"] {
  if (value === null || target === null || direction === "none") return "none";
  const band = unit === "ratio" ? 0.05 : 0.25 * Math.abs(target);
  if (direction === "up") return value >= target - EPS ? "good" : value >= target - band - EPS ? "warning" : "critical";
  const v = direction === "zero" ? Math.abs(value) : value;
  return v <= target + EPS ? "good" : v <= target + band + EPS ? "warning" : "critical";
}

type Tally = Map<string, [number, number]>;
const tally = (m: Tally, label: string, a: number, b: number) => {
  const v = m.get(label) ?? [0, 0];
  m.set(label, [v[0] + a, v[1] + b]);
};
const rowsOf = (m: Tally, scale = 1): Row[] => [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1))
  .map(([label, [n, d]]) => ({ label, value: d > EPS ? (n / d) * scale : null, numerator: n, denominator: d }));

export interface PreviousPlan { label: string; dataset: Dataset }

function measures(ds: Dataset, items: WorkItem[], previous?: PreviousPlan): Kpi[] {
  const cfg = config(ds);
  const asOf = ds.settings.planning_start;
  const since = addDays(asOf, -cfg.window);
  const cur = ds.settings.currency;
  const bundle = computePlanBundle(ds);
  const { plan } = bundle;
  const out: Kpi[] = [];
  const add = (k: Pick<Kpi, "id" | "name" | "unit" | "direction" | "definition" | "source" | "value"> & Partial<Kpi>) => {
    const target = cfg.targets[k.id] ?? null;
    out.push({ numerator: 0, denominator: 0, n: 0, note: "", breakdown_by: "", breakdown: [], trend: [], ageing: [], ...k,
      target, status: grade(k.value, target, k.direction, k.unit) });
  };
  /** A share: Σ weight that passes ÷ Σ weight. */
  const shareOf = <T,>(list: T[], label: (x: T) => string, part: (x: T) => [number, number]) => {
    const by: Tally = new Map();
    let n = 0, d = 0;
    for (const x of list) {
      const [a, b] = part(x);
      n += a;
      d += b;
      tally(by, label(x), a, b);
    }
    return { value: d > EPS ? n / d : null, numerator: n, denominator: d, n: list.length, breakdown: rowsOf(by) };
  };

  // forecast
  const acc = accuracy(ds);
  const sum = (f: (s: (typeof acc.series)[number]) => number) => acc.series.reduce((s, x) => s + f(x), 0);
  const [actual, error, gap] = [sum((s) => s.actual), sum((s) => s.error), sum((s) => s.forecast - s.actual)];
  const node = (s: { location: string; product: string }) => `${s.location} · ${s.product}`;
  const none = acc.records ? "" : "No weeks measured yet: roll forward past a week that has sold.";
  add({ id: "forecast_accuracy", name: "Forecast accuracy", unit: "ratio", direction: "up",
    definition: "1 − Σ|forecast − actual| ÷ Σ actual, over the weeks and products in the window",
    source: "Forecast against sales, logged when the plan rolls forward", value: actual > EPS ? 1 - error / actual : null,
    numerator: actual - error, denominator: actual, n: acc.records, note: none, breakdown_by: "series",
    breakdown: acc.series.map((s) => ({ label: node(s), value: s.actual > EPS ? 1 - s.error / s.actual : null, numerator: s.actual - s.error, denominator: s.actual }))
      .sort((a, b) => (a.value ?? 9) - (b.value ?? 9)) });
  add({ id: "forecast_bias", name: "Forecast bias", unit: "ratio", direction: "zero",
    definition: "(Σ forecast − Σ actual) ÷ Σ actual: above 0 is over-forecast, below 0 under-forecast",
    source: "Forecast against sales, logged when the plan rolls forward", value: actual > EPS ? gap / actual : null,
    numerator: gap, denominator: actual, n: acc.records, note: none, breakdown_by: "series",
    breakdown: acc.series.map((s) => ({ label: node(s), value: s.actual > EPS ? (s.forecast - s.actual) / s.actual : null, numerator: s.forecast - s.actual, denominator: s.actual }))
      .sort((a, b) => Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0)) });

  // customer service: orders that closed in the window; one cancelled before anything was delivered is no delivery
  const closed = (ds.closed_orders ?? []).filter((c) => c.closed_on >= since && c.closed_on <= asOf && !(c.cancelled && c.delivered_qty <= EPS));
  const sales = closed.filter((c) => c.kind === "sales");
  const confirmations = groupBy(ds.confirmations ?? [], (c) => c.order);
  const promised: { customer: string; asked: number; onTime: number }[] = [];
  for (const c of sales) {
    if (!c.promised_date || c.cancelled) continue;
    promised.push({ customer: c.location, asked: c.ordered_qty, onTime: Math.min(c.ordered_qty, c.confirmed_on_time_qty ?? (c.promised_date <= c.due_date ? c.ordered_qty : 0)) });
  }
  for (const d of ds.demand ?? []) {
    const all = [...(confirmations.get(d.id ?? "") ?? []), ...(d.fulfilled_confirmations ?? [])];
    if (d.kind !== "sales_order" || !all.length) continue;
    const asked = d.ordered_qty ?? d.qty;
    promised.push({ customer: d.location, asked, onTime: Math.min(asked, all.filter((c) => c.date <= d.date).reduce((s, c) => s + c.qty, 0)) });
  }
  add({ id: "confirmation_rate", name: "Confirmed on requested date", unit: "ratio", direction: "up",
    definition: "Quantity confirmed on or before the date the customer asked for ÷ quantity asked for",
    source: "Confirmations of open orders and the last confirmed date of closed ones",
    ...shareOf(promised, (p) => p.customer, (p) => [p.onTime, p.asked]), breakdown_by: "customer",
    note: promised.length ? "" : "No promises yet: check and commit orders in Promising." });

  const tolerance = ds.execution?.delivery_tolerance ?? 0;
  const inFull = (c: Closed) => c.cancelled || c.delivered_qty >= c.ordered_qty * (1 - tolerance) - EPS;
  const came = arrivals(ds), last = (c: Closed) => came.get(c.id)?.at(-1)?.on ?? c.last_delivery;
  const by = (c: Closed, day: string | null | undefined) => !!last(c) && !!day && last(c)! <= day;
  /** In one go: null when neither the journal nor the order says how often something came. */
  const atOnce = (c: Closed) => { const all = came.get(c.id); return all ? all[0].on === all.at(-1)!.on : c.first_delivery ? c.first_delivery === c.last_delivery : null; };
  const pass = (ok: (c: Closed) => boolean) => (c: Closed): [number, number] => [ok(c) ? 1 : 0, 1];
  /** Late orders that have not closed are in no delivery measure, so say how many there are. */
  const lateOpen = (confirmed: boolean) => {
    let n = 0, value = 0, unpriced = 0;
    for (const d of ds.demand ?? []) {
      if (d.kind !== "sales_order" || !d.id) continue;
      const conf = (confirmations.get(d.id) ?? []).map((c) => c.date).sort().at(-1);
      const due = confirmed ? conf : d.date;
      if (!due || due >= asOf || d.qty <= EPS) continue;
      n += 1;
      const p = sellingPrice(ds, d.location, d.product, d.price ?? null);
      if (p === null) unpriced += 1;
      else value += d.qty * p;
    }
    return n ? `Not in this figure: ${lines(n, "open order line")} worth ${num(value)} ${cur}${unpriced ? ` (${unpriced} without a price)` : ""} past the ${confirmed ? "confirmed" : "requested"} date and not delivered. They count once they close.` : "";
  };
  const log = "Closed orders. A delivery counts on the day the customer signed for it, else on goods issue plus the transit time";
  const conf = sales.filter((c) => c.promised_date);
  const noSales = sales.length ? "" : "No sales orders closed in the window yet.";
  const join = (...x: string[]) => x.filter(Boolean).join(" ");
  add({ id: "otif_confirmed", name: "On time in full, confirmed date", unit: "ratio", direction: "up",
    definition: "Orders delivered in full by the date we confirmed ÷ orders closed in the window that had a confirmation", source: log,
    ...shareOf(conf, (c) => c.location, pass((c) => inFull(c) && by(c, c.promised_date))), breakdown_by: "customer",
    note: join(conf.length ? "" : "No confirmed sales orders closed in the window yet.", lateOpen(true)) });
  add({ id: "otif_requested", name: "On time in full, requested date", unit: "ratio", direction: "up",
    definition: "Orders delivered in full by the date the customer asked for ÷ orders closed in the window", source: log,
    ...shareOf(sales, (c) => c.location, pass((c) => inFull(c) && by(c, c.due_date))), breakdown_by: "customer", note: join(noSales, lateOpen(false)) });
  add({ id: "perfect_order", name: "Perfect order", unit: "ratio", direction: "up",
    definition: "Delivered by the requested date, the whole quantity, in one delivery", source: log,
    ...shareOf(sales, (c) => c.location, (c) => (atOnce(c) === null && c.delivered_qty > EPS ? [0, 0] : [by(c, c.due_date) && c.delivered_qty >= c.ordered_qty - EPS && atOnce(c) ? 1 : 0, 1])),
    breakdown_by: "customer", note: join(noSales, "Damage, paperwork and invoicing errors are not recorded here, so this is the delivery part only.") });

  const kept = sales.filter((c) => !c.cancelled);
  const inTime = (c: Closed) => came.get(c.id)?.reduce((t, x) => t + (x.on <= c.due_date ? x.qty : 0), 0);
  add({ id: "fill_rate", name: "Fill rate (units)", unit: "ratio", direction: "up",
    definition: "Units delivered by the requested date ÷ units ordered, over orders closed in the window",
    source: "Closed orders, with the deliveries in the journal for an order that was partly late",
    ...shareOf(kept, (c) => c.location, (c) => [Math.min(c.ordered_qty, inTime(c) ?? (by(c, c.due_date) ? c.delivered_qty : 0)), c.ordered_qty]),
    breakdown_by: "customer", note: noSales });
  const placed = new Map((ds.sales_orders ?? []).map((o) => [o.id, o.order_date]));
  const cycle = kept.flatMap((c) => {
    const on = placed.get(String(c.source_order?.order ?? ""));
    return on && last(c) ? [{ customer: c.location, days: diffDays(on, last(c)!) }] : [];
  });
  add({ id: "order_cycle_time", name: "Order to delivery time", unit: "days", direction: "down",
    definition: "Days from the order date to the last delivery, averaged over the order lines closed in the window",
    source: "Closed orders and the order dates on the sales orders", ...shareOf(cycle, (c) => c.customer, (c) => [c.days, 1]), breakdown_by: "customer",
    note: cycle.length ? "" : "No closed order line with an order date yet." });

  // supply
  const purchases = closed.filter((c) => c.kind === "purchase");
  add({ id: "supplier_reliability", name: "Supplier delivery reliability", unit: "ratio", direction: "up",
    definition: "Purchase orders received in full by their due date ÷ purchase orders closed in the window", source: "Closed orders (goods receipts against due date)",
    ...shareOf(purchases, (c) => c.counterparty || "(unknown supplier)", pass((c) => inFull(c) && by(c, c.due_date))), breakdown_by: "supplier",
    note: purchases.length ? "" : "No purchase orders closed in the window yet." });
  const week = (d: string) => toDay(d) - ((((weekday(toDay(d)) - (ds.settings.week_start ?? 0)) % 7) + 7) % 7);
  const missed = (ds.receipts ?? []).filter((r) => r.kind === "production" && r.due_date >= since && week(r.due_date) < week(asOf));
  const made = [...closed.filter((c) => c.kind === "production").map((c) => ({ at: c.location, ok: !!c.last_delivery && week(c.last_delivery) === week(c.due_date) })),
    ...missed.map((r) => ({ at: r.location, ok: false }))];
  add({ id: "schedule_adherence", name: "Schedule adherence", unit: "ratio", direction: "up",
    definition: "Production orders finished in their planned week ÷ production orders planned to finish in the window, open ones past their week included",
    source: "Closed production orders and open ones past their week", ...shareOf(made, (x) => x.at, (x) => [x.ok ? 1 : 0, 1]), breakdown_by: "plant",
    note: missed.length ? `${lines(missed.length, "open order")} past the planned week counted as missed.` : made.length ? "" : "No production orders closed in the window yet." });

  if (plan.ok) {
    stockMeasures();
    capitalMeasures();
    add({ id: "plan_stability", name: "Plan stability", unit: "ratio", direction: "up",
      definition: "Planned orders that kept their date and quantity (±1%) since the previous base plan ÷ planned orders due in both horizons",
      source: previous ? `This plan against ${previous.label}` : "Saved base versions", ...stability(plan, previous), breakdown_by: "order type" });
  }
  const open = items.filter(live);
  const late = open.filter((w) => w.breached).length;
  add({ id: "exception_ageing", name: "Problem age", unit: "days", direction: "down",
    definition: "Average days since open problems were first seen", source: "The worklist's own history",
    ...shareOf(open, (w) => w.category, (w) => [w.age_days, 1]), breakdown_by: "category",
    note: open.length ? `${late} of ${open.length} past their time limit.` : "No open problems." });
  if (plan.ok) {
    const { serve } = costToServe(ds, bundle);
    add({ id: "cost_to_serve", name: "Cost to serve", unit: "money_per_unit", direction: "none",
      definition: "Freight and handling that follow a customer's demand ÷ units served", source: "Plan costs followed along the pegging",
      ...shareOf(serve, (r) => r.location, (r) => [(r.costs.transport ?? 0) + (r.costs.handling ?? 0), r.served]), breakdown_by: "customer" });
  }
  return out;

  function stockMeasures() {
    const data = canonicalPlanInput(ds);
    const cover = new Map<string, number>();
    for (const r of bundle.requirements) if (r.date < addDays(asOf, cfg.excessDays)) cover.set(nodeKey(r.location, r.product), (cover.get(nodeKey(r.location, r.product)) ?? 0) + r.qty);
    const first = new Map<string, string>();
    const lastOut = new Map<string, string>();
    for (const m of ds.movements ?? []) {
      if (m.date >= asOf) continue;
      const k = nodeKey(m.location, m.product);
      if (!first.has(k) || m.date < first.get(k)!) first.set(k, m.date);
      if ((m.type === "issue" || m.type === "sale" || m.type === "transfer_out") && m.date > (lastOut.get(k) ?? "")) lastOut.set(k, m.date);
    }
    const slowCut = addDays(asOf, -cfg.slowDays);
    const types = new Map((ds.products ?? []).map((p) => [p.id, String(p.type)]));
    let value = 0, daily = 0, dead = 0, excess = 0, slow = 0, n = 0;
    const byType: Tally = new Map();
    const rows: Row[] = [];
    for (const s of plan.nodes) {
      if (data.locationById.get(s.location)?.type === "customer" || s.on_hand <= EPS) continue;
      n += 1;
      const k = nodeKey(s.location, s.product);
      const v = s.on_hand * s.unit_value;
      const need = s.buckets.reduce((a, b) => a + b.gross_independent + b.gross_dependent, 0);
      value += v;
      if (need <= EPS) {
        dead += v;
        rows.push({ label: `${node(s)} (no demand)`, value: v, numerator: v, denominator: 0 });
      } else {
        const d = (need / data.settings.horizon_days) * s.unit_value;
        daily += d;
        tally(byType, types.get(s.product) ?? "unknown", v, d);
        const over = Math.max(0, s.on_hand - (cover.get(k) ?? 0)) * s.unit_value;
        if (over > EPS) {
          excess += over;
          rows.push({ label: `${node(s)} (excess)`, value: over, numerator: over, denominator: 0 });
        }
      }
      if ((first.get(k) ?? "9999") <= slowCut && (lastOut.get(k) ?? "") < slowCut) slow += v;
    }
    add({ id: "days_of_supply", name: "Days of supply", unit: "days", direction: "none",
      definition: "Stock value ÷ average daily requirement value over the horizon, where there are requirements", source: "Stock on hand and the supply plan's requirements",
      value: daily > EPS ? (value - dead) / daily : null, numerator: value - dead, denominator: daily, n, breakdown_by: "product type", breakdown: rowsOf(byType) });
    add({ id: "excess_obsolete", name: "Excess and obsolete", unit: "ratio", direction: "down",
      definition: `(Stock with no requirement in the horizon + stock above ${cfg.excessDays} days of requirements) ÷ total stock value`,
      source: "Stock on hand, the supply plan's requirements and the movement journal", value: value > EPS ? (dead + excess) / value : null,
      numerator: dead + excess, denominator: value, n: rows.length, breakdown_by: "node", breakdown: rows.sort((a, b) => (b.value ?? 0) - (a.value ?? 0)).slice(0, 25),
      note: `No demand ${num(dead)}, excess ${num(excess)}, not moved for ${cfg.slowDays} days ${num(slow)}, in ${cur}.` });
  }

  function capitalMeasures() {
    const unitValue = new Map(plan.nodes.map((n) => [nodeKey(n.location, n.product), n.unit_value]));
    const stock = stockOnStart(ds, plan.nodes);
    const at = (day: string) => capitalAt(ds, unitValue, stock, day, cfg.window);
    const points = Array.from({ length: TREND_WEEKS }, (_, i) => at(addDays(asOf, -7 * (TREND_WEEKS - 1 - i))));
    const c = points[points.length - 1];
    const trend = (f: (x: Capital) => number | null) => points.map((x) => {
      const v = f(x);
      return { as_of: x.as_of, value: v === null ? null : Math.round(v * 1e4) / 1e4 };
    });
    const ages = (m: Map<string, [number, number]>): Row[] => [...BUCKETS, CREDIT].filter((b) => m.has(b)).map((b) => ({ label: b, value: cent(m.get(b)![0]), numerator: m.get(b)![1], denominator: 0 }));
    const lack = (what: string, days: number, total: number) => days <= 0 ? `Not enough data: no ${what} before the planning start.`
      : total <= EPS ? `Not enough data: no ${what} in the last ${cfg.window} days.` : `Not enough data: ${what} for ${days} days only; at least ${c.need} are needed.`;
    const sold = `Cost of goods sold ${num(c.cogs)} ${cur} over ${c.cogsDays} days; average stock ${num(c.stockAverage)} ${cur} (${num(c.stockNow)} ${cur} on the planning start).`
      + (c.unvalued ? ` ${lines(c.unvalued, "goods issue")} without a unit value count as 0.` : "");
    add({ id: "inventory_turns", name: "Inventory turns", unit: "times", direction: "up", definition: "Cost of goods sold a year ÷ average stock value, both at unit value",
      source: "Goods issued to customers and every stock movement in the journal", value: c.turns, numerator: c.cogsDays ? (c.cogs / c.cogsDays) * 365 : 0, denominator: c.stockAverage, n: c.sales,
      trend: trend((x) => x.turns), note: c.turns !== null ? sold : c.dio === null ? lack("goods issued to customers", c.cogsDays, c.cogs) : "Not enough data: no stock with a unit value in the period." });
    add({ id: "dio", name: "Days of inventory (DIO)", unit: "days", direction: "down", definition: "Average stock value ÷ cost of goods sold × days in the period",
      source: "Goods issued to customers and every stock movement in the journal", value: c.dio, numerator: c.stockAverage, denominator: c.cogs, n: c.sales,
      breakdown_by: c.dio === null ? "" : "product type", breakdown: c.dio === null ? [] : rowsOf(c.stockByType, c.cogsDays), trend: trend((x) => x.dio),
      note: c.dio !== null ? sold : lack("goods issued to customers", c.cogsDays, c.cogs) });
    add({ id: "dso", name: "Days to be paid (DSO)", unit: "days", direction: "down",
      definition: "What customers owe, set against the billing of the most recent days, day by day back, until it is used up. The days counted are DSO",
      source: "Customer invoices, credit notes and their payments", value: c.dso, numerator: c.owedByCustomers, denominator: c.billed, n: c.invoices, breakdown_by: c.dso === null ? "" : "customer",
      breakdown: c.dso === null ? [] : [...c.byCustomer].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([label, v]) => ({ label, value: c.dsoOf(label), numerator: v[0], denominator: v[1] })),
      trend: trend((x) => x.dso), ageing: ages(c.receivableAge),
      note: c.dso !== null ? `Customers owe ${num(c.owedByCustomers)} ${cur}; ${num(c.billed)} ${cur} billed over ${c.billedDays} days.` : lack("customer invoices", c.billedDays, c.billed) });
    add({ id: "dpo", name: "Days to pay (DPO)", unit: "days", direction: "none", definition: "What we owe suppliers ÷ purchases billed × days in the period",
      source: "Supplier invoices, credit memos and their payments", value: c.dpo, numerator: c.owedToSuppliers, denominator: c.bought, n: c.supplierInvoices,
      breakdown_by: c.dpo === null ? "" : "supplier", breakdown: c.dpo === null ? [] : rowsOf(c.bySupplier, c.boughtDays), trend: trend((x) => x.dpo), ageing: ages(c.payableAge),
      note: c.dpo !== null ? `We owe ${num(c.owedToSuppliers)} ${cur}; ${num(c.bought)} ${cur} billed over ${c.boughtDays} days.` : lack("supplier invoices", c.boughtDays, c.bought) });
    const missing = ([["DIO", c.dio], ["DSO", c.dso], ["DPO", c.dpo]] as const).filter(([, v]) => v === null).map(([n]) => n);
    add({ id: "cash_to_cash", name: "Cash-to-cash cycle", unit: "days", direction: "down", definition: "DIO + DSO − DPO: the days between paying suppliers and being paid by customers",
      source: "The three measures above", value: c.ccc, numerator: (c.dio ?? 0) + (c.dso ?? 0), denominator: c.dpo ?? 0, n: 3 - missing.length, trend: trend((x) => x.ccc),
      note: c.ccc !== null ? `DIO ${num(c.dio!, 1)} + DSO ${num(c.dso!, 1)} − DPO ${num(c.dpo!, 1)} days.` : `Not enough data: ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no value yet.` });
  }

  function stability(now: PlanResult, before?: PreviousPlan): Pick<Kpi, "value" | "numerator" | "denominator" | "n" | "breakdown" | "note"> {
    const old = before ? computePlanBundle(before.dataset).plan : null;
    if (!before || !old?.ok) return { value: null, numerator: 0, denominator: 0, n: 0, breakdown: [], note: before ? "The previous base plan is blocked, so there is nothing to compare with." : "Not measured: it needs an earlier base plan to compare this one with." };
    const end = addDays(before.dataset.settings.planning_start, before.dataset.settings.horizon_days ?? 182);
    const id = (o: PlanResult["orders"][number]) => [o.kind, o.location, o.product, o.source_id, o.due_date].join("\u0001");
    const pool = groupBy(old.orders, id);
    const both = now.orders.filter((o) => o.due_date >= asOf && o.due_date < end);
    const res = shareOf(both, (o) => String(o.kind), (o) => {
      const same = pool.get(id(o)) ?? [];
      const hit = same.findIndex((p) => Math.abs(p.qty - o.qty) <= 0.01 * Math.max(Math.abs(p.qty), Math.abs(o.qty), 1e-9));
      if (hit >= 0) same.splice(hit, 1);
      return [hit >= 0 ? 1 : 0, 1];
    });
    return { ...res, note: "" };
  }
}

// ---- the page -------------------------------------------------------------------------------------------------------
/** `record`: write this run into `records` (someone who may only read gets them as they are). */
export interface TowerOptions { records?: ItemRecords; record?: boolean; previous?: PreviousPlan; away?: boolean }

/** Without `records`, every problem shows as first seen today. `away`: there are records, and they can't be read now. */
export function runTower(ds: Dataset, options: TowerOptions = {}): TowerResult {
  const cleared = options.records && options.record !== false ? recordProblems(ds, options.records) : [];
  const { plan, items } = pricedItems(ds, options.records);
  for (const w of items) {
    if (!w.action || !(RANKED_FIXES as readonly string[]).includes(w.action.kind)) continue;
    try {
      editsFor(ds, plan, w);
      w.action.one_click = true;
    } catch (e) {
      if (!(e instanceof NoFix)) throw e;
      w.action.why_not = e.message;
    }
  }
  const order = { open: 0, acknowledged: 1, resolved: 2, cleared: 3 };
  const severity = { error: 0, warning: 1, info: 2 };
  const inbox = ranked(items);
  const { issues } = validateDataset(ds);
  const byCode = [...groupBy(issues, (i) => i.code)];
  return {
    ...(options.away ? { records_away: true } : {}), ok: plan.ok, company: ds.settings.company_name ?? "", as_of: ds.settings.planning_start,
    kpis: measures(ds, items, options.previous),
    worklist: [...items].sort((a, b) => order[a.status] - order[b.status] || Number(b.breached) - Number(a.breached) || severity[a.severity] - severity[b.severity] || b.age_days - a.age_days || (a.key < b.key ? -1 : 1)),
    cleared: cleared.map((r) => workItem(ds, r.problem, r)),
    inbox: inbox.map((w) => w.id), money_at_risk: addUp(inbox),
    data_quality: byCode.map(([code, list]) => ({ code, severity: list[0].severity, title: list[0].message, count: list.length, examples: list.slice(0, 5).map((i) => `${i.object_type} ${i.object_id}`.trim()) }))
      .sort((a, b) => severity[a.severity] - severity[b.severity] || b.count - a.count),
    notes: plan.ok ? [] : ["The supply plan is blocked by errors in the data, so problems and measures that need the plan are missing."],
    issues,
  };
}
