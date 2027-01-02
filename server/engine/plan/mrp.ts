// Network MRP/DRP (port of scp/plan/mrp.py; always planned from scratch).
//
// For every node (location, product), in ascending low-level code: collect requirements (independent demand after
// forecast consumption, plus what planned consumers need), net them date by date, lot-size each shortage, pick a
// source, schedule it backward (forward from today when the start would be past), and explode components.
// Then: FIFO pegging, upstream delays carried down the pegs, the projection per bucket, capacity checks, KPIs.
//
// Netting uses need dates, so orders are never duplicated. The projection uses each order's available date; the fill
// rate and DEMAND_AT_RISK use projected dates, which carry upstream delays.
//
// Beyond the Python planner: supplier quotas split each shortage by ratio, statistical safety stock of whole-unit
// products is rounded up, stock on hand without batch records expires with the product's shelf life, and overdue
// receipts and missing exchange rates are reported.
import type { PlanResult } from "../../types.ts";
import { cmp, Data, group, nodeKey, nodeLoc, nodeProd, type LocationProduct, type Node, type ProductionSource,
  type ScheduledReceipt, type TransportLane } from "./model.ts";
import { buildGraph, rankOfProducts, type NetworkGraph, type SupplyOption } from "./network.ts";
import { Buckets, dayCapacity, hoursBetween, NoWorkingTime, overtimeBetween, toDay, toIso, type Day } from "./time.ts";
import { batchMultiple, grAfter, grBefore, leadTimeStdDays, locationCalendar, nominalLeadTimeDays, planningMode, resourceCalendar,
  schedule, scheduleMake, type OpWindow, type Schedule } from "./leadtime.ts";
import { applyModifiers, baseLot, dynamicPeriods, lotStep, packStep } from "./lotsize.ts";
import { coOutput, needQty, needs, startedFactor } from "./structure.ts";
import * as costing from "./costing.ts";
import * as rates from "./rates.ts";
import { consume, type IndependentReq, type Unused } from "./consumption.ts";
import { sizeAll, type Buffer } from "./ddbuffer.ts";
import { limitedOrders, type OrderPart } from "./limits.ts";
import { Fit, type Draw, type Job, type Step, type Turn, type Want, type Way } from "./fit.ts";
import { expiringLots, onShelf, Shelf, spoilage, underWay, type Lot, type Use } from "./lots.ts";

const EPS = 1e-9;
const PREFIX = { make: "MO", buy: "PR", transfer: "TO" } as const;
export const REVIEW_ANCHOR = 19723; // Monday 2024-01-01
const DYNAMIC = new Set(["PPB", "LUC", "GROFF"]);

type OrderKind = "make" | "buy" | "transfer";
export interface Req {
  id: string; location: string; product: string; date: Day; qty: number;
  kind: "forecast" | "sales_order" | "dependent" | "transfer" | "expiry";
  parent_order: string | null; priority: number; consumed_forecast: number; past_due: boolean;
  urgent?: number; // what a firm order draws has the first claim to what is there, but new work for it is only as urgent as what it is for
  asked?: Day; // the day a customer asked for, when the plan is for a later one: it was past when the plan started, or later was promised
  held_by?: string; // the sales limit that lets this part of the order go no sooner than `date`
}
export interface Peg {
  supply_kind: "on_hand" | "receipt" | "co_product" | "order" | "follow_up";
  supply_id: string; requirement_id: string; qty: number;
  last?: Day; // the last day these goods can be used
}
export interface Order {
  id: string; kind: OrderKind; location: string; product: string; qty: number; start_qty: number; source_id: string; origin: string | null;
  made_for: Day; // the day the need for it was found; `need_date` can move to the day of the run that takes it
  need_date: Day; start_date: Day; due_date: Day; available_date: Day; start_in_past: boolean; wanted_start: Day | null;
  fence_shifted: boolean; convertible: boolean; sales_order: string | null; unit_cost: number; total_cost: number;
  costs: Record<string, number>; shipments: number | null; delay_days: number; projected_available_date: Day | null;
  projected_on_time_qty: number | null; limited_by: string | null; limited_at: string | null; limited_until: Day | null;
  lot_excess: number; for_buffer: number; for_lot_size: number; capacity_shift_days: number;
  step_resources: Record<number, string>; overtime_hours: Record<string, number>; open_later: string[];
}
interface Supply {
  kind: Peg["supply_kind"];
  id: string;
  date: Day; // netting date
  qty: number;
  avail_date: Day; // physical availability
  fixed: boolean; // a receipt dated by the detailed schedule
  segment: string | null; // held for this sales order: pegged only to it
  last?: Day; // the last day its goods can be used
}
interface State {
  lp: LocationProduct;
  reqs: Req[];
  supplies: Supply[];
  ssByBucket: number[];
  targets: [Day, number][];
  ssNote: string;
  leadTime: number | null;
  fixed: [Supply, string, number][]; // sales-order stock pegged to its order
  netted: Req[] | null; // the requirements left once the sales orders' own supply is counted
  forecasts: [string, Day, number, string[]][]; // ASSEMBLY: [id, first day, days, requirement ids]
  barred?: boolean; // some of what is there expires before it is used, here or where it goes
}
interface NodeBucket {
  bucket: number; gross_independent: number; gross_dependent: number; expiring: number; scheduled_receipts: number;
  planned_receipts: number; projected_on_hand: number; safety_stock: number; target_stock: number; below_safety: number;
  shortage: number; holding_cost: number; at_risk: number;
}
export interface Coverage {
  onTimeQty: number; lateQty: number; availDate: string; delayDays: number; limitedBy: string | null; heldBy: string | null;
  limitedAt: string | null; limitedUntil: string | null; firstLateOrder: string | null;
  /** The day the last of it comes; null when some of it is not covered at all. */
  arrives: string | null;
  /** What an order needs, by where it comes from and the day it is there; no order or receipt for stock in hand, no day for what never comes. */
  comes?: { supply: string | null; day: string | null; qty: number }[];
  /** And the days it works that off: a run of several days uses its parts day by day. */
  uses?: [day: string, qty: number][];
}
type Severity = "error" | "warning" | "info";
interface Exc {
  code: string; severity: Severity; message: string; location: string | null; product: string | null;
  resource: string | null; order_id: string | null; date: Day | null; qty: number | null;
}
type Chunk = [Day, number, Day?, Day?]; // available when, quantity, the last day it can be used, if it goes off, and the day it was made
export interface Planned {
  plan: PlanResult;
  coverage: () => Map<string, Coverage>;
  /** When how much of each planned order is there, what it waits for included, and the first morning it is. */
  ready: Map<string, Chunk[]>;
  /** When how much of each firm receipt comes in, before goods receipt. */
  arrivals: Map<string, Chunk[]>;
  /** When how much of what an order needs is there to be used: a load whose goods come late leaves late. */
  used: (requirement: string) => Chunk[];
  /** The same with the last day the goods still have to be good on: for goods sent on, the day they are used there. */
  uses: (requirement: string) => Use[];
  /** The last day of use of what each transfer brings, soonest first: that of the batch it was taken from. */
  lasts: Map<string, [Day, number][]>;
  /** Where the Schedule puts each run, by order: its steps, the hour it is done, the first day a customer can have it, and the dates it
   *  had in the plan. */
  placed: Map<string, Placed>;
  /** A planned shipment that comes in several parts: how much on which day. */
  deliveries: Map<string, { date: string; qty: number }[]>;
}
export interface Placed { steps: Step[]; end: number; out: string | null; start: string; due: string; planned_start: string; planned_due: string; frozen: boolean;
  /** A firm order worked in more than one go: each with its own hours. */
  runs?: { qty: number; steps: Step[]; end: number; out: string | null; start: string; due: string }[] }

const nf1 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const f1 = (x: number) => nf1.format(x);
const f0 = (x: number) => nf0.format(x);
const g = (x: number) => String(Number(x.toPrecision(6)));
const s1 = (word: string, n: number) => (n === 1 ? word : `${word}s`);
const add = (m: Map<any, number>, k: any, v: number) => m.set(k, (m.get(k) ?? 0) + v);
const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((s, x) => s + f(x), 0);
const floorBy = (q: number, step: number) => Math.floor(q / step + 1e-9) * step;
const expectedDate = (rc: ScheduledReceipt) => rc.confirmed_date ?? rc.due_date;
const targetQty = (rc: ScheduledReceipt) => rc.delivery_target_qty ?? rc.ordered_qty ?? rc.qty;

/** What is still expected: the open quantity, capped by what the supplier confirmed and has not delivered. */
export function expectedQty(rc: ScheduledReceipt): number {
  if (rc.confirmed_qty === null) return rc.qty;
  return Math.max(0, Math.min(rc.qty, rc.confirmed_qty - (targetQty(rc) - rc.qty)));
}
function expectedParts(rc: ScheduledReceipt): [Day, number][] {
  if (!rc.confirmations.length) return [[expectedDate(rc), expectedQty(rc)]];
  let received = targetQty(rc) - rc.qty;
  let left = rc.qty;
  const out: [Day, number][] = [];
  for (const c of [...rc.confirmations].sort((a, b) => a.date - b.date)) {
    const take = Math.min(Math.max(0, c.qty - received), left);
    received = Math.max(0, received - c.qty);
    if (take > 1e-9) {
      out.push([c.date, take]);
      left -= take;
    }
  }
  return out;
}

/** The end of the planning time fence from the planning start (null: none, or firming type 0, which protects no days). */
export function fenceEnd(ds: Data, node: Node, lp: LocationProduct): Day | null {
  if (lp.planning_time_fence_days <= 0 || lp.firming_type === 0) return null;
  const start = ds.settings.planning_start;
  if (ds.settings.working_day_fences) return locationCalendar(ds, nodeLoc(node)).addWorkdays(start, lp.planning_time_fence_days);
  return start + Math.trunc(lp.planning_time_fence_days);
}

/** The S&OP stock target on d: linear between the surrounding points, none outside them. */
export function targetAt(points: [Day, number][], d: Day): number {
  if (!points.length || d < points[0][0] || d > points[points.length - 1][0]) return 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const [d0, q0] = points[i];
    const [d1, q1] = points[i + 1];
    if (d0 <= d && d <= d1) return d1 <= d0 ? q1 : q0 + ((q1 - q0) * (d - d0)) / (d1 - d0);
  }
  return d === points[points.length - 1][0] ? points[points.length - 1][1] : 0;
}

