// Order promising (S/4 guide §7): availability check, product allocation, alternative-based confirmation,
// capable-to-promise. Port of scp/promise/engine.py.
//
// Supply picture per shipping node: in are stock at planning start, firm receipts and (with include_planned_orders) the
// plan's receipts; out are dependent and replenishment requirements from the plan and every sales-order confirmation
// shipping from the node. Forecast and customer demand are not outflows: ATP promises supply to orders.
//
// Where this differs from the Python on purpose:
//   - an order asked for before today is never "on time": it is promised from today and marked late;
//   - a node with no way to be supplied has no replenishment lead time: only stock and firm receipts are promised;
//   - a machine that is down today pushes the replenishment lead time to the day it is back;
//   - the part of a planned order with an uncovered input reserves no stock: it confirms nothing, so it must not block any either.
import type { Dataset, S } from "../../types.ts";
import { sellingPriceOf } from "../core.ts";
import { nodeKey, nodeLoc, nodeProd, type Allocation, type Data, type Node } from "../plan/model.ts";
import { buildGraph, supplyOptions, type NetworkGraph, type SupplyOption } from "../plan/network.ts";
import { entering, needs, needQty } from "../plan/structure.ts";
import {
  finishedOn, grAfter, grDays, nominalLeadTimeDays, outboundWorkdays, planningMode, resourceCalendar, runHours, scheduleBuy,
  scheduleMake, scheduleTransfer, transitWholeDays,
} from "../plan/leadtime.ts";
import { changeOn, dayCapacity, NoWorkingTime, toDay, toIso, type Day } from "../plan/time.ts";
import { SalesLimits } from "../plan/limits.ts";
import { expiringLots, type Lot } from "../plan/lots.ts";
import type { Planned as MrpRun } from "../plan/mrp.ts";
import { AtpSeries, EPS, type AtpSnapshot } from "./atp.ts";
import { CUSTOMER_GROUPS } from "./groups.ts";

export type OrderPromise = S["OrderPromise"];
export type ScheduleLine = S["ScheduleLine"];
export type Confirmation = S["Confirmation"];
export type CtpStep = S["CtpStep"];
export type WhyStep = S["WhyStep"];
export type BopSegment = S["BopSegment"];
type Plan = S["PlanResult"];
type Planned = S["PlannedOrder"];
type Raw = Record<string, any>;

const MAX_DEPTH = 6;
export const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
/** A number in a sentence: up to six significant digits, as Python's `g`. */
export const num = (x: number) => String(Number(x.toPrecision(6)));
const list = <T>(v: T[] | null | undefined): T[] => v ?? [];

/** A demand record as promising reads it: what the plan's input leaves out (delivery rule, price, header) included. */
export interface Order {
  id: string | null;
  location: string;
  product: string;
  date: Day;
  qty: number;
  kind: "forecast" | "sales_order";
  priority: number;
  complete_delivery: boolean;
  price: number | null;
  order: string | null;
}

export function toOrder(r: Raw): Order {
  return {
    id: r.id || null, location: r.location, product: r.product, date: toDay(r.date), qty: r.qty ?? 0,
    kind: r.kind === "sales_order" ? "sales_order" : "forecast", priority: r.priority ?? 5,
    complete_delivery: !!r.complete_delivery, price: typeof r.price === "number" ? r.price : null,
    order: r.order || null,
  };
}

/** Open sales orders in entry sequence (dataset order), each under its number. */
export function salesOrders(ds: Dataset): [string, Order][] {
  const out: [string, Order][] = [];
  list(ds.demand).forEach((r, i) => {
    if (r.kind === "sales_order" && r.date && (r.qty ?? 0) > EPS) out.push([r.id || `#${i}`, toOrder(r)]);
  });
  return out;
}

export interface PromiseSettings {
  include_planned_orders: boolean;
  quality_in_promise: boolean;
  confirm_beyond_rlt: boolean;
  alternative_locations: boolean;
  ctp: boolean;
  bop_segments: BopSegment[];
}

export function promiseSettings(ds: Dataset): PromiseSettings {
  const p = (ds.promising ?? {}) as Raw;
  return {
    include_planned_orders: p.include_planned_orders ?? true, quality_in_promise: !!p.quality_in_promise,
    confirm_beyond_rlt: p.confirm_beyond_rlt ?? true, alternative_locations: p.alternative_locations ?? true,
    ctp: p.ctp ?? true, bop_segments: p.bop_segments?.length ? p.bop_segments : CUSTOMER_GROUPS,
  };
}

export { sellingPriceOf as sellingPrice };

// Signed effect of a goods movement on stock.
const SIGN: Record<string, number> = {
  opening: 1, receipt: 1, issue: -1, sale: -1, transfer_out: -1, scrap: -1, adjustment: 1, status: 1, return: -1,
};

/** Inspection stock at planning start, per node: open quality_lots only (single source of truth matching stocklots.ts/input.ts). */
function qualityStock(data: Data): Map<Node, number> {
  const out = new Map<Node, number>();
  for (const l of data.inspection ?? []) {
    const node = nodeKey(l.location, l.product);
    out.set(node, (out.get(node) ?? 0) + l.qty);
  }
  return out;
}

