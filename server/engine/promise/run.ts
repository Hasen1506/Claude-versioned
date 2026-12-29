// Promising runs (port of scp/promise/run.py).
//   entry  persisted confirmations keep their supply; orders without one are checked in entry sequence. Persisted
//          promises no longer covered by supply are flagged at risk.
//   bop    backorder processing: segments in sequence, each order per its segment's strategy.
//   check  the entry state plus simulated orders (not persisted).
import { reversedMoves } from "../execution.ts";
import type { Dataset, S } from "../../types.ts";
import { canonicalPlanInput } from "../plan/input.ts";
import { nodeKey, nodeLoc, type Data, type Node } from "../plan/model.ts";
import { planData } from "../plan/mrp.ts";
import { independentDemand } from "../plan/rates.ts";
import { toDay, toIso } from "../plan/time.ts";
import { validateDataset } from "../validate.ts";
import { EPS } from "./atp.ts";
import {
  blank, compareInSegment, finish, Promiser, round6, salesOrders, segmentOf, sellingPrice, toOrder,
  type BopSegment, type Confirmation, type Order, type OrderPromise, type ScheduleLine,
} from "./engine.ts";

export type PromiseResult = S["PromiseResult"];
type Raw = Record<string, any>;
type Issue = S["Issue"];
type Mode = PromiseResult["mode"];
type Pair = [Order, OrderPromise];

const list = <T>(v: T[] | null | undefined): T[] => v ?? [];
const sum = <T>(v: T[], f: (x: T) => number) => v.reduce((s, x) => s + f(x), 0);

function start(ds: Dataset, mode: Mode): [PromiseResult, Promiser | null] {
  const data = canonicalPlanInput(ds);
  const { issues } = validateDataset(ds);
  // A place nothing supplies does not stop promising: only its stock and firm receipts are promised there.
  const stopped = issues.some((i) => i.severity === "error" && i.code !== "NO_SOURCE");
  const res: PromiseResult = {
    ok: false, mode, origin: toIso(data.settings.planning_start), currency: data.settings.currency, orders: [], nodes: [],
    allocations: [], bop: [], checked: null, checked_lines: [], breaks: [], issues: [...issues],
    kpis: { orders: 0, qty: 0, on_time_qty: 0, confirmed_qty: 0, unconfirmed_qty: 0, on_time_orders: 0, value_unconfirmed: 0,
      unpriced_unconfirmed: 0, rlt_lines: 0, ctp_lines: 0, alternative_lines: 0, at_risk_orders: 0 },
  };
  return [res, stopped ? null : new Promiser(ds, data, planData(data))];
}

function persisted(ds: Dataset): Map<string, Confirmation[]> {
  const out = new Map<string, Confirmation[]>();
  for (const c of list(ds.confirmations)) {
    const g = out.get(c.order);
    if (g) g.push(c);
    else out.set(c.order, [c]);
  }
  return out;
}

/** Lines of a single-delivery order are taken in full each, then aligned. */
const singleDelivery = (ds: Dataset) =>
  new Set(list(ds.sales_orders).filter((h) => (h as Raw).single_delivery).map((h) => h.id));

/** What the journal has delivered on a sales order. */
export function delivered(ds: Dataset, oid: string): number {
  const back = reversedMoves(ds);
  return sum(list(ds.movements).filter((m) => m.type === "sale" && m.reference === oid && !back.has(m.id)), (m) => (m.reversal_of ? -m.qty : m.qty));
}

/** The order's price and value: its own price, else the customer's, else the product's; empty without one. */
function value(ds: Dataset, d: Order, r: OrderPromise): OrderPromise {
  r.price = sellingPrice(ds, d.location, d.product, d.price);
  r.value = r.price === null ? null : d.qty * r.price;
  if (d.id) {
    const rec = list(ds.demand).find((x) => x.id === d.id) as Raw | undefined;
    r.shipped = round6(Math.max(0, delivered(ds, d.id) - ((rec?.ordered_qty ?? d.qty) - d.qty)));
  }
  return r;
}