/** The first index whose day is after d. */
function after(days: Day[], d: Day): number {
  let lo = 0;
  let hi = days.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (days[mid] <= d) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface Kpis {
  purchase_cost: number; production_cost: number; setup_cost: number; ordering_cost: number; transport_cost: number;
  handling_cost: number; holding_cost: number; total_cost: number; inventory_value_start: number;
  inventory_value_end: number; inventory_value_avg: number; orders_make: number; orders_buy: number;
  orders_transfer: number; independent_demand: number; on_time_qty: number; on_time_fill_rate: number;
  max_utilization: number;
}



class Planner {
  private b: Buckets;
  private start: Day;
  private val: costing.Valuation;
  private flow: rates.Flow;
  private orders: Order[] = [];
  private orderById = new Map<string, Order>();
  private ownStepTold = new Set<Node>();
  private orderInputs = new Map<string, string[]>(); // order → requirement ids it created
  private reqById = new Map<string, Req>();
  private state = new Map<Node, State>();
  private pegs: Peg[] = [];
  private pegsOfSupply = new Map<string, Peg[]>();
  private exceptions: Exc[] = [];
  private counters = new Map<string, number>();
  private nodeNo: Map<Node, number>;
  private rank: Map<string, number>;
  private quotaAlloc = new Map<string, number>();
  private resDaily = new Map<string, Map<Day, number>>();
  private askedOf = new Map<string, number[]>();
  private resOrders = new Map<string, Map<string, { order: string; product: string; firm: boolean; hours: Map<Day, number> }>>();
  private caps = new Map<string, number>();
  private supplierLoad = new Map<string, number[]>();
  private laneLoad = new Map<string, number[]>();
  private kpi: Kpis = { purchase_cost: 0, production_cost: 0, setup_cost: 0, ordering_cost: 0, transport_cost: 0,
    handling_cost: 0, holding_cost: 0, total_cost: 0, inventory_value_start: 0, inventory_value_end: 0,
    inventory_value_avg: 0, orders_make: 0, orders_buy: 0, orders_transfer: 0, independent_demand: 0, on_time_qty: 0,
    on_time_fill_rate: 1, max_utilization: 0 };
  private expiringMemo: Map<Node, Lot[]> | null = null;
  private buffers: Map<Node, Buffer> | null = null;
  private lotCosts = new Map<Node, [number, number]>();
  private targets = new Map<Node, [Day, number][]>();
  /** Customers' orders in the parts their sales limits let go. */
  private inParts = new Map<string, OrderPart[]>();
  /** What a sales limit lets go on no day of the plan: nothing is made or sent for it. */
  private refused: Req[] = [];
  private refusedAt = (st: State) => (this.refused.length ? this.refused.filter((r) => this.state.get(nodeKey(r.location, r.product)) === st) : []);
  private indep = new Map<Node, [IndependentReq, number][]>();
  private unused = new Map<Node, Unused[]>(); // of the forecasts of closed weeks
  private receiptsAt = new Map<Node, ScheduledReceipt[]>();
  private reservedAt = new Map<Node, [ScheduledReceipt, ScheduledReceipt["reservations"][number]][]>();
  private chunks = new Map<Peg, Chunk[]>();
  private readyBy = new Map<string, Chunk[]>();
  private outBy = new Map<string, Chunk[]>();
  private arrivals = new Map<string, Chunk[]>();
  private receiptDates = new Map<string, Day>();
  private byRequirement: Map<string, Peg[]> | null = null;
  /** The routing step a make order's part goes into. */
  private stepOf = new Map<string, number | null>();
  private fit!: Fit;
  private placed = new Map<string, Placed>();
  private deliveries = new Map<string, { date: string; qty: number }[]>();
  private ds: Data;
  private net: NetworkGraph;
  private way: Way;

  constructor(ds: Data, net: NetworkGraph, way: Way) {
    this.ds = ds;
    this.way = way;
    this.net = net;
    this.b = new Buckets(ds.settings);
    this.start = ds.settings.planning_start;
    this.val = costing.rollUp(ds, net);
    this.flow = rates.horizonFlows(ds, net);
    this.nodeNo = new Map(net.order.map((n, i) => [n, i + 1]));
    this.rank = rankOfProducts(ds);
    this.firm = new Map(ds.receipts.map((r) => [r.id, r]));
  }

  private isCustomer(node: Node): boolean {
    return this.ds.locationType(nodeLoc(node)) === "customer";
  }

  private dated: Set<string> | null = null;
  /** Days a batch of this product keeps, where the plan follows its batches; null otherwise. */
  private shelf(node: Node): number | null {
    return this.isCustomer(node) ? null : this.goesOff(nodeProd(node));
  }
  private goesOff(product: string): number | null {
    const prod = this.ds.productById.get(product);
    if (!prod) return null;
    if (prod.shelf_life_days && this.ds.batchManaged(prod.id)) return prod.shelf_life_days;
    this.dated ??= new Set(this.ds.batches.filter((b) => b.expires_on !== null).map((b) => b.product));
    return this.dated.has(prod.id) ? Infinity : null; // a date is only known batch by batch
  }
  /** The same for goods brought from another place: the days on the way there are gone. */
  private shelfLeft(node: Node, depth = 0): number | null {
    const shelf = this.shelf(node), opt = this.net.options.get(node)?.[0];
    if (shelf === null || opt?.kind !== "transfer" || depth > 8) return shelf;
    return Math.max(0, (this.shelfLeft(opt.upstream[0], depth + 1) ?? shelf) - Math.ceil((nominalLeadTimeDays(this.ds, opt) ?? 0) - EPS));
  }

  /** A requirement by the last day its goods still have to be good on. Goods sent on have to last until they are used where they
   *  go, so this follows a transfer to what it is for; what it brings beyond that has to be good when it comes. `there`: the first day
   *  the goods can be where they are sent on from. */
  private goodUntil(r: Req, depth = 0, there = this.start): [number, Day][] {
    const o = this.orderById.get(r.parent_order ?? ""), rc = o ? undefined : this.firm.get(r.parent_order ?? "");
    if ((o ?? rc)?.kind !== "transfer") return r.parent_order === null && r.kind !== "expiry" ? this.promisedOf(r).map((p) => [p.need, p.on]) : [[r.qty, r.date]];
    const comes = o ? Math.max(o.available_date, there + o.available_date - o.start_date) : this.receiptDate(rc!), brings = Math.max((o ?? rc!).qty, EPS), out: [number, Day][] = [];
    let left = brings;
    for (const p of depth > 8 ? [] : this.pegsOfSupply.get(r.parent_order!) ?? []) {
      const to = this.reqById.get(p.requirement_id)!;
      if (to.kind === "expiry") continue;
      const parts = this.goodUntil(to, depth + 1, comes), all = sum(parts, (x) => x[0]) || 1;
      for (const [q, until] of parts) {
        const n = Math.min(left, (q / all) * p.qty);
        if (n > EPS) out.push([(n / brings) * r.qty, Math.max(comes, until)]);
        left -= n;
      }
    }
    if (left > EPS) out.push([(left / brings) * r.qty, comes]);
    return out;
  }
  private firm: Map<string, ScheduledReceipt>;
  private untilMemo = new Map<string, [number, Day][]>();
  /** What a node's requirements take, each with how long it has to be good for. */
  private usesOfReqs(reqs: Req[]): Use[] {
    return reqs.filter((r) => r.kind !== "expiry").flatMap((r) => {
      const parts = this.goodUntil(r), all = sum(parts, (x) => x[0]) || 1;
      this.untilMemo.set(r.id, parts);
      return parts.map(([q, until]): Use => ({ day: r.date, qty: (q / all) * r.qty, until: Math.max(r.date, until) }));
    });
  }

  private prepare(): void {
    const ds = this.ds;
    for (const node of this.net.order) {
      this.state.set(node, { lp: ds.planningLp(node), reqs: [], supplies: [], ssByBucket: [], targets: [], ssNote: "",
        leadTime: null, fixed: [], netted: null, forecasts: [] });
    }
    for (const t of [...ds.stock_targets].sort((a, b) => a.date - b.date)) {
      const node = nodeKey(t.location, t.product);
      if (!this.state.has(node) || this.isCustomer(node)) continue;
      if (!this.targets.has(node)) this.targets.set(node, []);
      this.targets.get(node)!.push([t.date, t.qty]);
    }
    this.indep = rates.independentDemand(ds, false, this.unused);
    this.inParts = limitedOrders(ds);
    for (const rc of ds.receipts) {
      const node = nodeKey(rc.location, rc.product);
      if (!this.state.has(node)) continue;
      if (!this.receiptsAt.has(node)) this.receiptsAt.set(node, []);
      this.receiptsAt.get(node)!.push(rc);
      for (const rv of rc.reservations) {
        const rn = nodeKey(rv.location, rv.product);
        if (!this.state.has(rn) || rv.qty <= EPS) continue;
        if (!this.reservedAt.has(rn)) this.reservedAt.set(rn, []);
        this.reservedAt.get(rn)!.push([rc, rv]);
      }
    }
    const turn = (rc: ScheduledReceipt) => [rc.start_date ?? rc.due_date, rc.due_date];
    for (const rc of [...ds.receipts].sort((a, b) => turn(a)[0] - turn(b)[0] || turn(a)[1] - turn(b)[1] || (a.id < b.id ? -1 : 1))) {
      if (this.state.has(nodeKey(rc.location, rc.product))) this.firmLoad(rc);
    }
  }

  /** A node's own requirements and firm supply, ahead of what its planned consumers already handed it. */
  private seed(node: Node): void {
    const st = this.state.get(node)!;
    const came = st.reqs;
    const brought = st.supplies;
    st.reqs = [];
    st.supplies = [];
    st.targets = this.targets.get(node) ?? [];
    const loc = nodeLoc(node);
    const prod = nodeProd(node);
    const parts = st.lp.strategy === "ASSEMBLY";
    const fence = this.indep.get(node)?.length ? rates.demandFenceEnd(this.ds, node, this.ds.demandLp(node)) : null;
    let fenced = 0;
    for (const [r, days] of this.indep.get(node) ?? []) {
      const ids: string[] = [];
      this.wantedOn(node, r, days).forEach(([d, q, limit], i) => {
        if (limit && r.date < this.b.end && (d ?? this.b.end) >= this.b.end) {
          this.refused.push({ id: `${r.id}~${i}`, location: loc, product: prod, date: Math.max(r.date, this.start), qty: q, kind: r.kind, parent_order: null, priority: r.priority,
            consumed_forecast: 0, past_due: r.date < this.start, asked: r.date < this.start ? r.date : undefined, held_by: limit });
          return;
        }
        if (d === null || d >= this.b.end) return; // beyond the horizon
        if (fence !== null && r.kind === "forecast" && d < fence) {
          fenced += q;
          return;
        }
        const rid = i === 0 ? r.id : `${r.id}~${i}`;
        const on = Math.max(d, this.start);
        this.addReq(node, { id: rid, location: loc, product: prod, date: on, qty: q, kind: r.kind,
          parent_order: null, priority: r.priority, consumed_forecast: i === 0 ? r.consumed : 0, past_due: (limit ? r.date : d) < this.start,
          asked: limit ? r.date : r.kind === "sales_order" && d < on ? d : undefined, held_by: limit ?? undefined });
        ids.push(rid);
      });
      if (parts && r.kind === "forecast" && ids.length) st.forecasts.push([r.id, r.date, days, ids]);
    }
    if (fenced > EPS) {
      this.exc("DEMAND_TIME_FENCE", "info", `${f1(fenced)} of forecast before ${toIso(fence!)} not planned: inside the ` +
        "demand time fence only customer orders count", { node, when: this.start, qty: fenced });
    }
    for (const rc of this.receiptsAt.get(node) ?? []) {
      const parts2: Chunk[] = rc.confirmations.length ? expectedParts(rc)
        : expectedQty(rc) > EPS ? this.handedOver(rc) : [];
      this.arrivals.set(rc.id, parts2);
      for (const [day, q] of parts2) {
        const d = this.available(rc, day);
        st.supplies.push({ kind: "receipt", id: rc.id, date: d, qty: q, avail_date: d, fixed: rc.scheduled, segment: rc.sales_order });
      }
    }
    // what the firm orders still draw from stock: components, or goods at a transfer's origin
    for (const [rc, rv] of this.reservedAt.get(node) ?? []) {
      this.addReq(node, { id: `RV:${rc.id}:${rv.location}:${rv.product}`, location: rv.location, product: rv.product,
        date: Math.max(rv.date, this.start), qty: rv.qty, kind: rv.location !== rc.location ? "transfer" : "dependent",
        parent_order: rc.id, priority: 5, urgent: this.urgencyOf(rc), consumed_forecast: 0, past_due: rv.date < this.start });
    }
    for (const r of came) st.reqs.push(r);
    for (const s of brought) st.supplies.push(s);
  }

  /** What stock should not fall below on a day: safety stock, a target or the reorder point. */
  private keptOn(st: State, lp: State["lp"], mto: boolean, day: Day): number {
    const bi = this.b.indexOf(day);
    const ss = mto || (this.way.refilled && day < (this.way.refilled.get(nodeKey(st.lp.location, st.lp.product)) ?? 0)) ? 0 : bi >= 0 && bi < this.b.length ? st.ssByBucket[bi] : 0;
    const t = Math.max(ss, mto ? 0 : targetAt(st.targets, day));
    return lp.mrp_type === "reorder_point" && lp.reorder_point !== null ? Math.max(t, lp.reorder_point) : t;
  }

  /** New work for a firm order is as urgent as for the planned one it was: as whoever runs short first without it where it goes, and like
   *  any order for stock when that only falls below what is kept in reserve. */
  private urgencyOf(rc: ScheduledReceipt): number {
    const st = this.state.get(nodeKey(rc.location, rc.product)), own = st?.supplies.find((s) => s.id === rc.id);
    if (!st || !own) return 5; // where it goes is not planned yet
    const mto = own.segment !== null, reqs = mto ? st.reqs.filter((r) => this.salesOrderOf(r) === own.segment) : st.reqs;
    const steps = [...reqs.map((r): [Day, number] => [r.date, -r.qty]), ...this.b.items.map((bk): [Day, number] => [bk.start, 0]),
      ...st.supplies.filter((s) => s.id !== rc.id && s.segment === own.segment && (s.kind !== "order" || s.date <= own.date)).map((s): [Day, number] => [s.date, s.qty])].sort((a, b) => a[0] - b[0]);
    let there = 0;
    for (const [i, [day, qty]] of steps.entries()) {
      there += qty;
      if (steps[i + 1]?.[0] === day || there >= this.keptOn(st, st.lp, mto, day) - EPS) continue;
      return there < -EPS ? Math.min(9, ...reqs.filter((r) => r.date === day).map((r) => r.urgent ?? r.priority)) : 9;
    }
    return 9;
  }

  /** A firm run hands over what it finishes each day, like the planned order it was: from the day it starts where that
   *  brings it to its date, else counted back from its date. The day a run is done is a day its goods can be used. */
  private handedOver(rc: ScheduledReceipt): Chunk[] {
    const whole: Chunk[] = [[expectedDate(rc), expectedQty(rc)]], due = expectedDate(rc);
    let ps = this.ds.productionSourceById.get(rc.source ?? "");
    if (rc.kind !== "production" || rc.start_date === null || !ps || ps.location !== rc.location || ps.product !== rc.product) return whole;
    ps = this.onItsMachines(ps, rc);
    const cal = locationCalendar(this.ds, ps.location), qty = expectedQty(rc), opt = { kind: "make", source_id: ps.id } as SupplyOption;
    const on = (out: Chunk[]) => out.map(([d, q]): Chunk => [cal.prevWorkday(grBefore(this.ds, rc.location, rc.product, d) - 1), q]);
    const fits = (out: Chunk[]) => out[out.length - 1][0] === due && out[0][0] >= rc.start_date!;
    try {
      const at = [...(rc.start_date >= this.start ? [{ start: rc.start_date }] : []), { available: grAfter(this.ds, rc.location, rc.product, cal.nextWorkday(due + 1)) }];
      for (const by of at) {
        const out = on(this.outputOf(opt, qty, scheduleMake(this.ds, ps, qty, by)));
        if (fits(out)) return out;
      }
    } catch (e) {
      if (!(e instanceof NoWorkingTime)) throw e;
    }
    return whole;
  }

  /** The routing with the machines the order was given. */
  private onItsMachines(ps: ProductionSource, rc: ScheduledReceipt): ProductionSource {
    return { ...ps, operations: ps.operations.map((op) => this.ds.resourceById.has(rc.step_resources[String(op.seq)])
      ? { ...op, resource: rc.step_resources[String(op.seq)] } : op) };
  }

  /** A released production order still to finish occupies its machines like a planned order would. */
  private firmLoad(rc: ScheduledReceipt): void {
    let ps = this.ds.productionSourceById.get(rc.source ?? "");
    if (rc.kind !== "production" || !ps || ps.location !== rc.location || ps.product !== rc.product) return;
    ps = this.onItsMachines(ps, rc);
    let sch: Schedule;
    try {
      sch = rc.start_date !== null && rc.start_date >= this.start
        ? scheduleMake(this.ds, ps, rc.qty, { start: rc.start_date })
        : scheduleMake(this.ds, ps, rc.qty, { available: this.receiptDate(rc) });
    } catch (e) {
      if (!(e instanceof NoWorkingTime)) throw e;
      this.exc("FIRM_NO_WORKING_TIME", "error", e.message, { node: nodeKey(rc.location, rc.product), order: rc.id });
      return;
    }
    for (const w of sch.ops) this.loadStep(w, rc.id, rc.product, true);
  }

  private receiptDate(rc: ScheduledReceipt): Day {
    return this.available(rc, expectedDate(rc));
  }
  /** The day goods that can be used on `day` come in. What a run finishes that evening comes in then; with only a lead time, or checked first, not before. */
  private cameIn(rc: ScheduledReceipt, day: Day, out: Day = day): Day {
    return rc.kind === "production" && out < day ? locationCalendar(this.ds, rc.location).prevWorkday(grBefore(this.ds, rc.location, rc.product, day) - 1) : grBefore(this.ds, rc.location, rc.product, day);
  }
  private available(rc: ScheduledReceipt, day: Day): Day {
    return Math.max(grAfter(this.ds, rc.location, rc.product, day), this.start);
  }

  /** When how much of a customer's demand is wanted: a forecast day by day, an order when its sales limits let it go. */
  private wantedOn(node: Node, r: IndependentReq, days: number | null): [Day | null, number, (string | null)?][] {
    if (r.kind === "forecast") return this.split(node, r.date, r.qty, days);
    return this.inParts.get(r.source_ref)?.map((p) => [p.heldBy ? p.on : r.date, p.qty, p.heldBy]) ?? [[r.date, r.qty]];
  }
  /** Spread a period forecast evenly over the working days of its window. */
  private split(node: Node, d: Day, qty: number, periodDays: number | null): [Day, number][] {
    if (!periodDays || periodDays <= 1) return [[d, qty]];
    const cal = locationCalendar(this.ds, nodeLoc(node));
    const days: Day[] = [];
    for (let k = 0; k < periodDays; k++) if (cal.isWorkday(d + k)) days.push(d + k);
    return days.length ? days.map((x) => [x, qty / days.length]) : [[d, qty]];
  }

  private addReq(node: Node, req: Req): void {
    const st = this.state.get(node)!;
    st.reqs.push(req);
    if (st.netted !== null && st.netted !== st.reqs) st.netted.push(req);
    this.reqById.set(req.id, req);
  }

  // ------------------------------------------------------------------ safety stock
  private safetyStock(node: Node, st: State): void {
    const lp = st.lp;
    const n = this.b.length;
    st.ssByBucket = Array(n).fill(0);
    const opt = this.net.options.get(node)?.[0];
    st.leadTime = opt ? nominalLeadTimeDays(this.ds, opt) : null;
    const pol = lp.safety_stock;
    if (this.isCustomer(node) || lp.strategy === "MTO" || pol.method === "none") {
      st.ssNote = pol.method === "none" ? "No safety stock is set" : lp.strategy === "MTO" ? "Made to order: nothing is kept in reserve" : "Nothing is kept in reserve here";
      return;
    }
    if (pol.method === "fixed") {
      st.ssByBucket.fill(pol.qty ?? 0);
      st.ssNote = "The number entered";
      return;
    }
    if (pol.method === "days_of_supply") {
      const days = pol.days ?? 0;
      st.ssByBucket = this.nextDays(st.reqs.map((r) => [r.date, r.qty]), days);
      st.ssNote = `What is needed in the next ${g(days)} days`;
      return;
    }
    // the shared network rate: a node only firm or one-off requirements draw on has no forecast error to protect
    const res = rates.policySafetyStock(this.ds, this.net, node, {
      meanDaily: this.flow.mean.get(node) ?? 0, leadTime: st.leadTime || 0,
      leadTimeStd: pol.lead_time_std_days ?? (opt ? leadTimeStdDays(this.ds, opt) : 0),
      unitValue: this.val.unitValue.get(node) ?? 0, daysPerBucket: rates.bucketDays(this.ds, n),
    });
    st.ssByBucket.fill(this.ds.whole(nodeProd(node)) ? Math.ceil(res.qty - 1e-9) : res.qty);
    st.ssNote = res.note;
  }

  /** Mean daily demand for lot sizing; a node only firm orders draw on falls back to its own requirements. */
  private rate(node: Node, st: State): number {
    const r = this.flow.mean.get(node) ?? 0;
    return r > EPS ? r : sum(st.reqs, (x) => x.qty) / this.ds.settings.horizon_days;
  }

  // ------------------------------------------------------------------ netting
  /** Plan a node: what is needed against what is there and to come, day by day, and an order for each shortage. */
  private planNode(node: Node): void {
    const ds = this.ds;
    const st = this.state.get(node)!;
    let lp = st.lp;
    const direct = lp.direct_production && !this.isCustomer(node);
    if (direct) { // made for each order that needs it, never from stock, lot-for-lot
      lp = st.lp = { ...lp, strategy: "MTO", safety_stock: { ...lp.safety_stock, method: "none", review_period_days: 0 } };
    }
    if (lp.strategy === "ASSEMBLY") this.consumeByParents(node, st);
    this.safetyStock(node, st);
    const mto = lp.strategy === "MTO";
    const onhand = this.isCustomer(node) || direct ? 0 : lp.on_hand;
    const disc = lp.discontinued_on !== null && lp.follow_up ? lp.discontinued_on : null;
    const own = { fixed: false, segment: null };
    if (onhand > 0) {
      st.supplies.unshift({ ...own, kind: "on_hand", id: `OH:${nodeLoc(node)}:${nodeProd(node)}`, date: this.start, qty: onhand, avail_date: this.start });
    }
    if (!this.isCustomer(node)) {
      for (const os of lp.order_stock) {
        if (os.qty <= EPS) continue;
        st.supplies.unshift({ ...own, segment: os.order, kind: "on_hand", id: `OS:${nodeLoc(node)}:${nodeProd(node)}:${os.order}`,
          date: this.start, qty: os.qty, avail_date: this.start });
      }
    }
    const netted = this.segments(node, st), shelf = this.shelfLeft(node), uses = shelf !== null || this.expiring.has(node) ? this.usesOfReqs(netted) : [];
    const { barred, served } = this.expiry(node, st, onhand, uses);
    this.tooOld(node, st);
    if (lp.mrp_type === "none") return this.peg(node, st);
    if (lp.mrp_type === "ddmrp" && !mto && disc === null) {
      const buf = this.buffer(node);
      if (buf) {
        this.planDdmrp(node, st, buf, onhand, barred);
        return this.peg(node, st);
      }
    }
    const reqs = [...netted].sort((a, b) => a.date - b.date || a.priority - b.priority || this.tie(a, b));
    const receipts = st.supplies.filter((s) => (s.kind === "receipt" || s.kind === "co_product") && s.segment === null)
      .sort((a, b) => a.date - b.date);
    // the buffer is checked where requirements fall, buckets start and targets are set, never on a date where only
    // a receipt lands
    const checks = new Set<Day>([...reqs.map((r) => r.date), ...this.b.items.map((bk) => bk.start),
      ...st.targets.filter(([t]) => t >= this.start && t < this.b.end).map(([t]) => t)]);
    const dates = [...new Set([...checks, ...receipts.map((s) => s.date), ...barred.map(([t]) => t).filter((t) => t < this.b.end)])].sort((a, b) => a - b);
    const reqOn = new Map<Day, number>();
    for (const r of reqs) add(reqOn, r.date, r.qty);
    const recOn = new Map<Day, number>();
    for (const s of receipts) add(recOn, s.date, s.qty);
    // make to order still uses free stock first
    let avail = onhand;
    let eoqQty: number | null = null;
    if (lp.lot_sizing.policy === "EOQ") {
      eoqQty = rates.eoqQty(ds, this.net, node, this.rate(node, st), this.val.unitValue.get(node) ?? 0);
      if (eoqQty === null) {
        this.exc("EOQ_FALLBACK", "info", "No economic order quantity can be worked out: it needs an ordering cost, a unit value and demand. Each order is for just what is needed.", { node });
      }
    }
    let fresh: Shelf | null = null;
    const takes = new Map<Day, Use[]>(), comesWith = new Map<Day, [Day, number][]>();
    if (shelf !== null) {
      // stock without batch records counts as made on the planning start
      const tracked = this.tracked(node);
      fresh = new Shelf();
      if (!tracked && onhand > 0) fresh.add(this.start + shelf, onhand, "");
      uses.forEach((u) => {
        const qty = u.qty - (tracked ? served.get(u) ?? 0 : 0);
        if (qty > EPS) takes.set(u.day, [...(takes.get(u.day) ?? []), { ...u, qty }]);
      });
      for (const s of receipts) comesWith.set(s.date, [...(comesWith.get(s.date) ?? []), ...this.goodOf(node, s)]);
    }
    for (const [d, q] of barred) add(reqOn, d, q); // there, but not good for long enough for who asked
    const thresholds = new Map<Day, number>();
    // firming types 2 and 4: nothing new inside the fence; what is short there waits for the first check beyond it
    const fence = fenceEnd(ds, node, lp);
    const hold = fence !== null && (lp.firming_type === 2 || lp.firming_type === 4) ? fence : null;
    const held: [Day, number][] = [];
    const thresholdOn = (day: Day) => this.keptOn(st, lp, mto, day);
    // periodic review (R, s, Q) or (R, s, S): a reorder point with a review period orders on review days only
    const periodic = !mto && lp.mrp_type === "reorder_point" && lp.reorder_point !== null &&
      lp.safety_stock.review_period_days >= 0.5;

    for (const d of dates) {
      if (fresh) {
        for (const { last, qty: q, what } of fresh.expire(d)) {
          avail -= q;
          this.lotExpires(node, st, last, q, what, this.shelf(node)!);
        }
        let came = recOn.get(d) ?? 0;
        for (const [last, q] of comesWith.get(d) ?? []) {
          fresh.add(last, Math.min(q, came), "the firm orders due then");
          came -= Math.min(q, came);
        }
        const no = fresh.day(takes.get(d) ?? []);
        if (fresh.passed) st.barred = true;
        if (no > EPS) {
          add(reqOn, d, no);
          add(reqOn, d + 1, -no);
          if (!dates.includes(d + 1)) dates.splice(after(dates, d), 0, d + 1);
        }
      }
      avail += (recOn.get(d) ?? 0) - (reqOn.get(d) ?? 0);
      if (!checks.has(d)) continue;
      let threshold = thresholdOn(d);
      thresholds.set(d, threshold);
      if (disc !== null && d >= disc) { // discontinued: no buffer, no new supply; the follow-up takes over
        if (avail < -EPS) {
          this.followUp(node, st, d, -avail);
          avail = 0;
        }
        continue;
      }
      if (avail >= threshold - EPS) continue;
      // reschedule in: a firm receipt that lands no later than a new order could is brought in, not ordered again
      const lot = this.lot(node, lp, mto, threshold - avail, d, avail, reqOn, new Map(), eoqQty, shelf)[0];
      const { got: pulled, lots } = this.rescheduleIn(node, st, receipts, recOn, d, threshold - avail, lot, fresh?.owedUntil(d) ?? d, avail, reqOn);
      avail += pulled;
      if (fresh && pulled > EPS) {
        const was = fresh.useless();
        for (const [from, last, q] of lots) {
          const rest = comesWith.get(from)!, at = rest.findIndex((x) => x[0] === last && Math.abs(x[1] - q) < EPS);
          if (at >= 0) rest.splice(at, 1);
          fresh.add(last, q, "the firm orders brought forward");
        }
        const no = fresh.useless() - was; // brought in for one of them, and too old for another
        if (no > EPS) {
          avail -= no;
          add(reqOn, d + 1, -no);
          if (!dates.includes(d + 1)) dates.splice(after(dates, d), 0, d + 1);
        }
      }
      if (avail >= threshold - EPS) continue;
      if (hold !== null && d < hold) {
        held.push([d, threshold - avail]);
        continue;
      }
      let shortage = threshold - avail;
      // safety time: the receipt is planned this many working days early
      let need = lp.safety_time_days
        ? Math.max(this.start, locationCalendar(ds, nodeLoc(node)).addWorkdays(d, -lp.safety_time_days)) : d;
      let there = avail;
      const slot = periodic ? this.review(node, lp, need, shortage) : null;
      if (slot) {
        // the order is placed on the last review day it can still arrive from and covers until the next one's can
        const [review, arrive, upto] = slot;
        let run = avail;
        for (let i = after(dates, d); i < dates.length && dates[i] < upto; i++) {
          const dd = dates[i];
          run += (recOn.get(dd) ?? 0) - (reqOn.get(dd) ?? 0);
          if (checks.has(dd)) shortage = Math.max(shortage, thresholdOn(dd) - run);
        }
        if (arrive > need) {
          this.exc("REVIEW_LATE", "warning", `${f1(shortage)} needed ${toIso(need)}; the first review that can order it is ` +
            `${toIso(review)} and its order arrives ${toIso(arrive)}: order now, outside the review, or set a shorter ` +
            "review period", { node, when: need, qty: shortage });
        }
        need = arrive;
        const [lo, hi, sign] = arrive <= d ? [arrive, d, 1] : [d, arrive, -1];
        let moved = 0;
        for (let i = after(dates, lo); i < after(dates, hi); i++) moved += (reqOn.get(dates[i]) ?? 0) - (recOn.get(dates[i]) ?? 0);
        there = avail + sign * moved;
      }
      const [qty, gap] = this.lot(node, lp, mto, shortage, d, there, reqOn, recOn, eoqQty, shelf);
      const ceiling = lp.lot_sizing.policy === "MIN_MAX" && !mto ? gap : null;
      const below = Math.min(shortage, Math.max(0, -avail));
      const priority = Math.min(9, ...(below > EPS ? reqs.filter((r) => r.date === d).map((r) => r.urgent ?? r.priority) : []));
      this.asking = priority;
      const first = this.orders.length;
      // assemble to order: what orders need is its own supply, which can be assembled now; the forecast's waits
      const ordered = this.toOrder(node, lp) ? Math.min(below, qty, sum(reqs, (r) => (r.date === d ? this.orderedQty(r) : 0))) : 0;
      let got = 0;
      if (ordered > EPS) got = this.supply(node, st, ordered, need, { shortage: ordered, belowZero: ordered });
      if (qty - got > EPS) {
        got += this.supply(node, st, qty - got, need,
          { shortage: Math.max(0, shortage - got), ceiling: ceiling === null ? null : ceiling - got, belowZero: Math.max(0, below - got) });
      }
      avail += got;
      if (fresh) {
        for (const o of this.orders.slice(first)) {
          const last = o.available_date + (o.kind === "transfer" ? shelf! : this.shelf(node)!);
          fresh.add(last, o.qty, o.id);
          st.supplies.find((s) => s.id === o.id && s.kind === "order")!.last = last;
        }
      }
    }
    if (held.length) {
      const worst = Math.max(...held.map(([, q]) => q));
      this.exc("FENCE_SHORTAGE", "warning", `${f1(worst)} short inside the planning time fence (to ${toIso(hold!)}), first ` +
        `on ${toIso(held[0][0])}: firming type ${lp.firming_type} plans no new order there. Firm one by hand or bring a ` +
        "firm order in; beyond the fence the plan covers it", { node, when: held[0][0], qty: worst });
    }
    if (disc === null) this.rescheduleOut(node, st, thresholds, netted);
    this.peg(node, st);
  }

  private buffer(node: Node): Buffer | undefined {
    if (!this.buffers) {
      const only = new Set(this.net.order.filter((n) => this.ds.planningLp(n).mrp_type === "ddmrp"));
      this.buffers = sizeAll(this.ds, this.net, this.flow, only);
    }
    return this.buffers.get(node);
  }

  /** MRP type ddmrp: whenever the net flow position is at or under the top of yellow, order up to the top of green. */
  private planDdmrp(node: Node, st: State, b: Buffer, onhand: number, barred: [Day, number][]): void {
    st.ssByBucket = Array(this.b.length).fill(b.tor);
    st.ssNote = `DDMRP buffer: red to ${f1(b.tor)}, yellow to ${f1(b.toy)}, green to ${f1(b.tog)} (ADU ` +
      `${b.adu.toFixed(2)} a day over a decoupled lead time of ${g(b.dlt)} d)`;
    const reqs = [...st.reqs].sort((a, c) => a.date - c.date || a.priority - c.priority || this.tie(a, c));
    const reqOn = new Map<Day, number>();
    for (const r of reqs) add(reqOn, r.date, r.qty);
    for (const [d, q] of barred) add(reqOn, d, q);
    const window = Math.max(1, Math.ceil(b.dlt - EPS));
    const spikes = reqs.filter((r) => r.qty > this.ds.inventory.spike_factor * b.tor + EPS);
    const checks = [...new Set([...reqs.map((r) => r.date), ...this.b.items.map((bk) => bk.start),
      ...spikes.map((r) => r.date - window + 1)])].filter((d) => d >= this.start && d < this.b.end).sort((a, c) => a - c);
    let supply = onhand + sum(st.supplies.filter((s) => s.kind === "receipt" || s.kind === "co_product"), (s) => s.qty);
    const days = [...reqOn.keys()].sort((a, c) => a - c);
    const cum: number[] = [];
    days.reduce((s, d) => (cum.push(s + reqOn.get(d)!), s + reqOn.get(d)!), 0);
    let first: [number, number, string[]] | null = null;
    for (const d of checks) {
      const k = after(days, d);
      const due = k ? cum[k - 1] : 0; // due by d, what fell due before the start included
      const nfp = supply - due - sum(spikes, (r) => (d < r.date && r.date < d + window ? r.qty : 0));
      let made: string[] = [];
      let q = b.tog - nfp;
      if (nfp <= b.toy + EPS && q > EPS) {
        const opt = this.choose(node, d, q);
        const need = opt ? schedule(this.ds, opt, q, { start: d }).available_date : d;
        this.asking = 9;
        const n = this.orders.length;
        q = this.supply(node, st, q, need, { shortage: q, belowZero: 0 });
        supply += q;
        made = this.orders.slice(n).map((o) => o.id);
      }
      first ??= [nfp, made.length ? q : b.tog - nfp, made];
    }
    if (!first) return;
    const [nfp, q, made] = first;
    const what = made.length ? ` (${made.join(", ")})` : "";
    if (nfp <= b.tor + EPS) {
      this.exc("BUFFER_RED", "warning", `Buffer in red: the net flow position ${f1(nfp)} is at or under the top of red ` +
        `(${f1(b.tor)}). Order ${f1(q)} today${what} and expedite the open supply`, { node, when: this.start, qty: q, order: made[0] });
    } else if (nfp <= b.toy + EPS) {
      this.exc("BUFFER_YELLOW", "warning", `Buffer in yellow: the net flow position ${f1(nfp)} is at or under the top of ` +
        `yellow (${f1(b.toy)}). Order ${f1(q)} today${what} to bring it back to the top of green (${f1(b.tog)})`,
        { node, when: this.start, qty: q, order: made[0] });
    }
  }

  /** The sales order a requirement serves: its own, or the one a delivery to a customer draws for. */

  /** Assembled to order here; a customer's place goes by the place that supplies it. */
  private toOrder(node: Node, lp: LocationProduct): boolean {
    return (this.isCustomer(node) ? this.ds.demandLp(node) : lp).strategy === "ATO";
  }
  /** Needed for a forecast alone: its own, or that of a delivery that waits for an order. */
  private forForecast(r: Req): boolean {
    return r.kind === "forecast" || (r.kind === "transfer" && this.orderById.get(r.parent_order ?? "")?.convertible === false);
  }
  /** How much of it can be made or sent on without waiting for an order: what customers ordered, and all that a delivery which
   *  can start takes along, or that one would leave with less than it carries. */
  private orderedQty(r: Req): number {
    if (r.kind === "sales_order" || this.salesOrderOf(r) !== null) return r.qty;
    return r.kind === "transfer" && this.orderById.get(r.parent_order ?? "")?.convertible ? r.qty : 0;
  }

  private salesOrderOf(r: Req): string | null {
    if (r.kind === "sales_order") return r.id.replace(/^D:/, "").split("~")[0];
    const o = this.orderById.get(r.parent_order ?? "");
    if (!o || o.kind !== "transfer") return null;
    if (o.sales_order !== null) return o.sales_order;
    const found = new Set<string | null>();
    for (const p of this.pegsOfSupply.get(o.id) ?? []) {
      const req = this.reqById.get(p.requirement_id);
      if (req) found.add(this.salesOrderOf(req));
    }
    return found.size === 1 ? [...found][0] : null;
  }

  /** ASSEMBLY: what the parents need uses up the assembly's forecast, so it is planned once; first what a week closed
   *  within reach has left of its own, as customers' orders do. */
  private consumeByParents(node: Node, st: State): void {
    const deps = st.reqs.filter((r) => r.kind === "dependent" && r.parent_order !== null && r.qty > EPS)
      .sort((a, b) => a.date - b.date || cmp(a.id, b.id));
    if (!deps.length || !st.forecasts.length) return;
    const byId = new Map(st.reqs.map((r) => [r.id, r]));
    const cap = new Map(st.forecasts.map(([fid, , , ids]) => [fid, sum(ids, (x) => byId.get(x)?.qty ?? 0)]));
    const over = (this.unused.get(node) ?? []).map(([first, days, left], i): [string, Day, number] => (cap.set(`P:${i}`, left), [`P:${i}`, first, days]));
    const fcs = [...over, ...st.forecasts.map(([fid, first, days]) => [fid, first, days] as [string, Day, number])]
      .sort((a, b) => a[1] - b[1] || cmp(a[0], b[0]));
    const took = consume(fcs, cap, deps.map((r) => [r.date, r.qty]), st.lp.consumption_backward_days, st.lp.consumption_forward_days);
    const gone = new Set<string>();
    for (const [fid, , , ids] of st.forecasts) {
      const t = took.get(fid) ?? 0;
      if (t <= EPS || cap.get(fid)! <= EPS) continue;
      const keep = Math.max(0, 1 - t / cap.get(fid)!);
      for (const x of ids) {
        const req = byId.get(x);
        if (!req) continue;
        req.qty *= keep;
        if (req.qty <= EPS) gone.add(x);
      }
      const head = byId.get(ids[0]);
      if (head) head.consumed_forecast += t;
    }
    if (!gone.size) return;
    st.reqs = st.reqs.filter((r) => !gone.has(r.id));
    for (const x of gone) this.reqById.delete(x);
  }

  /** Stock and firm orders held for a sales order go to that order alone, first. Returns the requirements the free
   *  supply is netted against. */
  private segments(node: Node, st: State): Req[] {
    const held = new Map<string, Supply[]>();
    for (const sp of st.supplies) {
      if (sp.segment === null) continue;
      if (!held.has(sp.segment)) held.set(sp.segment, []);
      held.get(sp.segment)!.push(sp);
    }
    st.netted = [...st.reqs];
    if (!held.size) return st.netted;
    const byOrder = new Map<string, Req[]>();
    for (const r of st.reqs) {
      const so = this.salesOrderOf(r);
      if (so === null || !held.has(so)) continue;
      if (!byOrder.has(so)) byOrder.set(so, []);
      byOrder.get(so)!.push(r);
    }
    const cut = new Map<string, number>();
    for (const so of [...held.keys()].sort(cmp)) {
      const sups = held.get(so)!.sort((a, b) => a.date - b.date || +(a.kind !== "on_hand") - +(b.kind !== "on_hand") || cmp(a.id, b.id));
      const left = sups.map((x) => x.qty);
      let i = 0;
      const late = new Map<string, [Supply, Req]>();
      for (const r of (byOrder.get(so) ?? []).sort((a, b) => a.date - b.date || cmp(a.id, b.id))) {
        let need = r.qty;
        while (need > EPS && i < sups.length) {
          const take = Math.min(need, left[i]);
          if (take > EPS) {
            st.fixed.push([sups[i], r.id, take]);
            add(cut, r.id, take);
            left[i] -= take;
            need -= take;
            if (sups[i].date > r.date && !late.has(sups[i].id)) late.set(sups[i].id, [sups[i], r]);
          }
          if (left[i] <= EPS) i++;
        }
      }
      for (const [sp, r] of late.values()) {
        this.exc("RESCHEDULE_IN", "warning", `${sp.id}: arrives ${toIso(sp.date)} but ${so}, the sales order it is held for, ` +
          `needs it ${toIso(r.date)}; expedite it by ${sp.date - r.date} d (it is that order's, so nothing else is planned ` +
          "for it)", { node, order: sp.id, when: r.date, qty: sp.qty });
      }
      const spare = left.reduce((s, x) => s + x, 0);
      if (spare > EPS) {
        const what = [...new Set(sups.filter((_, k) => left[k] > EPS).map((sp) => (sp.kind === "receipt" ? sp.id : "stock")))].join(", ");
        this.exc("ORDER_STOCK_LEFT", "warning", `${f1(spare)} held for ${so} (${what}) that ${so} no longer needs: no other ` +
          "order may use it. Move it to free stock, or change or cancel the order it came on", { node, when: this.start, qty: spare });
      }
    }
    const out: Req[] = [];
    for (const r of st.reqs) {
      const q = r.qty - (cut.get(r.id) ?? 0);
      if (q > EPS) out.push(q >= r.qty - EPS ? r : { ...r, qty: q });
    }
    st.netted = out;
    return out;
  }

  /** A firm receipt the plan does not need on its date: not needed at all, or first needed much later. */
  private rescheduleOut(node: Node, st: State, thresholds: Map<Day, number>, reqs: Req[]): void {
    const tolerance = st.lp.reschedule_out_tolerance_days ?? this.ds.settings.reschedule_out_tolerance_days;
    const firm = st.supplies.filter((s) => s.kind === "receipt" && s.segment === null).sort((a, b) => a.date - b.date || cmp(a.id, b.id));
    if (!firm.length || !thresholds.size) return;
    const others = st.supplies.filter((s) => s.kind !== "receipt" && s.segment === null);
    const outReq = new Map<Day, number>();
    for (const r of reqs) add(outReq, r.date, r.qty);
    firm.forEach((rc, k) => {
      const inflow = new Map<Day, number>();
      for (const s of [...others, ...firm.slice(0, k)]) add(inflow, s.date, s.qty);
      let avail = 0;
      let needed: Day | null = null;
      for (const d of [...new Set([...thresholds.keys(), ...inflow.keys(), ...outReq.keys()])].sort((a, b) => a - b)) {
        avail += (inflow.get(d) ?? 0) - (outReq.get(d) ?? 0);
        const t = thresholds.get(d);
        if (t !== undefined && avail < t - EPS) {
          needed = d;
          break;
        }
      }
      if (needed === null) {
        this.exc("RECEIPT_NOT_NEEDED", "warning", `${rc.id}: ${f1(rc.qty)} arrive ${toIso(rc.date)} but nothing needs them ` +
          "before the planning horizon ends: cancel or push it out (or pull it in in place of a new order)",
          { node, order: rc.id, when: rc.date, qty: rc.qty });
      } else if (needed - rc.date > tolerance + EPS) {
        this.exc("RESCHEDULE_OUT", "warning", `${rc.id}: arrives ${toIso(rc.date)} but is first needed ${toIso(needed)}; push ` +
          `it out by ${needed - rc.date} d`, { node, order: rc.id, when: needed, qty: rc.qty });
      }
    });
  }

  private get expiring(): Map<Node, Lot[]> {
    return (this.expiringMemo ??= expiringLots(this.ds));
  }

  /** Batch stock the requirements will not use before it expires is gone the day after: a requirement of its own. */
  private expiry(node: Node, st: State, onhand: number, uses: Use[]): Pick<ReturnType<typeof spoilage>, "barred" | "served"> {
    const lots = this.expiring.get(node) ?? [], coming = lots.length && this.shelfLeft(node) !== null ? st.supplies.filter((s) => (s.kind === "receipt" || s.kind === "co_product") && s.segment === null)
      .flatMap((s) => this.goodOf(node, s).map(([last, q]): [Day, Day, number] => [s.date, last, q])) : [], out = spoilage(lots, onhand, uses, coming);
    if (!lots.length) return out;
    st.barred = out.barred.length > 0 || out.gone.length > 0 || out.passed;
    for (let [day, q, batch] of out.gone) {
      if (day >= this.b.end) continue;
      day = Math.max(day, this.start);
      this.addReq(node, this.expiryReq(node, `EXP:${nodeLoc(node)}:${nodeProd(node)}:${batch}`, day, q));
      this.exc("STOCK_EXPIRES", "warning", `${f1(q)} of batch ${batch} expire unused on ${toIso(day - 1)}`, { node, when: day, qty: q });
    }
    return out;
  }
  /** What a firm order brings after its last day of use is no use to anybody: nothing is planned on it. */
  private tooOld(node: Node, st: State): void {
    for (const s of st.supplies) {
      if (s.kind !== "receipt" || !this.lots(s).some(([last]) => last < s.date)) continue;
      const old = this.lastsOf(node, s).filter(([last]) => last < s.date), qty = sum(old, (x) => x[1]);
      if (qty <= EPS) continue;
      st.barred = true;
      if (s.segment !== null || s.date >= this.b.end) continue;
      this.addReq(node, this.expiryReq(node, `EXP:${nodeLoc(node)}:${nodeProd(node)}:${s.id}`, s.date, qty));
      this.exc("LOT_EXPIRES", "warning", `${f1(qty)} of ${s.id} arrive ${toIso(s.date)}, after their last day ${toIso(old[0][0])}: ` +
        "too old to use, so the plan does not count on them", { node, order: s.id, when: s.date, qty });
    }
  }
  private lots(s: Supply): [Day, number][] {
    return (this.sent ??= underWay(this.ds)).get(s.id) ?? [];
  }
  /** What of a firm order is still good when it comes, by its last day. */
  private goodOf(node: Node, s: Supply): [Day, number][] {
    return this.lastsOf(node, s).filter(([last]) => last >= s.date);
  }
  /** Are batches kept for this place's stock? What has none then came before they were, and has no date. */
  private trackedAt: Set<Node> | null = null;
  private tracked(node: Node): boolean {
    return (this.trackedAt ??= new Set(this.ds.movements.filter((m) => m.batch).map((m) => nodeKey(m.location, m.product)))).has(node);
  }
  private sent: Map<string, [Day, number][]> | null = null;
  /** What a firm order brings by its last day of use, counted from the day it comes and not the day it is wished for: goods that have
   *  a batch already keep the day it has. */
  private lastsOf(node: Node, s: Supply): [Day, number][] {
    const rc = this.firm.get(s.id), last = s.avail_date + ((rc?.kind === "transfer" ? this.shelfLeft(node) : this.shelf(node)) ?? Infinity);
    const out: [Day, number][] = [];
    let left = s.qty;
    for (const [to, q] of this.lots(s)) {
      if (left > EPS) out.push([to, Math.min(q, left)]);
      left -= Math.min(q, left);
    }
    if (left > EPS) out.push([last, left]);
    s.last = out[0]?.[0] ?? last;
    return out;
  }

  private expiryReq(node: Node, id: string, date: Day, qty: number): Req {
    return { id, location: nodeLoc(node), product: nodeProd(node), date, qty, kind: "expiry", parent_order: null,
      priority: 9, consumed_forecast: 0, past_due: false };
  }

  /** A discontinued product's uncovered requirement goes to its follow-up at the same place. */
  private followUp(node: Node, st: State, d: Day, qty: number): void {
    const follow = st.lp.follow_up!;
    const fnode = nodeKey(nodeLoc(node), follow);
    if (!this.state.has(fnode)) {
      this.exc("NO_VALID_SOURCE", "error", `Discontinued; its follow-up ${follow} is not planned here`, { node, when: d, qty });
      return;
    }
    const n = st.supplies.filter((s) => s.kind === "follow_up").length + 1;
    const rid = `FU:${nodeLoc(node)}:${nodeProd(node)}:${n}`;
    this.addReq(fnode, { id: rid, location: nodeLoc(node), product: follow, date: d, qty, kind: "dependent",
      parent_order: null, priority: 5, consumed_forecast: 0, past_due: false });
    st.supplies.push({ kind: "follow_up", id: rid, date: d, qty, avail_date: d, fixed: false, segment: null });
    if (n === 1) {
      this.exc("FOLLOW_UP", "info", `Discontinued from ${toIso(st.lp.discontinued_on!)}: ${follow} takes over from ${toIso(d)}, ` +
        "once its stock is used up", { node, when: d, qty });
    }
  }

  /** A lot that the requirements will not use up before its last day: what is left is gone the day after. */
  private lotExpires(node: Node, _st: State, last: Day, qty: number, what: string, shelf: number): void {
    const day = last + 1;
    if (day >= this.b.end) return;
    const prefix = `EXP:${nodeLoc(node)}:${nodeProd(node)}:+`;
    let n = 1;
    while (this.reqById.has(prefix + n)) n++;
    const r = this.expiryReq(node, prefix + n, day, qty), order = this.orderById.has(what) ? what : undefined;
    this.addReq(node, r);
    const say = (q: number) => (!what ? `${f1(q)} of the stock on hand passes its ${shelf} days' shelf life unused on ${toIso(last)}. It has no batch date, so it is counted from the planning start`
      : `${f1(q)} of ${what} would expire unused on ${toIso(last)}: ` + (order ? `the lot is more than ${Number.isFinite(shelf) ? `${shelf} days' use` : "is used by then"} (a smaller fixed batch, minimum or rounding avoids it)` : "more comes than is needed by then"));
    this.exc(what ? "LOT_EXPIRES" : "STOCK_EXPIRES", "warning", say(qty), { node, order, when: day, qty });
    this.wasted.set(r.id, { e: this.exceptions.at(-1)!, say });
  }

  /** The lot a shortage on d is ordered in, and the room left to the maximum stock. */
  private lot(node: Node, lp: LocationProduct, mto: boolean, shortage: number, d: Day, avail: number, reqOn: Map<Day, number>,
    recOn: Map<Day, number>, eoqQty: number | null, shelf: number | null): [number, number | null] {
    const ls = lp.lot_sizing;
    const keeps = shelf ? d + shelf + 1 : null;
    const between = (m: Map<Day, number>, end: Day) => {
      let s = 0;
      for (const [dd, q] of m) if (d < dd && dd < end) s += q;
      return s;
    };
    let window = 0;
    if (ls.policy === "POQ" && !mto) {
      const end = Math.min(this.b.indexOf(d) + (ls.periods || 1), this.b.length);
      let we = end < this.b.length ? this.b.items[end].start : this.b.end;
      if (keeps !== null) we = Math.min(we, keeps);
      we = this.shortLived(node, d, we, shortage);
      window = Math.max(0, between(reqOn, we) - between(recOn, we));
      const days = keeps !== null && window > EPS ? this.daysOf(node, d, shortage + window) : 0;
      if (days && we > keeps! - days) (we = this.keepsTill(d, we, shortage, shelf!, reqOn, (qty) => this.daysOf(node, d, qty)), window = Math.max(0, between(reqOn, we) - between(recOn, we)));
    } else if (DYNAMIC.has(ls.policy) && !mto) {
      window = this.dynamicWindow(node, lp, d, shortage, reqOn, recOn, keeps);
    }
    const gap = lp.max_stock !== null ? lp.max_stock - avail : null;
    if (mto) return [shortage, gap];
    let q = baseLot(ls, shortage, { windowRequirements: window, maxStockGap: gap, eoqQty });
    if (keeps !== null && (ls.policy === "EOQ" || ls.policy === "MIN_MAX") && q > shortage + EPS) {
      const usable = Math.max(0, between(reqOn, keeps) - between(recOn, keeps));
      q = Math.max(shortage, Math.min(q, shortage + usable));
    }
    return [q, gap];
  }

  /** A run of several days ends before the customer whose first piece, made for him after those of the ones before, would be too old for him. */
  private keepsTill(d: Day, end: Day, shortage: number, shelf: number, reqOn: Map<Day, number>, daysOf: (qty: number) => number): Day {
    const list = [[d, shortage], ...[...reqOn].filter(([on]) => on > d && on < end)].sort((a, b) => a[0] - b[0]);
    for (let n = 1, all = shortage; n < list.length; n++) {
      const days = daysOf((all += list[n][1]));
      for (let i = n, q = 0; i > 0; i--) if (list[i][0] > d - Math.ceil((days * (q += list[i][1])) / all) + shelf) return list[n][0];
    }
    return end;
  }
  /** The days from the first piece of a run to its last. */
  private daysOf(node: Node, d: Day, qty: number): number {
    const opt = this.choose(node, d, qty);
    if (opt?.kind !== "make") return 0;
    const { start_date, available_date } = schedule(this.ds, opt, qty, { available: d });
    return available_date - start_date;
  }
  /** A load for several days ends where goods that don't keep long can still come along: sent before they are there, it takes
   *  others, and they go to waste. (What keeps for as many days again finds a use later.) */
  private shortLived(node: Node, d: Day, end: Day, qty: number): Day {
    const options = this.net.options.get(node) ?? [];
    if (!options.some((o) => o.kind === "transfer" && this.comingAt(o.upstream[0]).length)) return end;
    const opt = this.choose(node, d, qty);
    if (opt?.kind !== "transfer") return end;
    return Math.min(end, ...this.comingAt(opt.upstream[0]).filter(([, last]) => last < end + (end - this.b.items[this.b.indexOf(d)].start))
      .map(([on, last]) => ({ there: schedule(this.ds, opt, qty, { start: on }).available_date, last })).filter((x) => x.there > d && x.there <= x.last).map((x) => x.there));
  }
  private comingMemo: Map<Node, [Day, Day][]> | null = null;
  /** The firm orders that bring goods with a last day to a place: when they come, and that day. */
  private comingAt(node: Node): [Day, Day][] {
    this.comingMemo ??= new Map([...group([...this.firm.values()].filter((rc) => rc.location), (rc) => nodeKey(rc.location, rc.product))]
      .map(([at, list]) => [at, list.flatMap((rc) => { const date = Math.max(this.start, rc.due_date); return this.lastsOf(at, { id: rc.id, date, qty: rc.qty } as Supply).filter(([last]) => last >= date && last < 1e9).map(([last]): [Day, Day] => [date, last]); })]));
    return this.comingMemo.get(node) ?? [];
  }

  /** The review an order needed on `need` is placed at, when it arrives, and when the next review's would. */
  private review(node: Node, lp: LocationProduct, need: Day, qty: number): [Day, Day, Day] | null {
    const opt = this.choose(node, need, qty);
    if (!opt) return null;
    const every = Math.max(1, Math.round(lp.safety_stock.review_period_days));
    const anchor = lp.safety_stock.review_from ?? REVIEW_ANCHOR;
    const first = this.start + ((((anchor - this.start) % every) + every) % every);
    const arrives = (k: number): Day | null => {
      try {
        return schedule(this.ds, opt, qty, { start: first + k * every }).available_date;
      } catch (e) {
        if (e instanceof NoWorkingTime) return null;
        throw e;
      }
    };
    const a0 = arrives(0);
    if (a0 === null) return null;
    let k = Math.max(0, Math.floor((need - first - (a0 - first)) / every));
    let a = arrives(k);
    while (k > 0 && (a === null || a > need)) a = arrives(--k);
    for (let b = arrives(k + 1); b !== null && b <= need; b = arrives(k + 1)) {
      k++;
      a = b;
    }
    if (a === null) return null;
    const b = arrives(k + 1);
    return [first + k * every, a, b ?? a + every];
  }

  /** What a lot also covers under part-period balancing, least unit cost or Groff. */
  private dynamicWindow(node: Node, lp: LocationProduct, d: Day, shortage: number, reqOn: Map<Day, number>,
    recOn: Map<Day, number>, keeps: Day | null): number {
    let costs = this.lotCosts.get(node);
    if (!costs) {
      const s = rates.orderingCost(this.ds, lp, this.net.options.get(node) ?? []);
      const h = ((this.val.unitValue.get(node) ?? 0) * rates.holdingRate(this.ds, lp)) / 365;
      this.lotCosts.set(node, (costs = [s, h]));
      if (s <= 0 || h <= 0) {
        this.exc("EOQ_FALLBACK", "info", "No economic lot size can be worked out: it needs an ordering cost and a unit value. Each order is for just what is needed.", { node });
      }
    }
    const [s, h] = costs;
    const bi = this.b.indexOf(d);
    const periods: [number, number][] = [];
    for (let i = Math.max(bi, 0); i < this.b.length; i++) {
      const lo = i === bi ? d : this.b.items[i].start;
      let hi = this.b.items[i].end;
      if (keeps !== null) hi = Math.min(hi, keeps);
      if (hi <= lo) break;
      const inside = (dd: Day) => (i === bi ? d < dd : lo <= dd) && dd < hi;
      let got = 0;
      let partDays = 0;
      let any = false;
      for (const [dd, q] of reqOn) {
        if (!inside(dd)) continue;
        any = true;
        got += q;
        partDays += q * (dd - d);
      }
      let came = 0;
      for (const [dd, q] of recOn) if (inside(dd)) came += q;
      periods.push([Math.max(0, got - came) + (i === bi ? shortage : 0), any && i !== bi && got > EPS ? partDays / got : lo - d]);
    }
    if (!periods.length) return 0;
    const cur = this.b.items[Math.max(bi, 0)];
    const n = dynamicPeriods(lp.lot_sizing.policy, periods, s, h, cur.end - cur.start);
    return periods[0][0] - shortage + sum(periods.slice(1, n), (x) => x[0]);
  }

  /** When a new order for `need` would be available; with `parts` counted, also when what goes into it can be there. */
  private earliestNew(node: Node, st: State, need: Day, qty: number, parts = false): Day | null {
    const excluded = new Set<string>();
    const fence = fenceEnd(this.ds, node, st.lp);
    const target = fence !== null ? Math.max(need, fence) : need;
    for (;;) {
      const opt = this.choose(node, need, qty, excluded);
      if (!opt) return null;
      try {
        let sch = schedule(this.ds, opt, qty, { available: target }), on = target;
        if (sch.start_date < this.start) on = (sch = schedule(this.ds, opt, qty, { start: this.start })).available_date;
        return parts ? on + Math.max(0, ...this.partsOf(opt, this.orderable(node, st, opt, qty), sch).map(([n, q, d]) => this.partsThere(n, q, d) - d)) : on;
      } catch (e) {
        if (!(e instanceof NoWorkingTime)) throw e;
        excluded.add(`${opt.kind}|${opt.source_id}`);
      }
    }
  }

  /** What is ordered when `qty` is wanted: the fixed lot or the smallest run, in whole packs. */
  private orderable(node: Node, st: State, opt: SupplyOption, qty: number): number {
    const ls = st.lp.lot_sizing, ps = opt.kind === "make" ? this.ds.productionSourceById.get(opt.source_id) : undefined, pu = opt.kind === "buy" ? this.ds.purchasingSourceById.get(opt.source_id) : undefined;
    const fixed = ls.policy === "FIXED" ? ls.fixed_qty ?? 0 : 0, q = Math.max(fixed ? Math.ceil(qty / fixed - 1e-9) * fixed : qty, ls.min_qty, pu?.moq ?? 0, ps?.min_lot ?? 0);
    const step = lotStep(q, { mins: [ls.min_qty, pu?.moq ?? 0, ps?.min_lot ?? 0], roundings: [pu?.rounding_qty ?? null, this.ds.whole(nodeProd(node)) ? 1 : null], maxes: [ls.max_qty], own: ls.rounding_qty }).step ?? 0;
    return step ? Math.ceil(q / step - 1e-9) * step : q;
  }
  /** How much others take of a part by a day: the orders, firm and planned, that go before, and what places that aren't planned yet will need for theirs. */
  private taken(node: Node, by: Day, depth = 0): number {
    const st = this.state.get(node)!, due = (d: Day | null) => d !== null && d <= by;
    let q = sum(st.reqs, (r) => (due(r.date) ? r.qty : 0));
    if (!this.begun.has(node)) {
      q += sum(this.reservedAt.get(node) ?? [], ([rc, rv]) => (due(rv.date) && due(this.latest(rc)) ? rv.qty : 0));
      for (const [r, days] of this.indep.get(node) ?? []) q += sum(this.wantedOn(node, r, days), ([d, n]) => (due(d) ? n : 0));
    }
    for (const c of depth > 8 ? [] : this.net.consumers.get(node) ?? []) {
      const opt = this.net.options.get(c)?.[0];
      if (this.begun.has(c) || !this.state.has(c) || !opt?.upstream.includes(node)) continue;
      const then = by + Math.ceil(nominalLeadTimeDays(this.ds, opt) ?? 0);
      const short = this.taken(c, then, depth + 1) - this.stockOf(c) - sum(this.comingTo(c), ([d, n]) => (d <= then ? n : 0));
      if (short <= EPS) continue;
      const ps = opt.kind === "make" ? this.ds.productionSourceById.get(opt.source_id)! : null;
      q += ps ? sum(needs(this.ds, ps, by, [], short), (n) => (nodeKey(n.location || ps.location, n.product) === node ? needQty(n, short) : 0)) : short;
    }
    return q;
  }
  private begun = new Set<Node>();
  private stockOf = (node: Node) => (this.isCustomer(node) ? 0 : this.state.get(node)!.lp.on_hand);
  private comingTo = (node: Node): Chunk[] => (this.receiptsAt.get(node) ?? []).flatMap((rc) => expectedParts(rc).map(([d, q]): Chunk => [this.available(rc, d), q])).sort((a, b) => a[0] - b[0]);
  /** The last day a firm run can begin and still be done when it is to be. */
  private latest(rc: ScheduledReceipt): Day {
    const had = this.latestOf.get(rc.id), ps = rc.kind === "production" ? this.ds.productionSourceById.get(rc.source ?? "") : undefined;
    if (had !== undefined) return had;
    let on = rc.start_date ?? this.start;
    try {
      if (ps) on = Math.max(on, scheduleMake(this.ds, ps, rc.qty, { available: expectedDate(rc) }).start_date);
    } catch (e) {
      if (!(e instanceof NoWorkingTime)) throw e;
    }
    this.latestOf.set(rc.id, on);
    return on;
  }
  private latestOf = new Map<string, Day>();
  /** The day that much of a part can be there: in stock or on its way and nobody else's, or ordered now. What others need before a new
   *  order for the part can be there is theirs: taken now, it would be missing then. */
  private partsThere(node: Node, qty: number, need: Day): Day {
    const st = this.state.get(node);
    if (!st) return need;
    const stock = this.stockOf(node), comes = this.comingTo(node), anew = this.earliestNew(node, st, need, qty) ?? this.b.end + 3650;
    const spare = (by: Day) => stock + sum(comes, ([d, q]) => (d <= by ? q : 0)) - this.taken(node, by) - qty;
    for (const on of [need, ...comes.map(([d]) => d).filter((d) => d > need && d < anew)]) if (spare(on) >= -EPS && spare(Math.max(on, anew)) >= -EPS) return on;
    return this.earliestNew(node, st, need, Math.max(EPS, Math.min(qty, -spare(need))), true) ?? this.b.end + 3650;
  }

  /** Bring later firm receipts forward to d (for netting) instead of planning new supply beside them: those due within
   *  the rescheduling horizon, and later ones while a new order could not arrive before them either. Their physical
   *  date is kept, so the projection still shows the delay. */
  private rescheduleIn(node: Node, st: State, receipts: Supply[], recOn: Map<Day, number>, d: Day, short: number, lot: number,
    until: Day, avail: number, reqOn: Map<Day, number>): { got: number; lots: [Day, Day, number][] } {
    let got = 0;
    const lots: [Day, Day, number][] = [], out = () => ({ got, lots });
    // only what is still good when it comes, and long enough for who is waiting, is worth bringing in
    const helps = new Map(receipts.filter((s) => s.date > d).map((s) => [s, this.goodOf(node, s).filter(([last]) => last >= until)]));
    const worth = (s: Supply) => sum(helps.get(s) ?? [], (x) => x[1]);
    const pull = (s: Supply) => {
      const q = worth(s);
      add(recOn, s.date, -q);
      for (const [last, x] of helps.get(s)!) lots.push([s.date, last, x]);
      s.date = d;
      got += q;
    };
    const expedite = (s: Supply, why: string) => {
      // one message for an order, however many days it comes on: all of it, for the first day it is needed
      const key = `${node}|${s.id}`, had = this.broughtIn.get(key), first = Math.min(d, had?.first ?? d), last = Math.max(s.date, had?.last ?? s.date), qty = worth(s) + (had?.exc.qty ?? 0);
      const exc = this.make("RESCHEDULE_IN", "warning", `${s.id}: arrives ${toIso(last)} but is needed ${toIso(first)}; expedite it by ${last - first} d (${why})`, { node, order: s.id, when: first, qty });
      if (had) Object.assign(had.exc, exc);
      else this.exceptions.push(exc);
      this.broughtIn.set(key, { exc: had?.exc ?? exc, first, last });
      pull(s);
    };
    for (const s of receipts) {
      if (got >= short - EPS) return out();
      if (!s.fixed || s.date <= d || worth(s) <= EPS) continue;
      this.exc("SCHEDULE_LATE", "warning", `${s.id}: the schedule finishes it for ${toIso(s.date)}, ${s.date - d} d after it is ` +
        `needed on ${toIso(d)}`, { node, order: s.id, when: d, qty: s.qty });
      pull(s);
    }
    if (got >= short - EPS) return out();
    const horizon = st.lp.rescheduling_horizon_days ?? this.ds.settings.rescheduling_horizon_days;
    const earliest = this.earliestNew(node, st, d, lot);
    // what was promised for this day has to be there: when a new order can still be, hoping for an earlier delivery won't do. Unless
    // what is there already is enough for it, and only what was promised for later is short
    const wanted = st.reqs.filter((r) => r.date === d), due = sum(wanted, (r) => this.keptOf(r) * r.qty);
    const promised = earliest !== null && earliest <= d && due > Math.max(0, sum(wanted, (r) => r.qty) - short) + EPS;
    // nor when one more order is needed anyway and customers run short before the day it really comes: that one can come first. A run made firm
    // from the plan says itself what it is for: meant for later it stays there, and needed by now but late, because the machines are full, it is counted
    const later = (on: Map<Day, number>) => sum([...on].filter(([x]) => x > d), (x) => x[1]), made = (this.net.options.get(node) ?? []).some((x) => x.kind === "make"), lacks = later(reqOn) - later(recOn) - avail, oneMore = lacks >= short - EPS;
    const elsewhere = (s: Supply) => lacks > EPS && (this.firm.get(s.id)?.planned_for ?? d) > d && later(reqOn) - later(recOn) + worth(s) > EPS;
    // what was made firm for this day, or for one before it, is what it waits for, however late it is: another one beside it would be for nobody
    for (const s of receipts) {
      const { planned_for: meant } = this.firm.get(s.id) ?? {};
      if (got >= short - EPS) return out();
      if (s.kind === "receipt" && s.date > d && meant != null && meant <= d && worth(s) > EPS && !elsewhere(s)) expedite(s, "it was made firm for that day, so it is brought in rather than ordered again");
    }
    const missed = (s: Supply) => {
      let there = avail + got;
      const days = [...new Set([...reqOn.keys(), ...recOn.keys()])].filter((x) => x > d && x < s.date).sort((a, b) => a - b);
      return there < -EPS || days.some((x) => (there += (recOn.get(x) ?? 0) - (reqOn.get(x) ?? 0)) < -EPS);
    };
    // without it somebody it was bought for goes short, on its day or on a later one: then it isn't free for today
    const usedThen = (s: Supply) => {
      const upTo = (on: Map<Day, number>, x: Day) => sum([...on].filter(([y]) => y > d && y <= x), (y) => y[1]);
      return [...new Set([s.date, ...reqOn.keys()])].some((x) => x >= s.date && upTo(reqOn, x) - upTo(recOn, x) + worth(s) > EPS);
    };
    if (horizon > EPS && !promised) {
      const reach = locationCalendar(this.ds, nodeLoc(node)).addWorkdays(d, horizon);
      for (const s of receipts) {
        if (got >= short - EPS) return out();
        if (s.kind !== "receipt" || s.date <= d || s.date > reach || worth(s) <= EPS) continue;
        if (elsewhere(s)) continue;
        const { planned_for: meant = null } = this.firm.get(s.id) ?? {}; // bought or made for a later day it stays there, when it is still needed then, something new needs goods too and one more can be here sooner
        if (meant !== null && meant > d && usedThen(s) && st.reqs.some((r) => r.date < s.date && !this.firm.has(r.parent_order ?? "")) && missed(s) && (this.earliestNew(node, st, d, lot, true) ?? s.date) < s.date) return out();
        if (oneMore && meant === null && missed(s) && (this.earliestNew(node, st, d, lot, true) ?? s.date) < s.date) return out();
        expedite(s, `it is due within the ${g(horizon)}-working-day rescheduling horizon, so it is brought in rather than ordered again`);
      }
    }
    if (got >= short - EPS) return out();
    // a run that comes later is there because the machines were full: one more beside it, that nobody needs once it comes, would only take their hours.
    // Where those it was made for go short without what is taken now, one more is made anyway: it can as well come now, where the machines have the hours (`anew`)
    const lacking = (s: Supply) => [...new Set([s.date, ...reqOn.keys()])].some((x) => x >= s.date && sum([...reqOn], ([y, q]) => (y > d && y <= x ? q : 0)) - sum([...recOn], ([y, q]) => (y > d && y <= x ? q : 0)) + short - got > EPS);
    if (made && !oneMore && !promised) for (const s of receipts) {
      if (got >= short - EPS) return out();
      if (s.kind === "receipt" && s.date > d && lacking(s) && (this.earliestNew(node, st, d, lot, true) ?? s.date) < s.date) {
        if (this.way.anew) return out();
        this.couldBeNew = true;
      }
      if (s.kind === "receipt" && s.date > d && worth(s) > EPS && !elsewhere(s)) expedite(s, "all that is needed later is covered, so it is brought in rather than ordered again");
    }
    if (earliest === null || earliest <= d) return out();
    for (const s of receipts) {
      if (got >= short - EPS) break;
      if (s.kind !== "receipt" || s.date <= d || s.date > earliest || worth(s) <= EPS) continue;
      expedite(s, `a new order could not arrive before ${toIso(earliest)}`);
    }
    return out();
  }

  // ------------------------------------------------------------------ sourcing
  private supply(node: Node, st: State, qty: number, need: Day, o: { shortage?: number | null; ceiling?: number | null;
    belowZero?: number | null; excluded?: Set<string> } = {}): number {
    const ds = this.ds;
    const { shortage = null, ceiling = null, belowZero = null } = o;
    const excluded = new Set(o.excluded);
    // supplier quotas: each shortage is split by ratio (whole units; the remainder to the largest share)
    const quota = (this.net.options.get(node) ?? []).filter((x) => x.quota && this.valid(x, need) && !excluded.has(`${x.kind}|${x.source_id}`));
    if (quota.length > 1) {
      const total = sum(quota, (x) => x.quota!);
      const whole = ds.whole(nodeProd(node));
      const parts = quota.map((x) => (whole ? Math.floor((qty * x.quota!) / total + 1e-9) : (qty * x.quota!) / total));
      const largest = quota.reduce((best, x, i) => (x.quota! > quota[best].quota! ? i : best), 0);
      parts[largest] += qty - sum(parts, (p) => p);
      let made = 0;
      let reqLeft = belowZero ?? qty;
      let shortLeft = shortage;
      quota.forEach((x, i) => {
        if (parts[i] <= EPS) return;
        const others = quota.filter((y) => y !== x).map((y) => `${y.kind}|${y.source_id}`);
        const got = this.supply(node, st, parts[i], need, {
          shortage: shortLeft === null ? null : Math.min(parts[i], shortLeft),
          ceiling: ceiling === null ? null : (ceiling * x.quota!) / total,
          belowZero: Math.min(parts[i], reqLeft), excluded: new Set([...excluded, ...others]),
        });
        made += got;
        reqLeft = Math.max(0, reqLeft - parts[i]);
        if (shortLeft !== null) shortLeft = Math.max(0, shortLeft - parts[i]);
      });
      return made;
    }
    const opt = this.choose(node, need, qty, excluded);
    if (!opt) {
      this.exc("NO_VALID_SOURCE", "error", `${nodeProd(node)} has no supplier, recipe or route at ${nodeLoc(node)} on ${toIso(need)}: ${f1(qty)} can't be ordered`, { node, when: need, qty });
      return 0;
    }
    const ls = st.lp.lot_sizing;
    const mins = [ls.min_qty];
    const own = ls.rounding_qty;
    let rounds: (number | null)[] = [];
    const maxes = [ls.max_qty];
    const ps = opt.kind === "make" ? ds.productionSourceById.get(opt.source_id)! : null;
    if (opt.kind === "buy") {
      const pu = ds.purchasingSourceById.get(opt.source_id)!;
      mins.push(pu.moq);
      rounds.push(pu.rounding_qty);
    } else if (ps) {
      mins.push(ps.min_lot);
      maxes.push(ps.max_lot);
    }
    const whole = ds.whole(nodeProd(node)) ? [1] : [];
    let batch: number[] = [];
    const m = ps?.full_batches ? batchMultiple(ps) : null;
    if (m) batch = [whole.length && m >= 1 ? Math.floor(m + 1e-9) : m];
    rounds = [...rounds, ...batch, ...whole];
    let lots: number[];
    if (st.lp.strategy === "MTO") lots = applyModifiers(qty, { mins: [], roundings: [...batch, ...whole], maxes });
    else if (ls.policy === "FIXED" && ls.fixed_qty) {
      // the fixed lot is repeated until the shortage is covered, one order per lot
      const one = applyModifiers(ls.fixed_qty, { mins, roundings: rounds, maxes, own });
      const n = Math.max(1, Math.ceil(qty / sum(one, (x) => x) - 1e-9));
      lots = Array.from({ length: n }, () => one).flat();
    } else {
      lots = applyModifiers(qty, { mins, roundings: rounds, maxes, own });
      const { step } = lotStep(qty, { mins, roundings: rounds, maxes, own });
      if (ceiling !== null && step && sum(lots, (x) => x) > ceiling + EPS) {
        // up to the maximum stock: round down when that still covers the shortage and the minimums
        const down = floorBy(ceiling, step);
        if (down >= Math.max(shortage || 0, ...mins) - EPS) lots = applyModifiers(down, { mins: [], roundings: [step], maxes });
      }
    }
    if (own && st.lp.strategy !== "MTO" && !this.ownStepTold.has(node)) {
      const asked = ls.policy === "FIXED" && ls.fixed_qty ? ls.fixed_qty : qty, by = lotStep(asked, { mins, roundings: rounds, maxes, own });
      if (!by.ownKept) {
        this.ownStepTold.add(node);
        this.exc("ROUNDING_NOT_KEPT", "info", `Ordered in steps of ${g(by.step!)}, as ${opt.kind === "buy" ? "the supplier packs it" : opt.kind === "make" ? "a batch gives it" : "it comes"}, and not of ${g(own)}: ` +
          "lots that keep both would be far more than is needed", { node, when: need, qty: asked });
      }
    }
    let total = 0;
    let reqLeft = belowZero ?? qty;
    let bufLeft = shortage === null ? 0 : Math.max(0, shortage - reqLeft);
    for (const lot of lots) {
      let made: Order[];
      try {
        made = this.withinLimits(node, st, opt, lot, need);
      } catch (e) {
        if (!(e instanceof NoWorkingTime)) throw e;
        this.exc("SOURCE_NO_WORKING_TIME", "warning", `${opt.source_id}: ${e.message}`, { node, when: need, qty: lot });
        excluded.add(`${opt.kind}|${opt.source_id}`);
        const remaining = Math.max(0, qty - total);
        if (remaining <= EPS) return total;
        return total + this.supply(node, st, remaining, need, {
          shortage: shortage === null ? null : Math.max(0, shortage - total),
          ceiling: ceiling === null ? null : Math.max(0, ceiling - total), belowZero: reqLeft, excluded });
      }
      for (const order of made) {
        const q = order.qty;
        const forReq = Math.min(q, reqLeft);
        order.for_buffer = Math.min(q - forReq, bufLeft);
        order.for_lot_size = Math.max(0, q - forReq - order.for_buffer);
        reqLeft -= forReq;
        bufLeft -= order.for_buffer;
        add(this.quotaAlloc, `${node}\u0002${order.source_id}`, q);
        total += q;
      }
    }
    return total;
  }

  /** Units a week the supplier can supply or the lane can carry; null: no limit. */
  private limit(opt: SupplyOption): number | null {
    if (opt.kind === "buy") return this.ds.purchasingSourceById.get(opt.source_id)!.capacity_per_week;
    if (opt.kind === "transfer") return planningMode(this.ds.laneById.get(opt.source_id)!).capacity_units_per_week;
    return null;
  }

  private loads(map: Map<string, number[]>, key: string): number[] {
    let v = map.get(key);
    if (!v) map.set(key, (v = Array(this.b.length).fill(0)));
    return v;
  }

  /** What is left of the weekly limit for an order needed on `need`, and whether it could still start in time. */
  private room(opt: SupplyOption, qty: number, need: Day): [number, boolean] {
    const cap = this.limit(opt);
    let sch = schedule(this.ds, opt, qty, { available: need });
    const ok = sch.start_date >= this.start;
    if (cap === null) return [Infinity, ok];
    if (!ok) sch = schedule(this.ds, opt, qty, { start: this.start });
    const bi = this.b.indexOf(opt.kind === "transfer" ? sch.start_date : sch.ship_date ?? sch.start_date);
    if (bi < 0 || bi >= this.b.length) return [Infinity, ok];
    const load = this.loads(opt.kind === "transfer" ? this.laneLoad : this.supplierLoad, opt.source_id)[bi];
    const bk = this.b.items[bi];
    return [Math.max(0, (cap * (bk.end - bk.start)) / 7 - load), ok];
  }

  /** How much of `left` an order may take within `room`: whole packs, at least the minimum. */
  private piece(node: Node, opt: SupplyOption, room: number, left: number): number {
    let take = Math.min(left, room);
    if (opt.kind === "buy") {
      const pu = this.ds.purchasingSourceById.get(opt.source_id)!;
      if (pu.rounding_qty && take < left - EPS) {
        const step = packStep([pu.rounding_qty, this.ds.whole(nodeProd(node)) ? 1 : null], take) ?? 0;
        if (step) take = floorBy(take, step);
      }
      if (take < pu.moq - EPS) return 0;
    }
    if (this.ds.whole(nodeProd(node)) && take < left - EPS) take = Math.floor(take + 1e-9);
    return take > EPS ? take : 0;
  }

  /** Create the order. With capacity-constrained planning and a weekly limit, what does not fit that week goes to the
   *  other sources, then to earlier weeks; only what fits nowhere is ordered over the limit. */
  private withinLimits(node: Node, st: State, opt: SupplyOption, qty: number, need: Day): Order[] {
    if (!this.ds.settings.capacity_constrained || this.limit(opt) === null) return [this.createOrder(node, st, opt, qty, need)];
    const made: Order[] = [];
    let left = qty;
    const take = (o: SupplyOption, room: number, on: Day) => {
      const q = this.piece(node, o, room, left);
      if (q > 0) {
        made.push(this.createOrder(node, st, o, q, on));
        left -= q;
      }
    };
    take(opt, this.room(opt, left, need)[0], need);
    const others = (this.net.options.get(node) ?? []).filter((o) => o.source_id !== opt.source_id && this.valid(o, need) &&
      !(o.kind === "buy" && this.ds.purchasingSourceById.get(o.source_id)!.blocked));
    for (const o of others) {
      if (left <= EPS) break;
      take(o, this.room(o, left, need)[0], need);
    }
    let on = need;
    for (let i = 0; i < 26 && left > EPS; i++) {
      on -= 7;
      const [room, ok] = this.room(opt, left, on);
      if (!ok) break;
      take(opt, room, on);
    }
    if (left > EPS) {
      made.push(this.createOrder(node, st, opt, left, need));
      left = 0;
    }
    if (made.length > 1) {
      this.exc("SUPPLY_SPLIT", "info", `${f0(qty)} needed ${toIso(need)} is over the ${opt.kind === "buy" ? "supplier" : "lane"} ` +
        `capacity of ${opt.source_id}: split into ` + made.map((o) => `${o.id} ${f0(o.qty)} from ${o.source_id}` +
        (o.need_date !== need ? ` arriving ${toIso(o.available_date)}` : "")).join(", "), { node, when: need, qty });
    }
    return made;
  }

  private valid(opt: SupplyOption, d: Day): boolean {
    const src = opt.kind === "make" ? this.ds.productionSourceById.get(opt.source_id)
      : opt.kind === "buy" ? this.ds.purchasingSourceById.get(opt.source_id) : null;
    return !src || ((src.valid_from === null || src.valid_from <= d) && (src.valid_to === null || src.valid_to >= d));
  }

  private choose(node: Node, need: Day, qty: number, excluded?: Set<string>): SupplyOption | null {
    const valid = (this.net.options.get(node) ?? []).filter((o) => this.valid(o, need) && !excluded?.has(`${o.kind}|${o.source_id}`));
    if (!valid.length) return null;
    const quota = valid.filter((o) => o.quota);
    if (quota.length) {
      const total = sum(quota, (o) => o.quota!);
      const score = (o: SupplyOption) => ((this.quotaAlloc.get(`${node}\u0002${o.source_id}`) ?? 0) + qty) / (o.quota! / total);
      return quota.reduce((a, b) => ((score(b) - score(a) || b.priority - a.priority || cmp(b.source_id, a.source_id)) < 0 ? b : a));
    }
    if (valid[0].kind === "buy") { // quota, then the fixed source, then priority
      const fixed = valid.filter((o) => o.kind === "buy" && this.ds.purchasingSourceById.get(o.source_id)!.fixed)
        .sort((a, b) => a.priority - b.priority || cmp(a.source_id, b.source_id));
      if (fixed.length) return fixed[0];
    }
    return valid[0];
  }

  // ------------------------------------------------------------------ orders
  /** Of two needs alike in day and priority the order's number decides, and what it is an order for before that: never a product's code. */
  private tie(a: Req, b: Req): number {
    const of = (r: Req) => this.rank.get((this.orderById.get(r.parent_order ?? "") ?? this.firm.get(r.parent_order ?? ""))?.product ?? "") ?? 0;
    return of(a) - of(b) || cmp(a.id, b.id);
  }

  /** The priority of the demand the order being planned is for: what it needs in turn is just as urgent. */
  private asking = 5;

  /** When how much of a make order is ready: the last step hands over what each day finishes. A batch, a fixed lead time
   *  or a step done outside comes in one piece. */
  private outputOf(opt: SupplyOption, qty: number, sch: Schedule): Chunk[] {
    const run = this.lastStep(opt, sch);
    if (!run) return [[sch.available_date, qty]];
    const { setup, hours, daily, readyOn } = run, out: Chunk[] = [];
    let done = 0, made = 0;
    for (const [d, h] of daily) {
      done += h;
      const good = this.goodAfter(opt.source_id, qty, (done - setup) / Math.max(hours - setup, EPS)), ready = readyOn(d);
      if (good - made <= EPS || ready >= sch.available_date) continue;
      out.push([ready, good - made]);
      made = good;
    }
    if (qty - made > EPS) out.push([sch.available_date, qty - made]);
    return out;
  }

  private goodAfter(source: string, qty: number, share: number): number {
    const good = qty * Math.min(1, Math.max(0, share));
    return this.ds.whole(this.ds.productionSourceById.get(source)!.product) ? Math.floor(good + 1e-6) : good;
  }

  /** The last step of a run as the plan dates it: its hours by day and the day what a day finishes can be used. Null for a batch,
   *  a fixed lead time or a step done outside: the goods come in one piece. */
  private lastStep(opt: SupplyOption, sch: Schedule) {
    const ds = this.ds, ps = ds.productionSourceById.get(opt.source_id)!;
    const w = sch.ops[sch.ops.length - 1], op = ps.operations.find((o) => o.seq === w?.seq);
    if (!w || !op || op.batch_qty || w.resource === null || sch.ops.length !== ps.operations.length || ps.fixed_lead_time_workdays !== null) return null;
    const rid = w.resource, r = ds.resourceById.get(rid), cal = locationCalendar(ds, ps.location);
    if (!r || w.machine_hours <= EPS) return null;
    const share = 1 / Math.max(1, r.units), daily: [Day, number][] = [];
    let left = w.machine_hours;
    for (let d = w.start; d < w.end && left > EPS; d++) {
      const h = cal.isWorkday(d) ? Math.min(left, this.cap(rid, d) * share) : 0;
      if (h > 0) daily.push([d, h]);
      left -= h;
    }
    if (!daily.length) return null; // a run of no days at all: its goods are there with its parts
    const after = cal.workdaysBetween(cal.nextWorkday(w.end), cal.nextWorkday(sch.due_date));
    const readyOn = (d: Day) => {
      const next = cal.nextWorkday(d + 1);
      return grAfter(ds, ps.location, ps.product, after ? cal.addWorkdays(next, after) : next);
    };
    return { setup: op.setup_hours, hours: w.machine_hours, daily, readyOn };
  }

  private createOrder(node: Node, st: State, opt: SupplyOption, qty: number, need: Day): Order {
    const ds = this.ds;
    const fence = fenceEnd(ds, node, st.lp);
    const fenced = fence !== null && need < fence;
    const target = fenced ? fence! : need;
    let sch = schedule(ds, opt, qty, { available: target });
    const past = sch.start_date < this.start;
    const wanted = past ? sch.start_date : null;
    if (past) sch = schedule(ds, opt, qty, { start: this.start });
    const countKey = `${node}\u0002${opt.kind}`;
    add(this.counters, countKey, 1);
    const oid = `${PREFIX[opt.kind]}-${String(this.nodeNo.get(node)).padStart(4, "0")}-${String(this.counters.get(countKey)).padStart(2, "0")}`;
    const loc = nodeLoc(node);
    const prod = nodeProd(node);
    const origin = opt.kind === "transfer" ? ds.laneById.get(opt.source_id)!.origin
      : opt.kind === "buy" ? ds.purchasingSourceById.get(opt.source_id)!.supplier : null;
    const order: Order = { id: oid, kind: opt.kind, location: loc, product: prod, qty,
      start_qty: opt.kind === "make" ? Math.round(qty * startedFactor(ds.productionSourceById.get(opt.source_id)!) * 1e6) / 1e6 : qty, source_id: opt.source_id, origin,
      made_for: need, need_date: need, start_date: sch.start_date, due_date: sch.due_date, available_date: sch.available_date,
      start_in_past: past, wanted_start: past ? wanted : null, fence_shifted: fenced, convertible: true, sales_order: null,
      unit_cost: 0, total_cost: 0, costs: {}, shipments: null, delay_days: 0, projected_available_date: null,
      projected_on_time_qty: null, limited_by: null, limited_at: null, limited_until: null, lot_excess: 0, for_buffer: 0,
      for_lot_size: 0, capacity_shift_days: 0, step_resources: {}, overtime_hours: {}, open_later: [] };
    this.orders.push(order);
    this.orderById.set(oid, order);
    st.supplies.push({ kind: "order", id: oid, date: need, qty, avail_date: sch.available_date, fixed: false, segment: null });
    if (past) {
      this.exc("START_IN_PAST", "warning", `${order.kind} ${oid}: start would be before today; earliest availability ` +
        `${toIso(sch.available_date)} (${sch.available_date - need} d after need)`, { node, order: oid, when: need, qty });
    }
    if (fenced) this.exc("FENCE_SHIFT", "info", `${oid} moved to the planning time fence end ${toIso(fence!)}`, { node, order: oid, when: need, qty });
    this.explode(node, order, opt, sch);
    return order;
  }

  private explode(_node: Node, order: Order, opt: SupplyOption, sch: Schedule): void {
    const ds = this.ds;
    const { id: oid, qty, location: loc, product: prod } = order;
    const need = (id: string, location: string, product: string, date: Day, q: number, kind: Req["kind"]) => {
      const node2 = nodeKey(location, product);
      if (!this.state.has(node2)) throw new Error(`requirement for unplanned node ${location} ${product}`);
      this.addReq(node2, { id, location, product, date, qty: q, kind, parent_order: oid, priority: this.asking, consumed_forecast: 0, past_due: false });
      if (!this.orderInputs.has(oid)) this.orderInputs.set(oid, []);
      this.orderInputs.get(oid)!.push(id);
    };
    if (opt.kind === "make") {
      const ps = ds.productionSourceById.get(opt.source_id)!;
      // the BOM as it stands on the day production starts, phantoms passed through
      for (const n of needs(ds, ps, sch.ops.length ? sch.ops[0].start : sch.start_date, [], qty)) {
        const cq = needQty(n, qty);
        if (cq <= EPS) continue;
        const cd = Math.max(this.start, sch.component_dates?.get(n.product) ?? sch.start_date);
        const at = n.location || loc;
        this.stepOf.set(`R:${oid}:${n.product}`, n.operation);
        need(`R:${oid}:${n.product}`, at, n.product, cd, cq, at === loc ? "dependent" : "transfer");
      }
      for (const [co, cq] of coOutput(ps, qty)) {
        const st = this.state.get(nodeKey(loc, co));
        if (st && cq > EPS) {
          st.supplies.push({ kind: "co_product", id: oid, date: sch.available_date, qty: cq, avail_date: sch.available_date, fixed: false, segment: null });
        }
      }
      for (const w of sch.ops) this.loadStep(w, oid, prod, false);
    } else if (opt.kind === "transfer") {
      const ln: TransportLane = ds.laneById.get(opt.source_id)!;
      need(`T:${oid}`, ln.origin, prod, Math.max(this.start, sch.start_date), qty, "transfer");
      const bi = this.b.indexOf(sch.start_date);
      if (bi >= 0 && bi < this.b.length) this.loads(this.laneLoad, ln.id)[bi] += qty;
    } else {
      const bi = this.b.indexOf(sch.ship_date ?? sch.start_date);
      if (bi >= 0 && bi < this.b.length) this.loads(this.supplierLoad, opt.source_id)[bi] += qty;
    }
  }

  /** The hours a step takes on its machine, crew and tools by the dates of the plan. */
  private loadStep(w: OpWindow, order: string, product: string, firm: boolean): void {
    if (w.resource === null) return;
    this.load(w.resource, w.start, w.end, w.machine_hours, order, product, firm);
    if (w.labor_resource) this.load(w.labor_resource, w.start, w.end, w.labor_hours, order, product, firm);
    for (const t of w.tools) this.load(t, w.start, w.end, w.machine_hours, order, product, firm);
  }

  /** An operation's hours spread evenly over the working days of its window. */
  private spread(resource: string, start: Day, end: Day, hours: number): [Day, number][] {
    if (hours <= 0) return [];
    const cal = resourceCalendar(this.ds, resource);
    const days: Day[] = [];
    for (let d = start; d < end; d++) if (cal.isWorkday(d)) days.push(d);
    if (!days.length) days.push(start);
    return days.map((d) => [d, hours / days.length]);
  }

  private load(resource: string, start: Day, end: Day, hours: number, order: string, product: string, firm: boolean,
    daily = this.spread(resource, start, end, hours)): void {
    if (!this.ds.resourceById.has(resource)) return;
    if (!this.resDaily.has(resource)) {
      this.resDaily.set(resource, new Map());
      this.resOrders.set(resource, new Map());
    }
    const key = `${order}\u0002${product}\u0002${firm}`;
    let by = this.resOrders.get(resource)!.get(key);
    if (!by) this.resOrders.get(resource)!.set(key, (by = { order, product, firm, hours: new Map() }));
    for (const [d, h] of daily) {
      add(this.resDaily.get(resource)!, d, h);
      add(by.hours, d, h);
    }
  }

  private cap(resource: string, d: Day): number {
    const key = `${resource}\u0002${d}`;
    let v = this.caps.get(key);
    if (v === undefined) {
      const r = this.ds.resourceById.get(resource)!;
      this.caps.set(key, (v = dayCapacity(r, resourceCalendar(this.ds, resource), d, this.ds.day_start_hour).productiveHours));
    }
    return v;
  }

  private primary(sourceId: string, seq: number): string | null {
    return this.ds.productionSourceById.get(sourceId)!.operations.find((op) => op.seq === seq)?.resource ?? null;
  }

  /** What an order takes from other nodes, how much and by when. */
  private partsOf(opt: SupplyOption, qty: number, sch: Schedule): [Node, number, Day][] {
    if (opt.kind === "transfer") return [[nodeKey(this.ds.laneById.get(opt.source_id)!.origin, nodeProd(opt.node)), qty, Math.max(this.start, sch.start_date)]];
    if (opt.kind !== "make") return [];
    const ps = this.ds.productionSourceById.get(opt.source_id)!;
    return needs(this.ds, ps, sch.ops.length ? sch.ops[0].start : sch.start_date, [], qty).map((n): [Node, number, Day] =>
      [nodeKey(n.location || ps.location, n.product), needQty(n, qty), Math.max(this.start, sch.component_dates?.get(n.product) ?? sch.start_date)]);
  }

  private cost(order: Order, opt: SupplyOption, qty: number): void {
    const k = this.kpi, { costs, shipments } = costing.orderCost(this.ds, { kind: opt.kind, source: opt.source_id, product: order.product, qty, on: order.start_date, steps: order.step_resources });
    k.purchase_cost += costs.purchase ?? 0;
    k.transport_cost += costs.transport ?? 0;
    k.ordering_cost += costs.ordering ?? 0;
    k.handling_cost += costs.handling ?? 0;
    k.production_cost += costs.production ?? 0;
    k.setup_cost += costs.setup ?? 0;
    if (shipments !== null) order.shipments = shipments;
    order.costs = costs;
    order.total_cost = sum(Object.values(costs), (x) => x);
    order.unit_cost = qty > 0 ? order.total_cost / qty : 0;
  }

  // ------------------------------------------------------------------ pegging
  private peg(node: Node, st: State): void {
    const first = this.pegs.length;
    const put = (supply_kind: Peg["supply_kind"], supply_id: string, requirement_id: string, qty: number, last?: Day) => {
      const p: Peg = { supply_kind, supply_id, requirement_id, qty, ...(last === undefined ? {} : { last }) };
      this.pegs.push(p);
      if (!this.pegsOfSupply.has(supply_id)) this.pegsOfSupply.set(supply_id, []);
      this.pegsOfSupply.get(supply_id)!.push(p);
    };
    for (const [sp, rid, q] of st.fixed) put(sp.kind, sp.id, rid, q);
    const rank = { on_hand: 0, receipt: 1, co_product: 2, follow_up: 3, order: 3 };
    const supplies = st.supplies.filter((s) => s.segment === null)
      .sort((a, b) => a.date - b.date || rank[a.kind] - rank[b.kind] || cmp(a.id, b.id));
    const ato = st.lp.strategy === "ATO";
    const waiting = this.toOrder(node, st.lp);
    const waits = (r: Req) => (waiting && this.forForecast(r) ? 1 : 0); // orders are served before the forecast of their day
    // a load or a run needs its goods in the morning, a customer can still have what is finished that day
    const morning = (r: Req) => (r.parent_order === null ? 1 : 0);
    const reqs = [...(st.netted ?? st.reqs)]
      .sort((a, b) => a.date - b.date || waits(a) - waits(b) || a.priority - b.priority || morning(a) - morning(b) || this.tie(a, b));
    const until = Math.max(0, ...reqs.map((r) => r.date));
    st.barred ||= supplies.some((s) => s.last !== undefined && s.last < until); // it matters which goods go to whom
    if (st.barred) this.byBatch(node, supplies);
    const left = supplies.map((s) => s.qty);
    let i = 0;
    const given: [number, Req, number][] = [];
    // what expires on the way or before it is used goes to something nearer, or to nothing
    if (st.barred) for (const r of reqs) for (const [part, until] of r.kind === "expiry" ? [[r.qty, -Infinity] as [number, Day]] : this.untilMemo.get(r.id) ?? [[r.qty, r.date] as [number, Day]]) {
      let need = part;
      for (const ok of r.kind === "expiry" ? [(s: Supply) => (s.last ?? Infinity) < r.date, () => true] : [(s: Supply) => (s.last ?? Infinity) >= until]) {
        // of what is there in time the first to expire, then the first to come
        const inTime = (s: Supply) => s.avail_date <= r.date && !s.fixed;
        [...supplies.keys()].sort((a, b) => Number(inTime(supplies[b])) - Number(inTime(supplies[a])) || (inTime(supplies[a]) ? (supplies[a].last ?? Infinity) - (supplies[b].last ?? Infinity) || a - b : a - b)).forEach((k) => {
          const s = supplies[k], take = Math.min(need, left[k]);
          if (take <= EPS || !ok(s)) return;
          const same = given.find(([j, x]) => j === k && x === r);
          if (same) same[2] += take; else given.push([k, r, take]);
          left[k] -= take;
          need -= take;
        });
      }
    }
    else for (const r of reqs) {
      let need = r.qty;
      while (need > EPS && i < supplies.length) {
        const take = Math.min(need, left[i]);
        if (take > EPS) {
          given.push([i, r, take]);
          left[i] -= take;
          need -= take;
        }
        if (left[i] <= EPS) i++;
      }
    }
    for (const [k, r, q] of given) put(supplies[k].kind, supplies[k].id, r.id, q, supplies[k].last);
    supplies.forEach((s, k) => {
      if (s.kind === "order") this.orderById.get(s.id)!.lot_excess = Math.max(0, left[k]);
    });
    const mine = this.pegs.slice(first);
    if (st.lp.strategy === "MTO" || ato || st.lp.direct_production) {
      // an order that serves one sales order alone is that order's
      const serves = new Map<string, Set<string | null>>();
      for (const p of mine) {
        const req = this.reqById.get(p.requirement_id);
        if (p.supply_kind !== "order" || !req) continue;
        if (!serves.has(p.supply_id)) serves.set(p.supply_id, new Set());
        serves.get(p.supply_id)!.add(this.salesOrderOf(req));
      }
      for (const [oid, sos] of serves) {
        const so = sos.size === 1 ? [...sos][0] : null;
        if (so !== null) this.orderById.get(oid)!.sales_order = so;
      }
    }
    // ATO: supply for forecast alone waits for an order; a planning material is never made or shipped itself
    const variantBase = this.ds.variantsOf.has(nodeProd(node));
    if (waiting || variantBase) {
      const forecast = new Set(st.reqs.filter((r) => this.forForecast(r)).map((r) => r.id));
      const wanted = new Set(mine.filter((p) => !forecast.has(p.requirement_id)).map((p) => p.supply_id)); // a run of which an order needs a part can start
      for (const p of mine) {
        if (p.supply_kind === "order" && (variantBase || (forecast.has(p.requirement_id) && !wanted.has(p.supply_id)))) this.orderById.get(p.supply_id)!.convertible = false;
      }
    }
  }

  /** The stock at the start as the batches it is made of, each with its last day. */
  private byBatch(node: Node, supplies: Supply[]): void {
    const k = supplies.findIndex((s) => s.kind === "on_hand"), lots = this.expiring.get(node);
    for (let i = supplies.length - 1; i >= 0; i--) {
      const s = supplies[i];
      if (s.kind === "receipt") supplies.splice(i, 1, ...this.lastsOf(node, s).map(([last, qty]): Supply => ({ ...s, qty, last: last === Infinity ? undefined : last })));
    }
    if (k < 0) return;
    const own = supplies[k], shelf = this.shelfLeft(node);
    if (!lots) own.last = !this.tracked(node) && shelf !== null ? this.start + shelf : undefined;
    else supplies.splice(k, 1, ...onShelf(lots, own.qty).lots.map((x): Supply => ({ ...own, qty: x.qty, last: x.last })));
  }

  private optOf = (o: Order): SupplyOption => (this.net.options.get(nodeKey(o.location, o.product)) ?? []).find((x) => x.source_id === o.source_id && x.kind === o.kind)!;

  /** What part of a requirement brings an order what it was promised, on the day it was promised for: its own, or those its order goes to. */
  private keptOf(r: Req): number {
    if (r.qty <= EPS) return 0;
    if (r.parent_order === null) return r.kind === "sales_order" ? sum(this.promisedOf(r), (u) => (u.kept && u.on <= r.date ? u.need : 0)) / r.qty : 0;
    const o = this.orderById.get(r.parent_order);
    if (!o || o.available_date > o.need_date || !this.ds.promises.size) return 0;
    return Math.min(1, sum(this.pegsOfSupply.get(o.id) ?? [], (p) => (p.supply_kind === "order" ? p.qty * this.keptOf(this.reqById.get(p.requirement_id)!) : 0)) / o.qty);
  }
  /** A customer's requirement: what was promised is needed on the day it was promised for, the rest on the day asked. */
  private promisedOf(r: Req): { on: Day; need: number; kept: boolean }[] {
    const customer = this.ds.locationType(r.location) === "customer", out: { on: Day; need: number; kept: boolean }[] = [], [id, part] = r.kind === "sales_order" ? r.id.replace(/^D:/, "").split("~") : [""];
    let left = r.qty, before = part ? sum(this.inParts.get(id)?.slice(0, +part) ?? [], (p) => p.qty) : 0; // what the order's earlier parts were promised
    for (const { ...c } of this.ds.promises.get(id) ?? []) {
      const gone = Math.min(before, c.qty);
      before -= gone;
      c.qty -= gone;
      const need = Math.min(left, c.qty), on = Math.max(r.date, customer ? c.date : c.ship_date);
      if (need <= EPS || (!customer && c.ship_from !== r.location)) continue;
      out.push({ on, need, kept: true });
      left -= need;
    }
    if (left > EPS || !out.length) out.push({ on: r.date, need: left, kept: false });
    return out;
  }
  // ------------------------------------------------------------------ run
  private pegsOn(r: Req): Peg[] {
    this.byRequirement ??= group(this.pegs, (p) => p.requirement_id);
    return this.byRequirement.get(r.id) ?? [];
  }

  private pegChunks(p: Peg): Chunk[] {
    return this.chunks.get(p) ?? [[this.start, p.qty, p.last]];
  }

  /** The parts of an order that comes in several goes, each with the last day of the batches it brings. */
  private withLasts(id: string, parts: Chunk[]): Chunk[] {
    const lots = ((this.sent ??= underWay(this.ds)).get(id) ?? []).map((x) => [...x]);
    if (!lots.length) return parts;
    return parts.flatMap(([d, q]) => {
      const out: Chunk[] = [];
      while (q > 1e-9 && lots.length) {
        const n = Math.min(q, lots[0][1]);
        out.push([d, n, lots[0][0]]);
        q -= n;
        if ((lots[0][1] -= n) <= 1e-9) lots.shift();
      }
      if (q > 1e-9) out.push([d, q]);
      return out;
    });
  }

  private onTime(r: Req): number {
    return r.held_by ? 0 : this.thereBy(r, r.asked ?? r.date);
  }
  private thereBy(r: Req, day: Day): number {
    let s = 0;
    for (const p of this.pegsOn(r)) for (const [d, q] of this.pegChunks(p)) if (d <= day) s += q;
    return s;
  }

  private coverage(r: Req): Coverage {
    let onTime = 0;
    let covered = 0;
    let last = r.date, came = this.start;
    let first: { order: string | null; date: Day } | null = null;
    for (const p of this.pegsOn(r)) {
      for (const [d, q] of this.pegChunks(p)) {
        covered += q;
        last = Math.max(last, d);
        came = Math.max(came, d);
        if (d <= (r.asked ?? r.date) && !r.held_by) onTime += q;
        else if (d > r.date && (!first || d > first.date)) first = { order: p.supply_kind === "order" ? p.supply_id : null, date: d };
      }
    }
    const end = this.b.end + 3650;
    const whole = r.qty - covered <= 1e-6 && last < end;
    const lateQty = Math.max(0, r.qty - onTime);
    const o = this.orderById.get(first?.order ?? "");
    const limited = lateQty > 1e-6;
    return {
      onTimeQty: onTime, lateQty, availDate: toIso(whole ? last : this.b.end), delayDays: limited ? (whole ? last : this.b.end) - (r.asked ?? r.date) : 0,
      heldBy: r.held_by ?? null,
      limitedBy: limited ? o?.limited_by ?? (o && o.delay_days !== 0 ? o.product : null) : null,
      limitedAt: limited ? o?.limited_at ?? o?.origin ?? o?.location ?? null : null,
      limitedUntil: limited && whole ? toIso(o?.limited_until ?? last) : null,
      firstLateOrder: limited ? o?.id ?? null : null,
      arrives: whole ? toIso(came) : null,
      uses: r.kind !== "dependent" ? undefined : [[toIso(r.date), r.qty]],
      comes: r.kind !== "dependent" ? undefined : this.pegsOn(r).flatMap((p) => this.pegChunks(p).map(([d, qty]) => ({ supply: p.supply_kind === "on_hand" ? null : p.supply_id, day: d < end ? toIso(d) : null, qty }))),
    };
  }

  /** What the Schedule says another try could be better for: by how many days a run is late behind one that was held back to its last moment, and
   *  whether something was taken apart because only a part of it was promised, or a firm run was brought in that is all needed later. */
  get again(): { behind: number; cut: boolean; anew: boolean; gap: boolean; inRuns: boolean; first: boolean } {
    return { inRuns: this.runsOf.size > 0, first: this.fit.firstLeft, behind: this.fit.lateBehind, cut: this.fit.cutForPromise, anew: this.couldBeNew, gap: this.fit.gapLeft };
  }
  private couldBeNew = false;
  /** What customers get too late, by how many days all together, and what was promised and doesn't come on the day it was promised for. */
  late(): Late {
    const all = [...this.state.values()].flatMap((st) => st.reqs).filter((r) => r.parent_order === null && (r.kind === "forecast" || r.kind === "sales_order"));
    const broken = (r: Req) => {
      const told = r.kind === "sales_order" ? this.promisedOf(r).filter((u) => u.kept) : [], comes = told.length ? this.pegsOn(r).flatMap((p) => this.pegChunks(p)) : [];
      return Math.max(0, ...told.map((u) => sum(told, (x) => (x.on <= u.on ? x.need : 0)) - sum(comes, ([d, q]) => (d <= u.on ? q : 0))));
    };
    const waits = (r: Req) => sum(this.pegsOn(r).flatMap((p) => this.pegChunks(p)), ([d, q]) => (d > r.date ? q * (Math.min(d, this.b.end) - r.date) : 0));
    return { qty: sum(all, (r) => this.coverage(r).lateQty), days: sum(all, waits), broken: sum(all, broken) };
  }
  /** The places whose reserve is made of what goods that come too late are made of too, and when new parts for it can be there. */
  reservesInTheWay(): Map<Node, Day> {
    const seen = new Map<Node, Set<Node>>(), out = new Map<Node, Day>(), { options } = this.net;
    const madeOf = (node: Node): Set<Node> => {
      let all = seen.get(node);
      if (all) return all;
      seen.set(node, (all = new Set([node])));
      for (const o of options.get(node) ?? []) for (const u of o.upstream) if (this.state.has(u)) for (const x of madeOf(u)) all.add(x);
      return all;
    };
    const days = (node: Node, on = new Set<Node>()): number => {
      const opt = options.get(node)?.[0];
      return !opt || on.has(node) ? 0 : (nominalLeadTimeDays(this.ds, opt) ?? 0) + Math.max(0, ...opt.upstream.filter((u) => this.state.has(u)).map((u) => days(u, new Set([...on, node]))));
    };
    const short = new Set([...this.state].flatMap(([node, st]) => (st.reqs.some((r) => r.parent_order === null && (r.kind === "forecast" || r.kind === "sales_order") && this.coverage(r).lateQty > EPS) ? [...madeOf(node)] : [])));
    for (const [node, st] of this.state) if (st.ssByBucket.some((q) => q > EPS) && [...madeOf(node)].some((x) => short.has(x))) out.set(node, this.start + Math.ceil(days(node)));
    return out;
  }
  /** What to order and make, and when each can be done. */
  work(): this {
    this.prepare();
    for (const node of this.net.order) {
      this.begun.add(node);
      this.seed(node);
      this.planNode(node);
    }
    this.askMachines();
    this.toSchedule();
    this.limitChecks();
    return this;
  }
  /** `asPlanned`: orders made firm from the plan, which `whole` has and this plan was not told of. Where it has the very same ones, they take their
   *  places. Null: one of them isn't there any more, and is taken out of the list. */
  outcome(asPlanned?: Set<string>, whole = this.ds): Planned | null {
    if (asPlanned && !this.putFirm(asPlanned, whole)) return null;
    const plan = this.result();
    const coverage = () => new Map([...this.state.values()].flatMap((st) => [...st.reqs, ...this.refusedAt(st)].map((r) => [r.id, this.coverage(r)] as [string, Coverage])));
    const used = (id: string): Chunk[] => {
      const r = this.reqById.get(id);
      return r ? this.pegsOn(r).flatMap((p) => this.pegChunks(p)).filter(([d]) => d < this.b.end + 3650).map(([d, q, , made]) => [Math.max(r.date, d), q, undefined, made]) : [];
    };
    const uses = (id: string): Use[] => {
      const out: Use[] = [], parts = [...(this.untilMemo.get(id) ?? [])].sort((a, b) => a[1] - b[1]).map((x): [number, Day] => [x[0], x[1]]);
      for (let [day, q, , made] of used(id).sort((a, b) => a[0] - b[0])) {
        // what is made on Monday and used on Tuesday morning is spoken for on Monday evening: nobody else can have it then
        const gone = Math.min(day, Math.max(made ?? day, day - 1));
        while (q > EPS && parts.length) {
          const n = Math.min(q, parts[0][0]);
          if (n > EPS) out.push({ day, gone, qty: n, until: Math.max(day, parts[0][1]) });
          q -= n;
          if ((parts[0][0] -= n) <= EPS) parts.shift();
        }
        if (q > EPS) out.push({ day, gone, qty: q, until: day });
      }
      return out;
    };
    return { plan, coverage, ready: this.outBy, arrivals: this.arrivals, used, uses, lasts: this.carried(uses), placed: this.placed, deliveries: this.deliveries };
  }

  // ------------------------------------------------------------------ the Schedule's dates
  /** Fit the runs into the hours of the machines, and give every order, receipt and requirement the dates that come out. */
  private toSchedule(): void {
    const ds = this.ds, beyond = this.b.end + 3650, jobs = new Map<string, Job>(), wants = new Map<string, Want>(), stock: { node: Node; id: string; qty: number; last?: Day }[] = [];
    const wantOf = (r: Req, seq: number | null = null): Want => {
      let w = wants.get(r.id);
      if (!w) wants.set(r.id, (w = { id: r.id, node: nodeKey(r.location, r.product), date: r.date, qty: r.qty, held: [], seq, until: this.untilMemo.has(r.id) ? Math.min(...this.untilMemo.get(r.id)!.map((x) => x[1])) : r.date }));
      return w;
    };
    const gone = new Map<string, number>(); // stock the plan writes off is for nobody: what it leaves can be used
    for (const p of this.pegs) if (p.supply_kind === "on_hand" && this.reqById.get(p.requirement_id)?.kind === "expiry") add(gone, p.supply_id, p.qty);
    const owned = new Set<string>(), only = new Set<string>(); // held for one sales order, or its goods have to go to whom the plan gave them
    for (const [node, st] of this.state) {
      const none = st.lp.strategy === "ATO" || ds.variantsOf.has(nodeProd(node)) || st.supplies.some((s) => s.kind === "follow_up"), all = !!st.barred || none;
      for (const s of st.supplies) if (none || s.segment !== null || (s.kind === "order" && this.orderById.get(s.id)!.sales_order !== null)) only.add(`${node} ${s.id}`);
      for (const s of st.supplies) if (all || s.segment !== null || (s.kind === "order" && this.orderById.get(s.id)!.sales_order !== null)) owned.add(`${node} ${s.id}`);
      for (const s of st.supplies) if (s.kind === "on_hand" && !owned.has(`${node} ${s.id}`)) stock.push({ node, id: s.id, qty: Math.max(0, s.qty - (gone.get(s.id) ?? 0)), last: this.shelfLeft(node) !== null && !this.tracked(node) ? this.start + this.shelfLeft(node)! : undefined });
      for (const r of st.reqs) if (r.qty > EPS) wantOf(r);
    }
    for (const p of this.pegs) {
      const w = wants.get(p.requirement_id);
      if (w && owned.has(`${w.node} ${p.supply_id}`)) w.held.push({ kind: p.supply_kind, supply: p.supply_id, qty: p.qty, last: p.last });
      if (w && only.has(`${w.node} ${p.supply_id}`)) w.own = true;
    }
    const free = (node: Node, id: string) => !owned.has(`${node} ${id}`);
    for (const o of this.orders) {
      const node = nodeKey(o.location, o.product), opt = this.optOf(o), ps = o.kind === "make" ? ds.productionSourceById.get(o.source_id)! : null;
      jobs.set(o.id, { id: o.id, kind: o.kind === "buy" && ds.settings.capacity_constrained && this.limit(opt) !== null ? "other" : o.kind, firm: false, frozen: false, node, qty: o.qty, start: Math.max(this.start, o.start_date),
        serves: [], comes: [[o.available_date, o.qty]], keeps: o.kind === "transfer" ? null : this.keepsFor(o.product), opt, ps, machines: {}, parts: this.divisible(o, ps),
        gives: [{ node, qty: o.qty, free: free(node, o.id), kind: "order" }, ...(ps ? coOutput(ps, o.qty) : []).map(([co, qty]) => ({ node: nodeKey(o.location, co), qty, free: free(nodeKey(o.location, co), o.id), kind: "co_product" as const }))
          .filter((g) => this.state.has(g.node) && g.qty > EPS)],
        wants: (this.orderInputs.get(o.id) ?? []).map((id) => this.reqById.get(id)!).filter((r) => r.qty > EPS).map((r) => Object.assign(wantOf(r), { seq: this.stepOf.get(r.id) ?? null })) });
    }
    const drawn = new Map<string, Req[]>();
    for (const [node, list] of this.reservedAt) for (const [rc] of list) {
      const r = this.reqById.get(`RV:${rc.id}:${nodeLoc(node)}:${nodeProd(node)}`);
      if (r && !drawn.get(rc.id)?.includes(r)) drawn.set(rc.id, [...(drawn.get(rc.id) ?? []), r]);
    }
    for (const [node, list] of this.receiptsAt) for (const rc of list) {
      const parts = this.arrivals.get(rc.id) ?? [], qty = sum(parts, (c) => c[1]);
      if (qty <= EPS) continue;
      const route = ds.productionSourceById.get(rc.source ?? ""), own = rc.kind === "production" && !!route && route.location === rc.location && route.product === rc.product;
      const start = own ? this.startOf(rc, route) : null, steps = own ? new Map(needs(ds, route, start, [], qty).map((n) => [n.product, n.operation])) : null;
      const comes = this.withLasts(rc.id, parts.map(([d, q]): Chunk => [this.available(rc, d), q]).sort((a, b) => a[0] - b[0]));
      const lane = rc.kind === "transfer" ? ds.laneById.get(rc.source ?? "") : undefined, from = drawn.get(rc.id) ?? [];
      const by: SupplyOption | null = lane?.destination === rc.location && from.length === 1 && from[0].location === lane.origin ? { kind: "transfer", source_id: lane.id, node, upstream: [], priority: 1, quota: null } : null;
      jobs.set(rc.id, { id: rc.id, hours: rc.scheduled && rc.start_date !== null && (start === rc.start_date || rc.start_date < this.start) ? new Map(Object.entries(rc.step_hours).map(([seq, at]) => [+seq, { from: (rc.start_date! - this.start) * 24 + at[0], to: (rc.start_date! - this.start) * 24 + at[1], unit: at[2] }])) : undefined, hour: start === null ? undefined : (start - this.start) * 24 + (start === rc.start_date ? rc.start_hour ?? 0 : 0), kind: start !== null ? "make" : by ? "transfer" : "other", firm: true, frozen: start !== null ? rc.scheduled || start < this.start + ds.frozen_days : from.length > 0 && rc.planned_for === null && (rc.start_date ?? comes[0][0]) <= this.start, node, qty, serves: [], start: start ?? Math.max(this.start, rc.start_date ?? comes[0][0]), comes: comes.map(([d, q, last]) => [d, q, last]),
        keeps: start === null ? null : this.keepsFor(rc.product), opt: by, ps: start === null ? null : route!, machines: own && rc.scheduled ? { ...Object.fromEntries(route.operations.map((op) => [op.seq, op.resource ?? ""])), ...rc.step_resources } : rc.step_resources, parts: start === null || rc.batches.length || this.way.oneGo ? null : this.divisible({ kind: "make", location: rc.location, product: rc.product, source_id: route!.id, start_date: start, qty }, route!), gives: [{ node, qty, free: free(node, rc.id), kind: "receipt" }],
        wants: (drawn.get(rc.id) ?? []).filter((r) => r.qty > EPS).map((r) => Object.assign(wantOf(r), { seq: steps?.get(r.product) ?? null })) });
    }
    // customers: what an order was promised, then the other orders, then the forecast; each in the order of the day it is wanted, then by priority
    const turns: (Turn & { r: Req })[] = [];
    for (const st of this.state.values()) for (const r of st.reqs) {
      if (r.parent_order !== null || (r.kind !== "forecast" && r.kind !== "sales_order") || r.qty <= EPS) continue;
      for (const p of this.promisedOf(r)) turns.push({ want: wantOf(r), qty: p.need, on: p.on, priority: r.priority, claim: r.kind === "forecast" ? 2 : p.kept && !this.way.inLine ? 0 : 1, r });
    }
    turns.sort((a, b) => a.claim - b.claim || a.on - b.on || a.r.priority - b.r.priority || this.tie(a.r, b.r));
    const follows = new Map([...wants].filter(([id]) => id.startsWith("FU:")));
    const told = new Map<string, { on: Day; need: number; kept: boolean }[]>(); // what each order was promised and no supply is counted for yet
    for (const p of this.pegs) {
      const j = p.supply_kind === "on_hand" ? undefined : jobs.get(p.supply_id), r = this.reqById.get(p.requirement_id);
      if (!r) continue;
      if (r.kind !== "sales_order" || r.parent_order !== null) { j?.serves.push({ order: r.parent_order, day: r.date, on: r.date, priority: r.priority, claim: r.parent_order !== null ? 1 : 2, qty: p.qty }); continue; }
      const parts = told.get(r.id) ?? told.set(r.id, this.promisedOf(r)).get(r.id)!;
      for (let left = p.qty; left > EPS;) {
        const n = parts.length > 1 ? Math.min(left, parts[0].need) : left;
        if (n > EPS) j?.serves.push({ order: null, day: r.date, on: parts[0].on, priority: r.priority, claim: parts[0].kept && !this.way.inLine ? 0 : 1, qty: n });
        left -= n;
        if ((parts[0].need -= n) <= EPS && parts.length > 1) parts.shift();
      }
    }
    this.fit = new Fit(ds, jobs, stock, beyond, follows, (j, first, second) => (j.firm ? this.inRuns(j, first) : this.inTwo(j, first, wantOf, second)), (j, rest) => { if (!j.firm) this.inOne(j, rest); }, this.way).run(turns);
    this.forTheDay(jobs);
    this.noWaste(jobs);
    this.takeDates(jobs, beyond);
  }
  /** In what amounts part of a run can be made on its own. Null: a batch, a fixed lot, or parts it takes for the whole order. */
  private divisible(o: Pick<Order, "kind" | "location" | "product" | "source_id" | "start_date" | "qty">, ps: ProductionSource | null): Job["parts"] {
    const { lot_sizing: ls, strategy } = this.state.get(nodeKey(o.location, o.product))!.lp;
    if (ls.policy === "FIXED" && ls.fixed_qty) return null;
    if (!ps) {
      const pu = o.kind === "buy" ? this.ds.purchasingSourceById.get(o.source_id)! : null;
      const step = Math.max(lotStep(o.qty, { mins: [ls.min_qty, pu?.moq ?? 0], roundings: [pu?.rounding_qty ?? null, this.ds.whole(o.product) ? 1 : null], maxes: [ls.max_qty], own: ls.rounding_qty }).step ?? 0, this.ds.whole(o.product) ? 1 : 0, o.qty * 1e-6);
      return pu && Math.abs(o.qty / step - Math.round(o.qty / step)) <= 1e-6 ? { least: Math.max(step, ls.min_qty, pu.moq), step } : null;
    }
    if (ps.operations.some((op) => op.batch_qty) || needs(this.ds, ps, o.start_date, [], o.qty).some((n) => n.per_order > 0)) return null;
    const m = ps.full_batches ? batchMultiple(ps) : null, own = strategy === "MTO", unit = Math.max(m ?? 0, own ? 0 : ls.rounding_qty ?? 0, this.ds.whole(o.product) ? 1 : 0);
    const step = unit > EPS ? unit * Math.ceil((o.qty * 1e-3) / unit - 1e-6) : o.qty * 1e-3; // whole pieces and packs, however many there are
    return unit > EPS && Math.abs(o.qty / unit - Math.round(o.qty / unit)) > 1e-6 ? null : { least: Math.max(step, own ? 0 : Math.max(ls.min_qty, ps.min_lot)), step };
  }
  /** Leave `first` of a planned run; the rest becomes a run of its own, for the same customers and with its share of the parts. */
  private inTwo(j: Job, first: number, wantOf: (r: Req, seq?: number | null) => Want, second?: number): Job {
    const o = this.orderById.get(j.id)!, node = j.node, left = first / o.qty, qty = second ?? o.qty - first, key = `${node}\u0002${o.kind}`, round = (x: number) => Math.round(x * 1e6) / 1e6;
    add(this.counters, key, 1);
    const id = `${PREFIX[o.kind]}-${String(this.nodeNo.get(node)).padStart(4, "0")}-${String(this.counters.get(key)).padStart(2, "0")}`;
    const rest: Order = { ...o, id, qty, start_qty: round(o.start_qty * (o.qty > EPS ? qty / o.qty : 0)), costs: {}, step_resources: {}, overtime_hours: {}, open_later: [] };
    this.orders.splice(this.orders.indexOf(o) + 1, 0, rest);
    this.orderById.set(id, rest);
    this.orderInputs.set(id, []);
    for (const g of j.gives) {
      const { supplies } = this.state.get(g.node)!, s = supplies.find((x) => x.id === o.id)!;
      supplies.push({ ...s, id, qty: second ?? s.qty * (1 - left) });
      s.qty *= left;
    }
    const wants = j.wants.map((w) => {
      const r = this.reqById.get(w.id)!, part: Req = { ...r, id: `R:${id}:${r.product}`, parent_order: id, qty: r.qty * (1 - left) };
      this.addReq(w.node, part);
      this.orderInputs.get(id)!.push(part.id);
      if (this.stepOf.has(r.id)) this.stepOf.set(part.id, this.stepOf.get(r.id)!);
      const held = w.held.map((p) => ({ ...p, qty: p.qty * (1 - left) }));
      w.held = w.held.map((p) => ({ ...p, qty: p.qty * left }));
      r.qty = w.qty = r.qty * left;
      return Object.assign(wantOf(part, w.seq), { held });
    });
    o.qty = j.qty = first;
    o.start_qty = round(o.start_qty * left);
    const comes = j.comes.map(([d, q, last]): Job["comes"][number] => [d, q * (1 - left), last]), gives = j.gives.map((g) => ({ ...g, qty: g.qty * (1 - left) }));
    j.comes = j.comes.map(([d, q, last]) => [d, q * left, last]);
    j.gives = j.gives.map((g) => ({ ...g, qty: g.qty * left }));
    const serves = j.serves.map((s) => ({ ...s, qty: s.qty * (1 - left) }));
    j.serves = j.serves.map((s) => ({ ...s, qty: s.qty * left }));
    return { ...j, id, qty, comes, gives, wants, serves, half: j.half ?? j.id };
  }
  /** A firm order keeps its number and its parts: only its work is in two, `first` of it now and the rest when the parts for that are there. */
  private inRuns(j: Job, first: number): Job {
    const left = first / j.qty, all = j.qty, order = j.half ?? j.id, nth = (this.runsOf.get(order) ?? 1) + 1;
    const part = (q: number, share: number) => (Math.abs(q - all) > 1e-9 ? q * share : share === left ? first : all - first), some = <T extends { qty: number }>(x: T, share: number): T => ({ ...x, qty: part(x.qty, share) });
    this.runsOf.set(order, nth);
    const cut = (share: number): Partial<Job> => ({ qty: part(all, share), comes: j.comes.map(([d, q, last]) => [d, q * share, last]), gives: j.gives.map((g) => some(g, share)), serves: j.serves.map((s) => some(s, share)) });
    const rest: Job = { ...j, ...cut(1 - left), id: `${order}/${nth}`, half: order, wants: j.wants.map((w) => ({ ...some(w, 1 - left), id: `${w.id}/${nth}`, held: w.held.map((p) => some(p, 1 - left)) })) };
    for (const w of j.wants) Object.assign(w, { qty: part(w.qty, left), held: w.held.map((p) => some(p, left)) });
    return Object.assign(j, cut(left)), rest;
  }
  private runsOf = new Map<string, number>();
  /** The other way round: two runs of one order are one order again, with the parts of both. */
  private inOne(j: Job, rest: Job): void {
    const o = this.orderById.get(j.id)!, other = this.orderById.get(rest.id)!, gone = new Set(rest.wants.map((w) => w.id));
    o.qty = j.qty;
    o.start_qty = Math.round((o.start_qty + other.start_qty) * 1e6) / 1e6;
    this.orders.splice(this.orders.indexOf(other), 1);
    this.orderById.delete(other.id);
    this.orderInputs.delete(other.id);
    for (const g of j.gives) {
      const st = this.state.get(g.node)!, s = st.supplies.find((x) => x.id === o.id)!, k = st.supplies.findIndex((x) => x.id === other.id);
      s.qty += st.supplies[k].qty;
      st.supplies.splice(k, 1);
    }
    for (const w of j.wants) this.reqById.get(w.id)!.qty = w.qty;
    for (const { id, node } of rest.wants) {
      const st = this.state.get(node)!, without = (list: Req[]) => { const k = list.findIndex((r) => gone.has(r.id)); if (k >= 0) list.splice(k, 1); };
      without(st.reqs);
      if (st.netted !== null && st.netted !== st.reqs) without(st.netted);
      this.reqById.delete(id);
    }
  }
  /** Days goods made or bought here keep, where a date can be given. */
  private keepsFor(product: string): number | null {
    const keeps = this.goesOff(product);
    return keeps === Infinity ? null : keeps;
  }
  /** The day a released run starts: its own, or counted back from the day it is due. Null when its place never works. */
  private startOf(rc: ScheduledReceipt, ps: ProductionSource): Day | null {
    if (rc.start_date !== null) return Math.max(this.start, rc.start_date);
    try {
      const cal = locationCalendar(this.ds, ps.location);
      return Math.max(this.start, scheduleMake(this.ds, ps, rc.qty, { available: grAfter(this.ds, rc.location, rc.product, cal.nextWorkday(expectedDate(rc) + 1)) }).start_date);
    } catch (e) {
      if (!(e instanceof NoWorkingTime)) throw e;
      return null;
    }
  }

  private takeDates(jobs: Map<string, Job>, beyond: Day): void {
    const ds = this.ds, { done, draws } = this.fit;
    // who gets what, by when: what the Schedule handed out, and what goes off or stays as the plan had it
    const served = new Set(draws.map((d) => d.want)), pegs = new Map<string, Peg>(), sooner = new Map<string, Day>();
    const kept = this.pegs.filter((p) => !served.has(p.requirement_id) && this.reqById.get(p.requirement_id)?.kind === "expiry");
    this.chunks.clear();
    this.pegsOfSupply.clear();
    this.byRequirement = null;
    for (const p of kept) this.chunks.set(p, [[this.start, p.qty, p.last]]);
    for (const d of draws) {
      const key = `${d.kind}|${d.supply}|${d.want}`, had = pegs.get(key);
      if (d.qty <= EPS) continue;
      if (had) had.qty += d.qty; else pegs.set(key, { supply_kind: d.kind, supply_id: d.supply, requirement_id: d.want, qty: d.qty, ...(d.last === undefined ? {} : { last: d.last }) });
      const p = pegs.get(key)!, list = this.chunks.get(p) ?? this.chunks.set(p, []).get(p)!, same = list.find((c) => c[0] === d.day && c[2] === d.last && c[3] === d.made);
      if (same) same[1] += d.qty; else list.push([d.day, d.qty, d.last, d.made]);
      if (d.kind === "order") sooner.set(d.supply, Math.min(sooner.get(d.supply) ?? Infinity, d.day));
    }
    this.pegs = [...pegs.values(), ...kept];
    for (const p of this.pegs) {
      this.chunks.get(p)!.sort((a, b) => a[0] - b[0]);
      this.pegsOfSupply.set(p.supply_id, [...(this.pegsOfSupply.get(p.supply_id) ?? []), p]);
    }
    const given = (id: string, kind: Peg["supply_kind"]) => (this.pegsOfSupply.get(id) ?? []).filter((p) => p.supply_kind === kind);
    const waitsFor = (id: string) => {
      const w = done.get(id)!.waits, r = w ? this.reqById.get(w.want) : undefined;
      return r ? { r, on: w!.day } : null;
    };
    for (const o of this.orders) {
      const d = done.get(o.id)!, node = nodeKey(o.location, o.product), about = { node, order: o.id, when: o.need_date, qty: o.qty }, waits = waitsFor(o.id);
      const planned = o.available_date, began = o.start_date, never = d.ready >= beyond;
      this.readyBy.set(o.id, d.lots.map(([on, q, last, out]) => [on, q, last, out]));
      this.outBy.set(o.id, d.lots.map(([on, q, , out]) => [out, q, undefined, on]));
      if (o.kind === "transfer" && !never && new Set(d.lots.map((l) => l[0])).size > 1) {
        this.deliveries.set(o.id, [...group(d.lots, (l) => String(l[0]))].map(([on, lots]) => ({ date: toIso(grBefore(ds, o.location, o.product, +on)), qty: sum(lots, (l) => l[1]) })));
      }
      if (o.kind === "make") this.placed.set(o.id, { steps: d.steps, end: d.end, out: never ? null : toIso(d.out), start: toIso(d.start), due: toIso(d.due), planned_start: toIso(began), planned_due: toIso(o.due_date), frozen: false });
      if (d.wanted !== undefined) o.need_date = Math.max(o.need_date, d.wanted);
      const mine = given(o.id, "order"), out = mine.length > 0 && mine.every((p) => this.isFor(p)) ? d.out : d.ready; // finished that day, a customer can have it that day
      if (!never && (d.start !== o.start_date || d.ready > planned || Math.min(o.kind === "make" ? d.ready : Infinity, sooner.get(o.id) ?? Infinity) < planned)) {
        o.start_date = d.start;
        o.due_date = Math.min(d.due || o.due_date, d.ready);
        o.available_date = d.ready > o.need_date ? out : d.ready;
        if (o.available_date < d.ready) o.due_date = o.available_date;
      }
      if (o.kind === "make" && !never && d.out < o.available_date) o.due_date = Math.min(o.due_date, o.available_date = d.out); // done that evening: the day the Schedule shows, whoever takes it the next morning
      o.projected_available_date = never ? null : o.available_date;
      o.delay_days = never ? -1 : Math.max(0, o.available_date - o.need_date);
      o.projected_on_time_qty = sum(d.lots.filter(([on]) => Math.min(on, d.ready > o.need_date ? out : on) <= o.need_date), (c) => c[1]);
      if (waits && (never || o.available_date > planned)) {
        o.limited_by = waits.r.product;
        o.limited_at = waits.r.location;
        o.limited_until = waits.on < beyond ? waits.on : null;
      }
      const st = this.state.get(node)!, supply = st.supplies.find((s) => s.kind === "order" && s.id === o.id)!;
      if (!never) supply.avail_date = o.available_date;
      for (const s of o.kind === "make" ? ds.productionSourceById.get(o.source_id)!.co_products : []) {
        const co = this.state.get(nodeKey(o.location, s.product))?.supplies.find((x) => x.kind === "co_product" && x.id === o.id);
        if (co && !never) co.avail_date = o.available_date;
      }
      o.lot_excess = Math.max(0, o.qty - sum(mine, (p) => p.qty));
      if (o.kind === "make") {
        const ot = new Map<string, number>();
        for (const x of d.steps) if (x.ot > 1e-6) add(ot, x.resource, x.ot);
        o.step_resources = Object.fromEntries(d.steps.filter((x) => x.resource !== this.primary(o.source_id, x.seq)).map((x) => [x.seq, x.resource]));
        o.overtime_hours = Object.fromEntries([...ot].map(([id, h]) => [id, Math.round(h * 1e4) / 1e4]));
        const moved = o.available_date - planned;
        if (!never && !waits && (moved > 0 || o.start_date < began)) {
          o.capacity_shift_days = moved || o.start_date - began;
          const late = o.available_date - o.need_date;
          if (moved > 0) this.exc("CAPACITY_LATE", late > 0 ? "warning" : "info", `${o.id} fits the machines${d.steps.some((x) => x.asks) ? ", crews and tools" : ""} only ${moved} d later: available ${toIso(o.available_date)}` + (late > 0 ? `, ${late} d after it is needed` : ""), about);
          else this.exc("CAPACITY_EARLIER", "info", `${o.id} starts ${toIso(o.start_date)}, ${began - o.start_date} d earlier than it would, to fit the machines`, about);
        }
        for (const [seq, rid] of Object.entries(o.step_resources)) {
          this.exc("ALTERNATIVE_MACHINE", "info", `${o.id} step ${seq} runs on ${rid} instead of ${this.primary(o.source_id, +seq)}, which is full`, { ...about, resource: rid });
        }
      }
      this.cost(o, this.optOf(o), o.qty);
      const overtime = Object.entries(o.overtime_hours);
      if (overtime.length) {
        const cost = sum(overtime, ([r, h]) => h * costing.overtimeExtra(ds.resourceById.get(r)));
        o.costs.overtime = cost;
        o.total_cost += cost;
        o.unit_cost = o.qty > 0 ? o.total_cost / o.qty : 0;
        this.kpi.production_cost += cost;
        this.exc("OVERTIME_PLANNED", "info", `${o.id} fits with ` + overtime.map(([r, h]) => `${f1(h)} h overtime on ${r}`).join(", ") + (cost > 0 ? ` (costing ${f0(cost)})` : ""), about);
      }
    }
    for (const rc of ds.receipts) {
      const j = jobs.get(rc.id), d = done.get(rc.id), was = this.receiptDate(rc);
      this.receiptDates.set(rc.id, was);
      if (!j || !d) continue;
      if (j.kind === "make") this.placed.set(rc.id, { steps: d.steps, end: d.end, out: d.ready < beyond ? toIso(d.out) : null, start: toIso(d.start), due: toIso(d.due), planned_start: toIso(j.start), planned_due: toIso(rc.due_date), frozen: j.frozen,
        ...(d.runs ? { runs: d.runs.map((x) => ({ qty: x.qty, steps: x.steps, end: x.end, out: x.ready < beyond ? toIso(x.out) : null, start: toIso(x.start), due: toIso(x.due) })) } : {}) });
      if (j.kind === "make" || d.moved) {
        const all = d.ready < beyond ? d.lots : [...d.lots, [beyond, j.qty - sum(d.lots, (c) => c[1])] as Chunk];
        this.arrivals.set(rc.id, all.map(([on, q, , out]) => [on < beyond ? this.cameIn(rc, on, out) : on, q]));
        const st = this.state.get(j.node)!, at = st.supplies.findIndex((s) => s.kind === "receipt" && s.id === rc.id), own = st.supplies[at];
        if (at >= 0) st.supplies.splice(at, st.supplies.filter((s) => s.kind === "receipt" && s.id === rc.id).length, ...this.arrivals.get(rc.id)!.map(([on, qty]): Supply => {
          const day = on < beyond ? this.available(rc, on) : beyond;
          return { ...own, qty, date: day, avail_date: day };
        }));
        this.receiptDates.set(rc.id, Math.max(...st.supplies.filter((s) => s.id === rc.id && s.kind === "receipt").map((s) => s.avail_date)));
      }
      const on = this.receiptDates.get(rc.id)!, waits = waitsFor(rc.id), meant = expectedDate(rc), later = on > was;
      if (waits && (later || (j.kind === "make" && d.out > meant))) { // there the same morning, but no longer done the day before, when a customer could have fetched it
        const { r } = waits, got = sum(this.pegsOn(r).flatMap((p) => this.pegChunks(p)).filter(([x]) => x <= Math.max(r.date, this.start)), (c) => c[1]);
        // what is made of the parts that are there, and when the rest is
        const made = d.runs?.map((x) => `${g(x.qty)} ${x.ready < beyond ? `by ${toIso(x.out)}` : "not at all"}`);
        this.exc("FIRM_PARTS_LATE", "warning", `${rc.id}: ${f1(Math.max(0, r.qty - got))} of ${r.product} it needs ` + (waits.on < beyond ? `come only on ${toIso(waits.on)}` : "are not planned to come at all") +
          (made ? `. It is made in ${made.length} runs: ${made.slice(0, -1).join(", ")} and ${made.at(-1)}, not all by ${toIso(meant)}` : on < beyond ? `. It is planned for ${toIso(later ? on : d.out)}, not ${toIso(later ? was : meant)}` : ". It is not planned to be done"), { node: j.node, order: rc.id, when: r.date, qty: j.qty });
      }
    }
    this.sayLate(waitsFor, beyond);
    // what a run or a load takes, on the day it takes it
    for (const [id, j] of jobs) for (const w of j.wants) {
      const r = this.reqById.get(w.id)!, d = done.get(id)!, day = d.windows.get(w.seq ?? [...d.windows.keys()][0]) ?? d.start;
      if (d.ready >= beyond && !d.steps.length) continue;
      if (day > r.date && d.waits) r.asked ??= r.date;
      r.date = Math.max(this.start, day);
      if (j.kind !== "transfer") for (const p of this.pegsOn(r)) for (const c of this.chunks.get(p)!) if (c[0] === r.date + 1 && (c[3] ?? c[0]) <= r.date) c[0] = r.date; // done that morning
    }
    this.sayNotYet();
    this.resDaily.clear();
    this.resOrders.clear();
    for (const [id, d] of done) for (const s of d.steps) {
      const daily = this.fit.daily(s), all = sum(daily, (c) => c[1]) || 1, on = (hours: number) => daily.map(([x, h]): [Day, number] => [x, (h * hours) / all]), j = jobs.get(id)!;
      this.load(s.resource, 0, 0, 0, id, nodeProd(j.node), j.firm, daily);
      if (s.labor && s.labor_hours > 0) this.load(s.labor, 0, 0, 0, id, nodeProd(j.node), j.firm, on(s.labor_hours));
      for (const t of s.tools) this.load(t, 0, 0, 0, id, nodeProd(j.node), j.firm, daily);
    }
  }
  /** Every order that comes later than it is needed says so, with the day it comes now and why; one that is in time again says nothing. */
  private sayLate(waitsFor: (id: string) => { r: Req; on: Day } | null, beyond: Day): void {
    const past = new Map(this.exceptions.filter((e) => e.code === "START_IN_PAST").map((e) => [e.order_id!, e])), said = new Set(this.exceptions.filter((e) => e.code === "CAPACITY_LATE").map((e) => e.order_id)), still = new Set<Exc>();
    for (const o of this.orders) {
      const day = o.projected_available_date, about = { node: nodeKey(o.location, o.product), order: o.id, when: o.need_date, qty: o.qty }, after = `${o.delay_days} d after`, had = past.get(o.id), waits = waitsFor(o.id);
      if (day !== null && o.delay_days <= 0) { Object.assign(o, { start_in_past: false, wanted_start: null }); continue; }
      const text = `${o.kind} ${o.id}: start would be before today; ` + (day === null ? "it is not planned to be done" : `earliest availability ${toIso(day)} (${after} need)`);
      if (had) (still.add(had), Object.assign(had, { message: text, date: o.need_date }));
      if (waits) this.exc("PARTS_LATE", "warning", `${o.id}: the ${waits.r.product} it needs ` + (waits.on < beyond ? `comes only on ${toIso(waits.on)}` : "is not planned to come at all") +
        (day === null ? ". It is not planned to be done" : `. It is available ${toIso(day)}, ${after} it is needed`), about);
      else if (!had && !said.has(o.id)) {
        const e = o.start_in_past ? this.make("START_IN_PAST", "warning", text, about) : this.make("CAPACITY_LATE", "warning", `${o.id} is available ` + (day === null ? "after the plan ends" : `only ${toIso(day)}, ${after} it is needed`), about);
        (still.add(e), this.exceptions.push(e));
      }
    }
    this.exceptions = this.exceptions.filter((e) => e.code !== "START_IN_PAST" || still.has(e));
  }
  /** A firm order that seemed to come too soon, now that the runs have their hours: nobody pushes out what is taken when it comes. */
  private sayNotYet(): void {
    /** Later its machines are taken, or another takes the goods it carries: it is made, or leaves, while it can. */
    const stays = (id: string, day: Day, needed: Day) => {
      const rc = this.firm.get(id), from = rc?.kind === "transfer" ? rc.reservations : [], out = (rc?.start_date ?? day) - day;
      return !this.fit.roomLater(id, needed - day, needed) || from.some((v) => this.state.get(nodeKey(v.location, v.product))?.reqs.some((r) => r.parent_order !== id && r.qty > EPS && r.date >= day + out && r.date <= needed + out));
    };
    const one = new Map<string, Exc>(); // a run that comes on several days is one order, and is moved once
    for (const e of this.exceptions) if (e.code === "RESCHEDULE_OUT") {
      const had = one.get(e.order_id!);
      if (had) Object.assign(had, { date: Math.min(had.date!, e.date!), qty: (had.qty ?? 0) + (e.qty ?? 0) });
      else one.set(e.order_id!, e);
    }
    this.exceptions = this.exceptions.flatMap((e): Exc[] => {
      if (e.code !== "RESCHEDULE_OUT" && e.code !== "RECEIPT_NOT_NEEDED") return [e];
      if (e.code === "RESCHEDULE_OUT" && one.get(e.order_id!) !== e) return [];
      const id = e.order_id!, st = this.state.get(nodeKey(e.location!, e.product!))!, rc = this.firm.get(id), day = Math.max(this.receiptDates.get(id) ?? e.date!, rc ? rc.confirmed_date ?? rc.due_date : 0);
      const taken = (this.pegsOfSupply.get(id) ?? []).filter((p) => p.supply_kind === "receipt" && p.qty > EPS).map((p) => this.reqById.get(p.requirement_id)!).filter((r) => r && r.kind !== "expiry");
      if (!taken.length && e.code !== "RESCHEDULE_OUT") return [e];
      const first = Math.min(...taken.map((r) => r.date), e.code === "RESCHEDULE_OUT" ? e.date! : Infinity), tolerance = st.lp.reschedule_out_tolerance_days ?? this.ds.settings.reschedule_out_tolerance_days;
      // what leaves or is used in the morning has to be made by the evening before; a customer can have it the day it is made
      const before = rc?.kind === "production" && taken.some((r) => r.parent_order !== null && r.date === first), needed = before ? locationCalendar(this.ds, e.location!).prevWorkday(first - 1) : first;
      if (needed - day <= tolerance + EPS || stays(id, day, needed)) return [];
      return [this.make("RESCHEDULE_OUT", e.severity, `${id}: arrives ${toIso(day)} but is first needed ${toIso(needed)}${before ? ", the evening before it leaves or is used" : ""}; push it out by ${needed - day} d`, { node: nodeKey(e.location!, e.product!), order: id, when: needed, qty: e.qty ?? undefined })];
    });
  }
  /** Give the firm orders the places of the planned ones they were made from. False: not all of them have one. */
  private putFirm(ids: Set<string>, whole: Data): boolean {
    const all = ids.size, beyond = this.b.end + 3650, kinds = { make: "production", buy: "purchase", transfer: "transfer" }, same = (a: number, b: number) => Math.abs(a - b) <= 1e-6;
    const what = (x: { location: string; product: string }) => `${nodeKey(x.location, x.product)}`;
    // on its dates in the plan, or on those the Schedule showed when it was applied: the day its first step begins and the day it is done
    const dated = (o: Order, rc: ScheduledReceipt) => {
      const p = rc.scheduled ? this.placed.get(o.id) : undefined, first = p?.steps.length ? this.start + Math.max(0, Math.floor((Math.min(...p.steps.map((x) => x.start)) - this.fit.turn) / 24)) : o.start_date;
      return (rc.due_date === o.due_date && (rc.kind === "purchase" || rc.start_date === o.start_date)) || (!!p?.out && rc.due_date === toDay(p.out) && rc.start_date === first);
    };
    const free = group(this.orders, (o) => `${kinds[o.kind]}|${what(o)}|${o.source_id}`), pairs: [ScheduledReceipt, Order][] = [];
    for (const rc of whole.receipts) {
      if (!ids.has(rc.id)) continue;
      const list = free.get(`${rc.kind}|${what(rc)}|${rc.source}`) ?? [], at = list.findIndex((o) => {
        const needs = (this.orderInputs.get(o.id) ?? []).map((id) => this.reqById.get(id)!).filter((r) => r.qty > EPS), sent = this.deliveries.get(o.id) ?? [], held = rc.reservations.filter((v) => v.qty > EPS);
        return same(o.qty, rc.qty) && dated(o, rc) && o.sales_order === rc.sales_order && o.projected_available_date !== null &&
          (rc.kind === "purchase" || (needs.length === held.length && needs.every((r) => held.some((v) => what(v) === what(r) && same(v.qty, r.qty))))) &&
          sent.length === rc.confirmations.length && sent.every((c, i) => toDay(c.date) === rc.confirmations[i].date && same(c.qty, rc.confirmations[i].qty)) &&
          Object.keys({ ...o.step_resources, ...rc.step_resources }).every((k) => o.step_resources[+k] === rc.step_resources[k]);
      });
      if (at < 0) ids.delete(rc.id); else pairs.push([rc, list.splice(at, 1)[0]]);
    }
    if (pairs.length < all) return false;
    const names = new Map(pairs.map(([rc, o]) => [o.id, rc.id])), gone = new Set(names.keys()), costs = { purchase: "purchase_cost", transport: "transport_cost", ordering: "ordering_cost", handling: "handling_cost", production: "production_cost", setup: "setup_cost", overtime: "production_cost" } as const;
    const waited = new Set(pairs.flatMap(([, o]) => (this.keepsWaiting(o.id) ? [o.id] : [])));
    this.ds = whole;
    this.firm = new Map(whole.receipts.map((r) => [r.id, r]));
    const inputs = new Map<string, string>(); // what they take has a name of its own
    const bits = new Map<string, [Day, number][]>();
    for (const [rc, o] of pairs) {
      const node = nodeKey(rc.location, rc.product), on = o.available_date, some = this.comesOn(o);
      if (some) bits.set(rc.id, some);
      for (const [k, c] of Object.entries(costs)) this.kpi[c] -= o.costs[k] ?? 0;
      this.orderById.delete(o.id);
      this.receiptsAt.set(node, [...(this.receiptsAt.get(node) ?? []), rc]);
      this.arrivals.set(rc.id, (this.readyBy.get(o.id) ?? []).map(([d, q, last], i) => [d < beyond ? this.cameIn(rc, d, this.outBy.get(o.id)![i][0]) : d, q, last]));
      this.receiptDates.set(rc.id, on);
      const place = this.placed.get(o.id);
      if (place) this.placed.set(rc.id, { ...place, frozen: rc.scheduled || rc.start_date! < this.start + whole.frozen_days });
      for (const m of [this.placed, this.readyBy, this.outBy, this.deliveries]) m.delete(o.id);
      for (const id of this.orderInputs.get(o.id) ?? []) {
        const q = this.reqById.get(id)!;
        inputs.set(id, `RV:${rc.id}:${q.location}:${q.product}`);
        q.parent_order = rc.id;
      }
      this.orderInputs.delete(o.id);
    }
    this.orders = this.orders.filter((o) => !gone.has(o.id));
    for (const [was, id] of inputs) {
      const q = this.reqById.get(was)!;
      q.id = id;
      for (const m of [this.reqById, this.untilMemo, this.stepOf] as Map<string, unknown>[]) if (m.has(was)) (m.set(id, m.get(was)), m.delete(was));
    }
    for (const st of this.state.values()) for (const sp of st.supplies) {
      const id = names.get(sp.id);
      if (id && (sp.kind === "order" || sp.kind === "co_product")) Object.assign(sp, { id, kind: sp.kind === "order" ? "receipt" : sp.kind, fixed: this.firm.get(id)!.scheduled });
    }
    for (const st of this.state.values()) st.supplies = st.supplies.flatMap((sp) => (names.size && sp.kind === "receipt" && bits.has(sp.id) ? bits.get(sp.id)!.map(([day, qty]): Supply => ({ ...sp, qty, date: day, avail_date: day })) : [sp]));
    this.pegsOfSupply.clear();
    this.byRequirement = null;
    for (const p of this.pegs) {
      p.requirement_id = inputs.get(p.requirement_id) ?? p.requirement_id;
      if (names.has(p.supply_id)) Object.assign(p, { supply_id: names.get(p.supply_id), supply_kind: p.supply_kind === "order" ? "receipt" : p.supply_kind });
      this.pegsOfSupply.set(p.supply_id, [...(this.pegsOfSupply.get(p.supply_id) ?? []), p]);
    }
    for (const [id, by] of this.resOrders) this.resOrders.set(id, new Map([...by].map(([key, x]) => (names.has(x.order) ? [`${names.get(x.order)}\u0002${x.product}\u0002true`, { ...x, order: names.get(x.order)!, firm: true }] : [key, x]))));
    // the machines are why it has the day it has now: that is only worth a word when a customer waits
    this.exceptions = this.exceptions.filter((e) => !gone.has(e.order_id ?? "") || !["START_IN_PAST", "FENCE_SHIFT", "CAPACITY_LATE", "PARTS_LATE", "CAPACITY_EARLIER"].includes(e.code) || (["CAPACITY_LATE", "PARTS_LATE"].includes(e.code) && waited.has(e.order_id!)));
    for (const e of this.exceptions) {
      e.order_id = names.get(e.order_id ?? "") ?? e.order_id;
      e.message = e.message.replace(/\b(?:MO|PR|TO)-\d+-\d+\b/g, (id) => names.get(id) ?? id);
    }
    return true;
  }
  /** Whether a customer waits for this supply, or for something that itself waits for it. */
  private keepsWaiting(id: string, seen = new Set<string>()): boolean {
    return !seen.has(id) && !!seen.add(id) && (this.pegsOfSupply.get(id) ?? []).some((p) => {
      const r = this.reqById.get(p.requirement_id);
      if (!r) return false;
      if (r.parent_order !== null) return this.fit.done.get(r.parent_order)?.waits?.want === r.id && this.keepsWaiting(r.parent_order, seen);
      return this.isFor(p) && this.pegChunks(p).some(([d]) => d > (r.asked ?? r.date));
    });
  }
  private isFor(p: Peg): boolean {
    const r = this.reqById.get(p.requirement_id);
    return r?.kind === "forecast" || r?.kind === "sales_order";
  }

  private nextDays(uses: [Day, number][], days: number): number[] {
    return this.b.items.map((bk) => sum(uses, ([d, q]) => (d >= bk.start && d < bk.start + days ? q : 0)));
  }
  /** A run that waits for its machine takes its parts later than it asked for them: what is only planned to be bought for it comes for that day,
   *  and not before. Never later than anybody takes of it, than the reserve allows, or in a week its supplier has no room in. */
  private forTheDay(jobs: Map<string, Job>): void {
    const { done, draws } = this.fit, takes = new Map<string, { on: Day; node: Node }>(), end = this.b.end;
    for (const [id, j] of jobs) for (const w of j.wants) {
      const d = done.get(id);
      if (d) takes.set(w.id, { on: d.windows.get(w.seq ?? [...d.windows.keys()][0]) ?? d.start, node: w.node });
    }
    const on = (g: Draw) => takes.get(g.want)?.on ?? Math.max(g.day, this.reqById.get(g.want)?.date ?? g.day);
    const nodeOf = (g: Draw) => takes.get(g.want)?.node ?? ((r) => (r ? nodeKey(r.location, r.product) : ""))(this.reqById.get(g.want));
    const from = group(draws.filter((g) => g.qty > EPS && g.kind === "order"), (g) => g.supply), uses = group(draws.filter((g) => g.qty > EPS), nodeOf);
    const buys = [...jobs.values()].filter((j) => j.kind === "buy" && !j.firm && (from.get(j.id)?.length ?? 0) > 0 && done.get(j.id)!.ready < Math.min(end, ...from.get(j.id)!.map(on)));
    for (const [node, list] of group(buys, (j) => j.node)) {
      const st = this.state.get(node)!, free = new Set(st.supplies.filter((s) => s.segment === null).map((s) => `${s.kind}|${s.id}`)), there = new Float64Array(end - this.start + 1);
      const move = (day: Day, q: number) => { for (let k = Math.max(0, day - this.start); k < there.length; k++) there[k] += q; };
      move(this.start, this.isCustomer(node) ? 0 : st.lp.on_hand);
      for (const s of st.supplies) if (s.segment === null && s.kind !== "on_hand") for (const [day, q] of done.get(s.id)?.lots.length ? done.get(s.id)!.lots.map((l) => [l[0], (l[1] / jobs.get(s.id)!.qty) * s.qty]) : [[s.avail_date, s.qty]]) move(day, q);
      for (const g of uses.get(node) ?? []) if (g.kind === "on_hand" || free.has(`${g.kind}|${g.supply}`)) move(on(g), -g.qty);
      for (const r of st.reqs) if (r.kind === "expiry") move(r.date, -r.qty);
      for (const j of list) {
        const { ready } = done.get(j.id)!, gets = from.get(j.id)!, own = !free.has(`order|${j.id}`);
        const first = Math.min(end, ...gets.map(on)), early = st.lp.safety_time_days;
        let to = early ? locationCalendar(this.ds, nodeLoc(node)).addWorkdays(first, -early) : first;
        for (let d = Math.max(ready, this.start); !own && d < to; d++) if (there[d - this.start] - j.qty < this.keptOn(st, st.lp, false, d) - EPS) to = d;
        const sch = to > ready ? this.fit.delivered(j, to) : null;
        if (!sch || sch.available_date <= ready || sch.start_date < this.start) continue;
        const limit = this.limit(j.opt!), loads = limit === null ? null : this.loads(this.supplierLoad, j.opt!.source_id), week = (s: Schedule) => this.b.indexOf(s.ship_date ?? s.start_date);
        if (loads) {
          const was = week(schedule(this.ds, j.opt!, j.qty, { available: ready })), next = week(sch), b = this.b.items[next];
          if (was !== next && (!b || loads[next] + j.qty > (limit! * (b.end - b.start)) / 7 + 1e-6)) continue;
          if (was !== next) {
            if (was >= 0 && was < loads.length) loads[was] -= j.qty;
            loads[next] += j.qty;
          }
        }
        this.fit.comes(j, sch, gets);
        if (!own) (move(ready, -j.qty), move(sch.available_date, j.qty));
      }
    }
  }
  /** Runs that wait for their machine use their parts later than they asked for them. Goods that go off, bought as if all were used at once, would
   *  go to waste: a planned purchase brings what is used of it, and what is to be kept in reserve on the days it is good. */
  private noWaste(jobs: Map<string, Job>): void {
    const { done, draws } = this.fit, at = new Map<Node, Job[]>(), given = new Map<string, number>(), used = new Map<string, Day>(), nodeOf = new Map<string, Node>();
    for (const [id, j] of jobs) {
      if (j.kind === "buy" && !j.firm && j.keeps !== null && done.has(id)) at.set(j.node, [...(at.get(j.node) ?? []), j]);
      const d = done.get(id);
      for (const w of d ? j.wants : []) (used.set(w.id, d!.windows.get(w.seq ?? [...d!.windows.keys()][0]) ?? d!.start), nodeOf.set(w.id, w.node));
    }
    for (const g of draws) add(given, `${g.kind}|${g.supply}|${g.kind === "co_product" ? this.reqById.get(g.want)?.product : ""}`, g.qty);
    // a run that waits also takes what was thought to go to waste
    for (const p of this.pegs.filter((p) => this.reqById.get(p.requirement_id)?.kind === "expiry")) {
      const r = this.reqById.get(p.requirement_id)!, st = this.state.get(nodeKey(r.location, r.product))!, all = sum(st.supplies.filter((s) => s.id === p.supply_id && s.kind === p.supply_kind), (s) => s.qty);
      const rest = Math.max(0, all - (given.get(`${p.supply_kind}|${p.supply_id}|${p.supply_kind === "co_product" ? r.product : ""}`) ?? 0));
      if (p.qty > rest + EPS) this.notWasted(st, p, rest);
    }
    for (const [node, buys] of at) {
      const st = this.state.get(node)!, free = (id: string, kind: string) => st.supplies.some((s) => s.id === id && s.kind === kind && s.segment === null), left = (j: Job) => Math.max(0, j.qty - (given.get(`order|${j.id}|`) ?? 0)), goes = (j: Job) => done.get(j.id)!.ready + j.keeps! + 1;
      const uses = draws.filter((g) => nodeOf.get(g.want) === node || this.reqById.get(g.want)?.parent_order === null && nodeKey(this.reqById.get(g.want)!.location, this.reqById.get(g.want)!.product) === node)
        .filter((g) => g.kind === "on_hand" || free(g.supply, g.kind)).map((g): [Day, number] => [Math.max(g.day, used.get(g.want) ?? g.day), g.qty]);
      const { safety_stock: pol } = st.lp;
      if (pol.method === "days_of_supply" && st.ssByBucket.some((q) => q > 0)) st.ssByBucket = this.nextDays(uses, pol.days ?? 0);
      const bought = new Set(buys.map((j) => j.id)), gone = this.pegs.filter((p) => bought.has(p.supply_id) && this.reqById.get(p.requirement_id)?.kind === "expiry");
      for (const p of gone) this.notWasted(st, p, 0);
      const moves: [Day, number][] = [[this.start, this.isCustomer(node) ? 0 : st.lp.on_hand], ...uses.map(([d, q]): [Day, number] => [d, -q]), ...st.reqs.filter((r) => r.kind === "expiry").map((r): [Day, number] => [r.date, -r.qty])];
      for (const s of st.supplies) if (s.segment === null && s.kind !== "on_hand") for (const [d, q] of done.get(s.id)?.lots.length ? done.get(s.id)!.lots.map((l) => [l[0], (l[1] / jobs.get(s.id)!.qty) * s.qty]) : [[s.avail_date, s.qty]]) moves.push([d, q]);
      for (const j of buys) if (free(j.id, "order")) moves.push([goes(j), -left(j)]);
      for (const j of buys.sort((a, b) => done.get(a.id)!.ready - done.get(b.id)!.ready)) {
        const from = done.get(j.id)!.ready, end = goes(j), o = this.orderById.get(j.id)!, over = left(j);
        if (over <= EPS || end >= this.b.end) continue;
        let cut = 0;
        if (j.parts && free(j.id, "order")) {
          const days = [from, ...moves.map(([d]) => d), ...this.b.items.map((bk) => bk.start)].filter((d) => d >= from && d < end);
          const spare = Math.min(...days.map((d) => sum(moves, ([on, q]) => (on <= d ? q : 0)) - this.keptOn(st, st.lp, false, d))), { least, step } = j.parts, want = j.qty - Math.min(over, Math.max(0, spare));
          cut = Math.max(0, j.qty - (want <= EPS ? 0 : Math.max(least, Math.ceil(want / step - 1e-6) * step)));
        }
        if (cut > EPS) {
          const share = 1 - cut / j.qty, s = st.supplies.find((x) => x.id === j.id && x.kind === "order")!;
          moves.push([from, -cut], [end, cut]);
          Object.assign(o, { qty: o.qty - cut, start_qty: Math.round(o.start_qty * share * 1e6) / 1e6 });
          j.qty = s.qty = o.qty;
          j.gives = j.gives.map((g) => ({ ...g, qty: o.qty }));
          done.get(j.id)!.lots = done.get(j.id)!.lots.map((l) => [l[0], l[1] * share, l[2], l[3]]);
          if (o.qty <= EPS) {
            this.orders.splice(this.orders.indexOf(o), 1);
            this.orderById.delete(o.id);
            this.orderInputs.delete(o.id);
            st.supplies.splice(st.supplies.indexOf(s), 1);
            jobs.delete(o.id);
            done.delete(o.id);
            this.exceptions = this.exceptions.filter((e) => e.order_id !== o.id);
            continue;
          }
        }
        if (left(j) > EPS) {
          this.lotExpires(node, st, end - 1, left(j), j.id, j.keeps!);
          this.pegs.push({ supply_kind: "order", supply_id: j.id, requirement_id: st.reqs.at(-1)!.id, qty: left(j) });
        }
      }
    }
  }
  /** Less of a supply goes to waste than was thought. */
  private notWasted(st: State, p: Peg, qty: number): void {
    const r = this.reqById.get(p.requirement_id)!, w = this.wasted.get(r.id), out = <T>(list: T[] | null, x: T) => { const i = list?.indexOf(x) ?? -1; if (i >= 0) list!.splice(i, 1); };
    r.qty -= p.qty - qty;
    p.qty = qty;
    if (p.qty <= EPS) out(this.pegs, p);
    if (r.qty > EPS) {
      if (w) Object.assign(w.e, { qty: r.qty, message: w.say(r.qty) });
      return;
    }
    if (w) out(this.exceptions, w.e);
    out(st.reqs, r);
    out(st.netted, r);
    this.reqById.delete(r.id);
  }
  private wasted = new Map<string, { e: Exc; say: (qty: number) => string }>();

  /** The last day of use of what each transfer brings: the batches it takes where it starts, place by place on the way down. */
  private carried(uses: (id: string) => Use[]): Map<string, [Day, number][]> {
    const out = new Map<string, [Day, number][]>(this.sent ??= underWay(this.ds));
    for (const node of [...this.net.order].sort((a, b) => this.net.llc.get(b)! - this.net.llc.get(a)!)) {
      const st = this.state.get(node)!, own = this.shelf(node);
      const sends = new Set(st.reqs.filter((r) => r.kind === "transfer" && (this.orderById.get(r.parent_order ?? "")?.kind ?? "transfer") === "transfer").map((r) => r.id));
      if (own === null || !sends.size) continue;
      const left = this.shelfLeft(node)!, tracked = this.tracked(node), stock = this.isCustomer(node) ? 0 : st.lp.on_hand;
      const shelf = tracked ? onShelf(this.expiring.get(node) ?? [], stock) : new Shelf();
      if (!tracked && stock > EPS) shelf.add(this.start + left, stock, "");
      const comes: [Day, Day, number][] = [];
      const bring = (id: string, kind: string, parts: Chunk[]) => {
        const lots = (out.get(id) ?? []).map((x): [Day, number] => [x[0], x[1]]);
        for (let [d, q] of parts) {
          while (q > EPS && lots.length) {
            const n = Math.min(q, lots[0][1]);
            comes.push([d, lots[0][0], n]);
            q -= n;
            if ((lots[0][1] -= n) <= EPS) lots.shift();
          }
          if (q > EPS) comes.push([d, d + (kind === "transfer" ? left : own), q]);
        }
      };
      for (const rc of this.receiptsAt.get(node) ?? []) if (!rc.sales_order) bring(rc.id, rc.kind, (this.arrivals.get(rc.id) ?? []).map(([d, q]) => [this.available(rc, d), q]));
      for (const s of st.supplies) if (s.kind === "order") bring(s.id, this.orderById.get(s.id)!.kind, this.readyBy.get(s.id) ?? []);
      const takes = st.reqs.filter((r) => r.kind !== "expiry").flatMap((r) => uses(r.id).map((u) => ({ ...u, r })));
      const days = [...new Set([...comes.map((c) => c[0]), ...takes.map((t) => t.day)])].sort((a, b) => a - b);
      const comesOn = group(comes, (c) => String(c[0])), takesOn = group(takes, (t) => String(t.day));
      for (const d of days) {
        shelf.expire(d);
        for (const [, last, q] of comesOn.get(String(d)) ?? []) shelf.add(last, q, "");
        shelf.day(takesOn.get(String(d)) ?? [], (u, last, q) => {
            const { r } = u as (typeof takes)[number];
            if (!sends.has(r.id)) return;
            const id = r.parent_order!, got = out.get(id) ?? [];
            got.push([last, q]);
            out.set(id, got.sort((a, b) => a[0] - b[0]));
        });
      }
    }
    return out;
  }

  /** The days a supply comes on, with how much, where that is more than one: a load goes as its goods are there. A run counts when it is done,
   *  unless somebody takes of it before that. */
  private comesOn(o: Order): [Day, number][] | null {
    if (o.projected_available_date === null) return null;
    const by = new Map<Day, number>(), taken = (this.pegsOfSupply.get(o.id) ?? []).filter((p) => p.supply_kind === "order").flatMap((p) => this.pegChunks(p)), soon = new Map<Day, number>(); // taken on the day it was done
    if (o.kind !== "transfer" && !taken.some(([d]) => d < o.available_date)) return null;
    for (const [d, q, , made] of taken) if (made === d) add(soon, d, q);
    for (const [on, q, , out = on] of this.readyBy.get(o.id) ?? []) {
      const n = out < on ? Math.min(q, soon.get(out) ?? 0) : 0;
      if (n > EPS) (add(by, out, n), add(soon, out, -n));
      if (q - n > EPS) add(by, Math.min(on, o.available_date), q - n);
    }
    return by.size < 2 && by.has(o.available_date) ? null : [...by].sort((a, b) => a[0] - b[0]);
  }
  /** The same for what a load takes: it leaves as it comes. */
  private leaves(r: Req): [Day, number][] | null {
    if (r.kind !== "transfer") return null;
    const by = new Map<Day, number>(), got = this.pegsOn(r).flatMap((p) => this.pegChunks(p)).filter(([d]) => d < this.b.end + 3650);
    for (const [d, q] of got) add(by, d > r.date ? locationCalendar(this.ds, r.location).nextWorkday(d) : r.date, q);
    const rest = r.qty - sum(got, (c) => c[1]);
    if (rest > 1e-6) add(by, Math.max(...by.keys(), r.date), rest);
    return by.size < 2 ? null : [...by].sort((a, b) => a[0] - b[0]);
  }
  // ------------------------------------------------------------------ outputs
  private result(): PlanResult {
    const ds = this.ds;
    const s = ds.settings;
    const k = this.kpi;
    let holding = 0;
    let invStart = 0;
    let invEnd = 0;
    let invAvg = 0;
    let onTime = 0;
    let independent = 0;
    const risks: Exc[] = [];
    const nodes = this.net.order.map((node) => {
      const r = this.nodeResult(node, risks);
      for (const h of r.held) holding += h;
      for (const x of r.avg) invAvg += x;
      if (r.inv) {
        invStart += r.inv[0];
        invEnd += r.inv[1];
      }
      for (const [q, c] of r.demand) {
        independent += q;
        onTime += c;
      }
      return r.plan;
    });
    k.holding_cost = holding;
    this.exceptions.push(...risks);
    const resources = this.resources();
    this.purchaseChecks();
    k.inventory_value_start = invStart;
    k.inventory_value_end = invEnd;
    k.inventory_value_avg = invAvg / s.horizon_days;
    k.orders_make = this.orders.filter((o) => o.kind === "make").length;
    k.orders_buy = this.orders.filter((o) => o.kind === "buy").length;
    k.orders_transfer = this.orders.filter((o) => o.kind === "transfer").length;
    k.independent_demand = independent;
    k.on_time_qty = onTime;
    k.on_time_fill_rate = independent > 0 ? onTime / independent : 1;
    k.max_utilization = Math.max(0, ...resources.flatMap((r) => r.buckets.map((b) => (Number.isFinite(b.utilization) ? b.utilization : 0))));
    k.total_cost = k.purchase_cost + k.production_cost + k.setup_cost + k.ordering_cost + k.transport_cost +
      k.handling_cost + k.holding_cost;
    const sev = { error: 0, warning: 1, info: 2 };
    this.exceptions.sort((a, b) => sev[a.severity] - sev[b.severity] || cmp(a.code, b.code) || cmp(a.location ?? "", b.location ?? "") ||
      cmp(a.product ?? "", b.product ?? "") || (a.date ?? this.start) - (b.date ?? this.start));
    const iso = (d: Day | null) => (d === null ? null : toIso(d)), said = (parts: [Day, number][] | null) => parts?.filter(([d]) => d < this.b.end + 3650).map(([d, qty]) => ({ date: toIso(d), qty })) ?? null;
    const comes = group([...this.state.values()].flatMap((st) => st.supplies.filter((x) => x.kind === "receipt")), (x) => x.id);
    const inBits = (id: string) => { const by = new Map<Day, number>(); for (const x of comes.get(id) ?? []) add(by, x.avail_date, x.qty); return by.size < 2 && by.has(this.receiptDates.get(id)!) ? null : [...by].sort((a, b) => a[0] - b[0]); };
    // open purchase orders that would cover a planned purchase if they came sooner
    const open = new Map<Node, ScheduledReceipt[]>();
    for (const r of ds.receipts) {
      if (r.kind !== "purchase" || (r.confirmed_qty !== null && r.confirmed_qty <= 0)) continue;
      const node = nodeKey(r.location, r.product);
      if (!open.has(node)) open.set(node, []);
      open.get(node)!.push(r);
    }
    return {
      ok: true, currency: s.currency, carrying_rate: s.carrying_rate,
      buckets: this.b.items.map((b) => ({ index: b.index, start: toIso(b.start), end: toIso(b.end), label: b.label })),
      nodes,
      orders: this.orders.map((o) => ({ ...o, made_for: toIso(o.made_for), need_date: toIso(o.need_date), start_date: toIso(o.start_date),
        due_date: toIso(o.due_date), available_date: toIso(o.available_date), wanted_start: iso(o.wanted_start),
        projected_available_date: iso(o.projected_available_date), limited_until: iso(o.limited_until), parts: said(this.comesOn(o)),
        open_later: o.kind === "buy" ? (open.get(nodeKey(o.location, o.product)) ?? []).filter((r) => expectedDate(r) > o.need_date).map((r) => r.id) : [] })),
      requirements: [...this.state.values()].flatMap((st) => [...st.reqs, ...this.refusedAt(st)].map(({ held_by, ...r }) => ({ ...r, date: toIso(r.date), asked: r.asked === undefined ? null : toIso(r.asked), held_by: held_by ?? null, parts: said(this.leaves(r)) }))),
      receipts: ds.receipts.map((r) => ({ id: r.id, kind: r.kind, location: r.location, product: r.product, qty: expectedQty(r), date: iso(this.receiptDates.get(r.id)! < this.b.end + 3650 ? this.receiptDates.get(r.id)! : this.b.end), parts: said(inBits(r.id)) })),
      pegs: this.pegs.map(({ last: _, ...p }) => p),
      resources,
      exceptions: this.exceptions.map((e) => ({ ...e, date: iso(e.date) })),
      kpis: k,
      issues: [],
      firming_sha256: null,
    } as PlanResult;
  }

  /** A node's plan by bucket, its exceptions and demand at risk, and what it adds to the totals. */
  private nodeResult(node: Node, risks: Exc[]) {
    const s = this.ds.settings;
    const n = this.b.length;
    const st = this.state.get(node)!;
    const lp = st.lp;
    const val = this.val.unitValue.get(node) ?? 0;
    const rate = lp.holding_rate ?? s.carrying_rate;
    const bks: NodeBucket[] = this.b.items.map((b, i) => ({ bucket: i, gross_independent: 0, gross_dependent: 0, expiring: 0,
      scheduled_receipts: 0, planned_receipts: 0, projected_on_hand: 0, safety_stock: st.ssByBucket[i] ?? 0,
      target_stock: targetAt(st.targets, b.end - 1), below_safety: 0, shortage: 0, holding_cost: 0, at_risk: 0 }));
    // the free stock: what is held for a sales order, and what it covers, is that order's alone
    for (const r of st.netted ?? st.reqs) {
      for (const [day, q] of this.leaves(r) ?? [[r.date, r.qty]]) {
        const bi = this.b.indexOf(day);
        if (bi < 0 || bi >= n) continue;
        if (r.kind === "forecast" || r.kind === "sales_order") bks[bi].gross_independent += q;
        else if (r.kind === "expiry") bks[bi].expiring += q;
        else bks[bi].gross_dependent += q;
      }
    }
    for (const sp of st.supplies) {
      if (sp.kind === "on_hand" || sp.segment !== null) continue;
      const o = sp.kind === "order" || sp.kind === "co_product" ? this.orderById.get(sp.id) : undefined, parts = o ? this.comesOn(o) : null;
      for (const [day, q] of parts?.map(([d, q]) => [d, (q * sp.qty) / o!.qty]) ?? [[sp.avail_date, sp.qty]]) {
        const bi = this.b.indexOf(day);
        if (bi < 0 || bi >= n) continue;
        if (sp.kind === "receipt") bks[bi].scheduled_receipts += q;
        else bks[bi].planned_receipts += q;
      }
    }
    const customer = this.isCustomer(node);
    const onhand = customer ? 0 : lp.on_hand;
    const heldStart = customer ? 0 : sum(lp.order_stock, (x) => Math.max(0, x.qty));
    const heldOut = new Array<number>(n).fill(0);
    let heldPoh = heldStart;
    if (!customer && heldStart > EPS) {
      for (const [sp, rid, q] of st.fixed) {
        if (sp.kind !== "on_hand" || sp.segment === null) continue;
        const req = this.reqById.get(rid);
        if (!req) continue;
        const bi = this.b.indexOf(req.date);
        if (bi < 0) heldPoh -= q;
        else if (bi < n) heldOut[bi] += q;
      }
    }
    let poh = onhand;
    const held: number[] = [];
    const avg: number[] = [];
    bks.forEach((bk, i) => {
      const days = this.b.items[i].end - this.b.items[i].start;
      poh += bk.scheduled_receipts + bk.planned_receipts - bk.gross_independent - bk.gross_dependent - bk.expiring;
      heldPoh -= heldOut[i];
      bk.projected_on_hand = poh;
      bk.shortage = Math.max(0, -poh);
      bk.below_safety = bk.safety_stock > 0 ? Math.max(0, bk.safety_stock - Math.max(poh, 0)) : 0;
      if (!customer) {
        const valuedQty = Math.max(0, poh) + Math.max(0, heldPoh);
        bk.holding_cost = (valuedQty * val * rate * days) / 365;
        held.push(bk.holding_cost);
        avg.push(valuedQty * val * days);
      }
    });
    const inv: [number, number] | null = customer ? null
      : [(onhand + heldStart) * val, n ? (Math.max(0, bks[n - 1].projected_on_hand) + Math.max(0, heldPoh)) * val : (onhand + heldStart) * val];
    this.nodeExceptions(node, st, bks);
    // service: independent demand projected available on time
    const demand: [number, number][] = [];
    let late = 0;
    let first: Day | null = null, over = 0, overdue: Day | null = null;
    for (const r of [...st.reqs, ...this.refusedAt(st)]) {
      if (r.kind !== "forecast" && r.kind !== "sales_order") continue;
      const covered = this.onTime(r);
      demand.push([r.qty, covered]);
      if (r.qty - covered <= 1e-6) continue;
      if (r.asked !== undefined && r.past_due) (over += r.qty, overdue = overdue === null ? r.asked : Math.min(overdue, r.asked));
      else first = first === null ? r.date : Math.min(first, r.date);
      const bi = this.b.indexOf(r.date);
      if (bi >= 0 && bi < n) bks[bi].at_risk += r.qty - covered;
      late += r.qty - covered;
    }
    if (late > 1e-6) {
      const soon = first === null ? null : this.earliestNew(node, st, first, late - over);
      const limits = new Map<string, number>();
      for (const r of [...st.reqs, ...this.refusedAt(st)]) if (r.held_by) limits.set(r.held_by, (limits.get(r.held_by) ?? 0) + r.qty);
      const held = [...limits].map(([id, q]) => `; sales limit ${id} holds back ${f1(q)}`).join("");
      const why = held ? "" : soon !== null && soon > first! ? `: a new order started today is available ${toIso(soon)} at the earliest, ` +
        "so earlier demand needs stock on hand or a firm receipt" : "";
      risks.push(this.make("DEMAND_AT_RISK", "error", `${f1(late)} units of demand projected late or uncovered (first ` +
        `${toIso(overdue ?? first!)})${over > 1e-6 ? `; ${f1(over)} of them were due before the plan starts` : ""}${held}${why}`, { node, when: overdue ?? first!, qty: late }));
    }
    const plan = {
      location: nodeLoc(node), product: nodeProd(node), llc: this.net.llc.get(node)!, strategy: lp.strategy, mrp_type: lp.mrp_type,
      lot_policy: lp.lot_sizing.policy, unit_value: val, value_basis: this.val.basis.get(node) ?? "", on_hand: onhand,
      safety_stock_method: lp.safety_stock.method, safety_stock_note: st.ssNote, lead_time_days: st.leadTime,
      sources: (this.net.options.get(node) ?? []).map((o) => `${o.kind}:${o.source_id}`), buckets: bks,
      order_ids: st.supplies.filter((sp) => sp.kind === "order").map((sp) => sp.id),
    };
    return { plan, held, avg, inv, demand };
  }

  private nodeExceptions(node: Node, st: State, bks: NodeBucket[]): void {
    if (this.isCustomer(node)) return;
    const at = (b: NodeBucket) => this.b.items[b.bucket];
    const short = bks.filter((b) => b.shortage > EPS);
    if (short.length) {
      const worst = Math.max(...short.map((b) => b.shortage));
      this.exc("STOCKOUT", "error", `Projected stock negative in ${short.length} bucket(s) from ${at(short[0]).label}; worst ${f1(worst)}`,
        { node, when: at(short[0]).start, qty: worst });
    }
    const below = bks.filter((b) => b.below_safety > EPS && b.shortage <= EPS);
    if (below.length) {
      this.exc("BELOW_SAFETY_STOCK", "warning", `Below safety stock in ${below.length} bucket(s) from ${at(below[0]).label}`,
        { node, when: at(below[0]).start, qty: Math.max(...below.map((b) => b.below_safety)) });
    }
    const max = st.lp.max_stock;
    if (max !== null) {
      const ex = bks.filter((b) => b.projected_on_hand > max + EPS);
      if (ex.length) {
        this.exc("EXCESS_STOCK", "warning", `Above max stock ${g(max)} in ${ex.length} bucket(s)`,
          { node, when: at(ex[0]).start, qty: Math.max(...ex.map((b) => b.projected_on_hand)) - max });
      }
    }
    const shelf = this.ds.productById.get(nodeProd(node))?.shelf_life_days;
    if (shelf) {
      const daily = sum(bks, (b) => b.gross_independent + b.gross_dependent) / this.ds.settings.horizon_days;
      if (daily > 0) {
        const worst = Math.max(0, ...bks.map((b) => b.projected_on_hand / daily));
        if (worst > shelf) this.exc("SHELF_LIFE_RISK", "warning", `Up to ${worst.toFixed(0)} days of cover vs shelf life ${shelf} d`, { node });
      }
    }
  }

  private resources() {
    return this.ds.resources.map((r) => {
      const cal = resourceCalendar(this.ds, r.id);
      const loads = [...(this.resDaily.get(r.id) ?? [])];
      const buckets = this.b.items.map((b) => {
        const cap = hoursBetween(r, cal, b.start, b.end);
        const ot = overtimeBetween(r, cal, b.start, b.end);
        const load = loads.reduce((s, [d, h]) => (d >= b.start && d < b.end ? s + h : s), 0);
        return { bucket: b.index, load_hours: load, asked_hours: this.askedOf.get(r.id)?.[b.index] ?? 0, capacity_hours: cap, overtime_hours: ot,
          utilization: cap > 0 ? load / cap : 0 };
      });
      const before = loads.reduce((s, [d, h]) => (d < this.b.start ? s + h : s), 0);
      if (before > 0) {
        buckets[0].load_hours += before;
        buckets[0].utilization = buckets[0].capacity_hours > 0 ? buckets[0].load_hours / buckets[0].capacity_hours : 0;
      }
      // hours by working day; work before today on day 0
      const byDay = (hours: Iterable<[Day, number]>): Record<string, number> => {
        const out = new Map<Day, number>();
        for (const [d, h] of hours) if (h > 0 && d < this.b.end) add(out, Math.max(d, this.b.start), h);
        return Object.fromEntries([...out].sort((a, b) => a[0] - b[0]).map(([d, h]) => [toIso(d), h]));
      };
      const orders = [...(this.resOrders.get(r.id)?.values() ?? [])]
        .map((o) => ({ order: o.order, product: o.product, firm: o.firm, hours: byDay(o.hours) }))
        .filter((o) => Object.keys(o.hours).length);
      return { resource: r.id, location: r.location, kind: r.kind, finite: r.finite, buckets, daily_load: byDay(loads), orders };
    });
  }

  /** What the plan asks of the machines by its own dates, before the runs are fitted into their hours. */
  private askMachines(): void {
    for (const rp of this.resources()) {
      this.askedOf.set(rp.resource, rp.buckets.map((b) => b.load_hours));
      const tell = (code: string, severity: Severity, over: typeof rp.buckets, room: (b: (typeof rp.buckets)[number]) => number, than: string, end: string) => {
        if (!over.length) return;
        const b0 = this.b.items[over[0].bucket], worst = Math.max(...over.map((b) => b.load_hours - room(b)));
        this.exc(code, severity, `${rp.resource} is asked for more hours than it has${than} in ${over.length} ${s1(this.ds.settings.bucket, over.length)} from ${b0.label}, up to ${f1(worst)} h more` + end, { resource: rp.resource, when: b0.start, qty: worst });
      };
      const all = (b: (typeof rp.buckets)[number]) => b.capacity_hours + (this.ds.overtime ? b.overtime_hours : 0), beyond = rp.buckets.filter((b) => b.load_hours > all(b) + 1e-6);
      tell("CAPACITY_OVERLOAD", rp.finite ? "error" : "info", beyond, all, this.ds.overtime && rp.buckets.some((b) => b.overtime_hours > 0) ? ", overtime included," : "", rp.finite ? "; what does not fit is done earlier or later" : "");
      tell("CAPACITY_OVERTIME", rp.finite ? "warning" : "info", rp.buckets.filter((b) => b.load_hours > b.capacity_hours + 1e-6 && !beyond.includes(b)), (b) => b.capacity_hours, " in its shifts", "; overtime covers the rest");
    }
  }

  private limitChecks(): void {
    for (const [id, loads] of this.supplierLoad) {
      const pu = this.ds.purchasingSourceById.get(id)!;
      if (!pu.capacity_per_week) continue;
      this.b.items.forEach((b, i) => {
        const cap = (pu.capacity_per_week! * (b.end - b.start)) / 7;
        if (loads[i] > cap + 1e-6) {
          this.exc("SUPPLIER_CAPACITY", "error", `${pu.supplier} (${id}): ${f0(loads[i])} ordered vs capacity ${f0(cap)} in ${b.label}`,
            { node: nodeKey(pu.location, pu.product), when: b.start, qty: loads[i] - cap });
        }
      });
    }
    for (const [id, loads] of this.laneLoad) {
      const mode = planningMode(this.ds.laneById.get(id)!);
      if (!mode.capacity_units_per_week) continue;
      this.b.items.forEach((b, i) => {
        const cap = (mode.capacity_units_per_week! * (b.end - b.start)) / 7;
        if (loads[i] > cap + 1e-6) {
          this.exc("LANE_CAPACITY", "error", `Lane ${id}: ${f0(loads[i])} shipped vs capacity ${f0(cap)} in ${b.label}`, { when: b.start, qty: loads[i] - cap });
        }
      });
    }
  }

  /** Firm receipts against their dates and what suppliers confirmed, and prices with no exchange rate. */
  private purchaseChecks(): void {
    for (const rc of this.ds.receipts) {
      const node = nodeKey(rc.location, rc.product);
      if (expectedDate(rc) < this.start && expectedQty(rc) > EPS) {
        this.exc("OVERDUE_RECEIPT", "warning", `${rc.id}: was due ${toIso(expectedDate(rc))} and has not arrived; the plan ` +
          "counts it as here today. Chase it or give it a new date", { node, order: rc.id, when: expectedDate(rc), qty: expectedQty(rc) });
      }
      if (rc.kind !== "purchase") continue;
      const ordered = rc.ordered_qty ?? rc.qty;
      if (rc.confirmed_date !== null && rc.confirmed_date > rc.due_date) {
        this.exc("PO_CONFIRMED_LATE", "warning", `${rc.id}: the supplier confirmed ${toIso(rc.confirmed_date)}, ` +
          `${rc.confirmed_date - rc.due_date} d after the requested ${toIso(rc.due_date)}; the plan expects it then`,
          { node, order: rc.id, when: rc.confirmed_date, qty: expectedQty(rc) });
      }
      if (rc.confirmed_qty !== null && rc.confirmed_qty < ordered - EPS) {
        this.exc("PO_CONFIRMED_SHORT", "warning", `${rc.id}: the supplier confirmed ${f0(rc.confirmed_qty)} of ${f0(ordered)}; ` +
          "the plan counts only what is confirmed", { node, order: rc.id, when: expectedDate(rc), qty: ordered - rc.confirmed_qty });
      }
      const po = this.ds.purchaseOrderById.get(rc.po ?? "");
      if (!po || rc.confirmed_date !== null || rc.confirmed_qty !== null || po.sent_on === null) continue;
      const v = this.ds.vendor(po.supplier);
      const by = po.sent_on + Math.trunc(v.confirmation_days);
      if (v.confirmation_required && by < this.start) {
        this.exc("PO_NOT_CONFIRMED", "warning", `${rc.id}: sent to ${po.supplier} on ${toIso(po.sent_on)} and not confirmed ` +
          `(expected by ${toIso(by)}); the plan still expects it on ${toIso(rc.due_date)}`, { node, order: rc.id, when: rc.due_date, qty: rc.qty });
      }
    }
    for (const pu of this.ds.purchasing_sources) {
      const cur = this.ds.priceCurrency(pu);
      if (cur && !this.ds.settings.fx_rates[cur]) {
        this.exc("FX_RATE_MISSING", "error", `${pu.id}: the price is in ${cur} but there is no exchange rate for it, so ` +
          `costs count it as ${this.ds.settings.currency}. Add the rate in the company settings`, { node: nodeKey(pu.location, pu.product) });
      }
    }
  }

  private make(code: string, severity: Severity, message: string, o: { node?: Node; order?: string; resource?: string; when?: Day; qty?: number } = {}): Exc {
    return { code, severity, message, location: o.node ? nodeLoc(o.node) : null, product: o.node ? nodeProd(o.node) : null,
      resource: o.resource ?? null, order_id: o.order ?? null, date: o.when ?? null, qty: o.qty ?? null };
  }
  private broughtIn = new Map<string, { exc: Exc; first: Day; last: Day }>();
  private exc(code: string, severity: Severity, message: string, o: Parameters<Planner["make"]>[3] = {}): void {
    this.exceptions.push(this.make(code, severity, message, o));
  }
}

/** Runs are held back to begin no sooner than they have to. Where another one is late behind them, the plan is made again with that many days more
 *  in hand, and then without holding any back. Where something was taken apart for a promise, also with it in one piece; and where customers have
 *  promises, also with those in line with the other orders: a promise that is kept anyway needn't make anybody wait. The one with the fewest goods
 *  late stays, as long as it keeps the promises as well. */
const LIKE_ALWAYS: Way = { apart: [], oneGo: false, first: false, sooner: 0, whole: false, inLine: false, byHour: false, asGiven: false, refilled: null, anew: false, leaves: false, gaps: false };
type Late = { qty: number; days: number; broken: number };
type Made = { plan: Planned; late: Late };
/** Fewer units too late, or as many by fewer days, and no more promises broken. */
const betterFor = (n: Late, than: Late) => n.broken <= than.broken + EPS && (n.qty < than.qty - EPS || (n.qty < than.qty + EPS && n.days < than.days - EPS));
/** The plan made in one way, and again in each other way that could be better for the customers. firm: the company has firm runs. */
function tried(ds: Data, way: Way, firm: boolean): { way: Way; best: Planner; late: Late; inRuns: boolean; plain: { way: Way; best: Planner; late: Late } } {
  const once = (x: Way) => new Planner(ds, buildGraph(ds), x).work();
  let best = once(way), late = best.late(), { inRuns } = best.again;
  const { behind, cut, anew, gap } = best.again, told = ds.promises.size > 0;
  const given = hasRuns(ds), refilled = late.qty > EPS ? best.reservesInTheWay() : new Map<Node, Day>();
  const tryWay = (more: Partial<Way>) => {
    if (late.qty <= EPS) return;
    const next = { ...way, ...more }, planner = once(next), n = planner.late();
    inRuns ||= planner.again.inRuns;
    if (n.qty < late.qty - EPS && n.broken <= late.broken + EPS) (way = next, best = planner, late = n);
  };
  if (behind || cut || told || given || refilled.size || anew || gap) {
    if (behind) for (const sooner of [behind, Infinity]) tryWay({ sooner });
    if (cut) tryWay({ whole: true });
    if (told) (tryWay({ inLine: true }), tryWay({ byHour: true }));
    if (late.broken > EPS) tryWay({ leaves: true });
    if (given) tryWay({ asGiven: true });
    if (refilled.size) tryWay({ refilled });
    if (anew) tryWay({ anew });
    if (gap || best.again.gap) tryWay({ gaps: true });
  }
  // A customer can still wait for a run that itself waits whole for its last part, though the runs that need its goods could begin with a part of them.
  // Only once there are firm runs: a plan with nothing firm can have less late that way on its first day, but made firm it has less room for a new order or a late supplier
  const plain = { way, best, late };
  if (firm && best.again.first) tryWay({ first: true });
  return { way, best, late, inRuns, plain };
}
function planned(ds: Data, asPlanned?: Set<string>, whole?: Data): Made | null {
  const firmRuns = hasRuns(whole ?? ds);
  let made = tried(ds, LIKE_ALWAYS, firmRuns);
  if (made.inRuns) { // a firm order is worked in more than one go only where customers have less too late for it: it takes hours and parts others may need
    const waiting = tried(ds, { ...LIKE_ALWAYS, oneGo: true }, firmRuns);
    if (!betterFor(made.late, waiting.late)) made = waiting;
  }
  const { best, late, plain } = made;
  if (!asPlanned) return { plan: best.outcome()!, late };
  const firm = [...asPlanned], found = new Set<string>();
  /** The plan with the firm orders in the places of its own, or null; what it has of them is kept for the next try. */
  const having = (planner: Planner): Planned | null => {
    const has = new Set(firm), as = planner.outcome(has, whole);
    if (as || has.size > found.size) for (const id of has) found.add(id);
    return as;
  };
  // (they were made firm from the plan as it was without the last way; with runs that were firm before them, it can have been the other one)
  let as = having(plain.best), of = plain.late;
  if (!as && plain.best !== best) (as = having(best), of = late);
  // Some may be pieces of a run that the plan has in one now, or parts bought for one: with those pieces left as they are, or all of them, more of the
  // orders can still be found
  const runs = whole!.receipts.filter((r) => r.kind === "production" && asPlanned.has(r.id)).map((r) => ({ node: nodeKey(r.location, r.product), source: r.source, qty: r.qty, start: r.start_date }));
  for (const apart of as ? [] : runs.length ? [runs, "all" as const] : ["all" as const]) {
    const cut = new Planner(ds, buildGraph(ds), { ...plain.way, apart }).work();
    if ((as = having(cut))) { of = cut.late(); break; }
  }
  for (const id of firm) if (!found.has(id)) asPlanned.delete(id);
  return as && { plan: as, late: of };
}
/** Runs made firm for a day that is still to come. */
const hasRuns = (ds: Data) => ds.receipts.some((r) => r.kind === "production" && r.start_date !== null && r.start_date >= ds.settings.planning_start);
/** The plan with the firm orders where it had them, or another where customers get less too late: something has changed since they were made firm. Every
 *  firm run goes first then, on the day and hour it was given, or all of them have their turn as any firm order has. */
function asGiven(ds: Data, than: Made): Made {
  if (than.late.qty <= EPS || !hasRuns(ds)) return than;
  const once = (more: Partial<Way>) => { const planner = new Planner(ds, buildGraph(ds), { ...LIKE_ALWAYS, asGiven: true, ...more }).work(); return { planner, late: planner.late(), plan: () => planner.outcome()! }; };
  let way: Partial<Way> = {}, best: { plan: () => Planned; late: Late; planner?: Planner } = once(way);
  for (const more of [{ oneGo: true }, { first: true }, { gaps: true }] as Partial<Way>[]) {
    const { first, gap, inRuns } = best.planner!.again;
    if (best.late.qty <= EPS) break;
    if ((more.first && !first) || (more.gaps && !gap) || (more.oneGo && !inRuns)) continue;
    const next = once({ ...way, ...more });
    if (betterFor(next.late, best.late)) (best = next, way = { ...way, ...more });
  }
  const own = planned(ds)!;
  if (betterFor(own.late, best.late)) best = { plan: () => own.plan, late: own.late };
  // (what is only a little sooner is no reason to move what was agreed)
  return best.late.qty < than.late.qty - EPS && betterFor(best.late, than.late) ? { plan: best.plan(), late: best.late } : than;
}

/** Plan a validated dataset. coverage: per requirement, how much is on time and what holds up the rest. */
/** The plan of a company. Runs that were sent keep the hours the Schedule gave them, each step of them, as long as nobody has more too late for it: when a supplier
 *  is late or days have passed, those hours can be in the way, and then the runs keep their days and their turn only. */
export function planData(ds: Data): Planned {
  const timed = (r: Data["receipts"][number]) => r.scheduled && Object.keys(r.step_hours).length > 0, made = madeOf(ds, timed);
  if (made.late.qty <= EPS || !ds.receipts.some(timed)) return made.plan;
  const free = madeOf(new Data({ ...ds, receipts: ds.receipts.map((r) => (timed(r) ? { ...r, step_hours: {} } : r)) }), () => false);
  return free.late.qty < made.late.qty - EPS && betterFor(free.late, made.late) ? free.plan : made.plan;
}
function madeOf(ds: Data, timed: (r: Data["receipts"][number]) => boolean): Made {
  // An order made firm as the plan had it is the same order: as long as the plan still has it, being firm changes nothing for anybody
  const asPlanned = new Set(ds.receipts.filter((r) => r.planned_for !== null && r.qty > EPS && r.qty === (r.ordered_qty ?? r.qty) && !r.batches.length && (r.kind === "purchase" ? r.due_date : r.start_date ?? r.due_date) >= ds.settings.planning_start &&
    (r.confirmed_date ?? r.due_date) === r.due_date && (r.confirmed_qty ?? r.qty) === r.qty).map((r) => r.id));
  // What was sent keeps its hours: the plan makes no run of its own in its place, unless less is late with that
  const kept = ds.receipts.some((r) => asPlanned.has(r.id) && timed(r)) ? planned(ds) : null;
  if (kept && kept.late.qty <= EPS) return kept;
  // each time without those that aren't: twice, and up to six times while it is only a few that something new has changed
  for (let n = 0, lost = 0; asPlanned.size && n < (lost <= Math.max(3, asPlanned.size * 0.05) ? 6 : 2); n++) {
    lost = asPlanned.size;
    const less = new Data({ ...ds, receipts: ds.receipts.filter((r) => !asPlanned.has(r.id)) }), made = planned(less, asPlanned, ds), plan = made?.plan;
    // (one bought or made for nothing now, because the plan orders it anew: not that way)
    if (plan && ds.receipts.every((r) => r.planned_for === null || asPlanned.has(r.id) || plan.plan.pegs.some((p) => p.supply_id === r.id))) {
      const other = n || less.receipts.length ? asGiven(ds, made!) : made!;
      return kept && !(other.late.qty < kept.late.qty - EPS && betterFor(other.late, kept.late)) ? kept : other;
    }
    lost -= asPlanned.size;
  }
  return kept ?? planned(ds)!;
}
