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
 *  (nearest period at or before the order, within the window), then forward. Returns what each forecast gave. */
export function consume(fcs: [string, Day, number][], cap: Map<string, number>, orders: [Day, number][],
  backDays: number, fwdDays: number): Map<string, number> {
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
    const forward = fcs.filter((f) => when < f[1] && f[1] <= hi).map((f) => f[0]);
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
 *  forecast, in its units). Orders dated before the node's earliest forecast period are left out. */
function deliveredOrders(ds: Data, node: Node, records: Records, variants: Variants): [Day, number][] {
  const starts = records.filter(([, r]) => r.kind === "forecast").map(([, r]) => originalWindow(r)[0]);
  if (!starts.length) return [];
  const first = Math.min(...starts);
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

/** The node's independent requirements by strategy: forecasts after delivered and open orders, plus the orders. */
export function effectiveDemand(records: Records, strategy: Strategy, backDays: number, fwdDays: number, ds: Data,
  node: Node, variants: Variants = []): IndependentReq[] {
  const make = (rid: string, r: DemandRecord, qty = r.qty, consumed = 0): IndependentReq =>
    ({ id: `D:${rid}`, date: r.date, qty, kind: r.kind, priority: r.priority, source_ref: rid, consumed });
  const fcs = records.filter(([, r]) => r.kind === "forecast").map(([rid, r]) => make(rid, r));
  const sos = records.filter(([, r]) => r.kind === "sales_order").map(([rid, r]) => make(rid, r));
  if (strategy === "MTO") return sos.sort(byNeed);
  const src = new Map(records.map(([rid, r]) => [`D:${rid}`, r]));
  const win = new Map(fcs.map((f) => [f.id, originalWindow(src.get(f.id)!)]));
  const windows: [string, Day, number][] = [...fcs]
    .sort((a, b) => win.get(a.id)![0] - win.get(b.id)![0] || a.date - b.date || cmp(a.id, b.id))
    .map((f) => [f.id, win.get(f.id)![0], win.get(f.id)![1]]);
  // what delivered orders took of the original forecasts, and what of the record that leaves for the rest of it
  const delivered = deliveredOrders(ds, node, records, variants);
  if (delivered.length) {
    const took = consume(windows, new Map(fcs.map((f) => [f.id, win.get(f.id)![2]])), delivered, backDays, fwdDays);
    for (const f of fcs) {
      const beyond = took.get(f.id)! - elapsedShare(ds, src.get(f.id)!);
      if (beyond > 1e-9) f.qty = Math.max(0, f.qty - beyond);
    }
  }
  if (strategy === "MTS") return fcs.filter((f) => f.qty > 1e-9 || f.qty === src.get(f.id)!.qty).sort(byNeed);
  // open orders consume what is left, matched by the original periods
  const eating: [Day, string, number][] = sos.map((so) => [so.date, so.id, so.qty]);
  for (const [factor, , recs] of variants) {
    for (const [rid, r] of recs) if (r.kind === "sales_order") eating.push([r.date, `V:${rid}`, r.qty * factor]);
  }
  eating.sort((a, b) => a[0] - b[0] || cmp(a[1], b[1]) || a[2] - b[2]);
  const took = consume(windows, new Map(fcs.map((f) => [f.id, f.qty])), eating.map(([d, , q]) => [d, q]), backDays, fwdDays);
  const left = fcs.filter((f) => f.qty - took.get(f.id)! > 1e-9)
    .map((f) => ({ ...f, qty: f.qty - took.get(f.id)!, consumed: took.get(f.id)! }));
  return [...left, ...sos].sort(byNeed);
}
