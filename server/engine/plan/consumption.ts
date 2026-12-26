// Planning strategies and forecast consumption (port of scp/plan/consumption.py).
// MTS: forecast drives supply. MTS_CONSUME / ATO / ASSEMBLY: orders consume forecast, backward first, then forward,
// within the windows. MTO: orders only. What delivered orders took is worked out from the original forecasts.
import { cmp, nodeKey, type Data, type DemandRecord, type Node, type Strategy } from "./model.ts";
import { locationCalendar } from "./leadtime.ts";
import type { Day } from "./time.ts";

export interface IndependentReq {
  id: string;
  date: Day;
  qty: number;
  kind: "forecast" | "sales_order";
  priority: number;
  source_ref: string;
  consumed: number; // forecast only: quantity consumed by orders
}
export type Records = [string, DemandRecord][];
export type Variants = [number, Node, Records][]; // (factor, node, its records)

function originalWindow(r: DemandRecord): [Day, number, number] {
  if (r.original_date === null) return [r.date, Math.max(1, r.period_days || 1), r.qty];
  return [r.original_date, Math.max(1, r.original_period_days || 1), r.original_qty ?? r.qty];
}

/** Each order, in date order, takes from the forecasts [id, first day, days] (sorted by first day): backward first
 *  (nearest period at or before the order, within the window), then forward. A forecast made after the order's day knew
 *  of it, so an order takes nothing from a later period of one. Returns what each forecast gave. */
export function consume(fcs: [string, Day, number][], cap: Map<string, number>, orders: [Day, number][],
  backDays: number, fwdDays: number, made: Map<string, Day | null> = new Map()): Map<string, number> {
  const took = new Map(fcs.map((f) => [f[0], 0]));
  for (const [when, qty] of orders) {
    let need = qty;
    const lo = when - backDays;
    const hi = when + fwdDays;
    const backward: string[] = [];
    for (let i = fcs.length - 1; i >= 0; i--) {
      const f = fcs[i];
      if (f[1] <= when && f[1] + f[2] - 1 >= lo) backward.push(f[0]);
    }
    const forward = fcs.filter((f) => when < f[1] && f[1] <= hi && !(when < (made.get(f[0]) ?? -Infinity))).map((f) => f[0]);
    for (const fid of [...backward, ...forward]) {
      if (need <= 1e-12) break;
      const take = Math.min(need, cap.get(fid)! - took.get(fid)!);
      if (take > 0) {
        took.set(fid, took.get(fid)! + take);
        need -= take;
      }
    }
  }
  return took;
}

/** What orders at node already delivered, on their requested dates (and those of the variants that use up its
 *  forecast, in its units), and for sub-assembly planning what runs already used of it, on the day they did. Orders dated before `first`, the node's earliest forecast period, are left out. */
function deliveredOrders(ds: Data, node: Node, records: Records, variants: Variants, first: Day, assembly: boolean): [Day, number][] {
  const out: [Day, string, number][] = [];
  const all: Variants = [[1, node, records], ...variants];
  for (const [factor, at, recs] of all) {
    for (const [rid, r] of recs) {
      if (r.kind === "sales_order" && r.ordered_qty !== null && r.ordered_qty - r.qty > 1e-9 && r.date >= first) {
        out.push([r.date, `D:${rid}`, (r.ordered_qty - r.qty) * factor]);
      }
    }
    for (const c of ds.closed_orders) {
      if (c.kind === "sales" && nodeKey(c.location, c.product) === at && c.delivered_qty > 1e-9 && c.due_date >= first) {
        out.push([c.due_date, `C:${c.id}`, c.delivered_qty * factor]);
      }
    }
  }
  if (assembly) for (const m of ds.movements) {
    if (m.type === "issue" && m.reference !== null && m.qty > 1e-9 && m.date >= first && nodeKey(m.location, m.product) === node) out.push([m.date, `U:${m.reference}`, m.qty]);
  }
  return out.sort((a, b) => a[0] - b[0] || cmp(a[1], b[1]) || a[2] - b[2]).map(([d, , q]) => [d, q]);
}

/** Of a forecast whose period has begun, the part due on the working days before the record's date. */
function elapsedShare(ds: Data, r: DemandRecord): number {
  if (r.original_date === null || r.date <= r.original_date) return 0;
  const [start, span, qty] = originalWindow(r);
  const cal = locationCalendar(ds, r.location);
  let work = Array.from({ length: span }, (_, k) => start + k).filter((d) => cal.isWorkday(d));
  if (!work.length) work = [start];
  return (qty * work.filter((d) => d < r.date).length) / work.length;
}

