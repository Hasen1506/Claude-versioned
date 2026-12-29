// Sales limits: how much of a product, or of a family, may go to a customer in a period. The plan and the promise dates
// both count them here.
import { scheduleTransfer } from "./leadtime.ts";
import { type Allocation, type Data, nodeKey } from "./model.ts";
import { supplyOptions } from "./network.ts";
import type { Day } from "./time.ts";

const EPS = 1e-9;

export class SalesLimits {
  used = new Map<string, number>();
  private limits: Allocation[];
  private ds: Data;
  constructor(ds: Data) {
    this.ds = ds;
    this.limits = ds.allocations;
    if (!this.limits.length) return;
    // what went out before now came out of the limits already
    const before = ds.settings.planning_start - 1;
    for (const c of ds.closed_orders) if (c.kind === "sales" && c.delivered_qty > EPS) this.use(this.of(c.location, c.product), Math.min(before, c.last_delivery), c.delivered_qty);
    for (const r of ds.demand) if (r.kind === "sales_order" && (r.ordered_qty ?? 0) - r.qty > EPS) this.use(this.of(r.location, r.product), before, r.ordered_qty! - r.qty);
  }

  /** The limits on what a customer may have of a product: one list of periods per level, the family's first. */
  of(location: string, product: string): Allocation[][] {
    const family = this.ds.productById.get(product)?.family, levels: Allocation[][] = [];
    for (const scope of [this.limits.filter((a) => family && a.family === family), this.limits.filter((a) => a.product === product)]) {
      const mine = scope.filter((a) => a.customers.includes(location));
      if (!mine.length) {
        const general = scope.filter((a) => !a.customers.length);
        if (general.length) levels.push([...general].sort((a, b) => a.start - b.start));
        continue;
      }
      const merged: Allocation[] = [...mine];
      for (const g of scope) {
        if (g.customers.length) continue;
        let parts: [Day, Day][] = [[g.start, g.end]];
        for (const m of mine) {
          const next: [Day, Day][] = [];
          for (const [s, e] of parts) {
            if (m.end <= s || m.start >= e) next.push([s, e]);
            else {
              if (s < m.start) next.push([s, m.start]);
              if (m.end < e) next.push([m.end, e]);
            }
          }
          parts = next;
          if (!parts.length) break;
        }
        for (const [s, e] of parts) if (e > s) merged.push({ ...g, start: s, end: e });
      }
      levels.push(merged.sort((a, b) => a.start - b.start));
    }
    return levels;
  }
  private period = (level: Allocation[], on: Day) => level.find((a) => a.start <= on && on < a.end) ?? null;
  /** The periods what goes on `on` may draw on: its own, then, carried forward, the earlier ones, latest first. */
  private chain(level: Allocation[], on: Day): Allocation[] {
    const a = this.period(level, on);
    if (!a) return [];
    if (!a.carry_forward) return [a];
    return [a, ...level.filter((p) => p.end <= a.start).sort((x, y) => y.start - x.start)];
  }
  private left = (a: Allocation) => Math.max(0, a.qty - (this.used.get(a.id) ?? 0));

  /** How much more may go on `on`, and which limit says so. */
  room(levels: Allocation[][], on: Day): number {
    return Math.min(Infinity, ...levels.map((level) => this.chain(level, on).reduce((s, p) => s + this.left(p), 0)));
  }
  tightest(levels: Allocation[][], on: Day): Allocation | null {
    const room = this.room(levels, on), level = levels.find((l) => this.chain(l, on).reduce((s, p) => s + this.left(p), 0) <= room + EPS);
    return level ? this.period(level, on) ?? level[0] : null;
  }

  /** Count `qty` against every level: its own period first, then what was carried forward. Negative gives it back. */
  use(levels: Allocation[][], on: Day, qty: number): void {
    for (const level of levels) {
      let left = qty;
      for (const p of this.chain(level, on)) {
        if (Math.abs(left) <= EPS) break;
        const used = this.used.get(p.id) ?? 0, take = left > 0 ? Math.min(left, this.left(p)) : Math.max(left, -used);
        this.used.set(p.id, used + take);
        left -= take;
      }
      const own = Math.abs(left) > EPS ? this.period(level, on) : null;
      if (own) this.used.set(own.id, (this.used.get(own.id) ?? 0) + left); // beyond the limit (a kept promise): shown as used over
    }
  }