/** `last`: an order being changed, promised after the others. */
function entry(ds: Dataset, P: Promiser, last: string | null = null, routes = true): OrderPromise[] {
  const kept = persisted(ds);
  const orders = salesOrders(ds);
  const out = new Map<string, OrderPromise>();
  for (const [key, d] of orders) {
    const confs = kept.get(key);
    if (!confs) continue;
    const lines = confs.map((c) => P.register(d, c));
    const r = blank(key, d, lines);
    r.previous = [...lines];
    r.change = "kept";
    out.set(key, finish(value(ds, d, r)));
  }
  // which persisted promises does the current supply no longer cover on their day?
  const uncovered = new Set(P.uncovered());
  for (const [key, d] of orders) {
    const r = out.get(key);
    if (r) r.at_risk = !(P.keeps(d, key, r) ?? !r.lines.some((x) => uncovered.has(x)));
  }
  const together = singleDelivery(ds);
  const groups = new Map<string, Pair[]>();
  // not promised yet: in the plan's order, what is needed first before what matters more, so both name the same late ones
  const open = orders.filter(([key]) => !out.has(key))
    .map(([key, d]): [Order, string] => [d.order && together.has(d.order) ? { ...d, complete_delivery: true } : d, key])
    .sort(([a, i], [b, j]) => Number(i === last) - Number(j === last) || a.date - b.date || a.priority - b.priority || (i < j ? -1 : 1));
  const checked = P.promiseAll(open);
  for (const [i, [d, key]] of open.entries()) {
    const r = value(ds, d, checked[i]);
    out.set(key, r);
    if (d.order && together.has(d.order)) {
      const g = groups.get(d.order);
      if (g) g.push([d, r]);
      else groups.set(d.order, [[d, r]]);
    }
  }
  for (const g of groups.values()) P.together(g);
  const all = () => orders.map(([k]) => out.get(k)!);
  if (!routes) return all();
  // late with the plan as it is, in time by a route of its own: promised so if the plan with these promises in it keeps them
  // (where the plan only asks for goods on their way to come sooner: they may not)
  const asked = new Set(P.planned.plan.exceptions.filter((e) => e.code === "RESCHEDULE_IN").map((e) => e.product));
  const tries = open.filter(([d]) => asked.has(d.product) && !(d.order && together.has(d.order)));
  for (const left = new Set(tries.map(([, key]) => key)); left.size;) {
    const undo = tries.flatMap(([d, key]) => { const back = left.has(key) ? P.route(d, out.get(key)!) : null; return back ? [{ key, back }] : []; });
    if (!undo.length) break;
    for (const { key } of undo) value(ds, open.find((o) => o[1] === key)![0], out.get(key)!);
    const then = { ...ds, confirmations: confirmationsOf({ orders: all() }) } as Dataset, missed = broken(P.missed, then);
    if (!missed.length) break;
    for (const { back } of undo.reverse()) back();
    const own = undo.filter(({ key }) => missed.some((m) => m.order === key));
    left.clear();
    if (own.length && own.length < undo.length) for (const { key } of undo) if (!own.some((o) => o.key === key)) left.add(key); // the others, once more
  }
  return all();
}

/** Promise an order's lines as one delivery (they were just taken line by line). */
export function shipTogether(ds: Dataset, oid: string): OrderPromise[] {
  const [, P] = start(ds, "check");
  if (!P) return [];
  const kept = persisted(ds);
  const group: Pair[] = [];
  for (const [key, d] of salesOrders(ds)) {
    if (d.order !== oid) continue;
    const lines = list(kept.get(key)).map((c) => P.register(d, c));
    const rec = { ...d, complete_delivery: true };
    group.push([d, value(ds, d, finish(blank(key, rec, lines)))]);
  }
  for (const [key, d] of salesOrders(ds)) { // everything else keeps its promise
    if (d.order !== oid) for (const c of list(kept.get(key))) P.register(d, c);
  }
  P.together(group);
  return group.map(([, r]) => r);
}

const summary = (lines: ScheduleLine[]): [number, number] =>
  [round6(sum(lines, (x) => (x.on_time ? x.qty : 0))), round6(sum(lines, (x) => x.qty))];

