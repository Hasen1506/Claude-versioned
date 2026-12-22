// Capacity levelling preview (port of scp/plan/level.py): the plan at unlimited capacity and within capacity, with
// the make orders that move and each machine's worst and overloaded days.
import type { Dataset, LevelMove, LevelPreview, PlannedOrder, PlanResult } from "../../types.ts";
import { canonicalPlanInput } from "./input.ts";
import { resourceCalendar } from "./leadtime.ts";
import { cmp, group } from "./model.ts";
import { dayCapacity, toDay } from "./time.ts";

const days = (a: string, b: string) => toDay(b) - toDay(a);

export function levelPreview(ds: Dataset, plan: (d: Dataset) => PlanResult): LevelPreview {
  const active = !!ds.settings?.capacity_constrained;
  const within = (on: boolean): Dataset => ({ ...ds, settings: { ...ds.settings, capacity_constrained: on } });
  const off = plan(within(false));
  if (!off.ok) {
    return { ok: false, active, moves: [], resources: [], late_before: 0, late_after: 0, fill_before: 1, fill_after: 1, issues: off.issues };
  }
  const on = plan(within(true));
  const key = (o: PlannedOrder) => JSON.stringify([o.location, o.product, o.need_date, o.source_id]);
  const was = group(off.orders.filter((o) => o.kind === "make"), key);
  const moves: LevelMove[] = [];
  for (const o of on.orders) {
    if (o.kind !== "make") continue;
    const cands = was.get(key(o));
    if (!cands?.length) continue;
    const b = cands.reduce((x, y) => (Math.abs(y.qty - o.qty) < Math.abs(x.qty - o.qty) ? y : x));
    cands.splice(cands.indexOf(b), 1);
    const steps = o.step_resources ?? {};
    if (b.available_date === o.available_date && b.start_date === o.start_date && !Object.keys(steps).length) continue;
    moves.push({ order: o.id, location: o.location, product: o.product, qty: o.qty, need_date: o.need_date,
      was_start: b.start_date, was_available: b.available_date, start: o.start_date, available: o.available_date,
      shift_days: days(b.available_date, o.available_date), late_days: Math.max(0, days(o.need_date, o.available_date)),
      step_resources: steps });
  }
  moves.sort((a, b) => b.late_days - a.late_days || a.shift_days - b.shift_days || cmp(a.need_date, b.need_date) || cmp(a.order, b.order));

  const data = canonicalPlanInput(ds);
  const stats = (p: PlanResult) => new Map(p.resources.map((rp) => {
    const r = data.resourceById.get(rp.resource)!;
    const cal = resourceCalendar(data, r.id);
    let peak = 0;
    let over = 0;
    for (const [d, h] of Object.entries(rp.daily_load ?? {})) {
      const cap = dayCapacity(r, cal, toDay(d), data.day_start_hour).productiveHours;
      const u = cap > 0 ? h / cap : h > 1e-9 ? Infinity : 0;
      peak = Math.max(peak, u);
      if (u > 1 + 1e-6) over++;
    }
    return [rp.resource, { peak, over }];
  }));
  const before = stats(off);
  const after = stats(on);
  const late = (p: PlanResult) => p.orders.filter((o) => o.kind === "make" && o.available_date > o.need_date).length;
  return {
    ok: true, active, moves,
    resources: off.resources.map((rp) => ({
      resource: rp.resource, finite: rp.finite, peak_before: before.get(rp.resource)!.peak, peak_after: after.get(rp.resource)!.peak,
      overloaded_days_before: before.get(rp.resource)!.over, overloaded_days_after: after.get(rp.resource)!.over,
      hours: Object.values(rp.daily_load ?? {}).reduce((s, h) => s + h, 0),
    })),
    late_before: late(off), late_after: late(on), fill_before: off.kpis.on_time_fill_rate, fill_after: on.kpis.on_time_fill_rate,
    issues: [],
  };
}
