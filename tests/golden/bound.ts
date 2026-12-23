// The least that can be late in a small company, worked out without the planner: a linear program over days of what the machines
// can make, when parts and lorries come, and what customers want. It leaves out lot sizes, set-ups and whole days on the road's
// weekends, all of which only make things later, so a plan that has less late than this promises what cannot be done.
import { addDays, isWorkday } from "../../server/engine/core.ts";
import { LinearProgram } from "../../server/engine/lp.ts";

interface Want { location: string; product: string; date: string; qty: number }
/** Units late at least, for `wants` (all the demand by day) in a company of random.ts. */
export function leastLate(ds: any, wants: Want[]): number {
  const start = ds.settings.planning_start, last = wants.reduce((m, w) => (w.date > m ? w.date : m), start), days: string[] = [];
  for (let d = start; d <= last; d = addDays(d, 1)) days.push(d);
  const n = days.length, at = (iso: string) => days.findIndex((d) => d >= iso), lp = new LinearProgram();
  const customer = new Set(ds.locations.filter((l: any) => l.type === "customer").map((l: any) => l.id));
  // cum[place|product][d]: what has come in, less what has left, by the end of day d
  const flows = new Map<string, { v: number; from: number; k: number }[]>(), fixed = new Map<string, number[]>();
  const key = (l: string, p: string) => `${l}|${p}`;
  const flow = (l: string, p: string, from: number, v: number, k: number) => { if (from >= 0 && from < n) flows.set(key(l, p), [...(flows.get(key(l, p)) ?? []), { v, from, k }]); };
  const comes = (l: string, p: string, from: number, q: number) => { const a = fixed.get(key(l, p)) ?? Array(n).fill(0); fixed.set(key(l, p), a); if (from >= 0) for (let i = Math.max(0, from); i < n; i++) a[i] += q; };
  for (const l of ds.location_products) if (!customer.has(l.location)) comes(l.location, l.product, 0, l.on_hand ?? 0);
  for (const r of ds.receipts) comes(r.location, r.product, Math.max(0, at(r.confirmed_date ?? r.due_date)), r.qty);
  const hours = new Map<string, Record<number, number>>();
  for (const s of ds.production_sources) for (let d = 0; d < n; d++) {
    const op = s.operations[0], res = op && ds.resources.find((r: any) => r.id === op.resource);
    if (!isWorkday(ds, res?.calendar, days[d])) continue;
    const v = lp.var(`make_${s.id}_${d}`);
    let done = d;
    if (op) {
      const k = `${op.resource}_${d}`, row = hours.get(k) ?? {};
      row[v] = op.run_hours_per_unit / s.yield_rate;
      hours.set(k, row);
    } else for (let left = s.fixed_lead_time_workdays; left > 0 && done < n; ) { done++; if (done >= n || isWorkday(ds, null, days[done])) left--; }
    flow(s.location, s.product, done < n ? done : -1, v, 1);
    for (const c of s.components) flow(s.location, c.product, d, v, -c.qty / s.yield_rate);
  }
  for (const [k, row] of hours) { const r = ds.resources.find((x: any) => k.startsWith(x.id + "_")); lp.row(`h_${k}`, row, -Infinity, r.hours_per_shift * (r.shifts_per_day ?? 1) * (r.units ?? 1)); }
  for (const b of ds.purchasing_sources) for (let d = Math.min(n, b.lead_time_days); d < n; d++) flow(b.location, b.product, d, lp.var(`buy_${b.id}_${d}`), 1);
  const products = ds.products.map((p: any) => p.id);
  for (const l of ds.lanes) for (const p of products) for (let d = 0; d < n; d++) {
    const v = lp.var(`go_${l.id}_${p}_${d}`), t = l.modes[0].transit_days;
    flow(l.origin, p, d, v, -1);
    flow(l.destination, p, d + t < n ? d + t : -1, v, 1);
  }
  let all = 0;
  wants.forEach((w, i) => {
    const v = lp.var(`ok_${i}`, -1, 0, w.qty);
    all += w.qty;
    flow(w.location, w.product, Math.max(0, at(w.date)), v, -1);
  });
  for (const [k, list] of flows) for (let d = 0; d < n; d++) {
    const row: Record<number, number> = {};
    for (const f of list) if (f.from <= d) row[f.v] = (row[f.v] ?? 0) + f.k;
    if (Object.keys(row).length) lp.row(`s_${k.replace(/\W/g, "_")}_${d}`, row, -(fixed.get(k)?.[d] ?? 0));
  }
  const got = lp.solve();
  if (got.status.toLowerCase() !== "optimal") throw new Error(`the bound has no answer: ${got.status}`);
  return Math.max(0, all + got.objective);
}