const STRATEGY_ORDER = { lose: 0, win: 1, gain: 2, redistribute: 3, fill: 4 };

/** Gain must preserve the amount available by each existing confirmation date. */
function noLater(lines: Pick<ScheduleLine, "date" | "qty">[], previous: Pick<Confirmation, "date" | "qty">[]): boolean {
  const after = [...lines].sort((a, b) => a.date.localeCompare(b.date));
  let i = 0;
  let required = 0;
  let supplied = 0;
  for (const c of [...previous].sort((a, b) => a.date.localeCompare(b.date))) {
    required += c.qty;
    while (i < after.length && after[i].date <= c.date) supplied += after[i++].qty;
    if (supplied < required - EPS) return false;
  }
  return true;
}

/** Close the failed groups over supply nodes, allocations, delivery groups and CTP inputs. */
function affectedOrders(ds: Dataset, P: Promiser, orders: [string, Order][], kept: Map<string, Confirmation[]>,
  failures: Set<string>): Set<string> {
  const together = singleDelivery(ds);
  const byResource = new Map<string, Set<string>>();
  const byOrder = new Map<string, Set<string>>();
  for (const [key, d] of orders) {
    const nodes = new Set<Node>([...P.ships(d).map((s) => s.node), ...list(kept.get(key)).map((c) => nodeKey(c.ship_from, d.product))]);
    const resources = new Set(P.allocations(d).flatMap((level) => level.map((a) => "allocation " + a.id)));
    if (d.order && together.has(d.order)) resources.add("delivery " + d.order);
    const pending = [...nodes];
    while (pending.length) {
      const node = pending.pop()!;
      if (resources.has("stock " + node)) continue;
      resources.add("stock " + node);
      if (!P.cfg.ctp) continue;
      for (const option of P.g.options.get(node) ?? []) {
        if (option.kind === "buy") continue;
        pending.push(...option.upstream);
        if (option.kind === "make") {
          for (const op of P.data.productionSourceById.get(option.source_id)!.operations) {
            for (const r of [op.resource, ...op.alternatives]) if (r) resources.add("capacity " + r);
          }
        }
      }
    }
    byOrder.set(key, resources);
    for (const r of resources) {
      const g = byResource.get(r);
      if (g) g.add(key);
      else byResource.set(r, new Set([key]));
    }
  }
  const affected = new Set(failures);
  const pendingOrders = [...failures];
  const visited = new Set<string>();
  while (pendingOrders.length) {
    for (const resource of byOrder.get(pendingOrders.pop()!)!) {
      if (visited.has(resource)) continue;
      visited.add(resource);
      for (const k of byResource.get(resource)!) {
        if (affected.has(k)) continue;
        affected.add(k);
        pendingOrders.push(k);
      }
    }
  }
  return affected;
}

const sameLines = (a: ScheduleLine[], b: ScheduleLine[]) => {
  const key = (l: ScheduleLine) => [l.ship_from, l.ship_date, l.date, l.goods_issue || l.ship_date, l.method, round6(l.qty)].join("|");
  return a.map(key).sort().join("\n") === b.map(key).sort().join("\n");
};