/** Batch quantities held for each (location, product, sales_order), soonest to expire first (including already-expired lots). */
function heldExpiringLots(data: Data, quality: boolean): Map<string, Lot[]> {
  const out = new Map<string, Lot[]>();
  if (!data.batches.length) return out;
  const batches = new Map(data.batches.map((b) => [nodeKey(b.product, b.id), b]));
  const have = new Map<string, Map<string, { batch: string; type: string; qty: number }>>();
  for (const m of data.movements) {
    if (m.sales_order === null || !m.batch) continue;
    const heldKey = nodeKey(m.location, m.product) + "\u0001" + m.sales_order;
    const by = have.get(heldKey) ?? have.set(heldKey, new Map()).get(heldKey)!;
    const k = nodeKey(m.batch, m.stock_type);
    const lot = by.get(k) ?? by.set(k, { batch: m.batch, type: m.stock_type, qty: 0 }).get(k)!;
    lot.qty += (SIGN[m.type] ?? 0) * m.qty;
  }
  for (const [heldKey, by] of have) {
    const prod = nodeProd(heldKey.slice(0, heldKey.lastIndexOf("\u0001")));
    for (const { batch, type, qty } of by.values()) {
      if (qty <= EPS) continue;
      if (type === "blocked" || (type === "quality" && !quality)) continue;
      const exp = batches.get(nodeKey(prod, batch))?.expires_on ?? Infinity;
      const list = out.get(heldKey) ?? out.set(heldKey, []).get(heldKey)!;
      list.push([exp, qty, batch]);
    }
  }
  for (const v of out.values()) v.sort((a, b) => (a[0] === b[0] ? 0 : a[0] - b[0]) || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
  return out;
}

/** What is still expected on a firm receipt and when. */
function expectedParts(r: Data["receipts"][number]): [Day, number][] {
  const target = r.delivery_target_qty ?? r.ordered_qty ?? r.qty;
  if (!r.confirmations.length) {
    const q = r.confirmed_qty === null ? r.qty : Math.max(0, Math.min(r.qty, r.confirmed_qty - (target - r.qty)));
    return [[r.confirmed_date ?? r.due_date, q]];
  }
  let received = target - r.qty;
  let left = r.qty;
  const out: [Day, number][] = [];
  for (const c of [...r.confirmations].sort((a, b) => a.date - b.date)) {
    const take = Math.min(Math.max(0, c.qty - received), left);
    received = Math.max(0, received - c.qty);
    if (take > 1e-9) {
      out.push([c.date, take]);
      left -= take;
    }
  }
  return out;
}

/** One way to ship an order: from `node` over `lane` (null = the order sits at the node). */
export interface Ship {
  node: Node;
  lane: string | null;
}
type Action = { kind: "out"; node: Node; day: number; qty: number; keep: number } | { kind: "cap"; resource: string; day: number; hours: number };
interface CtpPlan {
  day: number; // availability day at the shipping node
  early?: number; // how much of it is finished by the day it is needed, the rest following on `day`
  steps: CtpStep[];
  actions: Action[];
}
type Source = [day: number, kind: "stock" | "receipt" | "planned", ref: string, qty: number];
export type Snapshot = [
  Map<Node, AtpSnapshot>, Map<Node, number[]>, Map<string, number>, Map<string, number[]>,
  Map<string, AtpSnapshot>, Map<string, [Day, number][]>,
  { node: Node; day: number; qty: number; priority: number; keep: number; line: ScheduleLine }[],
];

export class Promiser {
  readonly ds: Dataset;
  readonly data: Data;
  readonly plan: Plan;
  readonly g: NetworkGraph;
  readonly cfg: PromiseSettings;
  readonly origin: Day;
  readonly days: number;
  series = new Map<Node, AtpSeries>();
  private other = new Map<Node, number[]>();
  private promised = new Map<Node, number[]>();
  private ordersById: Map<string, Planned>;
  private requirementIds: Set<string>;
  private rltMemo = new Map<Node, number>();
  private boundMemo = new Map<Node, boolean>();
  private sources = new Map<Node, Source[]>(); // what flows into each node and when, for "why this date"
  private quality: Map<Node, number> | null = null;
  private lots: Map<Node, Lot[]> | null = null;
  private heldLots: Map<string, Lot[]> | null = null;
  private batched: Set<Node> | null = null;
  // sales-order stock (S/4 §16.2): held for one order, kept out of the shared supply picture
  private lotsLeft = new Map<string, [Day, number][]>(); // what is not on a series yet of the batches each transfer brings
  private held = new Map<string, AtpSeries>();
  private heldSources = new Map<string, Source[]>();
  private heldBuilt = false;
  private linePool = new WeakMap<ScheduleLine, { key: string | null; held: number }>();
  private ctpUndo: ({ kind: "out"; node: Node; snap: AtpSnapshot } | { kind: "cap"; resource: string; day: number; prev: number })[] = [];
  private registered: { node: Node; day: number; qty: number; priority: number; keep: number; line: ScheduleLine }[] = [];
  // free finite capacity per resource and day over the plan horizon (productive hours less the plan's load), for CTP
  private free = new Map<string, number[]>();
  readonly planned: MrpRun;

  constructor(ds: Dataset, data: Data, planned: MrpRun, g: NetworkGraph = buildGraph(data)) {
    const plan = planned.plan;
    this.planned = planned;
    this.ds = ds;
    this.data = data;
    this.limits = new SalesLimits(data);
    this.plan = plan;
    this.g = g;
    this.cfg = promiseSettings(ds);
    this.origin = data.settings.planning_start;
    this.days = data.settings.horizon_days + 400;
    this.ordersById = new Map(plan.orders.map((o) => [o.id, o]));
    this.requirementIds = new Set(plan.requirements.map((r) => r.id));
    for (const rp of plan.resources) {
      if (!rp.finite) continue;
      const r = data.resourceById.get(rp.resource)!;
      const cal = resourceCalendar(data, r.id);
      // hours of planned orders are taken only when those orders count as supply
      const load = this.cfg.include_planned_orders ? rp.daily_load ?? {} : {};
      if (!this.cfg.include_planned_orders) {
        for (const o of rp.orders ?? []) if (o.firm) for (const [d, h] of Object.entries(o.hours)) load[d] = (load[d] ?? 0) + h;
      }
      this.free.set(rp.resource, Array.from({ length: this.days }, (_, i) => Math.max(0,
        dayCapacity(r, cal, this.date(i), data.day_start_hour).productiveHours - (load[toIso(this.date(i))] ?? 0))));
    }
  }

  // ---- time -----------------------------------------------------------------
  day(d: Day): number {
    return d - this.origin;
  }

  date(i: number): Day {
    return this.origin + i;
  }

  iso(i: number): string {
    return toIso(this.date(i));
  }

  private clamp(i: number): number {
    return Math.min(Math.max(i, 0), this.days - 1);
  }

  private promisedAt(node: Node): number[] {
    let p = this.promised.get(node);
    if (!p) this.promised.set(node, (p = new Array<number>(this.days).fill(0)));
    return p;
  }

  private sourcesAt(node: Node): Source[] {
    let s = this.sources.get(node);
    if (!s) this.sources.set(node, (s = []));
    return s;
  }

  private addPromised(node: Node, day: number, qty: number): void {
    this.promisedAt(node)[this.clamp(day)] += qty;
  }

  // ---- supply picture -------------------------------------------------------
  /** Days until every finite machine a production step can use is out of its current stoppage (Infinity: none is). */
  private outageDays(psId: string): number {
    let wait = 0;
    for (const op of this.data.productionSourceById.get(psId)!.operations) {
      if (!op.resource || op.subcontract !== null) continue;
      const machines = [op.resource, ...op.alternatives].map((m) => this.data.resourceById.get(m)).filter((r) => r !== undefined);
      if (!machines.length || machines.some((r) => !r.finite)) continue;
      let first = Infinity;
      for (const r of machines) {
        for (let i = 0; i < Math.min(this.days, first); i++) {
          const ch = changeOn(r, this.date(i));
          if ((ch?.units ?? r.units) > 0 && ch?.efficiency !== 0 && ch?.shifts_per_day !== 0) {
            first = i;
            break;
          }
        }
      }
      wait = Math.max(wait, first);
    }
    return wait;
  }

  private optionRlt(node: Node, opt: SupplyOption, depth: number): number {
    const lt = nominalLeadTimeDays(this.data, opt) ?? 0;
    if (opt.kind === "buy") return lt;
    if (opt.kind === "transfer") return lt + this.rlt(opt.upstream[0], depth + 1);
    return this.outageDays(opt.source_id) + lt + Math.max(0, ...opt.upstream.map((u) => this.rlt(u, depth + 1)));
  }

  /** Total replenishment lead time over the first source that can be supplied all the way up: beyond it, supply can
   *  be arranged. Infinity when there is no such source. */
  rlt(node: Node, depth = 0): number {
    const hit = this.rltMemo.get(node);
    if (hit !== undefined) return hit;
    if (depth > 3 * MAX_DEPTH) return Infinity;
    let out = Infinity;
    for (const opt of this.g.options.get(node) ?? []) {
      out = this.optionRlt(node, opt, depth);
      if (out < Infinity) break;
    }
    this.rltMemo.set(node, out);
    return out;
  }

  /** Is the product made, here or further up, on machines whose hours run out? Followed as `rlt` is. */
  private machineBound(node: Node, depth = 0): boolean {
    const hit = this.boundMemo.get(node);
    if (hit !== undefined) return hit;
    if (depth > 3 * MAX_DEPTH) return false;
    this.boundMemo.set(node, false);
    const opt = (this.g.options.get(node) ?? []).find((o) => this.optionRlt(node, o, depth) < Infinity);
    const own = opt?.kind === "make" && this.data.productionSourceById.get(opt.source_id)!.operations.some((op) =>
      op.resource && op.subcontract === null && [op.resource, ...op.alternatives].every((m) => this.free.has(m)));
    const bound = !!opt && opt.kind !== "buy" && (own || opt.upstream.some((u) => this.machineBound(u, depth + 1)));
    this.boundMemo.set(node, bound);
    return bound;
  }

  /** Stock the promise may count on at the start. Stock in quality inspection counts only when the check includes it. */
  onHand(node: Node): number {
    let q = this.data.locationProductByKey.get(node)?.on_hand ?? 0;
    const inPlan = this.data.quality_in_planning;
    if (inPlan !== this.cfg.quality_in_promise) {
      this.quality ??= qualityStock(this.data);
      const rawLp = this.ds.location_products?.find((x) => x.location === nodeLoc(node) && x.product === nodeProd(node)) as Raw | undefined;
      const cap = rawLp ? Math.max(0, Math.max(0, rawLp.on_hand ?? 0) - Math.max(0, Number(rawLp.blocked_qty) || 0)) : Infinity;
      const qi = Math.min(this.quality.get(node) ?? 0, cap);
      q += inPlan ? -qi : qi;
    }
    return Math.max(0, q);
  }

  /** Batches at the start with their last day of use, the first to expire first. */
  private expiring(node: Node): Lot[] {
    this.lots ??= expiringLots(this.data, this.cfg.quality_in_promise);
    return this.lots.get(node) ?? [];
  }

  /** Are batches kept for this place's stock? What has none then came before they were, and has no date. */
  private tracked(node: Node): boolean {
    this.batched ??= new Set(this.data.movements.filter((m) => m.batch).map((m) => nodeKey(m.location, m.product)));
    return this.batched.has(node);
  }

  private lastsFor(node: Node): (k: number) => number | null {
    const shelf = this.data.batchManaged(nodeProd(node)) ? this.data.productById.get(nodeProd(node))?.shelf_life_days ?? null : null;
    return (k: number) => (shelf === null ? null : Math.max(k, 0) + shelf);
  }

  seriesFor(node: Node): AtpSeries {
    const hit = this.series.get(node);
    if (hit) return hit;
    // where machines with limited hours make it, no date is free of a check: the plan's orders and free hours say when
    const rlt = this.cfg.confirm_beyond_rlt && !this.machineBound(node) ? this.rlt(node) : Infinity;
    const s = new AtpSeries(this.days, rlt < Infinity ? Math.ceil(rlt - 1e-9) : null);
    const stock = this.onHand(node);
    const lasts = this.lastsFor(node);
    let undated = stock;
    for (const [last, qty] of [...this.expiring(node)].reverse()) { // more in batches than there is: the first to expire are the ones gone
      const there = Math.min(qty, undated);
      if (there > EPS) s.addIn(0, there, last === Infinity ? null : this.day(last));
      undated -= Math.max(0, there);
    }
    s.addIn(0, undated, this.tracked(node) ? null : lasts(0));
    if (stock > EPS) this.sourcesAt(node).push([0, "stock", "", stock]);
    for (const r of this.data.receipts) {
      if (nodeKey(r.location, r.product) !== node || r.sales_order) continue;
      for (const [d, q] of this.planned.arrivals.get(r.id) ?? expectedParts(r)) {
        const k = this.day(grAfter(this.data, r.location, r.product, d));
        this.addLots(s, k, q, r.id, lasts, r.kind === "production" && k === this.day(d));
        this.sourcesAt(node).push([Math.max(k, 0), "receipt", r.id, q]);
      }
    }
    if (this.cfg.include_planned_orders) {
      for (const o of this.plan.orders) {
        if (nodeKey(o.location, o.product) === node && !o.sales_order) this.addPlanned(s, o, this.sourcesAt(node), lasts);
      }
    }
    const other = new Array<number>(this.days).fill(0);
    for (const rq of this.plan.requirements) {
      if (nodeKey(rq.location, rq.product) !== node || (rq.kind !== "dependent" && rq.kind !== "transfer")) continue;
      const parent = this.ordersById.get(rq.parent_order ?? "");
      if (parent) {
        // symmetric scope: a planned order that adds no receipt here (not counted, or uncovered) reserves nothing either
        if (!this.cfg.include_planned_orders) continue;
        // the customer demand itself: promised by this check, not reserved
        if (rq.kind === "transfer" && this.data.locationType(parent.location) === "customer") continue;
      }
      let open = parent && parent.delay_days < 0 ? (rq.qty * this.readyOf(parent).reduce((sum, x) => sum + x[1], 0)) / parent.qty : Infinity;
      for (const { day, gone: on = day, qty, until } of this.planned.uses(rq.id)) {
        const d = this.clamp(this.day(on)), q = Math.min(qty, open);
        if (q <= EPS) break;
        open -= q;
        s.addOut(d, q, until - on);
        other[d] += q;
      }
    }
    this.series.set(node, s);
    this.other.set(node, other);
    return s;
  }

  /** Populate held sales-order stock series once so snapshots capture all held pools. */
  ensureHeld(): void {
    if (this.heldBuilt) return;
    this.heldBuilt = true;
    const at = (key: string): [AtpSeries, Source[]] => {
      if (!this.held.has(key)) {
        this.held.set(key, new AtpSeries(this.days));
        this.heldSources.set(key, []);
      }
      return [this.held.get(key)!, this.heldSources.get(key)!];
    };
    this.heldLots ??= heldExpiringLots(this.data, this.cfg.quality_in_promise);
    const heldRem = new Map<string, [Day, number, string][]>();
    for (const lp of this.data.location_products) {
      const node = nodeKey(lp.location, lp.product);
      const lasts = this.lastsFor(node);
      for (const os of lp.order_stock) {
        if (os.qty <= EPS) continue;
        const heldKey = node + "\u0001" + os.order;
        const [s, src] = at(heldKey);
        let lots = heldRem.get(heldKey);
        if (!lots) {
          lots = (this.heldLots.get(heldKey) ?? []).map(([exp, q, b]): [Day, number, string] => [exp, q, b]);
          heldRem.set(heldKey, lots);
        }
        let undated = os.qty;
        // More in batches than order_stock holds: the earliest to expire are already gone.
        for (let i = lots.length - 1; i >= 0 && undated > EPS; i--) {
          const [last, qty] = lots[i];
          const there = Math.min(qty, undated);
          if (there > EPS) {
            if (last >= this.origin) {
              s.addIn(0, there, last === Infinity ? null : this.day(last));
              src.push([0, "stock", "", there]);
            }
            lots[i][1] -= there;
            undated -= there;
          }
        }
        if (undated > EPS) {
          s.addIn(0, undated, this.tracked(node) ? null : lasts(0));
          src.push([0, "stock", "", undated]);
        }
      }
    }
    for (const r of this.data.receipts) {
      if (!r.sales_order) continue;
      const node = nodeKey(r.location, r.product);
      const lasts = this.lastsFor(node);
      const [s, src] = at(node + "\u0001" + r.sales_order);
      for (const [d, q] of this.planned.arrivals.get(r.id) ?? expectedParts(r)) {
        const k = this.day(grAfter(this.data, r.location, r.product, d));
        const added = this.addLots(s, k, q, r.id, lasts, r.kind === "production" && k === this.day(d), true);
        if (added > EPS) src.push([Math.max(k, 0), "receipt", r.id, added]);
      }
    }
    if (this.cfg.include_planned_orders) {
      for (const o of this.plan.orders) {
        if (!o.sales_order) continue;
        const node = nodeKey(o.location, o.product);
        const [s, src] = at(node + "\u0001" + o.sales_order);
        this.addPlanned(s, o, src, this.lastsFor(node));
      }
    }
  }

  /** What is held for `order` at `node`: its sales-order stock, the firm receipts made or bought for it and, with
   *  planned orders in scope, the planned orders made for it. */
  private heldFor(node: Node, order: string | null): AtpSeries | null {
    this.ensureHeld();
    return order ? (this.held.get(node + "\u0001" + order) ?? null) : null;
  }

  /** Promise an order from what is held for it, first and only to it. Returns what is left for the shared supply. */
  private fromHeld(d: Order, key: string, ships: Ship[], qty: number, res: OrderPromise): number {
    for (const sh of ships) {
      const hs = this.heldFor(sh.node, key);
      if (!hs || qty <= EPS) continue;
      const i = this.shipDay(sh, d.product, d.date);
      let days = [...new Set([i, ...this.heldSources.get(sh.node + "\u0001" + key)!.map((x) => x[0]).filter((k) => k > i)])]
        .sort((a, b) => a - b);
      const keepAt = (k: number) => (sh.lane === null || (!hs.expires && !this.mayExpire(sh.node)) ? 0
        : Math.max(0, this.day(Math.max(d.date, this.outbound(sh, d.product, k)[1])) - k));
      if (d.complete_delivery) days = days.filter((k) => this.canLeave(hs, sh, k, keepAt(k)) >= qty - EPS).slice(0, 1);
      for (const k of days) {
        const keep = keepAt(k);
        const take = this.takeable(d.product, this.canLeave(hs, sh, k, keep), qty);
        if (take <= EPS) continue;
        hs.addOut(k, take, keep, sh.lane !== null);
        this.addPromised(sh.node, k, take);
        const [gi, delivery] = this.outbound(sh, d.product, k);
        const line = this.line(sh, k, Math.max(delivery, d.date), take, "atp", gi, d.date);
        this.linePool.set(line, { key, held: take });
        res.lines.push(line);
        res.held = true;
        qty -= take;
        if (qty <= EPS) break;
      }
    }
    return qty;
  }

  /** A line's supply as an outflow: from what is held for the order first, the rest from the shared supply (a
   *  negative quantity gives it back, the shared part first). Returns the shared part. */
  private claim(d: Order, node: Node, day: number, qty: number, keep = 0): number {
    const hs = this.heldFor(node, d.id);
    if (hs) {
      const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);
      const part = qty > 0 ? Math.min(qty, Math.max(0, sum(hs.inflow) - sum(hs.outflow))) : -Math.min(-qty, sum(hs.outflow));
      if (Math.abs(part) > EPS) {
        hs.addOut(day, part);
        qty -= part;
      }
    }
    if (Math.abs(qty) > EPS) this.seriesFor(node).addOut(day, qty, keep, nodeLoc(node) !== d.location);
    return qty;
  }

  /** A planned receipt counts on the dates the plan projects it, not the date it was wanted: each part of an order is
   *  there when it is finished, and what waits for components only when they come. The part with an uncovered input confirms nothing. */
  private readyOf(o: Planned): [Day, number, boolean?][] {
    return this.planned.ready.get(o.id)?.map(([on, q, , morning = on]): [Day, number, boolean] => [on, q, morning > on]) ?? (o.delay_days < 0 ? [] : [[toDay(o.available_date), o.qty]]);
  }
  private addPlanned(s: AtpSeries, o: Planned, sources: Source[], lasts: (k: number) => number | null = () => null): void {
    for (const [date, qty, during] of this.readyOf(o)) {
      const k = this.day(date);
      this.addLots(s, k, qty, o.id, lasts, during);
      sources.push([Math.max(k, 0), "planned", o.id, qty]);
    }
  }

  /** What an order or a transfer brings, with its last day of use: goods from another place keep the day their batch has. */
  private addLots(s: AtpSeries, k: number, qty: number, id: string, lasts: (k: number) => number | null, during = false, skipExpired = false): number {
    let parts = this.lotsLeft.get(id);
    if (!parts) this.lotsLeft.set(id, (parts = (this.planned.lasts.get(id) ?? []).map(([on, q]) => [on, q])));
    let added = 0;
    const minDay = Math.max(k, 0);
    while (qty > EPS && parts.length) {
      const n = Math.min(qty, parts[0][1]);
      const last = parts[0][0] === Infinity ? null : this.day(parts[0][0]);
      if (!skipExpired || last === null || last >= minDay) {
        s.addIn(k, n, last, during);
        added += n;
      }
      qty -= n;
      if ((parts[0][1] -= n) <= EPS) parts.shift();
    }
    if (qty > EPS) {
      const last = lasts(k);
      if (!skipExpired || last === null || last >= minDay) {
        s.addIn(k, qty, last, during);
        added += qty;
      }
    }
    return added;
  }

  /** What an order can have on a day: fetched where it is made, it can be of what is finished that day. */
  private canLeave = (s: AtpSeries, sh: Ship, day: number, keep: number): number => (sh.lane === null ? s.available(day, keep) : s.leaving(day, keep));

  /** Days the goods still have to be good after they leave on `shipDay`: until the customer has them, or wants them if that is
   *  later. */
  private keep(sh: Ship, product: string, shipDay: number, wanted: Day): number {
    return sh.lane === null || !this.mayExpire(sh.node) ? 0 : Math.max(0, this.day(Math.max(wanted, this.outbound(sh, product, shipDay)[1])) - shipDay);
  }
  /** The same for a line that stands. */
  private keepOf(x: { ship_from: string; ship_date: string; date: string }, product: string): number {
    return this.mayExpire(nodeKey(x.ship_from, product)) ? Math.max(0, toDay(x.date) - toDay(x.ship_date)) : 0;
  }
  private mayExpire(node: Node): boolean {
    return this.data.batchManaged(nodeProd(node)) || this.seriesFor(node).expires;
  }

  /** How much of `want` can be promised out of `there`: something counted in pieces only by the piece. */
  private takeable(product: string, there: number, want: number): number {
    if (there >= want - EPS) return want;
    return this.data.whole(product) ? Math.floor(there + EPS) : there;
  }

  ships(d: Order): Ship[] {
    const node = nodeKey(d.location, d.product);
    if (this.data.locationType(d.location) !== "customer") return [{ node, lane: null }];
    // a customer's first order has no node in the plan's network yet: its lanes still say who can ship
    const opts = this.g.options.get(node) ?? supplyOptions(this.data, node);
    const out = opts.filter((o) => o.kind === "transfer").map((o) => ({ node: o.upstream[0], lane: o.source_id }));
    return this.cfg.alternative_locations ? out : out.slice(0, 1);
  }

  shipDay(sh: Ship, product: string, delivery: Day): number {
    if (sh.lane === null) return Math.max(0, this.day(delivery));
    return Math.max(0, this.day(scheduleTransfer(this.data, sh.lane, product, { available: delivery }).start_date));
  }

  /** The goods issue (null when the goods leave the day they are there) and the delivery for goods there to pick on
   *  `shipDay`. */
  private outbound(sh: Ship, product: string, shipDay: number): [Day | null, Day] {
    if (sh.lane === null) return [null, this.date(shipDay)];
    const sch = scheduleTransfer(this.data, sh.lane, product, { start: this.date(shipDay) });
    return [sch.ship_date !== undefined && sch.ship_date !== sch.start_date ? sch.ship_date : null, sch.available_date];
  }

  private line(sh: Ship, shipDay: number, delivery: Day, qty: number, method: ScheduleLine["method"], gi: Day | null,
    requested: Day): ScheduleLine {
    return {
      ship_from: nodeLoc(sh.node), ship_date: this.iso(shipDay), date: toIso(delivery), qty, method,
      on_time: delivery <= requested, goods_issue: gi === null ? null : toIso(gi),
    };
  }

  // ---- product allocation ---------------------------------------------------
  // `allocs` is the hierarchy that applies to an order: one list of periods per level, the family's first
  readonly limits: SalesLimits;
  allocations = (d: { location: string; product: string }): Allocation[][] => this.limits.of(d.location, d.product);
  private allocCap = (allocs: Allocation[][], day: number): number => this.limits.room(allocs, this.date(day));
  private useAlloc = (allocs: Allocation[][], day: number, qty: number): void => this.limits.use(allocs, this.date(day), qty);
  private rejectUntil = (allocs: Allocation[][], day: number): Day | null => this.limits.rejectUntil(allocs, this.date(day));

  // ---- committing -----------------------------------------------------------
  private commitLine(d: Order, sh: Ship, shipDay: number, qty: number, method: ScheduleLine["method"],
    allocs: Allocation[][]): ScheduleLine {
    this.seriesFor(sh.node).addOut(shipDay, qty, this.keep(sh, d.product, shipDay, d.date), sh.lane !== null);
    this.addPromised(sh.node, shipDay, qty);
    this.useAlloc(allocs, shipDay, qty);
    // goods that can arrive early (the ship date snaps back to a working day) are delivered on the requested date
    const [gi, delivery] = this.outbound(sh, d.product, shipDay);
    const out = this.line(sh, shipDay, Math.max(delivery, d.date), qty, method, gi, d.date);
    this.linePool.set(out, { key: d.id, held: 0 });
    return out;
  }

  /** One delivery for a whole order (S/4 §7.2, complete delivery on the header): every line is confirmed in full and
   *  on the date the last one can be, or none is. */
  together(group: [Order, OrderPromise][]): void {
    const short = group.filter(([, r]) => r.unconfirmed > EPS).map(([, r]) => r.order);
    if (short.length) {
      for (const [d, r] of group) {
        for (const x of r.lines) this.release(d, x);
        r.lines = [];
        r.reason = `Ships as one delivery with the rest of its order, and ${short.join(", ")} cannot be ` +
          "confirmed in full yet: no line is confirmed until every line can be";
        finish(r);
      }
      return;
    }
    const dates = group.flatMap(([, r]) => r.lines.map((x) => toDay(x.date)));
    if (!dates.length) return;
    const last = Math.max(...dates);
    for (const [d, r] of group) {
      let changed = false;
      r.lines = r.lines.map((x) => {
        const sh = this.ships(d).find((s) => nodeLoc(s.node) === x.ship_from);
        if (toDay(x.date) >= last || !sh) return x;
        changed = true;
        return this.moved(d, sh, x, last, x.qty);
      });
      if (changed) r.reason ||= `Ships with the rest of its order: every line is delivered on ${toIso(last)}`;
      finish(r);
    }
  }

  /** `qty` of a line delivered on a later day instead. */
  private moved(d: Order, sh: Ship, x: ScheduleLine, to: Day, qty: number): ScheduleLine {
    const info = this.linePool.get(x);
    const heldOverride = info ? (Math.abs(qty - x.qty) <= EPS ? info.held : Math.min(qty, info.held * (qty / Math.max(x.qty, EPS)))) : undefined;
    this.release(d, x, qty, heldOverride, info?.key);
    const day = Math.max(this.shipDay(sh, d.product, to), this.day(toDay(x.ship_date))), node = nodeKey(x.ship_from, d.product);
    const [gi, delivery] = this.outbound(sh, d.product, day), when = Math.max(delivery, to);
    const shared = this.claim(d, node, day, qty, this.keepOf({ ship_from: x.ship_from, ship_date: this.iso(day), date: toIso(when) }, d.product));
    this.addPromised(node, day, qty);
    this.useAlloc(this.allocations(d), day, qty);
    const out: ScheduleLine = { ...x, qty, ship_date: this.iso(day), date: toIso(when), goods_issue: gi === null ? null : toIso(gi), on_time: when <= d.date };
    this.linePool.set(out, { key: info?.key ?? d.id, held: Math.max(0, qty - shared) });
    return out;
  }

  /** When the plan brings what it plans for an order, by the day the customer has it; null when it doesn't know the
   *  order or part of it ships from another place than the plan's. */
  private planFor(d: Order, key: string, lines: { ship_from: string }[]): [Day, number][] | null {
    const first = this.ships(d)[0], got = this.planned.used(`D:${key}`);
    if (!first || !this.requirementIds.has(`D:${key}`) || lines.some((x) => x.ship_from !== nodeLoc(first.node))) return null;
    return got.map(([on, q]): [Day, number] => [on, q]).sort((a, b) => a[0] - b[0]);
  }

  /** Lines worked out without the plan are no earlier than it delivers: `left` is what it brings that no line has yet. */
  private asPlanned(d: Order, lines: ScheduleLine[], left: [Day, number][]): ScheduleLine[] {
    const sh = this.ships(d)[0], out: ScheduleLine[] = [];
    for (const x of [...lines].sort((a, b) => a.date.localeCompare(b.date))) {
      let need = x.qty;
      const parts = new Map<Day, number>();
      while (need > EPS && left.length) {
        const q = Math.min(need, left[0][1]), on = Math.max(left[0][0], toDay(x.date));
        parts.set(on, (parts.get(on) ?? 0) + q);
        need -= q;
        if ((left[0][1] -= q) <= EPS) left.shift();
      }
      if (d.complete_delivery && parts.size > 1) {
        const last = Math.max(...parts.keys()), all = x.qty - Math.max(0, need);
        parts.clear();
        parts.set(last, all);
      }
      const info = this.linePool.get(x);
      for (const [on, q] of parts) {
        if (on <= toDay(x.date)) {
          const copy = { ...x, qty: q };
          if (info) this.linePool.set(copy, { key: info.key, held: Math.min(q, info.held * (q / Math.max(x.qty, EPS))) });
          out.push(copy);
        } else {
          out.push(this.moved(d, sh, x, on, q));
        }
      }
      if (need > EPS) {
        const copy = { ...x, qty: need };
        if (info) this.linePool.set(copy, { key: info.key, held: Math.min(need, info.held * (need / Math.max(x.qty, EPS))) });
        out.push(copy); // the plan ends before it comes
      }
    }
    return out;
  }

  /** What can be had at the order's first place for the delivery on `on`: a line, taken from the supply, of at most `qty`
   *  (`all`: of nothing less). */
  private lineOn(d: Order, on: Day, qty: number, all = false): ScheduleLine | null {
    const sh = this.ships(d)[0], day = this.shipDay(sh, d.product, on), [gi, delivery] = this.outbound(sh, d.product, day), when = Math.max(delivery, on);
    const s = this.seriesFor(sh.node), keep = this.keepOf({ ship_from: nodeLoc(sh.node), ship_date: this.iso(day), date: toIso(when) }, d.product), allocs = this.allocations(d);
    if (delivery > on || s.unconditional(day)) return null;
    const q = this.takeable(d.product, Math.min(this.canLeave(s, sh, day, keep), this.allocCap(allocs, day)), qty);
    if (q <= EPS || (all && q < qty - EPS)) return null;
    s.addOut(day, q, keep, sh.lane !== null);
    this.addPromised(sh.node, day, q);
    this.useAlloc(allocs, day, q);
    const out = this.line(sh, day, when, q, "atp", gi, d.date);
    this.linePool.set(out, { key: d.id, held: 0 });
    return out;
  }

  /** Promise the orders the plan was made for, each what the plan brings it first; only then is it seen who can have more, or
   *  have it sooner, of what goes to no order: goods meant for a forecast, a reserve, or another place's stock. */
  promiseAll(orders: [Order, string][]): OrderPromise[] {
    const all = orders.map(([d, key]) => {
      const res = blank(key, d), ships = this.ships(d), left = (ships.length ? this.planFor(d, key, []) : null) ?? [];
      const plan = left.map(([on, q]): [Day, number] => [on, q]);
      let rest = this.fromHeld(d, key, ships, d.qty, res);
      const held = [...res.lines];
      this.takeOff(left, d.qty - rest); // what is held for the order is part of what the plan brings it
      if (d.complete_delivery && left.length) left.splice(0, left.length, [left.at(-1)![0], left.reduce((s, x) => s + x[1], 0)]);
      let over = 0;
      left.forEach(([on, q], i) => { // of something counted in pieces, a piece is there once all of it is
        const there = Math.min(rest, q + over), want = i === left.length - 1 ? there : this.takeable(d.product, there, Infinity);
        over += q - want;
        const x = want > EPS && !(d.complete_delivery && want < rest - EPS) ? this.lineOn(d, Math.max(on, d.date), want, d.complete_delivery) : null;
        if (!x) return;
        const same = res.lines.find((l) => !held.includes(l) && l.date === x.date && l.ship_date === x.ship_date && l.goods_issue === x.goods_issue);
        if (same) same.qty = round6(same.qty + x.qty); // one delivery, whichever batches it is made up of
        else res.lines.push(x);
        rest -= x.qty;
      });
      return { d, res, rest, plan, held };
    });
    return all.map((o) => {
      this.sooner(o.d, o.res, o.rest, o.plan, o.held);
      finish(o.res);
      this.whyLate(o.d, o.res);
      o.res.why = this.explain(o.d, o.res);
      return o.res;
    });
  }

  /** Take `qty` off the front of what the plan brings. */
  private takeOff(plan: [Day, number][], qty: number): void {
    while (qty > EPS && plan.length) {
      const q = Math.min(qty, plan[0][1]);
      qty -= q;
      if ((plan[0][1] -= q) <= EPS) plan.shift();
    }
  }

  /** What the plan brings an order late is asked for again on the date wanted, then on each day up to the plan's; what the
   *  plan doesn't bring at all is asked for as for any order. */
  private sooner(d: Order, res: OrderPromise, rest: number, plan: [Day, number][], held: ScheduleLine[]): void {
    const late = res.lines.filter((x) => !x.on_time && !held.includes(x));
    for (const x of late) this.release(d, x);
    res.lines = res.lines.filter((x) => !late.includes(x));
    let open = this.onDate(d, res, rest + late.reduce((s, x) => s + x.qty, 0));
    if (open === null) return;
    const sh = this.ships(d)[0];
    const upTo = Math.max(...late.map((x) => toDay(x.date))), until = this.rejectUntil(this.allocations(d), this.shipDay(sh, d.product, d.date));
    for (let on = d.date + 1; on <= upTo && open > EPS && (until === null || this.date(this.shipDay(sh, d.product, on)) < until); on++) {
      const x = this.lineOn(d, on, open, d.complete_delivery);
      if (!x) continue;
      res.lines.push(x);
      open -= x.qty;
    }
    if (open <= EPS) return;
    const before = [...res.lines];
    this.takeOff(plan, before.reduce((s, x) => s + x.qty, 0));
    this.afterDate(d, res, open);
    res.lines = [...before, ...this.asPlanned(d, res.lines.filter((x) => !before.includes(x)), plan)];
  }

  /** What the plan brings an order late can still come in time by a route of its own, from goods nobody was promised: the plan
   *  goes that way once it is promised, and before that only asks for what is on its way to come sooner. Puts it in place and
   *  returns how to take it back; null when there is no such route for all of it. */
  route(d: Order, res: OrderPromise): (() => void) | null {
    const late = res.lines.filter((x) => !x.on_time), snap = this.snapshot(), was = { ...res, lines: [...res.lines] };
    const undo = () => (this.restore(snap), void Object.assign(res, was));
    if (!late.length || !this.cfg.ctp) return null;
    for (const x of late) this.release(d, x);
    res.lines = res.lines.filter((x) => x.on_time);
    res.reason = "";
    this.afterDate(d, res, d.qty - res.lines.reduce((s, x) => s + x.qty, 0));
    if (res.lines.every((x) => x.on_time) && res.unconfirmed <= EPS) {
      res.why = this.explain(d, res);
      return undo;
    }
    undo();
    return null;
  }

  private heldBy = new WeakMap<OrderPromise, Allocation>(); // the limit that was short on the day asked for
  /** Says when it is a sales limit that keeps some of the order back on the day asked for, and what comes of it. */
  private limitReason(d: Order, res: OrderPromise): OrderPromise {
    const rest = d.qty - res.on_time, limit = res.allocation_capped >= rest - EPS && rest > EPS ? this.heldBy.get(res) : undefined;
    if (!limit || res.reason) return res;
    const later = res.lines.filter((x) => !x.on_time), last = later.at(-1)?.date, left = res.unconfirmed;
    res.reason = `Sales limit ${limit.id} (${num(limit.qty)} from ${toIso(limit.start)} until ${toIso(limit.end)}) has room for ${num(round6(res.on_time))} of it on ${toIso(d.date)}: ` +
      [later.length ? `${num(round6(later.reduce((s, x) => s + x.qty, 0)))} can go later, there on ${last}` : "", left > EPS ? `${num(round6(left))} can't be promised` : ""].filter(Boolean).join(", ");
    return res;
  }

  private whyLate(d: Order, res: OrderPromise): void {
    if (res.reason || res.status !== "late" || !res.lines.length) return;
    this.leadTimeReason(d, this.limitReason(d, res));
    const sh = this.ships(d)[0], late = res.lines.filter((x) => !x.on_time);
    res.reason ||= this.expiredReason(d, sh, this.shipDay(sh, d.product, d.date), res);
    if (this.requirementIds.has(`D:${res.order}`)) res.reason ||= `The plan has ${num(round6(late.reduce((s, x) => s + x.qty, 0)))} of it after ${toIso(d.date)}, the last on ` +
      late.reduce((m, x) => (x.date > m ? x.date : m), "");
  }

  /** Whether the plan still brings what was promised when it was promised; null when the plan can't say. Counts only what
   *  the plan has by the day asked as on time. */
  missed = new Map<string, number>(); // how much of each saved promise the plan has too late
  keeps(d: Order, key: string, r: OrderPromise): boolean | null {
    const got = this.planFor(d, key, r.lines);
    if (!got) return null;
    const by = (day: Day) => got.reduce((s, [on, q]) => s + (on <= day ? q : 0), 0);
    let cum = 0;
    const short = Math.max(0, ...[...r.lines].sort((a, b) => a.date.localeCompare(b.date)).map((x) => (cum += x.qty) - by(toDay(x.date))));
    if (short <= 1e-6) {
      const there = got.at(-1)?.[0] ?? Infinity, said = Math.max(...r.lines.map((x) => toDay(x.date)));
      if (said > d.date && there < said && by(there) >= d.qty - 1e-6) r.reason ||= `Promised for ${toIso(said)}. The plan has it there by ${toIso(there)} now, so it can go sooner. The promise stays as it is until you move it.`;
      return true;
    }
    this.missed.set(key, short);
    r.on_time = Math.min(r.on_time, by(d.date));
    if (r.status === "on_time" && r.on_time < r.qty - EPS) r.status = "late";
    const last = got.at(-1)?.[0];
    r.reason ||= `The plan has ${num(round6(Math.max(0, r.qty - by(d.date))))} of it after ${toIso(d.date)}${last !== undefined && last > d.date ? `, the last on ${toIso(last)}` : ""}`;
    return false;
  }

  /** A saved promise with what it has after the day the plan has all of it on that day. Null: it has nothing later, or that day has no room for it
   *  (the goods are promised, or a sales limit is full). */
  asThere(d: Order, key: string, lines: ScheduleLine[]): ScheduleLine[] | null {
    const there = Math.max(d.date, this.planFor(d, key, lines)?.at(-1)?.[0] ?? Infinity), later = lines.filter((x) => toDay(x.date) > there);
    if (!later.length) return null;
    for (const x of later) this.release(d, x);
    const x = this.lineOn(d, there, later.reduce((s, l) => s + l.qty, 0), true);
    return x && [...lines.filter((l) => !later.includes(l)), x];
  }

  /** Give a committed line's supply (and allocation) back to the exact pool(s) it was drawn from. */
  release(d: Order, line: ScheduleLine, qty = line.qty, heldOverride?: number, heldKey?: string | null): void {
    const node = nodeKey(line.ship_from, d.product);
    const day = this.day(toDay(line.ship_date));
    const keep = this.keepOf(line, d.product);
    const info = this.linePool.get(line);
    const knownHeld = heldOverride ?? info?.held;
    if (knownHeld === undefined) {
      this.claim(d, node, day, -qty, keep);
    } else {
      const heldQty = Math.max(0, Math.min(qty, knownHeld));
      const sharedQty = Math.max(0, qty - heldQty);
      if (heldQty > EPS) {
        const hs = this.heldFor(node, heldKey ?? info?.key ?? d.id);
        if (hs) hs.addOut(day, -heldQty, keep, nodeLoc(node) !== d.location);
      }
      if (sharedQty > EPS) this.seriesFor(node).addOut(day, -sharedQty, keep, nodeLoc(node) !== d.location);
    }
    this.addPromised(node, day, -qty);
    this.useAlloc(this.allocations(d), day, -qty);
  }

  /** The registered lines the supply does not cover on the day they ship. The lines are gone through by ship date, the
   *  more important first; one that is not covered waits, so it doesn't take the goods of the one after it. */
  uncovered(): ScheduleLine[] {
    const out: ScheduleLine[] = [];
    for (const node of new Set(this.registered.map((r) => r.node))) {
      const s = this.seriesFor(node), c = s.cum();
      const short = c.findIndex((v, i) => i < Math.min(s.horizon, s.days) && v < -EPS);
      if (short < 0) continue;
      const lines = this.registered.filter((r) => r.node === node && r.day >= short && !s.unconditional(r.day))
        .sort((a, b) => a.day - b.day || a.priority - b.priority);
      for (const r of lines) s.addOut(r.day, -r.qty, r.keep);
      const waits = lines.filter((r) => {
        s.addOut(r.day, r.qty, r.keep);
        if (s.cum()[Math.min(Math.max(r.day, 0), s.days - 1)] >= -EPS) return false;
        s.addOut(r.day, -r.qty, r.keep);
        return true;
      });
      for (const r of waits) {
        s.addOut(r.day, r.qty, r.keep);
        out.push(r.line);
      }
    }
    return out;
  }

  /** What should have left before the plan's first day and is still open has not left: it can go today at the earliest, and
   *  comes when that arrives. No promise lies before the first day. */
  private notGone(d: Order, c: Confirmation): Confirmation {
    if (toDay(c.goods_issue ?? c.ship_date) >= this.origin) return toDay(c.ship_date) >= this.origin ? c : { ...c, ship_date: this.iso(0) };
    const sh = this.ships(d).find((s) => nodeLoc(s.node) === c.ship_from) ?? { node: nodeKey(c.ship_from, d.product), lane: null };
    const [gi, delivery] = this.outbound(sh, d.product, 0);
    return { ...c, ship_date: this.iso(0), goods_issue: gi === null ? null : toIso(gi), date: toIso(Math.max(delivery, toDay(c.date))) };
  }

  /** A persisted schedule line claims its supply as an outflow. */
  register(d: Order, c: Confirmation): ScheduleLine {
    c = this.notGone(d, c);
    const node = nodeKey(c.ship_from, d.product);
    const day = this.day(toDay(c.ship_date)), keep = this.keepOf(c, d.product);
    const shared = this.claim(d, node, day, c.qty, keep);
    this.addPromised(node, day, c.qty);
    this.useAlloc(this.allocations(d), day, c.qty);
    const line: ScheduleLine = { ship_from: c.ship_from, ship_date: c.ship_date, date: c.date, qty: c.qty, method: c.method ?? "atp",
      on_time: toDay(c.date) <= d.date, goods_issue: c.goods_issue ?? null };
    this.linePool.set(line, { key: d.id, held: Math.max(0, c.qty - shared) });
    if (shared > EPS) this.registered.push({ node, day, qty: shared, priority: d.priority, keep, line });
    return line;
  }

  snapshot(): Snapshot {
    this.ensureHeld();
    const copy = <V>(m: Map<string, V>, f: (v: V) => V) => new Map([...m].map(([k, v]) => [k, f(v)]));
    const series = (m: Map<string, AtpSeries>) => new Map([...m].map(([k, s]) => [k, s.snapshot()]));
    return [series(this.series), copy(this.promised, (v) => v.slice()), new Map(this.limits.used),
      copy(this.free, (v) => v.slice()), series(this.held),
      copy(this.lotsLeft, (v) => v.map(([d, q]) => [d, q])), this.registered.slice()];
  }

  restore([series, promised, alloc, free, held, lotsLeft, registered]: Snapshot): void {
    for (const [k, h] of [...this.held]) {
      const snap = held.get(k);
      if (snap) h.restore(snap);
      else {
        this.held.delete(k);
        this.heldSources.delete(k);
      }
    }
    for (const [n, s] of [...this.series]) {
      const snap = series.get(n);
      if (snap) s.restore(snap);
      else {
        this.series.delete(n);
        this.sources.delete(n); // rebuilt with the series
      }
    }
    this.lotsLeft = new Map([...lotsLeft].map(([k, v]) => [k, v.map(([d, q]) => [d, q])]));
    this.registered = registered.slice();
    this.promised = new Map([...promised].map(([k, v]) => [k, v.slice()]));
    this.limits.used = new Map(alloc);
    this.free = new Map([...free].map(([k, v]) => [k, v.slice()]));
  }

  // ---- the check ------------------------------------------------------------
  /** Promise `d` and commit the schedule lines, with the chain behind the latest confirmed date. */
  check(d: Order, key: string): OrderPromise {
    const res = blank(key, d), ships = this.ships(d);
    const rest = this.onDate(d, res, this.fromHeld(d, key, ships, d.qty, res));
    if (rest !== null) this.afterDate(d, res, rest);
    res.why = this.explain(d, res);
    return res;
  }

  /** Reconfirm only prior Fill quantities on their source, on the same date or later. */
  refill(d: Order, previous: Confirmation[]): ScheduleLine[] {
    const ships = new Map(this.ships(d).map((s) => [nodeLoc(s.node), s]));
    const allocs = this.allocations(d);
    const lines: ScheduleLine[] = [];
    let remaining = d.qty;
    for (const c of [...previous].sort((a, b) => toDay(a.ship_date) - toDay(b.ship_date) || toDay(a.date) - toDay(b.date))) {
      const sh = ships.get(c.ship_from);
      if (!sh) continue;
      const earliest = Math.max(d.date, toDay(c.date));
      const day = Math.max(this.shipDay(sh, d.product, earliest), this.day(toDay(c.ship_date)));
      const taken = this.late({ ...d, date: earliest }, sh, day, Math.min(c.qty, remaining), allocs);
      lines.push(...taken);
      remaining -= taken.reduce((s, x) => s + x.qty, 0);
      if (remaining <= EPS) break;
    }
    for (const x of lines) x.on_time = toDay(x.date) <= d.date;
    return lines;
  }

  /** What substitutes could ship on time for the part of `d` that is not (aATP product substitution). The caller
   *  restores its snapshot: nothing is promised until an offer is taken. */
  substitutes(d: Order, res: OrderPromise): S["SubstituteOffer"][] {
    let left = d.qty - res.on_time;
    const out: S["SubstituteOffer"][] = [];
    if (left <= EPS) return out;
    for (const sub of list(this.ds.substitutions)) {
      const applies = sub.product === d.product && (!sub.customers?.length || sub.customers.includes(d.location)) &&
        (!sub.valid_from || d.date >= toDay(sub.valid_from)) && (!sub.valid_to || d.date <= toDay(sub.valid_to));
      if (!applies || left <= EPS) continue;
      const rec = { ...d, product: sub.substitute, qty: left };
      const allocs = this.allocations(rec);
      const takes: [Ship, number, number][] = [];
      let want = left;
      for (const sh of this.ships(rec)) {
        const s = this.seriesFor(sh.node);
        const i = this.shipDay(sh, sub.substitute, d.date);
        if (s.unconditional(i)) continue;
        const keep = this.keep(sh, sub.substitute, i, d.date);
        const a = this.takeable(sub.substitute, Math.min(this.canLeave(s, sh, i, keep), this.allocCap(allocs, i)), want);
        if (a > EPS) {
          takes.push([sh, i, a]);
          s.addOut(i, a, keep, sh.lane !== null);
          this.useAlloc(allocs, i, a);
          want -= a;
        }
      }
      const got = left - want;
      if (got <= EPS || (d.complete_delivery && want > EPS)) {
        for (const [sh, i, a] of takes) { // not offered: what it counted goes back to the next substitute
          this.seriesFor(sh.node).addOut(i, -a, this.keep(sh, sub.substitute, i, d.date), sh.lane !== null);
          this.useAlloc(allocs, i, -a);
        }
        continue;
      }
      out.push({
        product: sub.substitute, qty: round6(got), ship_from: [...new Set(takes.map(([sh]) => nodeLoc(sh.node)))],
        price: res.price, own_price: sellingPriceOf(this.ds, d.location, sub.substitute, null), note: sub.note ?? "",
      });
      left = want;
    }
    return out;
  }

  /** Why the order gets the date it gets: the supply its latest line ships from and the way to the customer. */
  explain(d: Order, res: OrderPromise): WhyStep[] {
    if (!res.lines.length) return [];
    const line = res.lines.reduce((best, x) => (x.date > best.date || (x.date === best.date && x.ship_date > best.ship_date) ? x : best));
    const node = nodeKey(line.ship_from, d.product);
    const k = this.day(toDay(line.ship_date));
    const out: WhyStep[] = [];
    const step = (w: Partial<WhyStep> & { kind: WhyStep["kind"] }) =>
      out.push({ date: null, location: "", product: "", ref: "", qty: 0, note: "", ...w });
    if (line.on_time) step({ kind: "asked", date: toIso(d.date), note: "confirmed for the date asked" });
    if (line.method === "ctp") {
      for (const st of res.ctp) {
        step({ kind: "ctp", date: st.end ?? st.start, location: st.location, product: st.product, qty: st.qty, note: st.note || st.kind });
      }
    } else if (line.method === "rlt") {
      const rlt = this.rlt(node);
      step({ kind: "rlt", date: line.ship_date, location: line.ship_from, product: d.product, qty: Math.round(rlt * 10) / 10,
        note: `beyond the replenishment lead time of ${num(rlt)} days: supply can be arranged by then` });
    } else {
      const held = res.held ? this.heldSources.get(node + "\u0001" + res.order) : undefined;
      const before = (held ?? this.sources.get(node) ?? []).filter((x) => x[0] <= k);
      const last = before.length ? Math.max(...before.map((x) => x[0])) : null;
      for (const [day, kind, ref, q] of before.filter((x) => x[0] === last)) {
        const o = kind === "planned" ? this.ordersById.get(ref) : undefined;
        if (o?.limited_by) {
          step({ kind: "component", date: o.limited_until ?? null, location: o.limited_at || o.location, product: o.limited_by, ref,
            note: `${o.limited_by} is all there` + (o.limited_until ? ` on ${o.limited_until}` : " only when more is planned") });
        }
        step({ kind, date: this.iso(day), location: line.ship_from, product: d.product, ref, qty: q,
          note: { stock: "in stock at the start", receipt: `firm receipt ${ref} is available`, planned: `planned order ${ref} is ready` }[kind]
            + (held ? ", held for this order" : "") });
        if (out.length >= 4) break;
      }
    }
    const lane = this.ships(d).find((sh) => sh.node === node)?.lane;
    if (lane) {
      if (line.goods_issue) {
        const handling = outboundWorkdays(this.data, this.data.laneById.get(lane)!);
        step({ kind: "handling", date: line.goods_issue, location: line.ship_from, product: d.product, ref: lane, qty: handling,
          note: `there to pick ${line.ship_date}; picking, packing and loading take ${num(handling)} working days, so it leaves ${line.goods_issue}` });
      }
      const left = line.goods_issue || line.ship_date;
      step({ kind: "ship", date: line.date, location: line.ship_from, product: d.product, ref: lane, qty: line.qty,
        note: `shipped ${left} over ${lane}, delivered ${line.date}` });
    }
    return out;
  }

  /** What the order can have on the date asked, and how much is left to promise later (null: nothing more to do). */
  private onDate(d: Order, res: OrderPromise, q: number): number | null {
    const ships = this.ships(d);
    if (!ships.length) res.reason = `No stocking location ships ${d.product} to ${d.location}: add a lane that carries it`;
    if (!ships.length || q <= EPS) return this.done(res);
    const allocs = this.allocations(d);
    let remaining = q;
    // 1) on time: the first location, then alternatives (alternative-based confirmation)
    for (let k = 0; k < ships.length; k++) {
      const sh = ships[k];
      const s = this.seriesFor(sh.node);
      const i = this.shipDay(sh, d.product, d.date);
      if (s.unconditional(i)) continue; // beyond RLT is the fallback, not an on-time source
      const cap = this.allocCap(allocs, i);
      let a = this.canLeave(s, sh, i, this.keep(sh, d.product, i, d.date));
      if (k === 0 && allocs.length) res.allocation_capped = cap >= remaining - EPS ? 0 : d.complete_delivery ? remaining : remaining - cap;
      const limit = k === 0 && res.allocation_capped > EPS ? this.limits.tightest(allocs, this.date(i)) : null;
      if (limit) this.heldBy.set(res, limit);
      a = Math.min(a, cap);
      const take = d.complete_delivery ? (a >= remaining - EPS ? remaining : 0) : this.takeable(d.product, a, remaining);
      if (take > EPS) {
        res.lines.push(this.commitLine(d, sh, i, take, "atp", allocs));
        remaining -= take;
      }
      if (remaining <= EPS) return this.done(this.leadTimeReason(d, finish(res)));
    }
    return remaining;
  }

  private done(res: OrderPromise): null {
    finish(res);
    return null;
  }

  /** 2) The rest from the first location: later ATP dates, else CTP, else beyond RLT. */
  private afterDate(d: Order, res: OrderPromise, remaining: number): OrderPromise {
    const allocs = this.allocations(d), sh = this.ships(d)[0];
    const s = this.seriesFor(sh.node);
    const i0 = this.shipDay(sh, d.product, d.date);
    const snap = this.snapshot();
    let late = this.late(d, sh, i0, remaining, allocs);
    const lateQty = late.reduce((t, x) => t + x.qty, 0);
    const lateLast = late.length ? Math.max(...late.map((x) => this.day(toDay(x.ship_date)))) : null;
    // beyond the usual lead time goods made on limited machines still need the hours: the route is worked out for them
    // even when the rules promise from new supply only after that time
    const hours = this.cfg.confirm_beyond_rlt && this.machineBound(sh.node);
    if ((this.cfg.ctp || hours) && !s.unconditional(i0)) {
      this.restore(snap);
      const plan = this.ctp(sh.node, remaining, i0, 0, new Set(), sh.lane === null, this.keep(sh, d.product, i0, d.date));
      if (plan && !this.cfg.ctp) {
        const usual = Math.ceil(this.rlt(sh.node) - 1e-9);
        if (plan.day < usual || i0 < usual) plan.early = undefined;
        plan.day = Math.max(plan.day, usual);
      }
      if (plan) {
        const cap = this.allocCap(allocs, plan.day);
        // "beyond the lead time" assumes a machine is free then; where the route has been worked out, that date holds
        const better = lateQty < remaining - EPS || (lateLast !== null && plan.day < lateLast) || late.some((x) => x.method === "rlt");
        if (better && cap >= remaining - EPS) {
          for (const act of plan.actions) this.apply(act);
          const method = this.cfg.ctp ? "ctp" : "rlt", day = Math.max(plan.day, i0);
          const early = day > i0 && !d.complete_delivery ? this.takeable(d.product, Math.min(plan.early ?? 0, this.allocCap(allocs, i0)), remaining) : 0;
          for (const [on, qty] of [[i0, early], [day, remaining - early]]) {
            if (qty <= EPS) continue;
            s.addIn(on, qty);
            res.lines.push(this.commitLine(d, sh, on, qty, method, allocs));
          }
          if (this.cfg.ctp) res.ctp = plan.steps;
          return finish(res);
        }
      }
      this.restore(snap);
      late = this.late(d, sh, i0, remaining, allocs);
    }
    res.lines.push(...late);
    finish(res);
    this.leadTimeReason(d, this.limitReason(d, res));
    const spoilt = this.expiredReason(d, sh, i0, res);
    if (spoilt && res.unconfirmed <= EPS) res.reason ||= spoilt;
    const until = this.rejectUntil(allocs, i0), days = [this.date(i0), ...this.limits.starts(allocs, this.date(i0))].filter((x) => until === null || x < until);
    const barred = allocs.length > 0 && days.every((x) => this.limits.room(allocs, x) < res.unconfirmed - EPS); // the limits, not the goods
    if (res.unconfirmed > EPS && !(barred && this.heldBy.has(res) && res.reason)) {
      res.reason = `${num(res.unconfirmed)} not available from ${nodeLoc(sh.node)} within the horizon` +
        (this.cfg.ctp ? ", and no route can bring or make it in time" : "") +
        ". Orders are promised from stock and orders on the way, not from the forecast: order or make more to confirm more" + (spoilt ? `. ${spoilt}` : "");
    }
    return res;
  }

  /** Stock that would have covered the order, had it not passed its expiry date by the day the order ships or arrives. */
  private expiredReason(d: Order, sh: Ship, shipDay: number, res: OrderPromise): string {
    if (res.status === "on_time") return "";
    const s = this.seriesFor(sh.node), keep = this.keep(sh, d.product, shipDay, d.date), before = s.expiredBy(shipDay), gone = before > EPS ? before : s.expiredBy(shipDay + keep);
    return gone > EPS ? `${num(gone)} of the stock at ${nodeLoc(sh.node)} ${gone === 1 ? "is" : "are"} past the expiry date by ` +
      (before > EPS ? `${this.iso(shipDay)}, when it has to ship` : `${this.iso(shipDay + keep)}, when the customer has it`) : "";
  }

  /** Say why a confirmed date is late when the cause is the calendar, not the stock: the requested delivery is closer
   *  than the time to ship it. */
  private leadTimeReason(d: Order, res: OrderPromise): OrderPromise {
    if (res.reason || !res.lines.length || res.status !== "late") return res;
    const sh = this.ships(d)[0];
    if (!sh) return res;
    const raw = sh.lane === null ? d.date : scheduleTransfer(this.data, sh.lane, d.product, { available: d.date }).start_date;
    const first = this.iso(this.shipDay(sh, d.product, d.date));
    if (raw < this.origin && res.lines.every((x) => x.ship_date <= first)) {
      const earliest = res.lines.reduce((m, x) => (x.date > m ? x.date : m), "");
      res.reason = `Not a stock shortage: the requested delivery ${toIso(d.date)} is closer than the time to ship it, so ` +
        `goods shipped from ${nodeLoc(sh.node)} today arrive ${earliest} at the earliest. Ask for a later date or use a faster lane`;
    }
    return res;
  }

  private late(d: Order, sh: Ship, i0: number, qty: number, allocs: Allocation[][]): ScheduleLine[] {
    const s = this.seriesFor(sh.node);
    const until = this.rejectUntil(allocs, i0);
    const lines: ScheduleLine[] = [];
    let remaining = qty;
    for (let i = i0; i < this.days; i++) {
      if (until !== null && this.date(i) >= until) break;
      const cap = this.allocCap(allocs, i);
      if (cap <= EPS) continue;
      const a = this.canLeave(s, sh, i, this.keep(sh, d.product, i, d.date));
      const method = s.unconditional(i) ? "rlt" : "atp";
      if (d.complete_delivery) {
        if (Math.min(a, cap) >= remaining - EPS) {
          lines.push(this.commitLine(d, sh, i, remaining, method, allocs));
          return lines;
        }
        continue;
      }
      const take = this.takeable(d.product, Math.min(a, cap), remaining);
      if (take > EPS) {
        lines.push(this.commitLine(d, sh, i, take, method, allocs));
        remaining -= take;
        if (remaining <= EPS) break;
      }
    }
    return lines;
  }

  // ---- capable-to-promise ---------------------------------------------------
  /** Earliest day `qty` extra could be available at `node`: from real stock, else by a new transfer, production
   *  (components and finite capacity) or purchase. */
  private ctp(node: Node, qty: number, need: number, depth: number, path: Set<Node>, direct = false, keep = 0): CtpPlan | null {
    if (depth > MAX_DEPTH || path.has(node)) return null;
    path = new Set(path).add(node);
    let best: CtpPlan | null = null;
    const location = nodeLoc(node);
    const product = nodeProd(node);
    if (depth > 0) {
      const k = this.seriesFor(node).firstFirm(qty, need, keep);
      if (k !== null) {
        best = { day: k, steps: [step("stock", location, product, qty, this.date(k), null, "available-to-promise at the source")],
          actions: [{ kind: "out", node, day: k, qty, keep }] };
      }
    }
    // a place that never had the product yet is not in the plan's network, but can still be supplied
    for (const opt of (this.g.options.get(node) ?? supplyOptions(this.data, node)).slice(0, 4)) {
      let cand: CtpPlan | null = null;
      if (opt.kind === "transfer") {
        const src = opt.upstream[0];
        const ln = this.data.laneById.get(opt.source_id)!;
        const transit = transitWholeDays(planningMode(ln).transit_days) + Math.ceil(outboundWorkdays(this.data, ln) - 1e-9) +
          Math.ceil(grDays(this.data.locationProductByKey.get(node)) - 1e-9);
        // what leaves on a Saturday may go on Monday: goods with a last day must be good for as long as it really takes
        for (let way = transit, tries = 0; tries < 4; tries++) {
          const up = this.ctp(src, qty, Math.max(0, need - transit), depth + 1, path, false, keep + way);
          if (!up) break;
          const sched = scheduleTransfer(this.data, opt.source_id, product, { start: this.date(up.day) }), day = this.day(sched.available_date);
          if (day - up.day > way && this.mayExpire(src)) {
            way = day - up.day;
            continue;
          }
          cand = { day, actions: up.actions, steps: [...up.steps, step("transfer", location, product,
            qty, sched.start_date, sched.available_date, `from ${nodeLoc(src)} over ${opt.source_id}`)] };
          break;
        }
      } else if (opt.kind === "make") {
        cand = this.ctpMake(opt.source_id, node, qty, depth, path, need, direct);
      } else {
        const sched = scheduleBuy(this.data, opt.source_id, { start: this.origin });
        cand = { day: this.day(sched.available_date), actions: [], steps: [step("buy", location, product, qty, sched.start_date,
          sched.available_date, `purchase via ${opt.source_id} placed today`)] };
      }
      if (cand && (!best || cand.day < best.day)) best = cand;
    }
    return best;
  }

  /** `direct`: the goods go from here to the customer, on the day they are finished. */
  private ctpMake(psId: string, node: Node, qty: number, depth: number, path: Set<Node>, need: number, direct: boolean): CtpPlan | null {
    const data = this.data;
    const ps = data.productionSourceById.get(psId)!;
    const location = nodeLoc(node);
    const product = nodeProd(node);
    const steps: CtpStep[] = [];
    const actions: Action[] = [];
    const mark = this.ctpUndo.length;
    try {
      let start = 0;
      for (const part of needs(data, ps, this.origin, [], qty)) {
        const cnode = nodeKey(part.location || location, part.product);
        const cq = needQty(part, qty);
        let k = this.seriesFor(cnode).firstFirm(cq, 0);
        // stock or receipts that free the part only months out must not hide a part that can be bought or made sooner
        const sub = k === null || k > 0 ? this.ctp(cnode, cq, 0, depth + 1, path) : null;
        if (sub && (k === null || sub.day < k)) {
          k = sub.day;
          steps.push(...sub.steps);
          actions.push(...sub.actions);
          for (const act of sub.actions) this.applyOverlay(act);
        } else if (k !== null) {
          steps.push(step("component", location, part.product, cq, this.date(k), null, "component available-to-promise"));
          const act: Action = { kind: "out", node: cnode, day: k, qty: cq, keep: 0 };
          actions.push(act);
          this.applyOverlay(act);
        } else {
          return null;
        }
        start = Math.max(start, k);
      }
      // finite capacity: step by step, each in the free hours of its machine (or the alternative that finishes it
      // first) plus any finite crew/tools, from the day the step before finishes
      const enter = entering(ps);
      let finishDay = start;
      let t = start;
      let last: { takes: [number, number][]; setup: number; hours: number } | null = null;
      for (const op of [...ps.operations].sort((a, b) => a.seq - b.seq)) {
        last = null;
        if (op.subcontract !== null) continue;
        const opQty = qty * enter.get(op.seq)!;
        const h = op.setup_hours + runHours(op, opQty);
        const lh = op.labor_hours_per_unit * opQty;
        const machines = op.resource ? [op.resource, ...op.alternatives].filter((m) => data.resourceById.has(m)) : [];
        const finiteMachine = machines.length > 0 && machines.every((m) => this.free.has(m));
        const labor = op.labor_resource && this.free.has(op.labor_resource) && lh > EPS ? op.labor_resource : null;
        const tools = h > EPS ? [...new Set(op.tools)].filter((tool) => this.free.has(tool)) : [];
        if (!finiteMachine && !labor && !tools.length) continue;
        if (finiteMachine) {
          let best: { rid: string; last: number; takes: [number, number][]; extra: [string, number, number][] } | null = null;
          for (const rid of machines) {
            const got = this.capacityJoint(rid, t, h, labor, lh, tools);
            if (got && (!best || got.last < best.last)) best = { rid, ...got };
          }
          if (!best) return null;
          const capActs: Action[] = [
            ...best.takes.map(([day, hours]): Action => ({ kind: "cap", resource: best!.rid, day, hours })),
            ...best.extra.map(([resource, day, hours]): Action => ({ kind: "cap", resource, day, hours })),
          ];
          for (const act of capActs) {
            actions.push(act);
            this.applyOverlay(act);
          }
          steps.push(step("capacity", location, product, h, this.date(t), this.date(best.last + 1),
            `step ${op.seq}: ${h.toFixed(1)} h on ${best.rid}` + (best.rid !== op.resource ? ` (alternative to ${op.resource})` : "")));
          t = best.last;
          if (!op.batch_qty) last = { takes: best.takes, setup: op.setup_hours, hours: h };
          finishDay = Math.max(finishDay, best.last + 1);
        } else {
          let lastIdx: number;
          let capActs: Action[];
          if (h > EPS) {
            const got = this.capacityJoint(null, t, h, labor, lh, tools);
            if (!got) return null;
            lastIdx = got.last;
            capActs = got.extra.map(([resource, day, hours]): Action => ({ kind: "cap", resource, day, hours }));
          } else {
            const got = this.capacity(labor!, t, lh);
            if (!got) return null;
            lastIdx = got.last;
            capActs = got.takes.map(([day, hours]): Action => ({ kind: "cap", resource: labor!, day, hours }));
          }
          for (const act of capActs) {
            actions.push(act);
            this.applyOverlay(act);
          }
          const label = [labor, ...tools].filter(Boolean).join(", ");
          const hrs = h > EPS ? h : lh;
          steps.push(step("capacity", location, product, hrs, this.date(t), this.date(lastIdx + 1),
            `step ${op.seq}: ${hrs.toFixed(1)} h on ${label}`));
          t = lastIdx;
          finishDay = Math.max(finishDay, lastIdx + 1);
        }
      }
      let available: Day;
      try {
        available = scheduleMake(data, ps, qty, { start: this.date(start) }).available_date;
      } catch (e) {
        if (e instanceof NoWorkingTime) return null;
        throw e;
      }
      const finished = (k: number) => {
        const ready = this.day(grAfter(data, location, product, this.date(k)));
        return direct ? this.day(finishedOn(data, ps, this.origin, this.date(ready))) : ready;
      };
      const done = Math.max(direct ? this.day(finishedOn(data, ps, this.date(start), available)) : this.day(available), finished(finishDay));
      let early = 0;
      if (last && depth === 0 && done > need && ps.fixed_lead_time_workdays === null) {
        const hours = last.takes.reduce((s, [k, h]) => (finished(k + 1) <= need ? s + h : s), 0);
        early = (qty * Math.max(0, hours - last.setup)) / Math.max(EPS, last.hours - last.setup);
        if (data.whole(product)) early = Math.floor(early + 1e-6);
      }
      steps.push(step("make", location, product, qty, this.date(start), this.date(done), `new production via ${psId}`));
      return { day: done, early, steps, actions };
    } finally {
      this.rollbackCtp(mark);
    }
  }

  /** Joint free hours for a machine (optional), a crew (optional), and tools running simultaneously from `start`. */
  private capacityJoint(rid: string | null, start: number, hours: number, labor: string | null, laborHours: number,
    tools: string[]): { last: number; takes: [number, number][]; extra: [string, number, number][] } | null {
    const extraTools = rid ? tools.filter((t) => t !== rid) : tools;
    const extraLabor = labor && labor !== rid ? labor : null;
    if (rid && !extraLabor && !extraTools.length) {
      const got = this.capacity(rid, start, hours);
      return got ? { ...got, extra: [] } : null;
    }
    const mFree = rid ? this.free.get(rid)! : null;
    const lFree = extraLabor ? this.free.get(extraLabor)! : null;
    const lRatio = extraLabor && hours > EPS ? laborHours / hours : 0;
    const tFrees = extraTools.map((tool) => [tool, this.free.get(tool)!] as const);
    let need = hours;
    const takes: [number, number][] = [];
    const extra: [string, number, number][] = [];
    for (let i = Math.max(0, start); i < this.days; i++) {
      let avail = mFree ? mFree[i] : Infinity;
      for (const [, tf] of tFrees) avail = Math.min(avail, tf[i]);
      if (lFree && lRatio > EPS) avail = Math.min(avail, lFree[i] / lRatio);
      if (avail <= EPS) continue;
      const take = Math.min(avail, need);
      if (mFree) takes.push([i, take]);
      for (const [tool] of tFrees) extra.push([tool, i, take]);
      if (extraLabor && lRatio > EPS) extra.push([extraLabor, i, take * lRatio]);
      need -= take;
      if (need <= EPS) return { last: i, takes, extra };
    }
    return null;
  }

  /** The free hours a step takes on a machine from `start`, or null when the plan horizon has not enough. */
  private capacity(rid: string, start: number, hours: number): { last: number; takes: [number, number][] } | null {
    const free = this.free.get(rid)!;
    let need = hours;
    const takes: [number, number][] = [];
    for (let i = Math.max(0, start); i < free.length; i++) {
      if (free[i] <= EPS) continue;
      const take = Math.min(free[i], need);
      takes.push([i, take]);
      need -= take;
      if (need <= EPS) return { last: i, takes };
    }
    return null;
  }

  private applyOverlay(act: Action): void {
    if (act.kind === "out") {
      const s = this.seriesFor(act.node);
      this.ctpUndo.push({ kind: "out", node: act.node, snap: s.snapshot() });
      s.addOut(act.day, act.qty, act.keep);
    } else {
      const free = this.free.get(act.resource)!;
      this.ctpUndo.push({ kind: "cap", resource: act.resource, day: act.day, prev: free[act.day] });
      free[act.day] = Math.max(0, free[act.day] - act.hours);
    }
  }

  private rollbackCtp(mark: number): void {
    while (this.ctpUndo.length > mark) {
      const u = this.ctpUndo.pop()!;
      if (u.kind === "out") this.series.get(u.node)!.restore(u.snap);
      else this.free.get(u.resource)![u.day] = u.prev;
    }
  }

  private apply(act: Action): void {
    if (act.kind === "out") this.seriesFor(act.node).addOut(act.day, act.qty, act.keep);
    else {
      const free = this.free.get(act.resource)!;
      free[act.day] = Math.max(0, free[act.day] - act.hours);
    }
  }

  // ---- views ----------------------------------------------------------------
  nodeView(node: Node, span: number): S["AtpNode"] {
    const s = this.seriesFor(node);
    span = Math.min(span, this.days);
    const atp = s.atp();
    const short = s.shortage();
    return {
      location: nodeLoc(node), product: nodeProd(node), rlt_days: s.rltDay, on_hand: this.onHand(node),
      dates: Array.from({ length: span }, (_, i) => this.iso(i)), receipts: s.inflow.slice(0, span),
      other_demand: this.other.get(node)!.slice(0, span), promised: this.promisedAt(node).slice(0, span),
      cumulative: s.cum().slice(0, span), available: atp.slice(0, span).map((v) => (v === Infinity ? null : Math.max(0, v))),
      shortage_date: short ? this.iso(short[0]) : null, shortage_qty: short ? short[1] : 0,
    };
  }
}

