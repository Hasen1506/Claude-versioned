// The weekly load of the limited machines and crews against their hours, before anything is planned (guide 23.4): the open demand
// less stock and open orders, taken through recipes and routings, each step's hours in the week the goods are needed.
// A rough count: it knows no lots, no safety stock, no changeovers and no order of jobs.
import type { Dataset, MachineWeek, WeekLoad } from "../types.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { coOutput, entering, unitNeed } from "./plan/structure.ts";
import { batchesOf, nominalLeadTimeDays, resourceCalendar, locationCalendar } from "./plan/leadtime.ts";
import { nodeKey, nodeLoc, nodeProd, type Data, type Node } from "./plan/model.ts";
import { buildGraph, type SupplyOption } from "./plan/network.ts";
import { independentDemand } from "./plan/rates.ts";
import { hoursBetween, overtimeBetween, toIso, weekday, type Day } from "./plan/time.ts";

const EPS = 1e-9;
const cents = (x: number) => Math.round(x * 100) / 100;

/** Each way goods come to a place, with its share: the quotas, else the first choice. */
function shares(ds: Data, options: SupplyOption[], on: Day): [SupplyOption, number][] {
  const open = options.filter((o) => {
    const s = o.kind === "make" ? ds.productionSourceById.get(o.source_id) : o.kind === "buy" ? ds.purchasingSourceById.get(o.source_id) : null;
    return !s || ((s.valid_from === null || s.valid_from <= on) && (s.valid_to === null || s.valid_to >= on));
  });
  const quota = open.filter((o) => o.quota), all = quota.reduce((s, o) => s + o.quota!, 0);
  return quota.length ? quota.map((o) => [o, o.quota! / all]) : open.slice(0, 1).map((o) => [o, 1]);
}