function bop(ds: Dataset, P: Promiser): [OrderPromise[], S["BopRow"][], Issue[]] {
  const kept = persisted(ds);
  const orders = salesOrders(ds);
  const segs = P.cfg.bop_segments;
  const segOf = new Map<string, BopSegment | null>(orders.map(([k, d]) => [k, segmentOf(segs, d)]));
  const indexed = orders.map(([k, d], i) => [k, d, i] as const);
  const cascade = [...segs].sort((a, b) => STRATEGY_ORDER[a.strategy ?? "redistribute"] - STRATEGY_ORDER[b.strategy ?? "redistribute"])
    .flatMap((sg) => indexed.filter(([k]) => segOf.get(k) === sg)
      .sort((a, b) => compareInSegment(sg, [a[1], a[2]], [b[1], b[2]])));
  P.ensureHeld();
  const snapshot = P.snapshot();
  const keep = (key: string, d: Order) => finish(blank(key, d, list(kept.get(key)).map((c) => P.register(d, c))));
  const frozen = new Set<string>();
  const issues: Issue[] = [];
  let out = new Map<string, OrderPromise>();
  for (;;) {
    out = new Map();
    for (const [key, d] of orders) {
      if (segOf.get(key) && !frozen.has(key)) continue;
      const r = keep(key, d);
      if (frozen.has(key)) r.reason = "Previous confirmation retained because this backorder group failed";
      out.set(key, r);
    }
    const failed = new Set<string>();
    for (const [key, d] of cascade) {
      const sg = segOf.get(key)!;
      const strategy = sg.strategy ?? "redistribute";
      if (frozen.has(key)) {
        Object.assign(out.get(key)!, { segment: sg.name, strategy });
        continue;
      }
      const previous = kept.get(key) ?? [];
      const r = strategy === "lose" ? finish(blank(key, d))
        : strategy === "fill" ? finish(blank(key, d, P.refill(d, previous)))
        : P.check(d, key);
      r.segment = sg.name;
      r.strategy = strategy;
      out.set(key, r);
      let reason: string;
      // an order whose date has passed can no longer be on time: it wins by getting its whole quantity
      const won = d.date < P.data.settings.planning_start ? r.confirmed : r.on_time;
      if (strategy === "win" && won < d.qty - EPS) reason = `Win requires ${+d.qty.toPrecision(6)} on time and could confirm ${+won.toPrecision(6)}`;
      else if (strategy === "gain" && !noLater(r.lines, previous)) reason = "Gain could not preserve the quantities and delivery dates previously confirmed";
      else continue;
      failed.add(key);
      issues.push({ code: "BOP_GROUP_STOPPED", severity: "warning", object_type: "demand", object_id: key,
        message: `${reason}. The affected group's confirmations were retained.`, hint: "" });
    }
    if (!failed.size) break;
    for (const k of affectedOrders(ds, P, orders, kept, failed)) frozen.add(k);
    P.restore(snapshot);
  }

  const rows: S["BopRow"][] = [];
  const result: OrderPromise[] = [];
  for (const [key, d] of orders) {
    const r = out.get(key)!;
    const prevLines: ScheduleLine[] = list(kept.get(key)).map((c) => ({
      ship_from: c.ship_from, ship_date: c.ship_date, date: c.date, qty: c.qty, method: c.method ?? "atp",
      on_time: toDay(c.date) <= d.date, goods_issue: c.goods_issue ?? null,
    }));
    r.previous = prevLines;
    value(ds, d, r);
    const [bOn, bConf] = summary(prevLines);
    const outcome = r.on_time > bOn + EPS || (Math.abs(r.on_time - bOn) <= EPS && r.confirmed > bConf + EPS) ? "gained"
      : r.on_time < bOn - EPS || r.confirmed < bConf - EPS ? "lost"
      : sameLines(prevLines, r.lines) ? "unchanged" : "changed";
    r.change = outcome;
    rows.push({ order: key, location: d.location, product: d.product, priority: d.priority, segment: r.segment,
      strategy: r.strategy, before_confirmed: bConf, before_on_time: bOn, after_confirmed: r.confirmed,
      after_on_time: r.on_time, outcome });
    result.push(r);
  }
  return [result, rows, issues];
}

const recOf = (o: OrderPromise): Order => ({
  id: null, location: o.location, product: o.product, date: toDay(o.requested), qty: o.qty, kind: "sales_order",
  priority: o.priority, complete_delivery: o.complete_delivery, price: null, order: null,
});

/** Substitutes for the orders not on time, each offer held against the next; the supply picture is put back. */
function offer(P: Promiser, pairs: Pair[]): void {
  if (!list(P.ds.substitutions).length) return;
  const snap = P.snapshot();
  for (const [d, r] of pairs) r.substitutes = P.substitutes(d, r);
  P.restore(snap);
}