function step(kind: CtpStep["kind"], location: string, product: string, qty: number, start: Day, end: Day | null, note: string): CtpStep {
  return { kind, location, product, qty, start: toIso(start), end: end === null ? null : toIso(end), note };
}

export function blank(key: string, d: Order, lines: ScheduleLine[] = []): OrderPromise {
  return {
    order: key, location: d.location, product: d.product, qty: d.qty, requested: toIso(d.date), priority: d.priority,
    complete_delivery: d.complete_delivery, segment: null, strategy: null, lines, confirmed: 0, on_time: 0, unconfirmed: 0,
    status: "unconfirmed", allocation_capped: 0, held: false, ctp: [], previous: [], change: "new", at_risk: false,
    reason: "", price: null, value: null, why: [], safe: null, substitutes: [], shipped: 0,
  };
}

export function finish(res: OrderPromise): OrderPromise {
  res.lines.sort((a, b) => a.ship_date.localeCompare(b.ship_date) || (a.ship_from < b.ship_from ? -1 : a.ship_from > b.ship_from ? 1 : 0));
  res.confirmed = res.lines.reduce((s, x) => s + x.qty, 0);
  res.on_time = res.lines.reduce((s, x) => s + (x.on_time ? x.qty : 0), 0);
  res.unconfirmed = Math.max(0, res.qty - res.confirmed);
  res.status = res.on_time >= res.qty - EPS ? "on_time"
    : res.confirmed >= res.qty - EPS ? "late"
    : res.confirmed > EPS ? "partial" : "unconfirmed";
  return res;
}

export function segmentOf(segs: BopSegment[], d: Order): BopSegment | null {
  const any = <T>(v: T[] | undefined, x: T) => !v?.length || v.includes(x);
  return segs.find((s) => any(s.priorities, d.priority) && any(s.customers, d.location) && any(s.products, d.product)) ?? null;
}

export function compareInSegment(sg: BopSegment, a: [Order, number], b: [Order, number]): number {
  const [x, i] = a;
  const [y, j] = b;
  if (sg.sort === "date") return x.date - y.date || i - j;
  if (sg.sort === "qty_desc") return y.qty - x.qty || x.date - y.date || i - j;
  return x.priority - y.priority || x.date - y.date || i - j;
}