export const byNeed = (a: IndependentReq, b: IndependentReq): number =>
  a.date - b.date || (a.kind === "sales_order" ? 0 : 1) - (b.kind === "sales_order" ? 0 : 1) || cmp(a.id, b.id);

/** A closed week's forecast that nothing used: its first day, how many days, and how much. */
export type Unused = [Day, number, number];

/** The node's independent requirements by strategy: forecasts after delivered and open orders, plus the orders. What
 *  closed weeks have left is put in `unused`, for the runs that use up a sub-assembly's forecast. */
export function effectiveDemand(records: Records, strategy: Strategy, backDays: number, fwdDays: number, ds: Data,
  node: Node, variants: Variants = [], unused: Unused[] = []): IndependentReq[] {
  const make = (rid: string, r: DemandRecord, qty = r.qty, consumed = 0): IndependentReq =>
    ({ id: `D:${rid}`, date: r.date, qty, kind: r.kind, priority: r.priority, source_ref: rid, consumed });
  const fcs = records.filter(([, r]) => r.kind === "forecast").map(([rid, r]) => make(rid, r));
  const sos = records.filter(([, r]) => r.kind === "sales_order").map(([rid, r]) => make(rid, r));
  if (strategy === "MTO") return sos.sort(byNeed);
  const src = new Map(records.map(([rid, r]) => [`D:${rid}`, r]));
  const made = new Map(fcs.map((f) => [f.id, src.get(f.id)!.made_on]));
  const win = new Map(fcs.map((f) => [f.id, originalWindow(src.get(f.id)!)]));
  // the days of a period that are over, and the periods of closed weeks: what was wanted then came out of those first
  const gone = new Map(fcs.map((f) => [f.id, elapsedShare(ds, src.get(f.id)!)]));
  const cap = new Map(fcs.map((f) => [f.id, f.qty + gone.get(f.id)!]));
  const past = ds.past_forecasts.filter((p) => nodeKey(p.location, p.product) === node && ![...win.values()].some(([start, days]) => p.date < start + days && start < p.date + p.days));
  past.forEach((p, i) => { win.set(`P:${i}`, [p.date, p.days, p.qty]); gone.set(`P:${i}`, p.qty); cap.set(`P:${i}`, p.qty); });
  const windows: [string, Day, number][] = [...fcs.map((f): [string, Day] => [f.id, f.date]), ...past.map((p, i): [string, Day] => [`P:${i}`, p.date])]
    .sort((a, b) => win.get(a[0])![0] - win.get(b[0])![0] || a[1] - b[1] || cmp(a[0], b[0]))
    .map(([id]) => [id, win.get(id)![0], win.get(id)![1]]);
  if (windows.length) {
    // what delivered orders took of the original forecasts, and what of the record that leaves for the rest of it
    const took = consume(windows, cap, deliveredOrders(ds, node, records, variants, windows[0][1], strategy === "ASSEMBLY"), backDays, fwdDays, made);
    for (const [id, q] of took) {
      cap.set(id, cap.get(id)! - q);
      gone.set(id, gone.get(id)! - q);
    }
    for (const f of fcs) if (gone.get(f.id)! < -1e-9) f.qty = Math.max(0, f.qty + gone.get(f.id)!);
  }
  if (strategy === "MTS") return fcs.filter((f) => f.qty > 1e-9 || f.qty === src.get(f.id)!.qty).sort(byNeed);
  // open orders consume what is left, matched by the original periods
  const eating: [Day, string, number][] = sos.map((so) => [so.date, so.id, so.qty]);
  for (const [factor, , recs] of variants) {
    for (const [rid, r] of recs) if (r.kind === "sales_order") eating.push([r.date, `V:${rid}`, r.qty * factor]);
  }
  eating.sort((a, b) => a[0] - b[0] || cmp(a[1], b[1]) || a[2] - b[2]);
  // once weeks are closed, an order from before all that is known of the forecast was part of one that is over
  const known = past.length ? windows[0][1] : -Infinity;
  const took = consume(windows, cap, eating.filter(([d]) => d >= known).map(([d, , q]) => [d, q]), backDays, fwdDays, made);
  past.forEach((p, i) => unused.push([p.date, p.days, cap.get(`P:${i}`)! - took.get(`P:${i}`)!]));
  const eaten = (f: IndependentReq) => Math.min(f.qty, Math.max(0, took.get(f.id)! - Math.max(0, gone.get(f.id)!)));
  const left = fcs.filter((f) => f.qty - eaten(f) > 1e-9).map((f) => ({ ...f, qty: f.qty - eaten(f), consumed: eaten(f) }));
  return [...left, ...sos].sort(byNeed);
}