function finishRun(ds: Dataset, P: Promiser, res: PromiseResult, orders: OrderPromise[]): PromiseResult {
  res.orders = orders;
  if (res.mode !== "check") offer(P, orders.map((o) => [recOf(o), o])); // a check offers substitutes for the checked only
  for (const o of orders) if (!o.why.length && o.lines.length) o.why = P.explain(recOf(o), o);
  const nodes = new Set<Node>(orders.flatMap((o) => o.lines.map((x) => nodeKey(x.ship_from, o.product))));
  for (const [, d] of salesOrders(ds)) for (const sh of P.ships(d)) nodes.add(sh.node);
  const span = P.data.settings.horizon_days;
  res.nodes = [...nodes].sort().map((n) => P.nodeView(n, span));
  res.allocations = list(ds.allocations).map((a) => ({
    id: a.id, product: a.product ?? null, family: a.family ?? null, carry_forward: !!a.carry_forward,
    customers: a.customers ?? [], start: a.start, end: a.end, qty: a.qty, used: P.limits.used.get(a.id) ?? 0,
    fallback: a.fallback ?? "next_period",
  }));
  const k = res.kpis;
  k.orders = orders.length;
  for (const o of orders) {
    k.qty += o.qty;
    k.on_time_qty += o.on_time;
    k.confirmed_qty += o.confirmed;
    k.unconfirmed_qty += o.unconfirmed;
    k.on_time_orders += o.status === "on_time" ? 1 : 0;
    if (o.price !== null) k.value_unconfirmed += o.unconfirmed * o.price;
    else if (o.unconfirmed > EPS) k.unpriced_unconfirmed += 1;
    k.rlt_lines += o.lines.filter((x) => x.method === "rlt").length;
    k.ctp_lines += o.lines.filter((x) => x.method === "ctp").length;
    const first = P.ships(recOf(o))[0];
    k.alternative_lines += o.lines.filter((x) => !first || x.ship_from !== nodeLoc(first.node)).length;
    k.at_risk_orders += o.at_risk ? 1 : 0;
  }
  res.ok = true;
  return res;
}

export function runEntry(ds: Dataset): PromiseResult {
  const [res, P] = start(ds, "entry");
  return P ? finishRun(ds, P, res, entry(ds, P)) : res;
}

/** An open order's promise with the plan as it is, every other order served first. */
export function promiseInPlace(ds: Dataset, id: string): PromiseResult {
  const [res, P] = start(ds, "check");
  if (!P) return res;
  const orders = entry(ds, P, id);
  finishRun(ds, P, res, orders);
  res.checked = orders.find((o) => o.order === id) ?? null;
  return res;
}

export function runBop(ds: Dataset): PromiseResult {
  const [res, P] = start(ds, "bop");
  if (!P) return res;
  const [orders, rows, issues] = bop(ds, P);
  res.bop = rows;
  res.issues.push(...issues);
  return finishRun(ds, P, res, orders);
}

/** Per product checked, the forecast still to be ordered up to its latest requested date, at the high end of the
 *  forecast's interval. Products without a high end, and nodes made to order, are left out. */
function highEnd(ds: Dataset, data: Data, lines: Order[]): Map<string, Order[]> {
  const until = new Map<string, number>();
  for (const x of lines) until.set(x.product, Math.max(until.get(x.product) ?? x.date, x.date));
  // only the products checked (and their variants, whose orders use up their forecast) are worked out
  const keep = new Set(until.keys());
  for (const p of list(ds.products)) if (until.has((p as Raw).planning_material)) keep.add(p.id);
  const records = list(ds.demand).map((r, i) => ({ ...r, id: r.id || `#${i}` })).filter((r) => keep.has(r.product));
  const checked = lines.map((x, j) => ({ ...x, id: `CHECKED ${j}`, date: toIso(x.date) }));
  const withLines = canonicalPlanInput({ ...ds, demand: [...records, ...checked] } as Dataset);
  const open = new Map<string, number>();
  for (const reqs of independentDemand(withLines, true).values()) {
    for (const [r] of reqs) if (r.kind === "forecast") open.set(r.source_ref, r.qty);
  }
  const out = new Map<string, Order[]>();
  list(ds.demand).forEach((r, i) => {
    const d = r as Raw;
    if (d.kind === "sales_order" || !until.has(d.product) || d.high_qty == null || data.locationType(d.location) === null ||
      data.demandLp(nodeKey(d.location, d.product)).strategy === "MTO") return;
    if (!out.has(d.product)) out.set(d.product, []);
    // the part of the forecast's period up to the requested date
    const span = Math.max(1, d.period_days || 1);
    const share = Math.min(span, Math.max(0, until.get(d.product)! - toDay(d.date) + 1)) / span;
    let qty = ((open.get(d.id || `#${i}`) ?? 0) + Math.max(0, d.high_qty - d.qty)) * share;
    if (data.whole(d.product)) qty = Math.ceil(qty - 1e-6);
    if (qty > EPS) {
      out.get(d.product)!.push(toOrder({ location: d.location, product: d.product, kind: "sales_order",
        date: toIso(Math.max(toDay(d.date), data.settings.planning_start)), qty: round6(qty), priority: d.priority }));
    }
  });
  return out;
}

