// The river on Home (the Water look): what customers want each week, in one band per customer, and how much of it the
// plan brings late. Every figure is the plan's own; nothing here is estimated.
import type { Dataset, PlanResult } from "../api/types";
import { wholeParts } from "./format";

export interface Band { name: string; asked: number[]; late: number[]; total: number; lateTotal: number }
export interface River { weeks: { start: string; end: string }[]; bands: Band[]; total: number; lateTotal: number }

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const MOST = 4;   // bands a person can tell apart; more customers share the last one

export function riverOf(plan: PlanResult, ds: Dataset): River | null {
  const name = new Map((ds.locations ?? []).map((l) => [l.id, l.name] as const));
  const at = new Map<string, Band>();
  const blank = () => plan.buckets.map(() => 0);
  for (const node of plan.nodes) {
    if (!node.buckets.some((b) => b.gross_independent > 0 || b.at_risk > 0)) continue;
    let band = at.get(node.location);
    if (!band) at.set(node.location, band = { name: name.get(node.location) ?? node.location, asked: blank(), late: blank(), total: 0, lateTotal: 0 });
    for (const b of node.buckets) {
      band.asked[b.bucket] += Math.max(b.gross_independent, b.at_risk);
      band.late[b.bucket] += b.at_risk;
    }
  }
  let bands = [...at.values()];
  for (const b of bands) { b.total = sum(b.asked); b.lateTotal = sum(b.late); }
  bands.sort((a, b) => b.total - a.total);
  if (!bands.length || plan.buckets.length < 2) return null;
  if (bands.length > MOST) {
    const rest = bands.slice(MOST - 1), add = (key: "asked" | "late") => plan.buckets.map((_, i) => sum(rest.map((b) => b[key][i])));
    bands = [...bands.slice(0, MOST - 1), { name: `${rest.length} others`, asked: add("asked"), late: add("late"), total: sum(rest.map((b) => b.total)), lateTotal: sum(rest.map((b) => b.lateTotal)) }];
  }
  // whole units that still add up to the whole total, as on the card below
  const total = sum(bands.map((b) => b.total)), lateTotal = sum(bands.map((b) => b.lateTotal));
  const whole = wholeParts(bands.map((b) => b.total), total), wholeLate = wholeParts(bands.map((b) => b.lateTotal), lateTotal);
  bands.forEach((b, i) => { b.total = whole[i]; b.lateTotal = wholeLate[i]; });
  return { weeks: plan.buckets.map(({ start, end }) => ({ start, end })), bands, total, lateTotal };
}

/** A smooth edge through the points: level at each week, so a band never swings past a week's own figure. */
const edge = (p: [number, number][], first: "M" | "L") => p.map((q, i) => {
  if (!i) return `${first}${q[0].toFixed(1)} ${q[1].toFixed(1)}`;
  const a = p[i - 1], m = ((a[0] + q[0]) / 2).toFixed(1);
  return `C${m} ${a[1].toFixed(1)} ${m} ${q[1].toFixed(1)} ${q[0].toFixed(1)} ${q[1].toFixed(1)}`;
}).join("");

/** The shapes, stacked around the middle line: each customer's on-time part, then its late part under it. */
export function riverShapes(r: River, w: number, h: number): { band: number; late: boolean; d: string }[] {
  const n = r.weeks.length, widest = Math.max(...r.weeks.map((_, i) => sum(r.bands.map((b) => b.asked[i]))), 1e-9);
  const k = h / widest, x = (i: number) => (w * i) / (n - 1);
  let up = r.weeks.map((_, i) => h / 2 - (sum(r.bands.map((b) => b.asked[i])) * k) / 2);
  const out: { band: number; late: boolean; d: string }[] = [];
  r.bands.forEach((b, j) => {
    for (const late of [false, true]) {
      const lo = up.map((u, i) => u + (late ? b.late[i] : b.asked[i] - b.late[i]) * k);
      if (!late || b.late.some((q) => q > 1e-6)) {
        out.push({ band: j, late, d: edge(up.map((u, i) => [x(i), u]), "M") + edge(lo.map((u, i): [number, number] => [x(i), u]).reverse(), "L") + "Z" });
      }
      up = lo;
    }
  });
  return out;
}