export function weekLoad(dataset: Dataset): WeekLoad {
  const ds = canonicalPlanInput(dataset), net = buildGraph(ds), start = ds.settings.planning_start, end = start + ds.settings.horizon_days;
  const want = new Map<Node, Map<Day, number>>();
  const need = (node: Node, day: Day, qty: number) => {
    const at = want.get(node) ?? want.set(node, new Map()).get(node)!;
    at.set(day, (at.get(day) ?? 0) + qty);
  };
  for (const [node, reqs] of independentDemand(ds)) for (const [r, days] of reqs) {
    const cal = locationCalendar(ds, nodeLoc(node)), on = Array.from({ length: r.kind === "forecast" ? Math.max(1, days) : 1 }, (_, k) => r.date + k), work = on.length > 1 ? on.filter((d) => cal.isWorkday(d)) : on;
    for (const d of work.length ? work : [r.date]) if (d < end) need(node, d, r.qty / (work.length || 1));
  }
  const first = start - weekday(start), weeks = Math.ceil((end - first) / 7), weekOf = (d: Day) => Math.min(weeks - 1, Math.max(0, Math.floor((d - first) / 7)));
  const load = new Map<string, Map<string, { qty: number; hours: number }>[]>(), elsewhere = new Map<string, Set<string>>();
  const counted = new Set<string>(); // where several steps are done: the goods are the same ones
  const ask = (id: string | null, product: string, day: Day, q: number, hours: number, shared = false) => {
    if (!id || (hours <= EPS && !shared) || !ds.resourceById.get(id)?.finite) return;
    const all = load.get(id) ?? load.set(id, Array.from({ length: weeks }, () => new Map())).get(id)!, at = all[weekOf(day)], had = at.get(product) ?? { qty: 0, hours: 0 };
    at.set(product, { qty: had.qty + (counted.has(id) ? 0 : q), hours: had.hours + hours });
    counted.add(id);
  };
  // a batch takes its hours however full it is: what is needed of a product in one week can share one, a run that is on order has its own
  const inBatches = new Map<string, number>();
  const batchHours = (key: string, op: Data["production_sources"][number]["operations"][number], goes: number) => {
    const had = inBatches.get(key) ?? 0;
    inBatches.set(key, had + goes);
    return op.batch_hours * (batchesOf(op, had + goes) - batchesOf(op, had));
  };
  const work = (ps: Data["production_sources"][number], q: number, day: Day, run?: string) => {
    const enter = entering(ps);
    counted.clear();
    for (const op of ps.operations) {
      if (!op.resource || op.subcontract) continue;
      const goes = q * enter.get(op.seq)!;
      ask(op.resource, ps.product, day, q, goes * op.run_hours_per_unit + batchHours(`${ps.id}|${op.seq}|${run ?? weekOf(day)}`, op, goes), !!op.batch_qty);
      if (op.labor_resource !== op.resource) ask(op.labor_resource, ps.product, day, q, goes * op.labor_hours_per_unit);
      if (ds.resourceById.get(op.resource)?.finite) for (const a of op.alternatives) (elsewhere.get(op.resource) ?? elsewhere.set(op.resource, new Set()).get(op.resource)!).add(a);
    }
  };
  // what is there and what is on order covers who needs it first; a run that is on order still takes its hours, and what was set aside for it is spoken for
  const there = new Map<Node, [Day, number][]>(), comes = (node: Node, day: Day, qty: number) => void (there.get(node) ?? there.set(node, []).get(node)!).push([day, qty]);
  for (const lp of ds.location_products) if (lp.on_hand > EPS && ds.locationType(lp.location) !== "customer") comes(nodeKey(lp.location, lp.product), -Infinity, lp.on_hand);
  for (const rc of ds.receipts) {
    const day = rc.confirmed_date ?? rc.due_date, ps = rc.kind === "production" ? ds.productionSourceById.get(rc.source ?? "") : undefined;
    comes(nodeKey(rc.location, rc.product), day, rc.qty);
    for (const r of rc.reservations) if (day < end) need(nodeKey(r.location, r.product), r.date, r.qty);
    if (ps && day < end) work(ps, rc.qty, day, `run ${rc.id}`);
    for (const [co, q] of ps ? coOutput(ps, rc.qty) : []) comes(nodeKey(rc.location, co), day, q);
  }
  for (const node of net.order) for (const [day, wanted] of [...(want.get(node) ?? [])].sort((a, b) => a[0] - b[0])) {
    let qty = wanted;
    for (const s of (there.get(node) ?? []).sort((a, b) => a[0] - b[0])) if ((s[0] <= day || weekOf(s[0]) <= weekOf(day)) && qty > EPS) {
      const n = Math.min(s[1], qty);
      s[1] -= n;
      qty -= n;
    }
    if (qty <= EPS) continue;
    for (const [o, share] of shares(ds, net.options.get(node) ?? [], day)) {
      const q = qty * share, sooner = Math.round(nominalLeadTimeDays(ds, o, q) ?? 0);
      if (o.kind === "transfer") for (const up of o.upstream) need(up, day - sooner, q);
      if (o.kind !== "make") continue;
      const ps = ds.productionSourceById.get(o.source_id)!;
      for (const c of new Set(o.upstream)) need(c, day - sooner, q * unitNeed(ds, ps, nodeProd(c), day));
      for (const [co, n] of coOutput(ps, q)) comes(nodeKey(ps.location, co), day, n); // (comes before its own turn, see net.after)
      work(ps, q, day);
    }
  }
  const machines = [...load].map(([id, byWeek]) => {
    const r = ds.resourceById.get(id)!, cal = resourceCalendar(ds, id);
    let asked = 0, has = 0, short = 0, short_by: string | null = null;
    const list: MachineWeek[] = byWeek.map((products, k) => {
      const from = Math.max(start, first + 7 * k), to = Math.min(end, first + 7 * (k + 1)), available = hoursBetween(r, cal, from, to, ds.day_start_hour), hours = [...products.values()].reduce((s, p) => s + p.hours, 0);
      const more = overtimeBetween(r, cal, from, to), may = available + (ds.overtime ? more : 0);
      asked += hours;
      has += may;
      if (asked - has > short + 1e-6) (short = asked - has, short_by = toIso(to - 1));
      return { from: toIso(from), to: toIso(to - 1), required_hours: cents(hours), available_hours: cents(available), overtime_hours: cents(more),
        utilization: available > EPS ? hours / available : null, status: hours <= EPS || hours <= may + 1e-6 ? "ok" : may > EPS ? "over" : "blocked",
        products: [...products].map(([product, p]) => ({ product, qty: cents(p.qty), hours: cents(p.hours) })).sort((a, b) => b.hours - a.hours || (a.product < b.product ? -1 : 1)) };
    });
    return { resource: id, location: r.location, crew: r.kind === "labor", weeks: list, weeks_over: list.filter((w) => w.status !== "ok").length, short_hours: cents(short), short_by, may_run_on: [...(elsewhere.get(id) ?? [])].sort() };
  });
  const worst = (m: { weeks: MachineWeek[] }) => Math.max(...m.weeks.map((w) => (w.status === "blocked" ? Infinity : w.utilization ?? 0)));
  machines.sort((a, b) => b.short_hours - a.short_hours || worst(b) - worst(a) || (a.resource < b.resource ? -1 : 1));
  return { ok: true, machines, issues: [] };
}

/** The machine or crew and the week that are asked for the largest share of their hours; null: no limited one has work. */
export function busiest(load: WeekLoad): { resource: string; week: MachineWeek; share: number } | null {
  let top: { resource: string; week: MachineWeek; share: number } | null = null;
  for (const m of load.machines) for (const week of m.weeks) if (week.utilization !== null && (!top || week.utilization > top.share)) top = { resource: m.resource, week, share: week.utilization };
  return top;
}