/** Each line checked again after the orders already promised and the high-end forecast before it. */
function safe(ds: Dataset, P: Promiser, lines: Order[], keys: string[]): (S["SafeView"] | null)[] {
  const high = highEnd(ds, P.data, lines);
  if (!high.size) return lines.map(() => null);
  const Q = new Promiser(ds, P.data, P.planned, P.g);
  entry(ds, Q);
  const reserved = new Map<string, number>();
  for (const [prod, recs] of high) {
    [...recs].sort((a, b) => a.date - b.date || a.priority - b.priority || (a.location < b.location ? -1 : a.location > b.location ? 1 : 0))
      .forEach((r, j) => Q.check(r, `HIGH ${prod} ${j + 1}`));
    reserved.set(prod, round6(sum(recs, (r) => r.qty)));
  }
  return lines.map((ln, i) => {
    if (!high.has(ln.product)) return null;
    const c = Q.check(ln, keys[i]);
    return { reserved: reserved.get(ln.product)!, confirmed: c.confirmed, on_time: c.on_time, status: c.status,
      date: c.lines.reduce<string | null>((m, x) => (m === null || x.date > m ? x.date : m), null), lines: c.lines };
  });
}

/** What was promised and saved that the plan for `then` has too late, more of it than the plan before did (`was`: how much of each). */
function broken(was: Map<string, number>, then: Dataset): PromiseResult["breaks"] {
  const [, P] = start(then, "entry");
  if (!P) return [];
  const now = entry(then, P, null, false);
  return now.flatMap((o) => {
    const late = (P.missed.get(o.order) ?? 0) - (was.get(o.order) ?? 0);
    return o.change === "kept" && late > EPS ? [{ order: o.order, location: o.location, product: o.product, qty: round6(late),
      date: o.previous.reduce((m, x) => (x.date > m ? x.date : m), ""), reason: o.reason }] : [];
  });
}
/** A saved promise that is later than the plan has the goods by now, moved to the day it has them. Only that one moves. `later`: the orders that would
 *  get theirs later than before, so it stays. Null: the plan has it no sooner, or it goes together with other lines. */
