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
import { cmp, group, nodeKey, nodeLoc, nodeProd, type Data, type LocationProduct, type Node, type ProductionSource, type Resource,
  type ScheduledReceipt, type TransportLane } from "./model.ts";
import { buildGraph, rankOfProducts, type NetworkGraph, type SupplyOption } from "./network.ts";
import { Buckets, dayCapacity, hoursBetween, NoWorkingTime, overtimeBetween, toIso, type Day } from "./time.ts";
import { batchMultiple, componentDates, finishedOn, grAfter, grBefore, leadTimeStdDays, locationCalendar, nominalLeadTimeDays, planningMode, resourceCalendar,
  runHours, schedule, scheduleMake, type OpWindow, type Schedule } from "./leadtime.ts";
import { applyModifiers, baseLot, dynamicPeriods } from "./lotsize.ts";
import { coOutput, entering, needQty, needs, startedFactor } from "./structure.ts";
import * as costing from "./costing.ts";
import * as rates from "./rates.ts";
import { consume, type IndependentReq } from "./consumption.ts";
import { sizeAll, type Buffer } from "./ddbuffer.ts";
import { limitedOrders, type OrderPart } from "./limits.ts";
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
type Chunk = [Day, number, Day?]; // available when, quantity, and the last day it can be used, if it goes off
export interface Planned {
  plan: PlanResult;
  coverage: () => Map<string, Coverage>;
  /** When how much of each planned order is there, what it waits for included. */
  ready: Map<string, Chunk[]>;
  /** When how much of each firm receipt can be used: late where what it needs comes too late. */
  arrivals: Map<string, Chunk[]>;
  /** When how much of what an order needs is there to be used: a load whose goods come late leaves late. */
  used: (requirement: string) => Chunk[];
  /** The same with the last day the goods still have to be good on: for goods sent on, the day they are used there. */
  uses: (requirement: string) => Use[];
  /** The last day of use of what each transfer brings, soonest first: that of the batch it was taken from. */
  lasts: Map<string, [Day, number][]>;
}

const nf1 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const f1 = (x: number) => nf1.format(x);
const f0 = (x: number) => nf0.format(x);
const g = (x: number) => String(Number(x.toPrecision(6)));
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

/** How urgent the next order of a node is: the day it is needed, 0 for demand or 1 for reserve stock, its priority. */
type Urgency = [need: Day, reserve: 0 | 1, priority: number, work: number];

/** Part of a requirement: the day it is due where it is and the last day that still does, and the day and priority of the customer it is for. */
/** `kept`: promised to the customer for that day. `ordered`: a customer's order, not a forecast. `until`: its goods have to
 *  be good until then. */
interface Piece { r: Req; on: Day; by: Day; need: number; wanted: Day; priority: number; kept?: boolean; ordered?: boolean; until?: Day; end?: string }
/** What was promised goes before an order nobody promised yet, and an order before a forecast. */
const sure = (u: Piece) => (u.kept ? 2 : u.ordered ? 1 : 0);

/** Part of a supply that goes to a piece. */
const ANYONE = { kind: "forecast", date: -Infinity } as Req;
type Take = { p: Peg; d: Day; u: Piece; q: number; last?: Day; soon?: Day };
/** `broken`: units promised and saved for a day the plan misses. `passed`: units a less urgent order gets while a more urgent
 *  one, wanted sooner, still waits for the same goods. */
interface Lateness { late: number; wait: number; broken?: number; passed?: number; orders?: Lateness }
/** What a wait of so many days weighs: every further day more than the one before, so that nobody is left waiting for weeks for
 *  the sake of others who would be a day late. A wait of 60 days weighs as much as 78 of one day. */
const waiting = (days: number) => (days > 0 ? days + (days * days) / 200 : 0);
/** Of two plans the better: a promise kept comes first. Then the waiting counts; to be late at all as much as ten days' longer wait, and a
 *  unit that goes to somebody less urgent first as much as three units late: not for a few units, but not whatever it costs the others. */
const isBetter = (a: Lateness, b: Lateness) => {
  const more = (a.broken ?? 0) - (b.broken ?? 0), bad = (x: Lateness) => x.wait + 10 * x.late + 30 * (x.passed ?? 0);
  return Math.abs(more) > 1e-6 ? more < 0 : bad(a) < bad(b) - EPS;
};
/** The day the `x`th unit is there. */
const from = (list: Chunk[], x: number): Day => {
  let cum = 0;
  return (list.find((c) => (cum += c[1]) >= x - 1e-9) ?? list[list.length - 1])[0];
};
/** Who gets what and when it comes, to go back to. */
type Standing = { pegs: Peg[]; maps: Map<unknown, unknown>[]; orders: Partial<Order>[] };
const COMES = ["pegAt", "pegsOfSupply", "serves", "chunks", "readyBy", "receiptDates"] as const;

/** Machine hours kept for a node that is planned later, and what it needs made in turn. */
interface Hold { node: Node; qty: number; took: number; need: Day; ready: Day; hours: [string, Day, number][]; parts: Hold[]; asked: number; took0: number; comes: Chunk[] }

/** What share is there by a day, of parts that come share by share. */
const shareBy = (marks: [number, Day][]) => {
  const days = [...marks].sort((a, b) => a[1] - b[1]);
  let most = 0;
  const upTo = days.map(([c]) => (most = Math.max(most, Math.min(1, c))));
  return (d: Day): number => {
    let lo = 0, hi = days.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (days[mid][1] <= d) lo = mid + 1; else hi = mid;
    }
    return lo ? upTo[lo - 1] : 0;
  };
};

class Planner {
  private b: Buckets;
  private start: Day;
  private val: costing.Valuation;
  private flow: rates.Flow;
  private orders: Order[] = [];
  private orderById = new Map<string, Order>();
  private orderInputs = new Map<string, string[]>(); // order → requirement ids it created
  private reqById = new Map<string, Req>();
  private state = new Map<Node, State>();
  private pegs: Peg[] = [];
  private pegAt = new Map<Node, [number, number]>();
  private pegsOfSupply = new Map<string, Peg[]>();
  private exceptions: Exc[] = [];
  private counters = new Map<string, number>();
  private nodeNo: Map<Node, number>;
  private rank: Map<string, number>;
  private quotaAlloc = new Map<string, number>();
  private resDaily = new Map<string, Map<Day, number>>();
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
  private receiptsAt = new Map<Node, ScheduledReceipt[]>();
  private reservedAt = new Map<Node, [ScheduledReceipt, ScheduledReceipt["reservations"][number]][]>();
  private otUsed = new Map<string, number>();
  private chunks = new Map<Peg, Chunk[]>();
  /** What a make order has finished by when: a run of days hands over each day's output as it comes off the line. */
  private output = new Map<string, Chunk[]>();
  /** How each make order was placed on its machines. */
  private runs = new Map<string, { opt: SupplyOption; sch: Schedule; placed: Record<number, string> | null }>();
  private readyBy = new Map<string, Chunk[]>();
  private arrivals = new Map<string, Chunk[]>();
  private receiptDates = new Map<string, Day>();
  private byRequirement = new Map<Node, Map<string, Peg[]>>();
  private ds: Data;
  private net: NetworkGraph;

  /** Did a late order take the first free hours, for the sake of what it can hand over early? */
  wentFirst = false;
  private mayGoFirst: boolean;
  /** Set when a run starts before the parts it makes for itself are there. With `waits` it is held back until they are. */
  wouldWait = false;
  private waits: boolean;

  /** Hours are kept for what was promised before anything else gets them; with `ordersFirst` for every customer's
   *  order, those that can be there in time before the others. */
  private ordersFirst: boolean;
  private toPromise: boolean;
  private asAsked: boolean;
  /** The day a late forecast is planned for, when making it any sooner would take what orders were promised. */
  private postponed: Map<string, Day>;
  private ahead = new Set<string>();

  /** What the result is reported against, when the plan is worked out with shorter days than there are. */
  private real: Data;

