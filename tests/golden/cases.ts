// Companies kept as files: `cases/` holds one for each fault found by using the app, `before.json` how late each of them, of the
// 12 examples and of the companies made up in random.ts was before. `named`: the units late in the plan of commit 33760d5, and on its
// Promise dates (the two `workshop-incoming`, with purchases on their way, at c5e32c4). Those are no right answers, only what no change may make worse.
// `random` and `waits`: what the Schedule of that commit, and of the one before the planner was rebuilt (251ad5b), would really have
// brought. The plans of then didn't know: each run and load was followed from the stock and the machines' hours, day by day.
import fs from "node:fs";
import { INDUSTRY_PACKS } from "../../server/industryPacks.ts";
import { computePlanBundle } from "../../server/engine/core.ts";
import { runEntry } from "../../server/engine/promise/run.ts";

const read = (path: string) => JSON.parse(fs.readFileSync(new URL(path, import.meta.url), "utf8"));
export const saved = (name: string): any => read(`cases/${name}.json`);
export const caseNames = fs.readdirSync(new URL("cases", import.meta.url)).map((f) => f.replace(".json", ""));
const example = (file: string) => { const d = read(`../../scp/examples/${file}.json`), ds = d.dataset ?? d; return { ...ds, settings: { ...ds.settings, planning_start: ds.settings?.planning_start ?? "2026-12-23" } }; };
export const examples = (): [string, any][] => [...INDUSTRY_PACKS.map((p): [string, any] => [p.name, p.build()]),
  ...["chennai_port_pumps", "kitchenware_network", "single_product_plant"].map((f): [string, any] => [f, example(f)])];
export const before = read("before.json") as {
  named: Record<string, [plan: number, promises: number]>;
  /** Units late at 33760d5 and at 251ad5b. */
  random: Record<string, [first: number, last: number]>;
  /** At 33760d5: units late, units times days of waiting, the longest wait; and the units late at 251ad5b. A "w" is a `workshop`. */
  waits: Record<string, [late: number, unitDays: number, longest: number, last: number]> };

const isDemand = (r: any) => r.kind === "sales_order" || r.kind === "forecast";
/** Units not there on the day asked for, over all customers. */
export const lateInPlan = (ds: any): number => { const b = computePlanBundle(ds); return b.requirements.filter(isDemand).reduce((t, r) => t + b.reqCoverage.get(r.id)!.lateQty, 0); };
/** The same, with the units times the days they wait, and the days the order that waits longest does. */
export const waitsInPlan = (ds: any): [late: number, unitDays: number, longest: number] => {
  const b = computePlanBundle(ds), all = b.requirements.filter(isDemand).map((r) => { const c = b.reqCoverage.get(r.id)!; return [c.lateQty, c.lateQty > 1e-6 ? (Date.parse(c.availDate) - Date.parse(r.date)) / 864e5 : 0]; });
  return [all.reduce((t, [q]) => t + q, 0), all.reduce((t, [q, d]) => t + q * d, 0), Math.max(0, ...all.map((x) => x[1]))];
};
export const lateOnPromise = (ds: any): number => runEntry(ds).orders.reduce((t, o) => {
  const d = ds.demand.find((x: any) => x.id === o.order), by = d.date < ds.settings.planning_start ? ds.settings.planning_start : d.date;
  return t + d.qty - o.lines.filter((l) => l.date <= by).reduce((s, l) => s + l.qty, 0);
}, 0);
/** Every customer order: what the plan has there on time, and the day the last of it comes. */
export const answers = (ds: any): Record<string, [onTime: number, last: string]> => { const b = computePlanBundle(ds); return Object.fromEntries(b.requirements.filter(isDemand).map((r) => { const c = b.reqCoverage.get(r.id)!; return [r.id.replace(/^D:/, ""), [Math.round(c.onTimeQty * 1000) / 1000, c.availDate]]; })); };
/** Every customer order: what Promise dates says comes when. */
export const promises = (ds: any): Record<string, [date: string, qty: number][]> => Object.fromEntries(runEntry(ds).orders.map((o) => {
  const on = new Map<string, number>();
  for (const l of o.lines) on.set(l.date, (on.get(l.date) ?? 0) + l.qty);
  return [o.order, [...on].sort((a, b) => a[0].localeCompare(b[0]))];
}));