export function promiseSooner(ds: Dataset, id: string): { promise: OrderPromise; dataset: Dataset } | { later: string[] } | null {
  type Lines = Pick<ScheduleLine, "date" | "qty">[];
  const [, P] = start(ds, "entry"), said = persisted(ds).get(id), d = salesOrders(ds).find(([key]) => key === id)?.[1];
  if (!P || !said || !d || (d.order && singleDelivery(ds).has(d.order))) return null;
  const was = entry(ds, P), old = was.find((o) => o.order === id)!, plan = (x: Promiser, order: string): Lines => x.planned.used(`D:${order}`).map(([on, qty]) => ({ date: toIso(on), qty }));
  const lines = old.at_risk ? null : P.asThere(d, id, old.lines);
  if (!lines || !noLater(lines, said)) return null;
  const promise = { ...finish(value(ds, d, blank(id, d, lines))), previous: old.lines, change: "changed" as const };
  const dataset = { ...ds, confirmations: [...list(ds.confirmations).filter((c) => c.order !== id), ...confirmationsOf({ orders: [promise] })] } as Dataset, [, Q] = start(dataset, "entry");
  if (!Q) return null;
  const now = new Map(entry(dataset, Q).map((o) => [o.order, o]));
  if (now.get(id)!.at_risk) return null;
  // the others, by what the plan brings them and by what they are or can be promised (before the day it was asked for is no sooner)
  const worse = (o: OrderPromise, then: Lines, before: Lines) => { const [a, b] = [then, before].map((l) => l.map((x) => (x.date < o.requested ? { ...x, date: o.requested } : x))); return !noLater(a, b); };
  const later = was.filter((o) => { const n = now.get(o.order)!; return o !== old && (worse(o, plan(Q, o.order), plan(P, o.order)) || worse(o, n.lines, o.lines) || (n.at_risk && !o.at_risk)); });
  return later.length ? { later: later.map((o) => o.order) } : { promise, dataset };
}
/** The same for a change that is already made. */
export function breaks(ds: Dataset, then: Dataset): PromiseResult["breaks"] {
  const [, P] = ds.confirmations?.length ? start(ds, "entry") : [null, null];
  if (P) entry(ds, P);
  return P ? broken(P.missed, then) : [];
}

const asOrder = (r: Raw): Order => toOrder({ ...r, kind: "sales_order" });

/** Check the lines of one order before taking it: each after the orders already promised and the lines before it. */
export function checkLines(ds: Dataset, lines: Raw[]): PromiseResult {
  const [res, P] = start(ds, "check");
  if (!P) return res;
  const orders = entry(ds, P);
  const recs = lines.map(asOrder);
  const keys = recs.map((r, i) => r.id || `LINE ${10 * (i + 1)}`);
  let out = recs.map((r, i) => value(ds, r, P.check(r, keys[i])));
  if (ds.confirmations?.length) {
    // the plan with the order in it, promised like this: does it still bring what everybody was promised?
    const added = lines.map((r, i) => ({ ...r, id: `CHECKED ${i + 1}`, kind: "sales_order", order: null })), own = new Set(added.map((r) => r.id));
    const taken = { ...ds, demand: [...list(ds.demand), ...added] } as Dataset;
    const breaking = (o: OrderPromise[]) => broken(P.missed, { ...taken, confirmations: [...list(ds.confirmations),
      ...confirmationsOf({ ...res, orders: o.map((x, i) => ({ ...x, order: added[i].id })) })] });
    let all = breaking(out);
    if (all.length) {
      // it does not: then the order gets what the plan brings once everybody else has theirs
      const after = runEntry(taken).orders, later = added.map((r, i) => ({ ...after.find((o) => o.order === r.id)!, order: out[i].order })), then = breaking(later);
      const units = (b: PromiseResult["breaks"]) => b.reduce((t, x) => t + x.qty, 0);
      if (units(then) < units(all) - EPS) [out, all] = [later, then];
    }
    res.breaks = all.filter((x) => !own.has(x.order));
  }
  offer(P, recs.map((r, i) => [r, out[i]]));
  finishRun(ds, P, res, orders);
  safe(ds, P, recs, keys).forEach((v, i) => (out[i].safe = v));
  res.checked = out[0] ?? null;
  res.checked_lines = out;
  return res;
}

export function confirmationsOf(res: Pick<PromiseResult, "orders">): Confirmation[] {
  return res.orders.flatMap((o) => o.lines.map((x) => ({
    order: o.order, ship_from: x.ship_from, ship_date: x.ship_date, date: x.date, qty: x.qty, method: x.method,
    goods_issue: x.goods_issue,
  })));
}

/** Write the confirmations of an entry or backorder run into a copy of the dataset (unchanged when it cannot run). */
export function commit(ds: Dataset, mode: "entry" | "bop" = "entry"): [Dataset, PromiseResult] {
  const res = mode === "bop" ? runBop(ds) : runEntry(ds);
  return res.ok ? [{ ...ds, confirmations: confirmationsOf(res) }, res] : [ds, res];
}