  constructor(ds: Data, net: NetworkGraph, { mayGoFirst = true, waits = false, ordersFirst = false, toPromise = false, asAsked = false, postponed = new Map<string, Day>(), real = ds } = {}) {
    this.real = real;
    this.ordersFirst = ordersFirst;
    this.toPromise = toPromise;
    this.asAsked = asAsked;
    this.postponed = postponed;
    this.mayGoFirst = mayGoFirst;
    this.waits = waits;
    this.ds = ds;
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
   *  go, so this follows a transfer to what it is for; what it brings beyond that has to be good when it comes. */
  private goodUntil(r: Req, depth = 0, leaves = r.date): [number, Day][] {
    const o = this.orderById.get(r.parent_order ?? ""), rc = o ? undefined : this.firm.get(r.parent_order ?? "");
    if ((o ?? rc)?.kind !== "transfer") return r.parent_order === null && r.kind !== "expiry" ? this.promisedOf(r).map((p) => [p.need, Math.max(p.on, leaves)]) : [[r.qty, leaves]];
    // (goods that come after a load should have left are on the way that much later)
    const comes = !o ? this.receiptDate(rc!) : leaves > r.date ? this.arrival(o, leaves) : o.available_date, brings = Math.max((o ?? rc!).qty, EPS), out: [number, Day][] = [];
    let left = brings;
    for (const p of depth > 8 ? [] : this.pegsOfSupply.get(r.parent_order!) ?? []) {
      const to = this.reqById.get(p.requirement_id)!;
      if (to.kind === "expiry") continue;
      const parts = this.goodUntil(to, depth + 1, Math.max(to.date, comes)), all = sum(parts, (x) => x[0]) || 1;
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
    this.indep = rates.independentDemand(ds);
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
        const on = this.postponed.get(rid) ?? this.plannedFor(node, { ...r, id: rid, qty: q }, Math.max(d, this.start));
        this.addReq(node, { id: rid, location: loc, product: prod, date: on, qty: q, kind: r.kind,
          parent_order: null, priority: r.priority, consumed_forecast: i === 0 ? r.consumed : 0, past_due: (limit ? r.date : d) < this.start,
          asked: limit ? r.date : (r.kind === "sales_order" || this.postponed.has(rid)) && d < on ? d : undefined, held_by: limit ?? undefined });
        ids.push(rid);
      });
      if (parts && r.kind === "forecast" && ids.length) st.forecasts.push([r.id, r.date, days, ids]);
    }
    if (fenced > EPS) {
      this.exc("DEMAND_TIME_FENCE", "info", `${f1(fenced)} of forecast before ${toIso(fence!)} not planned: inside the ` +
        "demand time fence only customer orders count", { node, when: this.start, qty: fenced });
    }
    for (const rc of this.receiptsAt.get(node) ?? []) {
      const several: Chunk[] = rc.confirmations.length ? expectedParts(rc)
        : expectedQty(rc) > EPS ? this.handedOver(rc) : [];
      this.arrivals.set(rc.id, several);
      for (const [day, q] of several) {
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
    const ss = mto ? 0 : bi >= 0 && bi < this.b.length ? st.ssByBucket[bi] : 0;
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
      const booked = this.firmRuns.get(rc.id), ran = booked ? on(this.outputOf(opt, qty, booked, rc.step_resources as Record<number, string>)) : null;
      if (ran && fits(ran)) return ran;
      if (ran && rc.as_planned && ran[ran.length - 1][0] < due && ran[0][0] >= rc.start_date) return ran; // as it was planned, with days in hand
      const at = [...(rc.start_date >= this.start ? [{ start: rc.start_date }] : []), { available: grAfter(this.ds, rc.location, rc.product, cal.nextWorkday(due + 1)) }];
      for (const by of at) {
        const out = on(this.outputOf(opt, qty, scheduleMake(this.ds, ps, qty, by), rc.step_resources as Record<number, string>));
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

  /** The firm runs that start on a day of their own, in the hours they take one after the other. */
  private firmRuns = new Map<string, Schedule>();
  /** Every firm run as it is taken to be made. */
  private firmAs = new Map<string, Schedule>();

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
    if (this.ds.settings.capacity_constrained && rc.start_date !== null && rc.start_date >= this.start && sch.ops.length) {
      const got = this.fill({ kind: "make", source_id: ps.id } as SupplyOption, sch, true, false, sch.ops[0].start, true);
      if (got) this.firmRuns.set(rc.id, (sch = got[0]));
    }
    this.firmAs.set(rc.id, sch);
    for (const w of sch.ops) {
      if (w.resource === null) continue;
      if (w.daily) {
        for (const [r, daily] of w.daily) this.load(r, w.start, w.end, 0, rc.id, rc.product, true, daily);
        continue;
      }
      this.load(rc.step_resources[String(w.seq)] ?? w.resource, w.start, w.end, w.machine_hours, rc.id, rc.product, true);
      if (w.labor_resource && w.labor_hours > 0) this.load(w.labor_resource, w.start, w.end, w.labor_hours, rc.id, rc.product, true);
      for (const t of w.tools) this.load(t, w.start, w.end, w.machine_hours, rc.id, rc.product, true);
    }
  }

  private receiptDate(rc: ScheduledReceipt): Day {
    return this.available(rc, expectedDate(rc));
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

  /** The day an order is planned for: the day asked for, or, when that leaves other promises unkept, the day it was promised. */
  private plannedFor(node: Node, r: { id: string; kind: Req["kind"]; qty: number; priority: number }, day: Day): Day {
    if (!this.toPromise || r.kind !== "sales_order") return day;
    const kept = this.promisedOf({ ...r, location: nodeLoc(node), product: nodeProd(node), date: day } as unknown as Req);
    const on = Math.min(...kept.map((u) => u.on));
    return kept.every((u) => u.kept) && on < this.b.end ? on : day;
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
      for (const bk of this.b.items) st.ssByBucket[bk.index] = sum(st.reqs, (r) => (r.date >= bk.start && r.date < bk.start + days ? r.qty : 0));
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
  /** Plan a node, stopping before each new order with how urgent it is, so that products on the same machines, lanes and
   *  suppliers can take turns (see `run`). */
  private *planNode(node: Node): Generator<Urgency, void> {
    const ds = this.ds;
    const st = this.state.get(node)!;
    let lp = st.lp;
    const direct = lp.direct_production && !this.isCustomer(node);
    if (direct) { // made for each order that needs it, never from stock, lot-for-lot
      lp = st.lp = { ...lp, strategy: "MTO", safety_stock: { ...lp.safety_stock, method: "none", review_period_days: 0 } };
    }
    if (lp.strategy === "ASSEMBLY") this.consumeByParents(st);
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
        yield* this.planDdmrp(node, st, buf, onhand, barred);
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
      yield [need, below > EPS ? 0 : 1, priority, this.work(node, qty)];
      this.asking = priority;
      const first = this.orders.length;
      // assemble to order: what orders need is its own supply, which can be assembled now; the forecast's waits
      const ordered = lp.strategy === "ATO" ? Math.min(below, qty, sum(reqs, (r) => (r.date === d && this.salesOrderOf(r) ? r.qty : 0))) : 0;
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
  private *planDdmrp(node: Node, st: State, b: Buffer, onhand: number, barred: [Day, number][]): Generator<Urgency, void> {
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
        yield [need, due > supply + EPS ? 0 : 1, 9, this.work(node, q)];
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
  /** The order a requirement is for, planned or already open: what it brings, where. */
  private parentOf(r: Req): { kind: string; qty: number; location: string; need_date: Day } | null {
    const o = this.orderById.get(r.parent_order ?? ""), rc = o ? undefined : this.firm.get(r.parent_order ?? "");
    return o ?? (rc ? { kind: rc.kind, qty: rc.qty, location: rc.location, need_date: rc.due_date } : null);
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

  /** ASSEMBLY: what the parents need uses up the assembly's forecast, so it is planned once. */
  private consumeByParents(st: State): void {
    const deps = st.reqs.filter((r) => r.kind === "dependent" && r.parent_order !== null && r.qty > EPS)
      .sort((a, b) => a.date - b.date || cmp(a.id, b.id));
    if (!deps.length || !st.forecasts.length) return;
    const byId = new Map(st.reqs.map((r) => [r.id, r]));
    const cap = new Map(st.forecasts.map(([fid, , , ids]) => [fid, sum(ids, (x) => byId.get(x)?.qty ?? 0)]));
    const fcs = st.forecasts.map(([fid, first, days]) => [fid, first, days] as [string, Day, number])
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
  private lotExpires(node: Node, st: State, last: Day, qty: number, what: string, shelf: number): void {
    const day = last + 1;
    if (day >= this.b.end) return;
    const prefix = `EXP:${nodeLoc(node)}:${nodeProd(node)}:`;
    const n = st.reqs.filter((r) => r.kind === "expiry" && r.id.startsWith(prefix)).length;
    this.addReq(node, this.expiryReq(node, `${prefix}+${n + 1}`, day, qty));
    if (!what) {
      this.exc("STOCK_EXPIRES", "warning", `${f1(qty)} of the stock on hand passes its ${shelf} days' shelf life unused on ` +
        `${toIso(last)}. It has no batch date, so it is counted from the planning start`, { node, when: day, qty });
      return;
    }
    this.exc("LOT_EXPIRES", "warning", `${f1(qty)} of ${what} would expire unused on ${toIso(last)}: ` + (this.orderById.has(what)
      ? `the lot is more than ${Number.isFinite(shelf) ? `${shelf} days' use` : "is used by then"} (a smaller fixed batch, minimum or rounding avoids it)` : "more comes than is needed by then"),
      { node, order: this.orderById.has(what) ? what : undefined, when: day, qty });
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
      periods.push([Math.max(0, got - came) + (i === bi ? shortage : 0), any && i !== bi ? partDays / got : lo - d]);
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
        return parts ? on + Math.max(0, ...this.partsOf(opt, qty, sch).map(([n, q, d]) => this.partsThere(n, q, d) - d)) : on;
      } catch (e) {
        if (!(e instanceof NoWorkingTime)) throw e;
        excluded.add(`${opt.kind}|${opt.source_id}`);
      }
    }
  }

  /** The day that much of a part can be there: in stock, on its way, or ordered now. */
  private partsThere(node: Node, qty: number, need: Day): Day {
    const st = this.state.get(node);
    if (!st) return need;
    // (what a firm order has drawn by then is not there for anybody else)
    const drawn = sum((this.reservedAt.get(node) ?? []).filter(([, rv]) => rv.date <= need), ([, rv]) => rv.qty);
    let left = qty + drawn - (this.isCustomer(node) ? 0 : st.lp.on_hand);
    for (const [d, q] of (this.receiptsAt.get(node) ?? []).flatMap((rc) => expectedParts(rc).map(([d, q]): Chunk => [this.available(rc, d), q])).sort((a, b) => a[0] - b[0])) {
      if (left <= EPS) break;
      if ((left -= q) <= EPS) return d;
    }
    return left <= EPS ? need : this.earliestNew(node, st, need, left, true) ?? this.b.end + 3650;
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
      this.exc("RESCHEDULE_IN", "warning", `${s.id}: arrives ${toIso(s.date)} but is needed ${toIso(d)}; expedite it by ` +
        `${s.date - d} d (${why})`, { node, order: s.id, when: d, qty: worth(s) });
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
    const wanted = st.reqs.filter((r) => r.date === d), due = sum(wanted.flatMap((r) => this.piecesOf(r)), (u) => (u.kept && u.on <= d ? u.need : 0));
    const promised = earliest !== null && earliest <= d && due > Math.max(0, sum(wanted, (r) => r.qty) - short) + EPS;
    // nor when customers run short before the day it really comes and one more order is needed anyway: that one can come first
    const later = (on: Map<Day, number>) => sum([...on].filter(([x]) => x > d), (x) => x[1]), more = later(reqOn) - later(recOn) - avail >= short - EPS;
    const missed = (s: Supply) => {
      let there = avail + got;
      const days = [...new Set([...reqOn.keys(), ...recOn.keys()])].filter((x) => x > d && x < s.date).sort((a, b) => a - b);
      return there < -EPS || days.some((x) => (there += (recOn.get(x) ?? 0) - (reqOn.get(x) ?? 0)) < -EPS);
    };
    if (horizon > EPS && !promised) {
      const reach = locationCalendar(this.ds, nodeLoc(node)).addWorkdays(d, horizon);
      for (const s of receipts) {
        if (got >= short - EPS) return out();
        if (s.kind !== "receipt" || s.date <= d || s.date > reach || worth(s) <= EPS) continue;
        if (more && missed(s) && (this.earliestNew(node, st, d, lot, true) ?? s.date) < s.date) return out();
        expedite(s, `it is due within the ${g(horizon)}-working-day rescheduling horizon, so it is brought in rather than ordered again`);
      }
    }
    if (got >= short - EPS) return out();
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
      this.exc("NO_VALID_SOURCE", "error", `No valid source on ${toIso(need)} for ${f1(qty)}`, { node, when: need, qty });
      return 0;
    }
    const ls = st.lp.lot_sizing;
    const mins = [ls.min_qty];
    let rounds: (number | null)[] = [ls.rounding_qty];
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
      const one = applyModifiers(ls.fixed_qty, { mins, roundings: rounds, maxes });
      const n = Math.max(1, Math.ceil(qty / sum(one, (x) => x) - 1e-9));
      lots = Array.from({ length: n }, () => one).flat();
    } else {
      lots = applyModifiers(qty, { mins, roundings: rounds, maxes });
      const steps = rounds.filter((r): r is number => !!r);
      const step = steps.length ? Math.max(...steps) : null;
      if (ceiling !== null && step && sum(lots, (x) => x) > ceiling + EPS) {
        // up to the maximum stock: round down when that still covers the shortage and the minimums
        const down = floorBy(ceiling, step);
        if (down >= Math.max(shortage || 0, ...mins) - EPS) lots = applyModifiers(down, { mins: [], roundings: [step], maxes });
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
      if (pu.rounding_qty && take < left - EPS) take = floorBy(take, pu.rounding_qty);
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

  /** Machine hours a quantity takes on the first way to make it: of two equally urgent, the shorter goes first. */
  private work(node: Node, qty: number): number {
    const opt = (this.net.options.get(node) ?? [])[0];
    if (opt?.kind !== "make") return 0;
    const ps = this.ds.productionSourceById.get(opt.source_id)!, enter = entering(ps);
    return sum(ps.operations, (op) => (op.resource === null ? 0 : op.setup_hours + runHours(op, qty * enter.get(op.seq)!)));
  }

  /** When how much of a make order is ready: the last step hands over what each day finishes. A batch, a fixed lead time
   *  or a step done outside comes in one piece. */
  private outputOf(opt: SupplyOption, qty: number, sch: Schedule, placed: Record<number, string> | null): Chunk[] {
    const run = this.lastStep(opt, sch, placed);
    if (!run || run.whole) return [[sch.available_date, qty]];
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

  /** The last step of a run as it was placed: its hours by day and the day what a day finishes can be used. `whole`: worked off
   *  day by day all the same, but the goods come in one piece, no sooner than its lead time. Null for a batch. */
  private lastStep(opt: SupplyOption, sch: Schedule, placed: Record<number, string> | null) {
    const ds = this.ds, ps = ds.productionSourceById.get(opt.source_id)!;
    const w = sch.ops[sch.ops.length - 1], op = ps.operations.find((o) => o.seq === w?.seq);
    if (!w || !op || op.batch_qty || w.resource === null || sch.ops.length !== ps.operations.length) return null;
    const rid = placed?.[w.seq] ?? w.resource, r = ds.resourceById.get(rid), cal = locationCalendar(ds, ps.location);
    if (!r || w.machine_hours <= EPS) return null;
    const share = Math.min(op.parallel_units || r.units, r.units) / Math.max(1, r.units);
    // hours booked on a limited machine are what it runs, day by day; without limits it runs whole days from the start
    let daily = w.daily?.get(rid) ?? (ds.settings.capacity_constrained && r.finite ? this.spread(rid, w.start, w.end, w.machine_hours) : undefined);
    if (!daily) {
      daily = [];
      let left = w.machine_hours;
      for (let d = w.start; d < w.end && left > EPS; d++) {
        const h = cal.isWorkday(d) ? Math.min(left, this.cap(rid, d) * share) : 0;
        if (h > 0) daily.push([d, h]);
        left -= h;
      }
    }
    if (!daily.length) return null; // a run of no days at all: its goods are there with its parts
    // a lead time of its own can be shorter than the work: all of it is done in those days all the same
    const placedHours = sum(daily, (c) => c[1]);
    if (placedHours < w.machine_hours - 1e-9) daily = daily.map(([d, h]): [Day, number] => [d, (h * w.machine_hours) / placedHours]);
    const after = cal.workdaysBetween(cal.nextWorkday(w.end), cal.nextWorkday(sch.due_date));
    const readyOn = (d: Day) => {
      const next = cal.nextWorkday(d + 1);
      return grAfter(ds, ps.location, ps.product, after ? cal.addWorkdays(next, after) : next);
    };
    return { rid, w, setup: op.setup_hours, hours: w.machine_hours, share, daily: [...daily].sort((a, b) => a[0] - b[0]), readyOn, cal, ps, whole: ps.fixed_lead_time_workdays !== null };
  }

  /** A run whose parts come late waits for them and then takes the hours its machine has left from that day on, share by
   *  share as the parts come; what it had parts for in time stays where it was planned. `partsBy(d)`: the share of the
   *  order the parts there on day d are enough for. Null when the run comes in one piece. */
  private waitForParts(o: Pick<Order, "id" | "qty" | "available_date">, partsBy: (d: Day) => number, at = this.runs.get(o.id), output = this.output.get(o.id), holds = this.keepSlots): Chunk[] | null {
    const run = at && this.lastStep(at.opt, at.sch, at.placed);
    if (!at || !run) return null;
    const { rid, setup, hours, daily, readyOn, share, cal, ps } = run, limited = this.ds.settings.capacity_constrained && this.ds.resourceById.get(rid)!.finite;
    const planned = new Map(daily), first = daily[0][0], lastPlanned = daily[daily.length - 1][0], end = this.b.end + 31;
    const uses = limited ? this.usesOf(run) : [];
    const kept = this.kept.get(o.id), book: [string, number][] = [];
    if (kept) for (const [k, h] of kept) add(this.taken, k, -h);
    else if (limited && holds && !this.givesBack.has(o.id)) this.release(run);
    const free = (d: Day) => {
      if (!limited) return cal.isWorkday(d) ? Math.max(this.cap(rid, d) * share, planned.get(d) ?? 0) : 0;
      return Math.max(0, Math.min(...uses.map(([r, per]) => (Math.max(this.cap(r, d), this.resDaily.get(r)?.get(d) ?? 0) - (this.taken.get(`${r}\u0002${d}`) ?? 0)) / per)));
    };
    const out: Chunk[] = [], asPlanned = (output ?? []).map((c): Chunk => [c[0], c[1]]);
    // goods with a lead time of their own: what waited for parts is there that long after them, the rest as planned
    const leadFor = (share: number) => {
      let d = first;
      while (d < end && partsBy(d) < share - 1e-9) d++;
      return Math.max(o.available_date, d > first ? cal.addWorkdays(cal.nextWorkday(d), ps.fixed_lead_time_workdays!) : 0);
    };
    let due = 0, done = 0, made = 0, behind = false;
    for (let d = first; done < hours - 1e-9 && d <= end; d++) {
      due += planned.get(d) ?? 0;
      const has = partsBy(d), may = Math.min(due, has > 1e-9 ? setup + has * (hours - setup) : 0);
      const work = may - done > 1e-9 ? Math.min(may - done, free(d)) : 0;
      if (work > 0) for (const [r, per] of uses) {
        add(this.taken, `${r}\u0002${d}`, work * per);
        book.push([`${r}\u0002${d}`, work * per]);
      }
      done += work;
      behind ||= done < due - 1e-9;
      if (work <= 1e-9) continue;
      const good = done >= hours - 1e-9 ? o.qty : this.goodAfter(ps.id, o.qty, (done - setup) / Math.max(hours - setup, EPS));
      if (good - made <= EPS) continue;
      // (done by the last day of the run as planned, it is there no later than the plan said for all of it: on a Saturday too)
      const there = d <= lastPlanned ? Math.min(readyOn(d), at.sch.available_date) : readyOn(d);
      const ready = behind || d > lastPlanned ? Math.max(there, run.whole ? leadFor(good / o.qty) : 0) : null;
      if (ready !== null) out.push([ready, good - made]);
      else for (let want = good - made; want > EPS && asPlanned.length;) { // still on plan: there on the day the plan said
        const take = Math.min(want, asPlanned[0][1]);
        out.push([asPlanned[0][0], take]);
        want -= take;
        if ((asPlanned[0][1] -= take) <= EPS) asPlanned.shift();
      }
      made = good;
    }
    if (o.qty - made > 1e-9) out.push([this.b.end + 3650, o.qty - made]);
    this.kept.set(o.id, book);
    return out.sort((a, b) => a[0] - b[0]);
  }
  /** The limited machines, people and tools a last step takes, per hour of its machine. */
  private usesOf({ rid, w, hours }: NonNullable<ReturnType<Planner["lastStep"]>>): [string, number][] {
    const by = w.daily ?? new Map([[rid, [[w.start, hours] as [Day, number]]]]);
    return [...by].filter(([r]) => this.ds.resourceById.get(r)!.finite).map(([r, x]): [string, number] => [r, sum(x, (c) => c[1]) / hours]).filter(([, per]) => per > EPS);
  }
  /** Hours by machine and day already given out while the runs are lined up again behind their parts, those needed first first. */
  private taken = new Map<string, number>();
  /** Every run but those that wait keeps the hours it was planned on; else all of them line up again. */
  private keepSlots = true;
  /** What is made of parts keeps its hours as soon as those are lined up, before parts that are needed later. */
  private chained = false;
  private lined = false; // runs had to line up behind their parts
  private behind = new Set<string>(); // the runs that are late as it was planned
  private givesBack = new Set<string>(); // those that give their hours back, all of them, before they line up
  private kept = new Map<string, [string, number][]>(); // the hours a run has in the line
  private lineUp(): void {
    this.taken.clear();
    this.kept.clear();
    for (const [r, days] of this.resDaily) for (const [d, h] of days) this.taken.set(`${r}\u0002${d}`, h);
    if (this.ds.settings.capacity_constrained && (!this.keepSlots || this.givesBack.size)) for (const [id, at] of this.runs) {
      if (this.keepSlots && !this.givesBack.has(id)) continue;
      const run = this.lastStep(at.opt, at.sch, at.placed);
      if (run && this.ds.resourceById.get(run.rid)!.finite) this.release(run);
    }
  }
  private release(run: NonNullable<ReturnType<Planner["lastStep"]>>): void {
    for (const [r, per] of this.usesOf(run)) for (const [d, h] of run.daily) add(this.taken, `${r}\u0002${d}`, -h * per);
  }

  /** What is finished on the day a customer wants it goes out that day. Planned orders are aimed to be ready the morning
   *  they are needed; one that comes too late for that and serves customers only counts from the day it is finished. */
  private toCustomers(o: Order): boolean {
    const takers = this.pegsOfSupply.get(o.id) ?? [];
    return o.kind === "make" && takers.length > 0 && takers.every((p) => ["forecast", "sales_order"].includes(this.reqById.get(p.requirement_id)?.kind ?? ""));
  }
  private outTheSameDay(): void {
    for (const st of this.state.values()) for (const s of st.supplies) {
      if (s.kind !== "order") continue;
      const o = this.orderById.get(s.id)!, out = this.output.get(o.id);
      if (!out || o.available_date <= o.need_date) continue;
      if (!this.toCustomers(o)) continue;
      const ps = this.ds.productionSourceById.get(o.source_id)!, on = (d: Day) => finishedOn(this.ds, ps, o.start_date, d);
      if (on(o.available_date) === o.available_date) continue;
      o.due_date = o.available_date = s.avail_date = on(o.available_date);
    }
  }

  private createOrder(node: Node, st: State, opt: SupplyOption, qty: number, need: Day): Order {
    const ds = this.ds;
    const fence = fenceEnd(ds, node, st.lp);
    const fenced = fence !== null && need < fence;
    const target = fenced ? fence! : need;
    let sch = schedule(ds, opt, qty, { available: target });
    let past = sch.start_date < this.start;
    const wanted = past ? sch.start_date : null;
    if (past) sch = schedule(ds, opt, qty, { start: this.start });
    let placed: Record<number, string> | null = null;
    const baseAvail = sch.available_date;
    if (opt.kind === "make" && ds.settings.capacity_constrained) {
      this.freeHolds(node, qty);
      [sch, placed] = this.fitWithParts(opt, qty, target, sch);
      past = past && sch.start_date <= this.start;
    }
    const countKey = `${node}\u0002${opt.kind}`;
    add(this.counters, countKey, 1);
    const oid = `${PREFIX[opt.kind]}-${String(this.nodeNo.get(node)).padStart(4, "0")}-${String(this.counters.get(countKey)).padStart(2, "0")}`;
    const loc = nodeLoc(node);
    const prod = nodeProd(node);
    const origin = opt.kind === "transfer" ? ds.laneById.get(opt.source_id)!.origin
      : opt.kind === "buy" ? ds.purchasingSourceById.get(opt.source_id)!.supplier : null;
    const order: Order = { id: oid, kind: opt.kind, location: loc, product: prod, qty,
      start_qty: opt.kind === "make" ? Math.round(qty * startedFactor(ds.productionSourceById.get(opt.source_id)!) * 1e6) / 1e6 : qty, source_id: opt.source_id, origin,
      need_date: need, start_date: sch.start_date, due_date: sch.due_date, available_date: sch.available_date,
      start_in_past: past, wanted_start: past ? wanted : null, fence_shifted: fenced, convertible: true, sales_order: null,
      unit_cost: 0, total_cost: 0, costs: {}, shipments: null, delay_days: 0, projected_available_date: null,
      projected_on_time_qty: null, limited_by: null, limited_at: null, limited_until: null, lot_excess: 0, for_buffer: 0,
      for_lot_size: 0, capacity_shift_days: 0, step_resources: {}, overtime_hours: {}, open_later: [] };
    const moved = (steps: [number, string][]) => Object.fromEntries(steps.filter(([seq, r]) => r !== this.primary(opt.source_id, seq)));
    if (opt.kind === "make") order.step_resources = moved(sch.ops.filter((w) => w.resource).map((w) => [w.seq, w.resource!]));
    if (placed) {
      order.capacity_shift_days = sch.available_date - baseAvail;
      order.step_resources = moved(Object.entries(placed).map(([k, r]) => [+k, r]));
      order.overtime_hours = Object.fromEntries([...this.otUsed].filter(([, h]) => h > 1e-9).map(([r, h]) => [r, Math.round(h * 1e4) / 1e4]));
    }
    this.cost(order, opt, qty);
    const overtime = Object.entries(order.overtime_hours);
    if (overtime.length) {
      const cost = sum(overtime, ([r, h]) => h * costing.overtimeExtra(ds.resourceById.get(r)));
      order.costs.overtime = cost;
      order.total_cost += cost;
      order.unit_cost = qty > 0 ? order.total_cost / qty : 0;
      this.kpi.production_cost += cost;
      this.exc("OVERTIME_PLANNED", "info", `${oid} fits with ` + overtime.map(([r, h]) => `${f1(h)} h overtime on ${r}`).join(", ") +
        (cost > 0 ? ` (costing ${f0(cost)})` : ""), { node, order: oid, when: need, qty });
    }
    this.orders.push(order);
    this.orderById.set(oid, order);
    st.supplies.push({ kind: "order", id: oid, date: need, qty, avail_date: sch.available_date, fixed: false, segment: null });
    if (past) {
      this.exc("START_IN_PAST", "warning", `${order.kind} ${oid}: start would be before today; earliest availability ` +
        `${toIso(sch.available_date)} (${sch.available_date - need} d after need)`, { node, order: oid, when: need, qty });
    }
    if (opt.kind === "make") {
      this.output.set(oid, this.outputOf(opt, qty, sch, placed));
      this.runs.set(oid, { opt, sch, placed });
    }
    if (placed) this.capacityNotes(order, sch, baseAvail, need, node);
    if (fenced) this.exc("FENCE_SHIFT", "info", `${oid} moved to the planning time fence end ${toIso(fence!)}`, { node, order: oid, when: need, qty });
    this.explode(node, order, opt, sch, placed);
    return order;
  }

  private explode(node: Node, order: Order, opt: SupplyOption, sch: Schedule, placed: Record<number, string> | null): void {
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
        need(`R:${oid}:${n.product}`, at, n.product, cd, cq, at === loc ? "dependent" : "transfer");
      }
      for (const [co, cq] of coOutput(ps, qty)) {
        const st = this.state.get(nodeKey(loc, co));
        if (st && cq > EPS) {
          st.supplies.push({ kind: "co_product", id: oid, date: sch.available_date, qty: cq, avail_date: sch.available_date, fixed: false, segment: null });
        }
      }
      for (const [r, w, daily] of this.hoursOf(sch, placed)) this.load(r, w.start, w.end, 0, oid, prod, false, daily);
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

  /** The hours by day a run takes on every machine, crew and tool. */
  private hoursOf(sch: Schedule, placed: Record<number, string> | null): [string, OpWindow, [Day, number][]][] {
    return sch.ops.filter((w) => w.resource !== null).flatMap((w): [string, OpWindow, [Day, number][]][] => {
      if (w.daily) return [...w.daily].map(([r, daily]) => [r, w, daily]);
      const on: [string, number][] = [[placed?.[w.seq] ?? w.resource!, w.machine_hours],
        ...(w.labor_resource && w.labor_hours > 0 ? [[w.labor_resource, w.labor_hours] as [string, number]] : []), ...w.tools.map((t): [string, number] => [t, w.machine_hours])];
      return on.map(([r, h]) => [r, w, this.spread(r, w.start, w.end, h)]);
    });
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

  // ------------------------------------------------------------------ capacity-constrained planning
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

  /** Overtime all units of a machine may add on d. */
  private ot(resource: string, d: Day): number {
    const r: Resource = this.ds.resourceById.get(resource)!;
    if (r.overtime_hours_per_day <= 0 || this.cap(resource, d) <= 0) return 0;
    return r.overtime_hours_per_day * dayCapacity(r, resourceCalendar(this.ds, resource), d, this.ds.day_start_hour).units;
  }

  /** The machine each step runs on so every finite machine and labour pool stays within its daily capacity, or null. */
  private placement(opt: SupplyOption, sch: Schedule, overtime = false): Record<number, string> | null {
    const ps = this.ds.productionSourceById.get(opt.source_id)!;
    const ops = new Map(ps.operations.map((op) => [op.seq, op]));
    const extra = new Map<string, number>();
    const choice: Record<number, string> = {};
    this.otUsed = new Map();
    const used = (rid: string, d: Day) => (this.resDaily.get(rid)?.get(d) ?? 0) + (this.keptHours.get(`${rid}\u0002${d}`) ?? 0) + (extra.get(`${rid}\u0002${d}`) ?? 0);
    const fits = (rid: string, spread: [Day, number][]) => !this.ds.resourceById.get(rid)!.finite ||
      spread.every(([d, h]) => used(rid, d) + h <= this.cap(rid, d) + (overtime ? this.ot(rid, d) : 0) + 1e-6);
    const take = (rid: string, spread: [Day, number][]) => {
      for (const [d, h] of spread) {
        const before = used(rid, d);
        if (overtime) {
          const c = this.cap(rid, d);
          const over = Math.max(0, before + h - c) - Math.max(0, before - c);
          if (over > 1e-9) add(this.otUsed, rid, over);
        }
        add(extra, `${rid}\u0002${d}`, h);
      }
    };
    for (const w of sch.ops) {
      if (w.resource === null) continue;
      let got: string | null = null;
      let spread: [Day, number][] = [];
      for (const rid of [w.resource, ...ops.get(w.seq)!.alternatives]) {
        if (!this.ds.resourceById.has(rid)) continue;
        spread = this.spread(rid, w.start, w.end, w.machine_hours);
        if (fits(rid, spread)) {
          got = rid;
          break;
        }
      }
      if (got === null) return null;
      if (w.labor_resource && w.labor_hours > 0 && this.ds.resourceById.has(w.labor_resource)) {
        const lab = this.spread(w.labor_resource, w.start, w.end, w.labor_hours);
        if (!fits(w.labor_resource, lab)) return null;
        take(w.labor_resource, lab);
      }
      for (const t of w.tools) {
        if (!this.ds.resourceById.has(t)) continue;
        const tool = this.spread(t, w.start, w.end, w.machine_hours);
        if (!fits(t, tool)) return null;
        take(t, tool);
      }
      take(got, spread);
      choice[w.seq] = got;
    }
    return choice;
  }

  // What is made to go into something else is planned after everything it goes into, when the hours before it are long
  // given away. So an order keeps hours for the parts it needs made as soon as it has its own, and what is sold as it is
  // and also goes into something else keeps them when its day comes up. The hours are handed back as those parts are planned.
  private holds = new Map<Node, Hold[]>();
  private keptHours = new Map<string, number>();
  /** What a node has on hand or coming that nobody has asked for yet. */
  private spare = new Map<Node, number>();

  private occupy(hours: [string, Day, number][], sign: 1 | -1): void {
    for (const [r, d, h] of hours) add(this.keptHours, `${r}\u0002${d}`, sign * h);
  }
  private limited(sch: Schedule, placed: Record<number, string> | null): [string, Day, number][] {
    return this.hoursOf(sch, placed).filter(([r]) => this.ds.resourceById.get(r)?.finite).flatMap(([r, , daily]) => daily.map(([d, h]): [string, Day, number] => [r, d, h]));
  }

  /** Keep the hours to make `qty` of a node for `need`; null when it is there, bought, or needs no limited machine. */
  private hold(node: Node, qty: number, need: Day): Hold | null {
    const st = this.state.get(node);
    if (!st || qty <= EPS) return null;
    if (!this.spare.has(node)) {
      this.spare.set(node, (this.isCustomer(node) || st.lp.direct_production || st.lp.strategy === "MTO" ? 0 : st.lp.on_hand) + sum(this.receiptsAt.get(node) ?? [], (rc) => // (not what is too old when it comes)
        Math.max(0, expectedQty(rc) - sum((this.sent ??= underWay(this.ds)).get(rc.id) ?? [], ([last, q]) => (last < expectedDate(rc) ? q : 0)))));
    }
    const took = Math.min(qty, Math.max(0, this.spare.get(node)!));
    add(this.spare, node, -took);
    const h: Hold = { node, qty: qty - took, took, need, ready: need, hours: [], parts: [], asked: qty, took0: took, comes: [] };
    const opt = h.qty > EPS ? this.choose(node, need, h.qty) : null;
    if (!opt || opt.kind === "buy") {
      if (took <= EPS) return null;
      // nothing to make, but what is there is not there for the next one as well
      Object.assign(h, { qty: 0, asked: took });
      this.keep(h);
      return h;
    }
    const ls = st.lp.lot_sizing, ps = opt.kind === "make" ? this.ds.productionSourceById.get(opt.source_id)! : null;
    const lot = Math.max(h.qty, ls.min_qty ?? 0, ps?.min_lot ?? 0, ls.policy === "FIXED" && ls.fixed_qty ? Math.ceil(h.qty / ls.fixed_qty - 1e-9) * ls.fixed_qty : 0);
    const before = { ot: this.otUsed, first: this.wentFirst };
    try {
      let sch = schedule(this.ds, opt, lot, { available: need }), placed: Record<number, string> | null = null;
      if (sch.start_date < this.start) sch = schedule(this.ds, opt, lot, { start: this.start });
      if (ps) [sch, placed] = this.fit(opt, lot, need, sch);
      h.hours = ps ? this.limited(sch, placed) : [];
      this.occupy(h.hours, 1);
      h.parts = this.partsOf(opt, lot, sch).flatMap(([n, q, d]) => this.hold(n, q, d) ?? []);
      const wait = Math.max(0, ...h.parts.map((p) => p.ready - p.need));
      h.ready = sch.available_date + wait;
      h.comes = (ps ? this.outputOf(opt, lot, sch, placed) : [[sch.available_date, lot] as Chunk]).map(([d, q]): Chunk => [d + wait, q]);
    } catch (e) {
      if (!(e instanceof NoWorkingTime)) throw e;
    }
    this.otUsed = before.ot;
    this.wentFirst = before.first;
    if (!h.hours.length && !h.parts.length) {
      add(this.spare, node, took);
      return null;
    }
    h.took -= lot - h.qty; // what the lot makes beyond this need is there for the next one
    add(this.spare, node, lot - h.qty);
    this.keep(h);
    return h;
  }
  private keep(h: Hold): void {
    if (!this.holds.has(h.node)) this.holds.set(h.node, []);
    this.holds.get(h.node)!.push(h);
  }

  private free(h: Hold): void {
    this.occupy(h.hours, -1);
    add(this.spare, h.node, h.took);
    const list = this.holds.get(h.node)!;
    list.splice(list.indexOf(h), 1);
    for (const p of h.parts) if (this.holds.get(p.node)?.includes(p)) this.free(p);
  }

  /** An order for a node is about to be placed: the hours kept for that much of it, needed first first, are its own now. */
  private freeHolds(node: Node, qty: number): void {
    const list = (this.holds.get(node) ?? []).filter((h) => h.qty > EPS || qty === Infinity).sort((a, b) => a.need - b.need);
    for (let left = qty; left > EPS && list.length;) {
      const h = list.shift()!;
      left -= h.qty;
      this.free(h);
    }
  }

  /** What an order takes from other nodes, how much and by when. */
  private partsOf(opt: SupplyOption, qty: number, sch: Schedule): [Node, number, Day][] {
    if (opt.kind === "transfer") return [[nodeKey(this.ds.laneById.get(opt.source_id)!.origin, nodeProd(opt.node)), qty, Math.max(this.start, sch.start_date)]];
    if (opt.kind !== "make") return [];
    const ps = this.ds.productionSourceById.get(opt.source_id)!;
    return needs(this.ds, ps, sch.ops.length ? sch.ops[0].start : sch.start_date, [], qty).map((n): [Node, number, Day] =>
      [nodeKey(n.location || ps.location, n.product), needQty(n, qty), Math.max(this.start, sch.component_dates?.get(n.product) ?? sch.start_date)]);
  }

  /** Where a make order fits the machines, with hours kept for the parts that have to be made for it. When those come later
   *  it works them off day by day and what has to wait for them waits share by share; with `waits` the order itself is held
   *  back until it can run through. */
  private fitWithParts(opt: SupplyOption, qty: number, target: Day, sch: Schedule): [Schedule, Record<number, string> | null] {
    let got = this.fit(opt, qty, target, sch);
    const kept = this.otUsed, own = this.limited(...got);
    this.occupy(own, 1);
    const parts = this.partsOf(opt, qty, got[0]).flatMap(([n, q, d]) => this.hold(n, q, d) ?? []);
    this.occupy(own, -1);
    this.otUsed = kept;
    if (!sch.ops.length || !parts.some((p) => p.ready > p.need)) return got;
    this.wouldWait = true;
    if (!this.waits) return got;
    for (const p of parts) this.free(p);
    const again = this.partsOf(opt, qty, got[0]).flatMap(([n, q, d]) => this.hold(n, q, d) ?? []);
    // a run uses its parts up day by day: those that are there or made by then are enough for that day's share
    const has = (d: Day) => Math.min(1, ...again.map((p) => (p.took0 + sum(p.comes, ([on, q]) => (on <= d ? q : 0))) / p.asked));
    if (this.enough(opt, got, has)) {
      this.otUsed = kept;
      return got;
    }
    const cal = locationCalendar(this.ds, nodeLoc(opt.node)), first = got[0].ops[0].start;
    return this.fill(opt, sch, true, this.ds.settings.capacity_overtime, cal.nextWorkday(first), true, has) ?? got;
  }
  /** Are the parts there for what a run as placed works off each day? A run in one piece takes them all when it starts. */
  private enough(opt: SupplyOption, [sch, placed]: [Schedule, Record<number, string> | null], has: (d: Day) => number): boolean {
    const w = sch.ops[0], daily = this.hoursOf({ ...sch, ops: [w] }, placed)[0]?.[2] ?? [], all = sum(daily, (x) => x[1]);
    if (!all || !this.dayByDay(opt)) return has(w.start) >= 1 - 1e-9;
    let done = 0;
    return [...daily].sort((a, b) => a[0] - b[0]).every(([d, h]) => (done += h) / all <= has(d) + 1e-6);
  }
  /** Does a recipe hand its parts on day by day, or take them all at the start? */
  private dayByDay(opt: SupplyOption): boolean {
    const ps = this.ds.productionSourceById.get(opt.source_id)!;
    return ps.operations.length === 1 && !ps.operations[0].batch_qty;
  }

  /** Where a make order fits the machines: as planned, else earlier or later (by the levelling direction). */
  private fit(opt: SupplyOption, qty: number, target: Day, sch: Schedule): [Schedule, Record<number, string> | null] {
    const s = this.ds.settings;
    if (!sch.ops.length) return [sch, null]; // no steps, no machine to fit: a lead time only
    let got = this.placement(opt, sch);
    if (got && sch.available_date > target) return this.sooner(opt, qty, target, this.otUsed, this.fill(opt, sch, true, false, undefined, true), [sch, got]);
    if (got) return [sch, got];
    if (s.capacity_overtime) {
      got = this.placement(opt, sch, true);
      if (got) return [sch, got];
    }
    const ways = s.capacity_direction === "earlier" ? ["earlier", "later"] : ["later", "earlier"];
    if (sch.ops.every((w, i) => !i || w.start >= sch.ops[i - 1].end)) {
      for (const way of ways) for (const ot of way === "earlier" && s.capacity_overtime ? [false, true] : [s.capacity_overtime]) {
        const found = this.fill(opt, sch, way === "later", ot);
        if (found) return way === "later" ? this.sooner(opt, qty, target, this.otUsed, this.fill(opt, sch, true, ot, undefined, true), found) : found;
      }
      return [sch, null];
    }
    // steps that overlap (parts sent ahead) keep their shape: the whole order moves to where it fits
    for (const ot of s.capacity_overtime ? [false, true] : [false]) {
      for (const way of ways) {
        const found = way === "earlier" ? this.earlier(opt, qty, target, sch, ot) : this.later(opt, qty, sch, ot);
        if (found) return found;
      }
    }
    return [sch, null];
  }

  /** Of two ways to run an order that comes late, the one that has more ready on the day it is needed, or else a day after. */
  private sooner(opt: SupplyOption, qty: number, target: Day, overtime: Map<string, number>, a: [Schedule, Record<number, string>] | null, b: [Schedule, Record<number, string>]): [Schedule, Record<number, string>] {
    const cal = locationCalendar(this.ds, nodeLoc(opt.node)), next = cal.nextWorkday(target + 1);
    const ready = ([sch, on]: [Schedule, Record<number, string>], by: Day) => sum(this.outputOf(opt, qty, sch, on).filter(([d]) => d <= by), (c) => c[1]);
    const more = a ? ready(a, target) - ready(b, target) : 0;
    if (this.mayGoFirst && a && a[0].available_date <= b[0].available_date && (more > EPS || (more >= -EPS && ready(a, next) > ready(b, next) + EPS))) {
      this.wentFirst = true;
      return a;
    }
    this.otUsed = overtime;
    return b;
  }

  /** The order loaded into the hours its machines, crews and tools have left: backward from when it is needed, or forward
   *  from the first day. A day takes what is still free on it, so a large order runs over as many days as its hours
   *  need, in between the orders planned before it. Null when that would start before today or run past the horizon. */
  private fill(opt: SupplyOption, sch: Schedule, forward: boolean, overtime: boolean, by?: Day, stay = false, has?: (d: Day) => number): [Schedule, Record<number, string>] | null {
    const ds = this.ds, ps = ds.productionSourceById.get(opt.source_id)!, cal = locationCalendar(ds, ps.location);
    const was = sch.ops, n = was.length;
    const width = was.map((w) => cal.workdaysBetween(w.start, w.end)), gap = was.map((w, i) => (i ? cal.workdaysBetween(was[i - 1].end, w.start) : 0));
    const before = cal.workdaysBetween(sch.start_date, was[0].start), after = cal.workdaysBetween(was[n - 1].end, sch.due_date);
    const extra = new Map<string, number>(), choice: Record<number, string> = {}, out: OpWindow[] = [];
    const used = (rid: string, d: Day) => (this.resDaily.get(rid)?.get(d) ?? 0) + (this.keptHours.get(`${rid}\u0002${d}`) ?? 0) + (extra.get(`${rid}\u0002${d}`) ?? 0);
    const last = this.b.end + 31, slow = !this.dayByDay(opt);
    this.otUsed = new Map();

    /** One step on one machine from a day on (or back from it); null when the hours are not there. */
    const run = (w: OpWindow, rid: string, from: Day, days: number) => {
      const load: [string, number][] = ([[rid, w.machine_hours], ...(w.labor_resource ? [[w.labor_resource, w.labor_hours]] : []), ...w.tools.map((t) => [t, w.machine_hours])] as [string, number][])
        .filter(([r, h]) => h > 0 && ds.resourceById.has(r));
      const finite = load.filter(([r]) => ds.resourceById.get(r)!.finite);
      const daily = new Map<string, [Day, number][]>(load.map(([r]) => [r, []]));
      let left = load.length ? 1 : 0, d = forward ? from : from - 1, first = d, end = d;
      for (; left > 1e-9; d += forward ? 1 : -1) {
        if (d < this.start || d > last) return null;
        let part = finite.length ? left : cal.isWorkday(d) ? Math.min(left, 1 / Math.max(1, days)) : 0;
        if (has && w === was[0]) part = Math.min(part, slow ? (has(d) >= 1 - 1e-9 ? part : 0) : Math.max(0, has(d) - (1 - left)));
        for (const [r, h] of finite) {
          const cap = this.cap(r, d);
          const free = cap > 0 ? Math.max(0, cap + (overtime ? this.ot(r, d) : 0) - used(r, d)) : 0;
          // the last minutes of a day are no start: a tenth of the day, or what is left of the work, is
          part = Math.min(part, free >= Math.min(left * h, 0.1 * cap) - 1e-9 ? free / h : 0);
        }
        if (part <= 1e-9) continue;
        if (left === 1) first = d;
        end = d;
        left -= part;
        for (const [r, h] of load) daily.get(r)!.push([d, part * h]);
      }
      return { rid, daily, lo: Math.min(first, end), hi: Math.max(first, end) };
    };

    for (let k = 0; k < n; k++) {
      const i = forward ? k : n - 1 - k, w = was[i], shares = width[i] === 0 && i < n - 1;
      let from: Day;
      if (k === 0) from = by ?? (forward ? was[0].start : w.end);
      else if (forward) from = width[i - 1] === 0 ? out[i - 1].end - 1 : gap[i] ? cal.addWorkdays(out[i - 1].end, gap[i]) : out[i - 1].end;
      else from = shares ? out[i + 1].start + 1 : gap[i + 1] ? cal.addWorkdays(out[i + 1].start, -gap[i + 1]) : out[i + 1].start;
      if (forward && k === 0 && by === undefined && this.ds.settings.capacity_direction === "earlier" && this.ds.settings.capacity_max_early_days === null) {
        from = Math.min(from, before ? cal.addWorkdays(cal.nextWorkday(this.start), before) : cal.nextWorkday(this.start));
      }
      let best: ReturnType<typeof run> = null;
      if (w.resource !== null) {
        // a firm run (forward from its own day) stays on the machine it was given
        for (const rid of [w.resource, ...(forward && by !== undefined ? [] : ps.operations.find((op) => op.seq === w.seq)!.alternatives)]) {
          const got = ds.resourceById.has(rid) ? run(w, rid, from, width[i]) : null;
          if (got && (!best || (forward ? got.hi < best.hi : got.lo > best.lo))) best = got;
        }
        if (!best) return null;
        choice[w.seq] = best.rid;
        for (const [r, spread] of best.daily) for (const [d, h] of spread) {
          const c = this.cap(r, d), was = used(r, d), over = Math.max(0, was + h - c) - Math.max(0, was - c);
          if (ds.resourceById.get(r)!.finite && over > 1e-9) add(this.otUsed, r, over);
          add(extra, `${r}\u0002${d}`, h);
        }
      }
      const whole = width[i] ? cal.addWorkdays(from, forward ? width[i] : -width[i]) : from;   // never shorter than its lead time
      if (forward) out[i] = { ...w, start: best ? (k ? Math.min(from, best.lo) : best.lo) : from, end: shares ? (best?.hi ?? from) + 1 : Math.max(whole, best ? cal.nextWorkday(best.hi + 1) : whole), daily: best?.daily };
      else out[i] = { ...w, start: Math.min(width[i] ? whole : from, best?.lo ?? whole), end: shares ? (best?.hi ?? from) + 1 : from, daily: best?.daily };
    }
    const early = !forward && out[n - 1].daily ? cal.nextWorkday(Math.max(...[...out[n - 1].daily!.values()].flat().map(([d]) => d)) + 1) : null;
    const end = early !== null && early < out[n - 1].end ? early : out[n - 1].end;
    out[n - 1].end = Math.max(end, out[n - 1].start);
    const limit = ds.settings.capacity_max_early_days;
    if (!forward && by === undefined && limit !== null && was[n - 1].end - end > limit) return null;
    const start = before ? cal.addWorkdays(out[0].start, -before) : out[0].start;
    if (start < this.start) return null;
    const due = by === undefined && end === was[n - 1].end ? sch.due_date : after ? cal.addWorkdays(cal.nextWorkday(end), after) : end;
    // The first free hour may be long before the rest of the work: starting there would call for the parts too early. The
    // finish is what counts; from it the order is loaded back, to start as late as it can.
    if (forward && !stay) return this.fill(opt, sch, false, overtime, end) ?? [this.schedOf(ps, start, due, out), choice];
    return [this.schedOf(ps, start, due, out), choice];
  }

  private schedOf(ps: ProductionSource, start: Day, due: Day, ops: OpWindow[]): Schedule {
    const ds = this.ds;
    return { start_date: start, due_date: due, available_date: grAfter(ds, ps.location, ps.product, due), ops,
      component_dates: componentDates(ds, ps, ops, ops[0].start) };
  }

  private earlier(opt: SupplyOption, qty: number, target: Day, sch: Schedule, ot: boolean): [Schedule, Record<number, string>] | null {
    const cal = locationCalendar(this.ds, nodeLoc(opt.node));
    const limit = this.ds.settings.capacity_max_early_days;
    if (sch.start_date <= this.start) return null;
    for (let d = Math.min(target, sch.available_date) - 1; ; d--) {
      if (limit !== null && sch.available_date - d > limit) return null;
      const s = schedule(this.ds, opt, qty, { available: d });
      if (s.start_date < this.start) return null;
      if (!cal.isWorkday(s.start_date)) continue;
      const got = this.placement(opt, s, ot);
      if (got) return [s, got];
    }
  }

  private later(opt: SupplyOption, qty: number, sch: Schedule, ot: boolean): [Schedule, Record<number, string>] | null {
    const cal = locationCalendar(this.ds, nodeLoc(opt.node));
    const last = this.b.end + 31;
    for (let d = sch.start_date + 1; ; d++) {
      if (!cal.isWorkday(d)) continue;
      const s = schedule(this.ds, opt, qty, { start: d });
      if (s.available_date > last) return null;
      const got = this.placement(opt, s, ot);
      if (got) return [s, got];
    }
  }

  private capacityNotes(order: Order, sch: Schedule, baseAvail: Day, need: Day, node: Node): void {
    const moved = sch.available_date - baseAvail;
    const about = { node, order: order.id, when: need, qty: order.qty };
    if (moved < 0) {
      this.exc("CAPACITY_EARLIER", "info", `${order.id} starts ${toIso(sch.start_date)}, ${-moved} d earlier than it would, to fit the machines`, about);
    } else if (moved > 0) {
      const late = sch.available_date - need;
      this.exc("CAPACITY_LATE", late > 0 ? "warning" : "info", `${order.id} fits the machines only ${moved} d later: available ` +
        `${toIso(sch.available_date)}` + (late > 0 ? `, ${late} d after it is needed` : ""), about);
    }
    for (const [seq, rid] of Object.entries(order.step_resources)) {
      this.exc("ALTERNATIVE_MACHINE", "info", `${order.id} step ${seq} runs on ${rid} instead of ${this.primary(order.source_id, +seq)}, which is full`,
        { ...about, resource: rid });
    }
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
    const waits = (r: Req) => (ato && r.kind === "forecast" ? 1 : 0); // orders are served before the forecast of their day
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
    const serve = (k: number, piece: Piece, q: number) => {
      const id = supplies[k].id, list = this.serves.get(id);
      if (list) list.push({ ...piece, need: q }); else this.serves.set(id, [{ ...piece, need: q }]);
    };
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
    const short = (r: Req, k: number) => supplies[k].avail_date > r.date;
    if (given.some(([k, r]) => short(r, k)) && reqs.some((r) => r.parent_order !== null)) {
      // Not enough in time for all of them. Who starts first is no reason to get the parts: a long run for a later order
      // starts before a short one for an earlier order. What is there goes to what customers are waiting for first.
      const off = st.barred ? given.filter(([, r]) => r.kind === "expiry") : []; // what goes off is nobody's
      const parts = supplies.map((s, k) => ({ avail: s.avail_date, last: st.barred ? s.last : undefined, qty: sum(given.filter((x) => x[0] === k && !off.includes(x)), ([, , q]) => q) }));
      given.length = 0;
      given.push(...off);
      for (const { k, u, q } of this.allot(st.barred ? reqs.filter((r) => r.kind !== "expiry") : reqs, parts)) {
        serve(k, u, q);
        const same = given.find(([j, r]) => j === k && r === u.r);
        if (same) same[2] += q; else given.push([k, u.r, q]);
      }
      given.sort((a, b) => a[0] - b[0] || a[1].date - b[1].date);
    } else {
      const pieces = new Map<Req, Piece[]>();
      for (const [k, r, qty] of given) {
        if (supplies[k].kind !== "order" && !this.firm.get(supplies[k].id)?.reservations.length) continue;
        if (!pieces.has(r)) pieces.set(r, this.piecesOf(r).sort((a, b) => a.on - b.on));
        const list = pieces.get(r)!;
        for (let left = qty; left > 1e-9 && list.length;) {
          const q = Math.min(left, list[0].need);
          serve(k, list[0], q);
          left -= q;
          if ((list[0].need -= q) <= 1e-9) list.shift();
        }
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
    // ATO: supply for forecast waits for an order; a planning material is never made or shipped itself
    const variantBase = this.ds.variantsOf.has(nodeProd(node));
    if (ato || variantBase) {
      const forecast = new Set(st.reqs.filter((r) => r.kind === "forecast").map((r) => r.id));
      for (const p of mine) {
        if (p.supply_kind === "order" && (variantBase || forecast.has(p.requirement_id))) this.orderById.get(p.supply_id)!.convertible = false;
      }
    }
    this.pegAt.set(node, [first, this.pegs.length]);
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

  /** The pieces of a requirement with how long the goods of each have to be good. */
  private untilOf(r: Req, pieces: Piece[]): Piece[] {
    if (r.kind === "expiry") return pieces.map((p) => ({ ...p, until: -Infinity })); // what is thrown away need not be good any more
    const parts = [...(this.untilMemo.get(r.id) ?? [])].sort((a, b) => a[1] - b[1]).map((x) => ({ qty: x[0], until: x[1] })), out: Piece[] = [];
    for (const p of [...pieces].sort((a, b) => a.wanted - b.wanted || a.on - b.on)) {
      let need = p.need;
      while (need > EPS && parts.length) {
        const q = Math.min(need, parts[0].qty);
        if (q > EPS) out.push({ ...p, need: q, until: parts[0].until });
        need -= q;
        if ((parts[0].qty -= q) <= EPS) parts.shift();
      }
      if (need > EPS) out.push({ ...p, need });
    }
    return out;
  }

  /** Hand out what comes to those the customers are waiting for first, whichever run or load would start first. */
  private allot(reqs: Req[], supplies: { avail: Day; qty: number; last?: Day }[]): { k: number; u: Piece; q: number }[] {
    const good = (u: Piece, k: number) => (supplies[k].last ?? Infinity) >= (u.until ?? u.on);
    const dated = supplies.some((s) => s.last !== undefined);
    // a firm order takes its goods on its day, whoever they are for in the end
    const since = (u: Piece) => (this.firm.has(u.r.parent_order ?? "") ? Math.min(u.wanted, u.r.date) : u.wanted);
    const urgent = reqs.flatMap((r) => (dated ? this.untilOf(r, this.piecesOf(r)) : this.piecesOf(r)))
      .sort((a, b) => since(a) - since(b) || a.priority - b.priority || a.r.date - b.r.date || this.tie(a.r, b.r) || a.on - b.on);
    const left = supplies.map((s) => s.qty), takes: { k: number; u: Piece; q: number }[] = [];
    const take = (u: Piece, k: number) => {
      const q = Math.min(u.need, left[k]);
      if (q <= EPS || !good(u, k)) return;
      takes.push({ k, u, q });
      left[k] -= q;
      u.need -= q;
    };
    // the newest that is still in time, so that what is there earlier stays for those who need it earlier; else the first to come
    const lasts = (k: number) => Math.min(supplies[k].last ?? 1e9, 1e9); // of batches there on the same day, the first to expire is taken first
    const byArrival = supplies.map((s, k) => k).sort((a, b) => supplies[a].avail - supplies[b].avail || lasts(b) - lasts(a) || a - b);
    for (const u of urgent) {
      // (of goods that expire, the first to expire that is still good)
      const there = byArrival.filter((k) => supplies[k].avail <= u.on).reverse();
      for (const k of dated ? there.sort((a, b) => lasts(a) - lasts(b)) : there) take(u, k);
      for (const k of byArrival) take(u, k);
    }
    // who is still short swaps with part of a load that can leave later and be in time all the same
    for (const late of takes) {
      if (supplies[late.k].avail <= late.u.by) continue;
      for (const other of [...takes]) {
        if (late.q <= EPS) break;
        if (other.q <= EPS || supplies[other.k].avail > late.u.on || supplies[late.k].avail > other.u.by || !good(late.u, other.k) || !good(other.u, late.k)) continue;
        const q = Math.min(late.q, other.q);
        takes.push({ k: other.k, u: late.u, q }, { k: late.k, u: other.u, q });
        late.q -= q;
        other.q -= q;
      }
    }
    return takes.filter((t) => t.q > EPS);
  }

  /** What is short once it is known when everything really comes goes to those it still reaches in time. Who is late anyway
   *  gives way to them, within two limits: never to someone less urgent, and never so far that anybody waits longer than the
   *  longest wait there is without it. What a customer was promised comes first, whoever waits for it. */
  private inTimeFirst(node: Node, takes: Take[], on: (id: string, r: Req, d: Day) => Day): Take[] {
    const supplies = [...group(takes, (t) => `${t.p.supply_id}\u0002${on(t.p.supply_id, t.u.r, t.d)}\u0002${t.d}`).values()]
      .map((ts) => ({ p: ts[0].p, d: ts[0].d, left: sum(ts, (t) => t.q) })).sort((x, y) => x.d - y.d);
    const units = takes.map((t) => ({ u: t.u, q: t.q, by: t.u.by, at: 0 }));
    // what goes into one customer's order in two ways, as itself and inside a half product, is shared evenly over both:
    // one without the other is of no use
    for (const [end, all] of group(units, (x) => x.u.end ?? "")) {
      const ways = group(all, (x) => x.u.r.parent_order ?? "");
      if (!end || ways.size < 2) continue;
      const by = Math.min(...all.map((x) => x.u.by));
      for (const way of ways.values()) {
        const total = sum(way, (x) => x.q), step = this.ds.whole(nodeProd(node)) ? Math.max(1, Math.ceil(total / 20 - 1e-9)) : total / 20;
        let done = 0;
        for (const x of way.sort((a, b) => a.u.by - b.u.by)) {
          x.by = by;
          for (; x.q > step + 1e-9; x.q -= step, done += step) units.push({ ...x, q: step, at: done / total });
          x.at = done / total;
          done += x.q;
        }
      }
    }
    // `k`: the last supply a unit can wait for. `spare`: what is there up to a supply beyond what those before it need by then
    type Unit = (typeof units)[number] & { k: number; just: number };
    const soon = supplies.map((s) => Math.min(s.d, on(s.p.supply_id, ANYONE, s.d)));
    const lastBy = (u: Piece, day: Day) => {
      let k = supplies.length - 1;
      while (k >= 0 && supplies[k].d > day && (soon[k] > day || on(supplies[k].p.supply_id, u.r, supplies[k].d) > day)) k--;
      return k;
    };
    const line: Unit[] = [], left = supplies.map((s) => s.left), stock = (u: Piece) => u.wanted >= this.b.end;
    // goods for another place are wanted the day they have to leave, parts for a run when the customer wants what it makes
    const due = (x: (typeof units)[number]) => (this.orderById.get(x.u.r.parent_order ?? "")?.kind === "transfer" ? Math.min(x.by, x.u.wanted) : x.u.wanted);
    units.sort((x, y) => Number(stock(x.u)) - Number(stock(y.u)) || sure(y.u) - sure(x.u) || due(x) - due(y) || x.u.priority - y.u.priority || x.by - y.by || cmp(x.u.end ?? "", y.u.end ?? "") || x.at - y.at);
    let k = 0, longest = 0;
    for (const x of units) for (let q = x.q; q > EPS && k < left.length;) { // first come, first served
      const n = Math.min(q, left[k]), just = lastBy(x.u, x.by), late = on(supplies[k].p.supply_id, x.u.r, supplies[k].d) - x.u.on;
      if (n > EPS) line.push({ ...x, q: n, k: Math.max(k, just), just });
      if (n > EPS && !stock(x.u)) longest = Math.max(longest, late);
      q -= n;
      if ((left[k] -= n) <= EPS) k++;
    }
    const spare = supplies.map((s) => s.left);
    for (const x of line) spare[x.k] -= x.q;
    for (let i = 1; i < spare.length; i++) spare[i] += spare[i - 1];
    const move = (x: Unit, to: number) => {
      for (let i = Math.min(x.k, to); i < Math.max(x.k, to); i++) spare[i] += to > x.k ? x.q : -x.q;
      x.k = to;
    };
    /** Bring a unit, or as much of it as there is room for, forward to supply `to`; says what of it stays behind. */
    const forward = (x: Unit, to: number): Unit | null => {
      let q = x.q;
      for (let i = to; i < x.k && q > EPS; i++) q = Math.min(q, spare[i]);
      if (q <= EPS) return x;
      const rest = x.q - q > EPS ? { ...x, q: x.q - q } : null;
      if (rest) line.push(rest);
      x.q = q;
      move(x, to);
      return rest;
    };
    const turn = (u: Piece) => (stock(u) ? 1e6 : (2 - sure(u)) * 1e3 + u.priority), turns = [...new Set(line.map((x) => turn(x.u)))].sort((a, b) => a - b);
    const first = (x: Unit, y: Unit) => sure(y.u) - sure(x.u) || x.u.wanted - y.u.wanted || x.u.priority - y.u.priority || x.by - y.by || x.k - y.k;
    for (const t of turns) {
      const late = line.filter((x) => turn(x.u) === t && x.k > x.just && x.just >= 0)
        .sort((x, y) => x.by - y.by || x.u.wanted - y.u.wanted || cmp(x.u.end ?? "", y.u.end ?? "") || x.at - y.at);
      if (!late.length) continue;
      for (const x of line) if (turn(x.u) >= t && x.k > x.just) move(x, Math.max(x.k, lastBy(x.u, x.u.on + longest + 3)));
      for (const x of late) forward(x, x.just);
      for (const x of line.filter((x) => x.k > x.just).sort(first)) for (let rest: Unit | null = x, to = Math.max(0, x.just + 1); rest && to < rest.k; to++) {
        for (let i = rest.k - 1; i >= to; i--) if (spare[i] <= EPS) to = i + 1; // no further forward than where there is room
        if (to < rest.k) rest = forward(rest, to);
      }
    }
    const out: Take[] = [];
    for (const x of line.sort((a, b) => a.k - b.k)) for (let i = x.k; i >= 0 && x.q > EPS; i--) {
      const s = supplies[i], q = Math.min(x.q, s.left);
      if (q <= EPS) continue;
      out.push({ p: s.p, d: s.d, u: x.u, q });
      x.q -= q;
      s.left -= q;
    }
    return out;
  }

  /** Once it is known when everything really comes, the parts of loads and runs that come late included: who goes short
   *  swaps with part of a load or run that can come later and be in time all the same. Nobody else loses by it, except
   *  that what a customer was promised goes before what nobody was promised. */
  private swap(node: Node, on: (id: string, r: Req, d: Day) => Day): void {
    const st = this.state.get(node)!, [a, b] = this.pegAt.get(node) ?? [0, 0], all = this.pegs.slice(a, b);
    // a firm order leaves on its day with what it was given: its goods are not to be handed to others
    const isFirm = (id: string) => this.firm.has(this.reqById.get(id)!.parent_order ?? ""), firm = all.filter((p) => isFirm(p.requirement_id)), mine = firm.length ? all.filter((p) => !isFirm(p.requirement_id)) : all;
    if (!mine.some((p) => this.pegChunks(p).some(([d]) => on(p.supply_id, this.reqById.get(p.requirement_id)!, d) > this.reqById.get(p.requirement_id)!.date))) return;
    if (st.fixed.length || ["MTO", "ATO"].includes(st.lp.strategy) || st.lp.direct_production || this.ds.variantsOf.has(nodeProd(node))) return;
    const takes: Take[] = [], goesOff = this.goesOff(nodeProd(node)) !== null;
    for (const [rid, pegs] of group(mine, (p) => p.requirement_id)) {
      const r = this.reqById.get(rid)!, pieces = (goesOff ? this.untilOf(r, this.piecesOf(r)) : this.piecesOf(r)).sort((x, y) => x.by - y.by);
      for (const { p, d, q, last } of pegs.flatMap((p) => this.pegChunks(p).map(([d, q, last]) => ({ p, d, q, last }))).sort((x, y) => x.d - y.d)) {
        for (let left = q; left > EPS && pieces.length;) {
          const k = Math.max(0, last === undefined ? 0 : pieces.findIndex((u) => last >= (u.until ?? u.on))), n = Math.min(left, pieces[k].need);
          takes.push({ p, d, u: pieces[k], q: n, last });
          left -= n;
          if ((pieces[k].need -= n) <= EPS) pieces.splice(k, 1);
        }
      }
    }
    const inTime = (from: Take, u: Piece) => on(from.p.supply_id, u.r, from.d) <= u.by, keeps = (from: Take, u: Piece) => (from.last ?? Infinity) >= Math.max(u.until ?? u.on, u.r.kind === "expiry" ? -Infinity : from.d);
    const gives = (u: Piece) => (u.r.parent_order === null || this.ds.locationType(this.parentOf(u.r)?.location ?? "") === "customer");
    const never = (t: Take) => t.d >= this.b.end + 3650; // late is better than not at all
    // the soonest a part of a supply can go out, whoever gets it
    const soonest = (t: Take): Day => (t.soon ??= Math.min(t.d, on(t.p.supply_id, ANYONE, t.d)));
    let swapped = false, had = 0;
    for (const rank of [2, 1, 0].filter((n) => !n || takes.some((t) => sure(t.u) === n))) {
      const urgent = takes.filter((t) => t.q > EPS && !inTime(t, t.u) && sure(t.u) >= rank)
        .sort((x, y) => x.u.wanted - y.u.wanted || x.u.priority - y.u.priority || x.u.r.date - y.u.r.date || this.tie(x.u.r, y.u.r) || x.u.on - y.u.on);
      // (only those can help that come in time for the least urgent of them, and can wait until the first of them comes)
      const latest = Math.max(...urgent.map((t) => t.u.by)), first = Math.min(...urgent.map(soonest));
      const able = takes.filter((t) => t.q > EPS && t.u.by >= first && soonest(t) <= latest);
      // nobody loses, if that is enough; else the one wanted last gives way
      for (const late of urgent) for (const giving of rank ? [false, true] : [false]) {
        if (late.q <= EPS) break;
        const n = giving ? had : able.length, others = giving ? takes.slice(0, n).filter((t) => sure(t.u) < rank && gives(t.u)).sort((x, y) => y.u.wanted - x.u.wanted || y.u.priority - x.u.priority) : able, comes = soonest(late);
        if (!giving) had = takes.length;
        for (let i = 0; i < Math.min(n, others.length); i++) {
          const other = others[i];
          if (late.q <= EPS) break;
          if (other.q <= EPS || (!giving && (other.u.by < comes || soonest(other) > late.u.by))) continue; // (seen at a glance)
          if (!keeps(other, late.u) || !keeps(late, other.u) || !(inTime(other, late.u) || (giving && never(late) && !never(other))) || (!giving && !inTime(late, other.u))) continue;
          const q = Math.min(late.q, other.q);
          const two = [{ ...other, u: late.u, q }, { ...late, u: other.u, q }];
          takes.push(...two);
          able.push(...two);
          late.q -= q;
          other.q -= q;
          swapped = true;
        }
      }
    }
    if (this.timely && !goesOff && takes.some((t) => t.q > EPS && !inTime(t, t.u))) {
      takes.splice(0, takes.length, ...this.inTimeFirst(node, takes.filter((t) => t.q > EPS), on));
      swapped = true;
    }
    if (!swapped) return;
    const many = this.many(); // equal pieces are put together again, or a large plan is in more and more pieces after every round
    const pegs = new Map<string, Peg>(), got = new Map<Peg, Chunk[]>(), serves = new Map<string, Piece[]>();
    for (const { p: { supply_kind, supply_id }, d, u, q, last } of takes) {
      if (q <= EPS) continue;
      const key = `${supply_id}\u0002${u.r.id}\u0002${supply_kind === "order" ? "" : last}`;
      let p = pegs.get(key);
      if (!p) {
        pegs.set(key, (p = { supply_kind, supply_id, requirement_id: u.r.id, qty: 0, ...(last === undefined || supply_kind === "order" ? {} : { last }) }));
        got.set(p, []);
      }
      p.qty += q;
      const came = got.get(p)!, day = many ? came.find((c) => c[0] === d && c[2] === last) : undefined;
      if (day) day[1] += q; else came.push([d, q, last]);
      let to = serves.get(supply_id);
      if (!to) serves.set(supply_id, (to = []));
      const same = many ? to.find((x) => x.r === u.r && x.on === u.on && x.by === u.by && x.wanted === u.wanted && x.priority === u.priority && x.kept === u.kept && x.ordered === u.ordered && x.until === u.until && x.end === u.end) : undefined;
      if (same) same.need += q; else to.push({ ...u, need: q });
    }
    for (const id of new Set(firm.map((p) => p.supply_id))) serves.set(id, [...(this.serves.get(id) ?? []).filter((u) => isFirm(u.r.id)), ...(serves.get(id) ?? [])]);
    const list = [...firm, ...pegs.values()], more = list.length - all.length;
    this.pegs.splice(a, b - a, ...list);
    for (const p of mine) this.chunks.delete(p);
    for (const [n, [x, y]] of this.pegAt) if (x >= b && n !== node) this.pegAt.set(n, [x + more, y + more]);
    this.pegAt.set(node, [a, a + list.length]);
    this.byRequirement.delete(node);
    for (const [id, of] of group(list, (p) => p.supply_id)) this.pegsOfSupply.set(id, of);
    for (const [id, pieces] of serves) this.serves.set(id, pieces);
    for (const [p, chunks] of got) if (p.supply_kind === "order" || p.supply_kind === "receipt") this.chunks.set(p, chunks.sort((x, y) => x[0] - y[0]));
  }

  private optOf = (o: Order): SupplyOption => (this.net.options.get(nodeKey(o.location, o.product)) ?? []).find((x) => x.source_id === o.source_id && x.kind === o.kind)!;
  /** When a transfer whose goods are there on `d` arrives. */
  private arrival = (o: Order, d: Day): Day => schedule(this.ds, this.optOf(o), o.qty, { start: d }).available_date;

  /** A requirement by the day it is used up: a run of several days works its parts off day by day. */
  private usedOn(r: Req, at = this.runs.get(r.parent_order ?? "")): Chunk[] {
    const run = at && this.lastStep(at.opt, at.sch, at.placed);
    if (!run || r.date < run.w.start || run.daily.length < 2) return [[r.date, r.qty]]; // for a step before the last, all of it
    const out: Chunk[] = [];
    let done = 0, used = 0;
    for (const [d, h] of run.daily) {
      done += h;
      const share = r.qty * Math.min(1, Math.max(0, (done - run.setup) / Math.max(run.hours - run.setup, EPS)));
      const by = this.ds.whole(r.product) ? Math.min(r.qty, Math.ceil(share - 1e-6)) : share;
      if (by > used + 1e-9) out.push([Math.max(d, r.date), by - used]);
      used = Math.max(used, by);
    }
    return out.length ? out : [[r.date, r.qty]];
  }

  /** Once the plan is laid out: does what is short go to whom it still reaches in time first? */
  private timely = false;
  /** How long a run's part can come later while the run is still done by a day. */
  private shifted(o: Order, on: Day, by: Day): Day {
    const cal = locationCalendar(this.ds, o.location);
    return cal.addWorkdays(on, Math.max(0, cal.workdaysBetween(o.available_date, by)));
  }
  /** Equal pieces as one, or they multiply with every level of a recipe. Copies: the pieces themselves don't change. */
  private together(pieces: Piece[]): Piece[] {
    if (pieces.length <= 100) return pieces;   // few enough: goods are handed out piece by piece, and small plans stay as they are
    const out = new Map<string, Piece>();
    for (const p of pieces) {
      const key = [p.on, p.by, p.wanted, p.priority, p.kept, p.ordered, p.until, p.end].join("|"), same = out.get(key);
      if (same) same.need += p.need; else out.set(key, { ...p });
    }
    return [...out.values()];
  }
  /** A requirement in pieces: the day the customer at the end of the chain wants each, with that customer's priority, and
   *  the day it is needed here. One load or run covers a week of a customer's forecast, and what is wanted on Friday must
   *  not take what another customer wants on Monday. Work for stock comes after all customers. */
  private piecesOf(r: Req, used = this.usedOn(r)): Piece[] {
    if (r.parent_order === null) return this.promisedOf(r);
    const o = this.orderById.get(r.parent_order), parent = this.parentOf(r), served = this.together(this.serves.get(r.parent_order) ?? []);
    const size = Math.max(parent?.qty ?? 0, sum(served, (p) => p.need));
    const wants = served.length ? [...served].sort((a, b) => a.wanted - b.wanted || a.priority - b.priority || a.on - b.on).map((p) => ({ ...p, need: (p.need / size) * r.qty })) : [];
    const rest = r.qty - sum(wants, (p) => p.need);
    if (rest > EPS || !wants.length) wants.push({ r, on: r.date, by: r.date, need: rest, wanted: this.b.end + (parent?.need_date ?? r.date), priority: r.priority });
    const whole = this.ds.whole(r.product), out: Piece[] = [];
    let cum = 0, given = 0, k = 0, left = used[0][1];
    wants.forEach((want, i) => {
      cum += want.need;
      const upTo = i === wants.length - 1 ? r.qty : Math.min(r.qty, whole ? Math.ceil(cum - 1e-6) : cum);
      while (upTo - given > 1e-9) {
        while (left <= 1e-9 && k < used.length - 1) left = used[++k][1];
        const q = k < used.length - 1 ? Math.min(left, upTo - given) : upTo - given;
        // part of a load can leave later and still be in time for what is needed later
        const on = used[k][0], due = want.wanted < this.b.end;
        let by = o?.kind === "transfer" && due ? Math.max(on, schedule(this.ds, this.optOf(o), o.qty, { available: want.by }).start_date) : on;
        if (this.timely && o && due) {
          // a load or run that is late already gains nothing by having its goods in time; one with days to spare can wait for them
          if (o.kind === "transfer" && o.available_date > want.by && !want.kept) by = this.start - 1;
          else if (o.kind === "make") by = this.shifted(o, on, want.by);
        }
        out.push({ r, on, by, need: q, wanted: want.wanted, priority: want.priority, kept: want.kept, ordered: want.ordered, end: want.end });
        given += q;
        left -= q;
      }
    });
    return out;
  }
  /** A customer's requirement: what was promised is needed on the day it was promised for, the rest on the day asked. */
  private promisedOf(r: Req, saved = !this.asAsked): Piece[] {
    const customer = this.ds.locationType(r.location) === "customer", out: Piece[] = [], [id, part] = r.kind === "sales_order" ? r.id.replace(/^D:/, "").split("~") : [""];
    let left = r.qty, before = part ? sum(this.inParts.get(id)?.slice(0, +part) ?? [], (p) => p.qty) : 0; // what the order's earlier parts were promised
    for (const { ...c } of (saved && this.ds.promises.get(id)) || []) {
      const gone = Math.min(before, c.qty);
      before -= gone;
      c.qty -= gone;
      const need = Math.min(left, c.qty), on = Math.max(r.date, customer ? c.date : c.ship_date);
      if (need <= EPS || (!customer && c.ship_from !== r.location)) continue;
      out.push({ r, on, by: on, need, wanted: on, priority: r.priority, kept: true, end: r.id });
      left -= need;
    }
    if (left > EPS || !out.length) out.push({ r, on: r.date, by: r.date, need: left, wanted: r.date, priority: r.priority, ordered: r.kind === "sales_order", end: r.id });
    return out;
  }
  /** What each supply is for, piece by piece. */
  private serves = new Map<string, Piece[]>();

  // ------------------------------------------------------------------ run
  private pegsOn(r: Req): Peg[] {
    const node = nodeKey(r.location, r.product);
    let by = this.byRequirement.get(node);
    if (!by) {
      this.byRequirement.set(node, (by = new Map()));
      const [a, b] = this.pegAt.get(node) ?? [0, 0];
      for (let i = a; i < b; i++) {
        const p = this.pegs[i];
        if (!by.has(p.requirement_id)) by.set(p.requirement_id, []);
        by.get(p.requirement_id)!.push(p);
      }
    }
    return by.get(r.id) ?? [];
  }

  private pegChunks(p: Peg): Chunk[] {
    if (p.supply_kind === "order") return this.chunks.get(p) ?? [[this.orderById.get(p.supply_id)!.available_date, p.qty]];
    if (p.supply_kind === "receipt") return this.chunks.get(p) ?? [[this.receiptDates.get(p.supply_id) ?? this.start, p.qty, p.last]];
    if (p.supply_kind === "co_product") {
      const main = this.orderById.get(p.supply_id)!;
      return [[main.projected_available_date ?? main.available_date, p.qty]];
    }
    return [[this.start, p.qty, p.last]];
  }

  /** An order cannot finish before its inputs are there. Each order carries how much of it is available by when, so an
   *  input that is only partly late delays only that share. Upstream first. */
  private propagate(): void {
    for (const rc of this.ds.receipts) this.receiptDates.set(rc.id, this.receiptDate(rc));
    const beyond = this.b.end + 3650;
    const profile = (r: Req): Chunk[] => {
      const out = this.pegsOn(r).flatMap((p) => this.pegChunks(p));
      const short = r.qty - sum(out, (c) => c[1]);
      if (short > 1e-6) out.push([beyond, short]);
      return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    };
    const orderProfile = (o: Order): Chunk[] => {
      const steps: [Day, [number, Day, Day?][]][] = [];
      for (const rid of this.orderInputs.get(o.id) ?? []) {
        const r = this.reqById.get(rid)!;
        if (r.qty <= 1e-9) continue;
        let cum = 0;
        const marks = profile(r).map(([d, q, last]): [number, Day, Day?] => [(cum += q) / r.qty, d, last]);
        if (marks.length && r.qty - cum < 1e-5) marks[marks.length - 1][0] = Math.max(1, marks[marks.length - 1][0]); // (rounding)
        steps.push([r.date, marks]);
      }
      const late = steps.filter(([need, marks]) => marks.some(([, d]) => d > need));
      if (o.kind === "make" && (late.length || this.ds.settings.capacity_constrained) && this.runs.has(o.id)) {
        const { sch } = this.runs.get(o.id)!, last = sch.ops[sch.ops.length - 1], cal = locationCalendar(this.ds, o.location);
        // a part that comes n days after it was wanted lets the last step start as long after it as was planned
        const partsBy = late.map(([need, marks]) => {
          const lead = last ? cal.workdaysBetween(need, last.start) : 0;
          return marks.map(([x, d]): [number, Day] => [x, d <= need || d >= beyond ? (d >= beyond ? beyond : this.start) : lead ? cal.addWorkdays(cal.nextWorkday(d), lead) : d]);
        });
        const there = partsBy.map(shareBy), waited = this.waitForParts(o, (d) => there.reduce((x, by) => Math.min(x, by(d)), 1));
        if (waited) return waited;
      }
      const cal = locationCalendar(this.ds, o.location);
      let made = 0;
      const base = (this.output.get(o.id) ?? [[o.available_date, o.qty] as Chunk]).map(([d, q]): [number, Day] => [(made += q) / o.qty, d]);
      const cuts = [...new Set([...steps.flatMap(([, marks]) => marks.map(([x]) => Math.min(1, x))), ...base.map(([x]) => Math.min(1, x)), 1])]
        .sort((a, b) => a - b);
      const out = new Map<string, Chunk>();
      let prev = 0;
      for (const x of cuts) {
        if (x - prev <= 1e-12) continue;
        const mid = (prev + x) / 2;
        const ready = base.find(([c]) => c >= mid - 1e-12)?.[1] ?? o.available_date;
        let on = ready, last: Day | undefined;
        let late = false;
        for (const [need, marks] of steps) {
          const mark = marks.find(([c]) => c >= mid - 1e-12), d = mark?.[1] ?? beyond;
          late ||= d >= beyond;
          if (o.kind === "transfer") last = mark?.[2]; // what is only moved is as old as it was
          // work that starts later takes as many working days as it was planned to
          if (d > need && !late) on = Math.max(on, o.kind === "make" ? cal.addWorkdays(cal.nextWorkday(d), cal.workdaysBetween(need, ready)) : this.arrival(o, d));
        }
        const day = late ? beyond : on, same = out.get(`${day} ${last}`);
        if (same) same[1] += (x - prev) * o.qty; else out.set(`${day} ${last}`, [day, (x - prev) * o.qty, last]);
        prev = x;
      }
      return [...out.values()].map(([d, q, last]) => [d, Math.round(q * 1e9) / 1e9, last] as Chunk).sort((a, b) => a[0] - b[0]);
    };

    this.lineUp();
    // too late for the morning a customer wants it, but finished that day: it goes out that day
    const made = new Map<string, { finished: Map<Day, Day>; ps: ProductionSource; until: Day; start: Day } | null>(); // (asked for again and again)
    const on = (id: string, r: Req, d: Day) => {
      if (d <= r.date || d >= beyond || (r.kind !== "forecast" && r.kind !== "sales_order")) return d;
      let run = made.get(id);
      if (run === undefined) {
        const o = this.orderById.get(id), ps = o?.kind === "make" ? this.ds.productionSourceById.get(o.source_id) : undefined;
        // a lead time in days that began later, when the parts came, ends as many days after them
        made.set(id, (run = ps ? { finished: new Map(), ps, start: o!.start_date, until: ps.fixed_lead_time_workdays === null ? Infinity : Math.max(o!.available_date, ...(this.output.get(id) ?? []).map((c) => c[0])) } : null));
      }
      if (!run || d > run.until) return d;
      let done = run.finished.get(d);
      if (done === undefined) run.finished.set(d, (done = finishedOn(this.ds, run.ps, run.start, d)));
      return Math.max(r.date, done);
    };
    // what comes first goes to whoever needs it first
    const handOut = (id: string, prof: Chunk[]) => {
      const queue = prof.map((c): Chunk => [...c]);
      if (prof.some((c) => c[2] !== undefined && c[2] < Infinity) && this.handOutDated(id, queue, beyond)) return;
      const takers = (this.pegsOfSupply.get(id) ?? []).map((p, i) => ({ p, i, r: this.reqById.get(p.requirement_id)! })).sort((x, y) => x.r.date - y.r.date || x.i - y.i);
      for (const { p } of takers) {
        let need = p.qty;
        const got: Chunk[] = [];
        while (need > 1e-9 && queue.length) {
          const take = Math.min(need, queue[0][1]);
          got.push([queue[0][0], take, queue[0][2]]);
          need -= take;
          queue[0][1] -= take;
          if (queue[0][1] <= 1e-9) queue.shift();
        }
        if (need > 1e-6) got.push([beyond, need]); // (less is rounding, and leaves nobody waiting for ever)
        this.chunks.set(p, got);
      }
    };
    // One machine that makes the part and the product: as soon as all a run needs is lined up it takes its hours, ahead of whatever is
    // needed later than it. (Only the hours: when it comes is worked out in its own turn.)
    const parents = (id: string) => new Set((this.pegsOfSupply.get(id) ?? []).flatMap((p) => this.reqById.get(p.requirement_id)?.parent_order ?? []));
    const open = new Map<string, number>(), ready: Order[] = [], placed = new Set<string>();
    const enqueue = (o: Order) => {
      let i = ready.length;
      while (i > 0 && (ready[i - 1].need_date - o.need_date || ready[i - 1].start_date - o.start_date) < 0) i--;
      ready.splice(i, 0, o); // most urgent last
    };
    const lined = (id: string) => {
      if (placed.has(id)) return;
      placed.add(id);
      for (const by of parents(id)) {
        open.set(by, open.get(by)! - 1);
        if (open.get(by) === 0 && this.orderById.has(by)) enqueue(this.orderById.get(by)!);
      }
    };
    if (this.chained) {
      for (const o of this.orders) for (const by of parents(o.id)) add(open, by, 1);
      for (const o of this.orders) if (!open.has(o.id)) enqueue(o);
    }
    const ahead = (before: Day, level: number) => {
      for (let o = ready[ready.length - 1]; o && o.need_date <= before; o = ready[ready.length - 1]) {
        ready.pop();
        if (placed.has(o.id) || this.net.llc.get(nodeKey(o.location, o.product))! >= level) continue;
        handOut(o.id, this.wholeUnits(o.product, orderProfile(o)));
        lined(o.id);
      }
    };
    const given = new Map<string, Chunk[]>(); // what the firm orders draw, and when it is there
    for (const [, nodes] of [...group([...this.net.order], (n) => String(this.net.llc.get(n)!))].sort((a, b) => +b[0] - +a[0])) {
      const comes = new Map<string, Chunk[]>();
      if (this.reservedAt.size) {
        // those that wait give their hours back, all of them, and line up behind their parts, the most urgent first
        const waiting = nodes.flatMap((n) => this.receiptsAt.get(n) ?? []).flatMap((rc) => this.waitsFor(rc, given) ?? []).sort((a, b) => a.urgent - b.urgent || a.last - b.last);
        for (const { run } of waiting) if (run && this.ds.settings.capacity_constrained && this.ds.resourceById.get(run.rid)!.finite) this.release(run);
        for (const w of waiting) this.comesAfter(w);
      }
      for (const node of nodes) for (const rc of this.receiptsAt.get(node) ?? []) {
        const parts = this.comesIn(rc);
        if (parts.length > 1 || this.waited.has(rc.id)) comes.set(rc.id, this.withLasts(rc.id, parts.sort((x, y) => x[0] - y[0])));
      }
      // orders on one machine wait for their parts in the order they are needed
      const orders = nodes.flatMap((n) => this.state.get(n)!.supplies.filter((s) => s.kind === "order").map((s) => this.orderById.get(s.id)!))
        .sort((a, b) => a.need_date - b.need_date || a.start_date - b.start_date || this.rank.get(a.product)! - this.rank.get(b.product)! || cmp(a.id, b.id));
      if (this.chained) for (const [id, prof] of comes) handOut(id, prof);
      for (const o of orders) {
        if (this.chained) ahead(o.need_date, this.net.llc.get(nodeKey(o.location, o.product))!);
        const prof = this.wholeUnits(o.product, orderProfile(o)), keeps = o.kind === "transfer" ? null : this.goesOff(o.product);
        comes.set(o.id, keeps === null || keeps === Infinity ? prof : prof.map(([d, q]): Chunk => [d, q, d + keeps]));
        if (this.chained) (handOut(o.id, comes.get(o.id)!), lined(o.id));
      }
      for (const [id, prof] of comes) handOut(id, prof);
      for (const node of nodes) this.swap(node, on);
      for (const o of orders) {
        const wanted = comes.get(o.id)!, all = new Map<Day, number>();
        for (const p of this.pegsOfSupply.get(o.id) ?? []) {
          const r = this.reqById.get(p.requirement_id)!, there = this.chunks.get(p)!.map(([d, q, last]): Chunk => [on(o.id, r, d), q, last]);
          this.chunks.set(p, there);
          for (const [d, q] of there) add(all, d, q);
        }
        const spare = [...wanted].reverse().map((c): Chunk => [c[0], c[1]]);
        for (let left = o.qty - sum([...all.values()], (q) => q); left > 1e-9 && spare.length; spare.shift()) { // for stock: the last of it
          const q = Math.min(left, spare[0][1]);
          add(all, spare[0][0], q);
          left -= q;
        }
        const sent = [...all].sort((a, b) => a[0] - b[0]);
        const late = wanted[wanted.length - 1][0];
        // the last of it, on the day it can go out: that is the finishing day when it all goes to customers
        const last = late < beyond && this.toCustomers(o) && late > o.need_date ? sent[sent.length - 1][0] : late;
        o.limited_by = o.limited_at = o.limited_until = null;
        this.readyBy.set(o.id, sent.filter(([d]) => d < beyond));
        o.projected_available_date = last < beyond ? last : null;
        o.delay_days = last < beyond ? Math.max(0, last - o.need_date) : -1;
        o.projected_on_time_qty = sum(sent.filter(([d]) => d <= o.need_date), (c) => c[1]);
        if (last > o.available_date) {
          // the input whose last share comes latest against its need: what the order waits for
          let worst: [Req, Day] | null = null;
          for (const rid of this.orderInputs.get(o.id) ?? []) {
            const r = this.reqById.get(rid)!;
            if (r.qty <= 1e-9) continue;
            const parts = profile(r);
            const got = parts[parts.length - 1][0];
            if (!worst || got - r.date > worst[1] - worst[0].date) worst = [r, got];
          }
          if (worst) {
            o.limited_by = worst[0].product;
            o.limited_at = worst[0].location;
            o.limited_until = worst[1] < beyond ? worst[1] : null;
          }
        }
      }
      if (this.reservedAt.size) for (const node of nodes) this.shareOut(node, given);
    }
  }

  /** The firm orders that wait for their parts, and when they really come. */
  private waited = new Map<string, { parts: Chunk[]; product: string; need: Day; on: Day; short: number; several: boolean }>();

  /** When how much of an order that is on its way can be used. */
  private comesIn(rc: ScheduledReceipt): Chunk[] {
    return this.waited.get(rc.id)?.parts ?? (this.arrivals.get(rc.id) ?? []).map(([d, q]): Chunk => [this.available(rc, d), q]);
  }

  /** A firm run as `runs` keeps the planned ones. */
  private madeAs(rc?: ScheduledReceipt) {
    const sch = this.firmAs.get(rc?.id ?? ""), source = this.ds.productionSourceById.get(rc?.source ?? "");
    return sch && source ? { opt: { kind: "make", source_id: source.id } as SupplyOption, sch, placed: rc!.step_resources as Record<number, string> } : undefined;
  }

  /** What there is of `node` for firm orders: each takes what is just in time, so that the rest is there for who needs it sooner. */
  private shareOut(node: Node, given: Map<string, Chunk[]>): void {
    const reqs = [...new Set((this.reservedAt.get(node) ?? []).map(([rc, rv]) => `RV:${rc.id}:${rv.location}:${rv.product}`))].flatMap((id) => this.reqById.get(id) ?? []);
    const parts = reqs.flatMap((r) => this.pegsOn(r).flatMap((p) => this.pegChunks(p))).map((c): Chunk => [c[0], c[1]]).sort((a, b) => a[0] - b[0]);
    for (const r of reqs) given.set(r.id, []);
    // piece by piece, on the day the run uses it, the most urgent first; what is for nobody yet comes last
    for (const { r, on, need } of reqs.flatMap((r) => this.piecesOf(r, this.usedOn(r, this.madeAs(this.firm.get(r.parent_order!))))).sort((a, b) => +(a.wanted >= this.b.end) - +(b.wanted >= this.b.end) || a.priority - b.priority || a.by - b.by || a.r.date - b.r.date || a.on - b.on)) {
      let left = need;
      while (left > 1e-9 && parts.length) {
        const k = Math.max(0, parts.filter((c) => c[0] <= on).length - 1), q = Math.min(left, parts[k][1]);
        given.get(r.id)!.push([parts[k][0], q]);
        left -= q;
        if ((parts[k][1] -= q) <= 1e-9) parts.splice(k, 1);
      }
      if (left > 1e-6) given.get(r.id)!.push([this.b.end + 3650, left]);
    }
    for (const r of reqs) given.get(r.id)!.sort((a, b) => a[0] - b[0]);
  }

  /** A firm order can't bring what it has no parts for: that comes as long after them as a planned order's would. The Schedule has looked at the hours of a run it gave its
   *  dates, so its parts only have to be there by the day it is done. */
  private waitsFor(rc: ScheduledReceipt, given: Map<string, Chunk[]>) {
    this.waited.delete(rc.id);
    const dated = (this.arrivals.get(rc.id) ?? []).map(([d, q]): Chunk => [this.available(rc, d), q]).sort((a, b) => a[0] - b[0]), qty = sum(dated, (c) => c[1]);
    if (qty <= EPS || !rc.reservations.length) return;
    const last = dated[dated.length - 1][0], done = Math.max(...this.arrivals.get(rc.id)!.map((c) => c[0])), make = rc.kind === "production";
    const late = [...new Set(rc.reservations.map((rv) => `RV:${rc.id}:${rv.location}:${rv.product}`))].flatMap((id) => {
      const r = this.reqById.get(id);
      if (r && !given.has(id)) this.shareOut(nodeKey(r.location, r.product), given); // (in no recipe any more)
      const got = given.get(id) ?? [], by = make && rc.scheduled ? Math.max(done, this.start) : r?.date ?? 0;
      let cum = 0;
      return r && got.some(([d]) => d > by) ? [{ r, got, marks: got.map(([d, q]): [number, Day] => [(cum += q) / r.qty, d <= by ? this.start : d]) }] : [];
    });
    if (!late.length) return;
    const at = this.madeAs(rc);
    return { rc, dated, qty, last, late, at, urgent: Math.min(...late.map(({ r }) => r.urgent ?? r.priority)), run: at && this.lastStep(at.opt, at.sch, at.placed) };
  }
  private comesAfter({ rc, dated, qty, last, late, at }: NonNullable<ReturnType<Planner["waitsFor"]>>): void {
    const make = rc.kind === "production", cal = locationCalendar(this.ds, rc.location), beyond = this.b.end + 3650;
    const has = (marks: [number, Day][], on: Day) => marks.reduce((x, [c, d]) => (d <= on ? Math.max(x, Math.min(1, c + 1e-9)) : x), 0);
    let parts: Chunk[] | null = null;
    if (at) {
      const { sch } = at, end = sch.ops[sch.ops.length - 1];
      const by = late.map(({ r, marks }) => { const lead = end ? cal.workdaysBetween(Math.min(Math.max(r.date, sch.ops[0].start), end.start), end.start) : 0; return marks.map(([c, d]): [number, Day] => [c, d <= this.start || d >= beyond || !lead ? d : cal.addWorkdays(cal.nextWorkday(d), lead)]); });
      const was = this.outputOf(at.opt, qty, sch, at.placed), waits = this.waitForParts({ id: rc.id, qty, available_date: sch.available_date }, (d) => Math.min(...by.map((m) => has(m, d))), at, was, false);
      // (a planned run counts from the morning after, a firm one from the day it is done)
      const ps = this.ds.productionSourceById.get(at.opt.source_id)!, began = (x: number) => Math.max(sch.start_date, ...by.map((m) => m.find(([c]) => c * qty >= x - 1e-6)?.[1] ?? 0));
      if (waits) parts = this.laterOf(dated, waits, (x, w) => { const then = from(was, x); return w > then ? Math.max(from(dated, x), w >= beyond ? w : finishedOn(this.ds, ps, began(x), w)) : from(dated, x); });
    }
    parts ??= late.reduce((out, { r, marks }) => this.laterOf(out, marks.map(([c, d], i): Chunk => [d, (c - (marks[i - 1]?.[0] ?? 0)) * qty]), (x, d) => {
      const ready = from(dated, x);
      return d <= r.date ? from(out, x) : d >= beyond ? beyond : Math.max(from(out, x), make ? cal.addWorkdays(cal.nextWorkday(d), cal.workdaysBetween(Math.min(r.date, ready), ready)) : d + Math.max(0, ready - r.date));
    }), dated);
    const missing = (list: Chunk[]) => {   // what customers and other orders have too late
      const left = list.map((c): Chunk => [c[0], c[1]]);
      return sum((this.pegsOfSupply.get(rc.id) ?? []).map((p) => [this.reqById.get(p.requirement_id)!.date, p.qty]).sort((a, b) => a[0] - b[0]), ([on, q]) => {
        let short = 0;
        for (let need = q; need > EPS && left.length;) { const n = Math.min(need, left[0][1]); if (left[0][0] > on) short += n; need -= n; if ((left[0][1] -= n) <= EPS) left.shift(); }
        return short;
      });
    };
    if (parts[parts.length - 1][0] <= last && missing(parts) <= missing(dated) + 1e-6) return;
    const worst = late.map(({ r, got }) => ({ product: r.product, need: r.date, on: got[got.length - 1][0], short: sum(got, ([d, q]) => (d > r.date ? q : 0)), several: got.some(([d]) => d > r.date && d < got[got.length - 1][0]) })).sort((a, b) => b.short - a.short || b.on - a.on)[0];
    this.waited.set(rc.id, { parts, ...worst });
  }

  /** Both lists cut where either changes, each part on the day `on` says for it: `x` is how much there is before it is all there, `d` the day in `other`. */
  private laterOf(list: Chunk[], other: Chunk[], on: (x: number, d: Day) => Day): Chunk[] {
    const out = new Map<Day, number>(), cuts = [...new Set([list, other].flatMap((l) => { let cum = 0; return l.map((c) => Math.round((cum += c[1]) * 1e6) / 1e6); }))].sort((a, b) => a - b), all = sum(list, (c) => c[1]);
    let prev = 0;
    for (const x of cuts) {
      const to = Math.min(x, all);
      if (to - prev <= 1e-6) continue;
      const mid = (prev + to) / 2;
      add(out, on(mid, from(other, mid)), to - prev);
      prev = to;
    }
    return [...out].sort((a, b) => a[0] - b[0]);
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

  /** What a load or a run brings, handed out so that everybody gets goods that are still good when they are used: who needs
   *  them longest chooses first, and takes the first to expire that will do. Says whether it made a difference. */
  private handOutDated(id: string, queue: Chunk[], beyond: Day): boolean {
    const wants = (this.pegsOfSupply.get(id) ?? []).flatMap((p) => {
      const r = this.reqById.get(p.requirement_id)!, parts = r.kind === "expiry" ? [[r.qty, -Infinity] as [number, Day]] : this.goodUntil(r), all = sum(parts, (x) => x[0]) || 1;
      return parts.map(([q, until]) => ({ p, date: r.date, until, need: (q / all) * p.qty }));
    });
    const least = Math.min(...queue.map((c) => c[2] ?? Infinity));
    if (wants.every((w) => w.until <= least) && queue.every((c) => (c[2] ?? Infinity) >= c[0])) return false;
    const got = new Map<Peg, Chunk[]>(wants.map((w) => [w.p, []]));
    for (const inTime of [true, false]) for (const w of wants.sort((a, b) => b.until - a.until || a.date - b.date)) {
      for (const c of [...queue].sort((a, b) => (inTime ? (a[2] ?? Infinity) - (b[2] ?? Infinity) : 0) || a[0] - b[0])) {
        const q = Math.min(w.need, c[1]);
        if (q <= 1e-9 || c[0] >= beyond || (c[2] ?? Infinity) < Math.max(w.until, c[0]) || (inTime && c[0] > w.date)) continue;
        got.get(w.p)!.push([c[0], q, c[2]]);
        w.need -= q;
        c[1] -= q;
      }
    }
    for (const w of wants) if (w.need > 1e-9) got.get(w.p)!.push([beyond, w.need]);
    for (const [p, chunks] of got) this.chunks.set(p, chunks.sort((a, b) => a[0] - b[0]));
    return true;
  }

  /** Of something counted in pieces, a piece is there once all of it is. */
  private wholeUnits(product: string, chunks: Chunk[]): Chunk[] {
    if (!this.ds.whole(product)) return chunks;
    let came = 0, given = 0;
    return chunks.flatMap(([d, q, last], i): Chunk[] => {
      came += q;
      const now = (i === chunks.length - 1 ? came : Math.floor(came + 1e-6)) - given;
      given += now;
      return now > 1e-9 ? [[d, now, last]] : [];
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
  /** The first day `r` can be there at all as it was asked for. */
  private dueOn(r: Req): Day {
    return Math.max(r.held_by ? r.date : r.asked ?? r.date, this.start);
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
      uses: r.kind !== "dependent" ? undefined : this.usedOn(r).map(([d, qty]) => [toIso(d), qty]),
      comes: r.kind !== "dependent" ? undefined : this.pegsOn(r).flatMap((p) => this.pegChunks(p).map(([d, qty]) => ({ supply: p.supply_kind === "on_hand" ? null : p.supply_id, day: d < end ? toIso(d) : null, qty }))),
    };
  }

  /** Before anything is planned, hours are kept for what customers were promised by the day it was promised for, so that a
   *  forecast, or an order nobody promised yet, waits if they are not enough for all. */
  private holdAhead(): void {
    const wants: { on: Day; priority: number; node: Node; need: number; id: string }[] = [], place = (n: Node) => [this.rank.get(nodeProd(n)) ?? 0, this.nodeNo.get(n)!];
    for (const [node, all] of this.indep) for (const [whole] of all) for (const r of whole.kind === "sales_order" ? this.wantedOn(node, whole, null).map(([d, qty], i) => ({ ...whole, id: i ? `${whole.id}~${i}` : whole.id, date: d ?? this.b.end, qty })) : []) {
      if (r.date >= this.b.end) continue;
      const pieces = this.promisedOf({ ...r, location: nodeLoc(node), product: nodeProd(node), date: Math.max(r.date, this.start) } as unknown as Req).filter((u) => u.kept || this.ordersFirst);
      if (!pieces.length) continue;
      this.ahead.add(r.id);
      for (const u of pieces) wants.push({ on: u.on, priority: u.priority, node, need: u.need, id: r.id });
    }
    const late = wants.sort((a, b) => a.on - b.on || a.priority - b.priority || place(a.node)[0] - place(b.node)[0] || place(a.node)[1] - place(b.node)[1] || cmp(a.id, b.id)).filter(({ on, node, need }) => {
      const h = this.hold(node, need, on);
      if (!h || !this.ordersFirst || h.ready <= on) return false;
      this.free(h);
      return true;
    });
    for (const { on, node, need } of late) this.hold(node, need, on);
  }

  /** The own demand of a node that waits for what it goes into: its hours are kept when its day comes up. */
  private *holdOwn(node: Node): Generator<Urgency, void> {
    const own: [Day, number, number][] = this.state.get(node)!.reqs.map((r) => [r.date, r.qty, r.priority]);
    for (const [r, days] of this.indep.get(node) ?? []) {
      this.wantedOn(node, r, days).forEach(([d, q], i) => {
        if (d !== null && d < this.b.end && !this.ahead.has(i ? `${r.id}~${i}` : r.id)) own.push([Math.max(d, this.start), q, r.priority]);
      });
    }
    for (const [d, q, priority] of own.sort((a, b) => a[0] - b[0] || a[2] - b[2])) {
      yield [d, 0, priority, this.work(node, q)];
      this.hold(node, q, d);
    }
  }

  /** Limited hours go to what is needed first, whichever product it is; on the same day to real demand before stock
   *  kept in reserve, then by the demand's priority. A node is planned once everything that can ask it for something
   *  is. What is made waits until nothing else is left to plan, so that a product sold through a warehouse competes for
   *  the machine with one sold at the plant gate. */
  private takeTurns(): void {
    this.holdAhead();
    const waits = new Map(this.net.order.map((n) => [n, this.net.after.get(n)?.size ?? 0]));
    const next = new Map<Node, Node[]>();
    for (const [n, before] of this.net.after) for (const m of before) {
      if (!next.has(m)) next.set(m, []);
      next.get(m)!.push(n);
    }
    const makes = (n: Node) => (this.net.options.get(n) ?? []).some((o) => o.kind === "make");
    let ready = this.net.order.filter((n) => waits.get(n) === 0);
    const asked = new Set<Node>();
    while (ready.length) {
      const rest = ready.filter((n) => !makes(n));
      const now = rest.length ? rest : ready;
      ready = rest.length ? ready.filter(makes) : [];
      type Turn = { rank: number; no: number; at: Urgency; steps: Generator<Urgency, void>; done?: () => void };
      const before = (a: Turn, b: Turn) => a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.at[2] - b.at[2] || a.at[3] - b.at[3] || a.rank - b.rank || a.no - b.no;
      const line: Turn[] = [];
      const queue = (t: Turn) => {
        const step = t.steps.next();
        if (step.done) return t.done?.();
        t.at = step.value;
        let lo = 0, hi = line.length; // most urgent last
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (before(line[mid], t) > 0) lo = mid + 1; else hi = mid;
        }
        line.splice(lo, 0, t);
      };
      const turn = (n: Node, steps: Generator<Urgency, void>, done?: () => void) =>
        queue({ rank: this.rank.get(nodeProd(n)) ?? 0, no: this.nodeNo.get(n)!, at: [0, 0, 0, 0], steps, done });
      if (!rest.length) for (const n of this.net.order) {
        if (waits.get(n)! <= 0 || asked.has(n) || !makes(n)) continue;
        asked.add(n);
        turn(n, this.holdOwn(n));
      }
      for (const n of now) {
        this.seed(n);
        turn(n, this.planNode(n), () => this.freeHolds(n, Infinity));
      }
      for (let t = line.pop(); t; t = line.pop()) queue(t);
      for (const n of now) for (const m of next.get(n) ?? []) {
        waits.set(m, waits.get(m)! - 1);
        if (waits.get(m) === 0) ready.push(m);
      }
    }
    const no = (o: Order) => this.nodeNo.get(nodeKey(o.location, o.product))!;
    this.orders.sort((a, b) => no(a) - no(b)); // listed as ever: product by product
  }

  /** Who gets what and when it comes, as it stands; `back` puts it back. */
  private standing(): Standing {
    return { pegs: [...this.pegs], maps: COMES.map((k) => new Map<unknown, unknown>(this[k])),
      orders: this.orders.map((o) => ({ limited_by: o.limited_by, limited_at: o.limited_at, limited_until: o.limited_until, projected_available_date: o.projected_available_date,
        delay_days: o.delay_days, projected_on_time_qty: o.projected_on_time_qty })) };
  }
  private back(to: Standing): void {
    this.pegs = to.pegs;
    COMES.forEach((k, i) => {
      const now = this[k] as Map<unknown, unknown>;
      now.clear();
      for (const [a, b] of to.maps[i]) now.set(a, b);
    });
    this.orders.forEach((o, i) => Object.assign(o, to.orders[i]));
    this.byRequirement.clear();
  }

  /** What customers do not get on the day they asked for it, and how long they wait for it all together: units times days, a long wait more than so many short ones. */
  lateness(): Lateness {
    const wanted = [...this.state.values()].flatMap((st) => st.reqs).filter((r) => r.kind === "forecast" || r.kind === "sales_order");
    const of = (some: Req[]): Lateness => ({ late: sum(some, (r) => Math.max(0, r.qty - this.thereBy(r, this.dueOn(r)))),
      wait: sum(some, (r) => sum(this.pegsOn(r).flatMap((p) => this.pegChunks(p)), ([d, q]) => q * waiting(d - this.dueOn(r)))) });
    const orders = wanted.filter((r) => r.kind === "sales_order"), broken = sum(orders, (r) => this.missed(r));
    const passed = sum([...group(orders, (r) => nodeKey(r.location, r.product)).values()], (all) => this.passed(all));
    return { ...of(wanted), broken, passed, orders: { ...of(orders), broken, passed } };
  }
  private passed(all: Req[]): number {
    const got = all.map((r) => ({ r, comes: this.pegsOn(r).flatMap((p) => this.pegChunks(p)) }));
    return Math.max(0, ...got.map(({ r, comes }) => {
      const after = got.filter((x) => x.r.priority > r.priority && this.dueOn(x.r) > this.dueOn(r)).flatMap((x) => x.comes);
      return after.length ? Math.max(0, ...comes.filter(([d]) => d > this.dueOn(r)).map(([d]) =>
        Math.min(sum(comes, (c) => (c[0] >= d ? c[1] : 0)), sum(after, (c) => (c[0] < d ? c[1] : 0))))) : 0;
    }));
  }

  /** For every forecast that comes late: the day all of it is there. */
  lateForecasts(): Map<string, Day> {
    const late = new Map<string, Day>();
    for (const r of [...this.state.values()].flatMap((st) => st.reqs)) {
      if (r.kind !== "forecast" || this.thereBy(r, this.dueOn(r)) >= r.qty - EPS) continue;
      const on = Math.max(...this.pegsOn(r).flatMap((p) => this.pegChunks(p)).map(([d]) => d));
      if (on > this.dueOn(r) && on < this.b.end) late.set(r.id, on);
    }
    return late;
  }

  /** How much of what was promised and saved for `r` comes after the day it was promised for. */
  private missed(r: Req): number {
    const kept = this.promisedOf(r, true).filter((u) => u.kept).sort((a, b) => a.by - b.by);
    if (!kept.length) return 0;
    const chunks = this.pegsOn(r).flatMap((p) => this.pegChunks(p));
    let cum = 0;
    return Math.max(0, ...kept.map((u) => (cum += u.need) - sum(chunks, ([d, q]) => (d <= u.by ? q : 0))));
  }

  /** Lay the plan out; `finish` says what it is. It goes no further when `hopeless` says so halfway, nor when it waits longer than `near`. */
  run(hopeless: (now: Lateness) => boolean = () => false, near = Infinity): this {
    this.prepare();
    if (this.ds.settings.capacity_constrained) this.takeTurns();
    else for (const node of this.net.order) {
      this.seed(node);
      for (const _ of this.planNode(node)); // nothing is limited, so the order of the products makes no difference
    }
    this.outTheSameDay();
    this.propagate();
    this.now = this.lateness();
    this.behind = new Set([...this.orderById.values()].filter((o) => o.kind === "make" && o.projected_available_date !== o.available_date).map((o) => o.id));
    this.lined = this.now.late > EPS && this.ds.settings.capacity_constrained && this.behind.size > 0;
    if (this.lined) {
      // runs that wait for parts can take the hours left over, or all runs line up again in the order they are needed
      this.keepSlots = false;
      this.keepSlots = !this.better();
    }
    // who is late anyway gives way to who can still be in time; what that moves can move more, so a few times over
    this.timely = true;
    this.halfway = this.now;
    if (!this.many() || !hopeless(this.now)) this.improve();
    return this.many() || this.now.wait > near ? this : this.chain();
  }
  halfway: Lateness = { late: 0, wait: 0 };
  /** What everybody gets and how late, as the plan stands. */
  now: Lateness = { late: 0, wait: 0 };
  /** Work out again when everything comes; keep that when it is better. */
  private better(): boolean {
    const was = this.standing();
    this.propagate();
    const then = this.lateness();
    if (isBetter(then, this.now)) {
      this.now = then;
      return true;
    }
    this.back(was);
    return false;
  }
  /** A few times over; a very large plan, where one round takes seconds, gets fewer. */
  private many = (): boolean => this.orders.length > 300;
  private large = (): boolean => this.orders.length > 3000;
  private improve(rounds = this.large() ? 2 : 4): void {
    for (let n = 0; n < rounds && this.now.late > EPS && this.better(); n++);
  }

  /** A product takes its hours before the parts of what is needed later, where all in all nobody is the worse for it. */
  private wasChained = false;
  chain(): this {
    if (this.wasChained) return this;
    this.wasChained = true;
    const late = this.behind;
    if (this.lined && this.now.late > EPS) for (const keep of this.large() ? [true] : [true, false]) {
      const [was, before, kept] = [this.standing(), this.now, this.keepSlots];
      [this.chained, this.keepSlots, this.givesBack] = [true, keep, keep ? late : new Set()];
      this.propagate();
      this.now = this.lateness();
      this.improve(this.many() ? 2 : 4);
      if (isBetter(this.now, before) && this.now.wait < before.wait + EPS && (this.now.late < before.late * 1.1 || this.now.passed! < before.passed! - EPS)) continue;
      this.back(was);
      [this.now, this.keepSlots] = [before, kept];
    }
    return this;
  }

  finish(): Planned {
    if (this.ds !== this.real) (this.ds = this.real, this.caps.clear());
    const plan = this.result();
    const coverage = () => new Map([...this.state.values()].flatMap((st) => [...st.reqs, ...this.refusedAt(st)].map((r) => [r.id, this.coverage(r)] as [string, Coverage])));
    const used = (id: string): Chunk[] => {
      const r = this.reqById.get(id);
      return r ? this.pegsOn(r).flatMap((p) => this.pegChunks(p)).filter(([d]) => d < this.b.end + 3650).map(([d, q]) => [Math.max(r.date, d), q]) : [];
    };
    const uses = (id: string): Use[] => {
      const out: Use[] = [], parts = [...(this.untilMemo.get(id) ?? [])].sort((a, b) => a[1] - b[1]).map((x): [number, Day] => [x[0], x[1]]);
      for (let [day, q] of used(id).sort((a, b) => a[0] - b[0])) {
        while (q > EPS && parts.length) {
          const n = Math.min(q, parts[0][0]);
          if (n > EPS) out.push({ day, qty: n, until: Math.max(day, parts[0][1]) });
          q -= n;
          if ((parts[0][0] -= n) <= EPS) parts.shift();
        }
        if (q > EPS) out.push({ day, qty: q, until: day });
      }
      return out;
    };
    return { plan, coverage, ready: this.readyBy, arrivals: new Map(this.ds.receipts.filter((rc) => this.arrivals.has(rc.id)).map((rc) => [rc.id, this.comesIn(rc)])), used, uses, lasts: this.carried(uses) };
  }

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
      for (const rc of this.receiptsAt.get(node) ?? []) if (!rc.sales_order) bring(rc.id, rc.kind, this.comesIn(rc));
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

  /** A firm order keeps its dates until somebody moves it. When what it needs comes too late for them, somebody has to know. */
  private firmPartsLate(): void {
    for (const rc of this.ds.receipts) {
      const w = this.waited.get(rc.id), end = this.b.end + 3650;
      if (!w) continue;
      const ready = w.parts[w.parts.length - 1][0], due = this.receiptDate(rc);
      this.exc("FIRM_PARTS_LATE", "warning", `${rc.id}: ${f1(w.short)} of ${w.product} it needs ${w.on >= end ? "are not planned to come at all" : `come ${w.several ? "late, the last" : "only"} on ${toIso(w.on)}`}. ` +
        (ready >= end ? `It can't be done by ${toIso(due)}, nor later` : ready > due ? `It can be there on ${toIso(ready)}, not on ${toIso(due)}: move its date` : `Part of it comes later than planned, all of it by ${toIso(due)}`),
        { node: nodeKey(rc.location, rc.product), order: rc.id, when: w.need, qty: expectedQty(rc) });
    }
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
    this.firmPartsLate();
    const resources = this.resources();
    this.capacityChecks(resources);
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
    k.max_utilization = Math.max(0, ...resources.flatMap((r) => r.buckets.map((b) => b.utilization)));
    k.total_cost = k.purchase_cost + k.production_cost + k.setup_cost + k.ordering_cost + k.transport_cost +
      k.handling_cost + k.holding_cost;
    const sev = { error: 0, warning: 1, info: 2 };
    this.exceptions.sort((a, b) => sev[a.severity] - sev[b.severity] || cmp(a.code, b.code) || cmp(a.location ?? "", b.location ?? "") ||
      cmp(a.product ?? "", b.product ?? "") || (a.date ?? this.start) - (b.date ?? this.start));
    const iso = (d: Day | null) => (d === null ? null : toIso(d));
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
      orders: this.orders.map((o) => ({ ...o, need_date: toIso(o.need_date), start_date: toIso(o.start_date),
        due_date: toIso(o.due_date), available_date: toIso(o.available_date), wanted_start: iso(o.wanted_start),
        projected_available_date: iso(o.projected_available_date), limited_until: iso(o.limited_until),
        open_later: o.kind === "buy" ? (open.get(nodeKey(o.location, o.product)) ?? []).filter((r) => expectedDate(r) > o.need_date).map((r) => r.id) : [] })),
      requirements: [...this.state.values()].flatMap((st) => [...st.reqs, ...this.refusedAt(st)].map(({ held_by, ...r }) => ({ ...r, date: toIso(r.date), asked: r.asked === undefined ? null : toIso(r.asked), held_by: held_by ?? null }))),
      receipts: ds.receipts.map((r) => ({ id: r.id, kind: r.kind, location: r.location, product: r.product, qty: expectedQty(r), date: toIso(this.receiptDate(r)) })),
      pegs: this.pegs.map(({ last: _, ...p }) => p),
      resources,
      exceptions: this.exceptions.map((e) => ({ ...e, date: iso(e.date) })),
      kpis: k,
      issues: [],
      planned_again: null,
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
      const bi = this.b.indexOf(r.date);
      if (bi < 0 || bi >= n) continue;
      if (r.kind === "forecast" || r.kind === "sales_order") bks[bi].gross_independent += r.qty;
      else if (r.kind === "expiry") bks[bi].expiring += r.qty;
      else bks[bi].gross_dependent += r.qty;
    }
    for (const sp of st.supplies) {
      if (sp.kind === "on_hand" || sp.segment !== null) continue;
      const bi = this.b.indexOf(sp.avail_date);
      if (bi < 0 || bi >= n) continue;
      if (sp.kind === "receipt") bks[bi].scheduled_receipts += sp.qty;
      else bks[bi].planned_receipts += sp.qty;
    }
    const customer = this.isCustomer(node);
    const onhand = customer ? 0 : lp.on_hand;
    let poh = onhand;
    const held: number[] = [];
    const avg: number[] = [];
    bks.forEach((bk, i) => {
      const days = this.b.items[i].end - this.b.items[i].start;
      poh += bk.scheduled_receipts + bk.planned_receipts - bk.gross_independent - bk.gross_dependent - bk.expiring;
      bk.projected_on_hand = poh;
      bk.shortage = Math.max(0, -poh);
      bk.below_safety = bk.safety_stock > 0 ? Math.max(0, bk.safety_stock - Math.max(poh, 0)) : 0;
      if (!customer) {
        bk.holding_cost = (Math.max(0, poh) * val * rate * days) / 365;
        held.push(bk.holding_cost);
        avg.push(Math.max(0, poh) * val * days);
      }
    });
    const inv: [number, number] | null = customer ? null
      : [(onhand + sum(lp.order_stock, (x) => x.qty)) * val, n ? Math.max(0, bks[n - 1].projected_on_hand) * val : 0];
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
        return { bucket: b.index, load_hours: load, capacity_hours: cap, overtime_hours: ot,
          utilization: cap > 0 ? load / cap : load === 0 ? 0 : Infinity };
      });
      const before = loads.reduce((s, [d, h]) => (d < this.b.start ? s + h : s), 0);
      if (before > 0) {
        buckets[0].load_hours += before;
        buckets[0].utilization = buckets[0].capacity_hours > 0 ? buckets[0].load_hours / buckets[0].capacity_hours : Infinity;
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

  private capacityChecks(resources: ReturnType<Planner["resources"]>): void {
    for (const rp of resources) {
      const over = rp.buckets.filter((b) => b.load_hours > b.capacity_hours + b.overtime_hours + 1e-6);
      const ot = rp.buckets.filter((b) => b.capacity_hours + 1e-6 < b.load_hours && b.load_hours <= b.capacity_hours + b.overtime_hours + 1e-6);
      if (over.length) {
        const b0 = this.b.items[over[0].bucket];
        const worst = Math.max(...over.map((b) => b.load_hours - b.capacity_hours - b.overtime_hours));
        this.exc("CAPACITY_OVERLOAD", rp.finite ? "error" : "info", `${rp.resource}: load exceeds capacity + overtime in ` +
          `${over.length} bucket(s) from ${b0.label}; worst excess ${f1(worst)} h`, { resource: rp.resource, when: b0.start, qty: worst });
      }
      if (ot.length) {
        const b0 = this.b.items[ot[0].bucket];
        this.exc("CAPACITY_OVERTIME", "warning", `${rp.resource}: overtime needed in ${ot.length} bucket(s) from ${b0.label}`,
          { resource: rp.resource, when: b0.start });
      }
      // a day over capacity and overtime inside a bucket that has room overall
      const full = new Set(over.map((b) => b.bucket));
      const r = this.ds.resourceById.get(rp.resource)!;
      const cal = resourceCalendar(this.ds, rp.resource);
      const days: [Day, number][] = [];
      const start = new Map(Object.entries(rp.daily_load));
      for (const [d, h] of this.dailyDays(rp.resource)) {
        if (full.has(this.b.indexOf(d))) continue;
        const room = this.cap(rp.resource, d) + overtimeBetween(r, cal, d, d + 1);
        const load = start.get(toIso(d)) ?? h;
        if (load > room + 1e-6) days.push([d, load - room]);
      }
      if (days.length) {
        const worst = days.reduce((a, b) => (b[1] > a[1] ? b : a));
        this.exc("CAPACITY_DAY_OVERLOAD", rp.finite ? "warning" : "info", `${rp.resource}: ${days.length} day(s) loaded beyond ` +
          `the day's capacity and overtime in weeks with room, from ${toIso(days[0][0])}; worst ${f1(worst[1])} h over on ` +
          `${toIso(worst[0])}`, { resource: rp.resource, when: days[0][0], qty: worst[1] });
      }
    }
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

  /** The days of a resource's daily load (work before today on day 0). */
  private dailyDays(resource: string): [Day, number][] {
    const out = new Map<Day, number>();
    for (const [d, h] of this.resDaily.get(resource) ?? []) if (h > 0 && d < this.b.end) add(out, Math.max(d, this.b.start), h);
    return [...out].sort((a, b) => a[0] - b[0]);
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
  private exc(code: string, severity: Severity, message: string, o: Parameters<Planner["make"]>[3] = {}): void {
    this.exceptions.push(this.make(code, severity, message, o));
  }
}

/** Plan a validated dataset. coverage: per requirement, how much is on time and what holds up the rest. */
const isLong = (r: Resource) => r.finite && r.shifts_per_day >= 2;
const oneShift = (ds: Data): Data => {
  const resources = ds.resources.map((r) => (isLong(r) ? { ...r, shifts_per_day: r.shifts_per_day / 2 } : r));
  return Object.assign(Object.create(Object.getPrototypeOf(ds)) as Data, ds, { resources, resourceById: new Map(resources.map((r) => [r.id, r])) });
};
export function planData(ds: Data): Planned {
  const first = new Planner(ds, buildGraph(ds));
  let best = first.run(), now = best.now, so: ConstructorParameters<typeof Planner>[2] = {}; // `so`: the ways that made it better
  const tryToo = (way: ConstructorParameters<typeof Planner>[2], by = ds, ways = so) => {
    if (now.late <= EPS) return;
    const other = new Planner(by, buildGraph(by), { ...ways, ...way }).run((half) => !way!.ordersFirst && !way!.real && !isBetter(half, best.halfway), 3 * now.wait);
    if (way!.real && other.now.wait < 3 * now.wait) other.chain();
    const then = other.now;
    if (way!.ordersFirst ? !isBetter(then.orders!, now.orders!) : !isBetter(then, now) || (then.orders!.late > now.orders!.late + EPS && then.broken! > now.broken! - 1e-6)) return;
    [best, now, so] = [other, then, { ...ways, ...way }];
  };
  // a customer's order goes before a forecast for the hours of a machine too, when both want the same ones
  if (ds.settings.capacity_constrained && now.orders!.late > EPS) tryToo({ ordersFirst: true });
  // hours a late order takes first, or keeps while its parts are still being made, are hours another one may have needed:
  // whichever way is better is the plan
  if (first.wentFirst) tryToo({ mayGoFirst: false });
  if (first.wouldWait) tryToo({ waits: true });
  // goods for an order before the day it was promised can be what another promise needed
  if (now.broken! > 1e-6) tryToo({ toPromise: true });
  // nor does a forecast that comes late anyway share a run, or take hours, with what was promised
  for (let n = 0, was = Infinity; n < 3 && now.broken! > 1e-6 && now.broken! < was - 1e-6; n++) {
    was = now.broken!;
    const late = best.lateForecasts();
    if (late.size) tryToo({ postponed: late });
  }
  // and the plan a promise was made from, which put the orders in line by the day they were asked for, keeps it
  for (const ordersFirst of [so!.ordersFirst ?? false, true]) if (now.broken! > 1e-6) tryToo({ toPromise: false, asAsked: true, ordersFirst, postponed: best.lateForecasts() });
  // more hours let every run start sooner, and a run that takes the parts sooner can take them from one that needed them more. A
  // plan for one shift is a plan for two as well, so a second shift never leaves more late than one did
  now = best.chain().now;
  // (the ways that made this plan better need not suit the one for one shift)
  if (ds.settings.capacity_constrained && ds.resources.some(isLong)) for (const ways of Object.keys(so!).length ? [so, {}] : [so]) tryToo({ real: ds }, oneShift(ds), ways);
  return best.finish();
}