  /** The end of the period an order must go in, when a limit refuses the rest. */
  rejectUntil(levels: Allocation[][], on: Day): Day | null {
    const ends = levels.map((level) => this.period(level, on)).filter((p) => p?.fallback === "reject").map((p) => p!.end);
    return ends.length ? Math.min(...ends) : null;
  }
  /** The first days on which more may go: a new period begins. */
  starts = (levels: Allocation[][], after: Day): Day[] => [...new Set(levels.flat().map((a) => a.start).filter((d) => d > after))].sort((a, b) => a - b);
}

/** A part of a customer's order: how much, the day it is planned for (null: the limit lets it go on no day), and the limit that
 *  holds it back past the day asked for. */
export interface OrderPart { on: Day | null; qty: number; heldBy: string | null }

/** The customers' orders that sales limits hold back, in parts. What was promised and saved counts first; then the orders by the
 *  day asked for, as they are promised. Orders the limits leave whole are not in it. */
export function limitedOrders(ds: Data): Map<string, OrderPart[]> {
  const out = new Map<string, OrderPart[]>();
  if (!ds.allocations.length) return out;
  const limits = new SalesLimits(ds), start = ds.settings.planning_start;
  const orders = ds.demand.map((r, i) => ({ r, id: r.id || `#${i}` })).filter(({ r }) => r.kind === "sales_order" && r.qty > EPS)
    .map(({ r, id }) => ({ r, id, levels: limits.of(r.location, r.product), saved: ds.promises.get(id) ?? [] })).filter((o) => o.levels.length)
    .sort((a, b) => a.r.date - b.r.date || a.r.priority - b.r.priority || (a.id < b.id ? -1 : 1));
  for (const o of orders) for (const c of o.saved) limits.use(o.levels, c.ship_date, c.qty);
  for (const { r, id, levels, saved } of orders) {
    const lane = ds.locationType(r.location) !== "customer" ? null : supplyOptions(ds, nodeKey(r.location, r.product)).find((x) => x.kind === "transfer")?.source_id;
    if (lane === undefined) continue;
    const leaves = (on: Day) => Math.max(start, lane === null ? on : scheduleTransfer(ds, lane, r.product, { available: on }).start_date);
    const there = (day: Day) => (lane === null ? day : scheduleTransfer(ds, lane, r.product, { start: day }).available_date);
    const asked = Math.max(r.date, start), first = leaves(asked), parts: OrderPart[] = [];
    let kept = 0;
    for (const c of saved) if (c.date <= asked) kept += c.qty; else limits.use(levels, c.ship_date, -c.qty);
    let left = r.qty - Math.min(kept, r.qty);
    const room = (day: Day) => {
      const q = limits.room(levels, day);
      return q >= left - EPS ? left : r.complete_delivery ? 0 : ds.whole(r.product) ? Math.floor(q + EPS) : q;
    };
    const now = room(first), by = limits.tightest(levels, first)?.id ?? "", until = limits.rejectUntil(levels, first);
    limits.use(levels, first, now);
    left -= now;
    if (left <= EPS) continue;
    parts.push({ on: asked, qty: r.qty - left, heldBy: null });
    for (const day of limits.starts(levels, first)) {
      if (until !== null && day >= until) break;
      const q = room(day);
      if (q <= EPS) continue;
      limits.use(levels, day, q);
      parts.push({ on: Math.max(asked, there(day)), qty: q, heldBy: by });
      if ((left -= q) <= EPS) break;
    }
    if (left > EPS) parts.push({ on: null, qty: left, heldBy: by });
    out.set(id, parts.filter((p) => p.qty > EPS));
  }
  return out;
}
