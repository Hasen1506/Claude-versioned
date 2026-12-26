// What the map draws: how much the plan moves between two places, and the one thing to know about each place. Every
// figure is the plan's own; goods in different units are compared by value, never added up.
import type { NetEdge, PlanResult } from "../api/types";
import { money, pct, plural, wholeParts } from "./format";

export interface Flow { value: number; orders: number; unpriced: boolean; lines: { product: string; qty: number }[] }
export interface PlaceWord { text: string; bad: boolean; load?: number }

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export const flowKey = (from: string, to: string) => `${from}|${to}`;

/** One line for each pair of places: buying from a place and moving goods from it are the same goods on the same road. */
export function oneLineEach(edges: NetEdge[]): NetEdge[] {
  const out = new Map<string, NetEdge>();
  for (const e of edges) {
    const key = flowKey(e.origin, e.destination), was = out.get(key);
    out.set(key, !was ? e : {
      ...was, kind: was.kind === "purchase" ? was.kind : e.kind, ids: [...was.ids, ...e.ids], modes: [...new Set([...was.modes, ...e.modes])],
      products: was.products && e.products ? [...new Set([...was.products, ...e.products])] : null,
      transit_days: was.transit_days === null ? e.transit_days : e.transit_days === null ? was.transit_days : Math.max(was.transit_days, e.transit_days),
    });
  }
  return [...out.values()];
}

/** The plan's new orders between two places over its weeks (of the chosen products, if any are chosen), worth what the plan says one unit is worth where it arrives. */
export function flowsOf(plan: PlanResult | null, only: Set<string> | null = null): Map<string, Flow> {
  const out = new Map<string, Flow>();
  if (!plan?.ok) return out;
  const worth = new Map(plan.nodes.map((n) => [`${n.location}|${n.product}`, n.unit_value]));
  for (const o of plan.orders) {
    if (!o.origin || o.origin === o.location || (only && !only.has(o.product))) continue;
    const key = flowKey(o.origin, o.location);
    let f = out.get(key);
    if (!f) out.set(key, f = { value: 0, orders: 0, unpriced: false, lines: [] });
    const each = worth.get(`${o.location}|${o.product}`) || worth.get(`${o.origin}|${o.product}`) || 0;
    f.value += o.qty * each;
    f.orders++;
    if (!each) f.unpriced = true;
    const line = f.lines.find((l) => l.product === o.product);
    if (line) line.qty += o.qty; else f.lines.push({ product: o.product, qty: o.qty });
  }
  return out;
}

/** The one line under each place's name: late units at a customer, how full a plant's fullest machine gets, products that
 *  fall below their safety stock at a warehouse, what is bought from a supplier. */
export function placeWords(plan: PlanResult | null, places: { id: string; type: string }[], only: Set<string> | null = null): Map<string, PlaceWord> {
  const out = new Map<string, PlaceWord>();
  if (!plan?.ok) return out;
  const flows = flowsOf(plan, only), nodes = plan.nodes.filter((n) => !only || only.has(n.product));
  const wanted = places.map((p) => nodes.filter((n) => n.location === p.id && n.buckets.some((b) => b.gross_independent > 0 || b.at_risk > 0)));
  const late = wanted.map((ns) => sum(ns.flatMap((n) => n.buckets.map((b) => b.at_risk))));
  const whole = wholeParts(late, sum(late));   // so the places add up to the total said elsewhere
  places.forEach((p, i) => {
    const load = Math.max(0, ...plan.resources.filter((r) => r.location === p.id).flatMap((r) => r.buckets.map((b) => b.utilization ?? 0)));
    const low = nodes.filter((n) => n.location === p.id && !wanted[i].includes(n) && n.buckets.some((b) => b.below_safety > 1e-6)).length;
    const from = [...flows].filter(([k]) => k.startsWith(`${p.id}|`)).map(([, f]) => f);
    if (whole[i] > 0) out.set(p.id, { text: `${plural(whole[i], "unit")} late`, bad: true });
    else if (load > 0) out.set(p.id, { text: `fullest machine ${pct(load, 0)}`, bad: load >= 1 - 1e-6, load });
    else if (low) out.set(p.id, { text: low === 1 ? "1 product runs low" : `${low} products run low`, bad: true });
    else if (p.type === "supplier" && from.length) {
      const value = sum(from.map((f) => f.value));
      out.set(p.id, { text: value > 0 && !from.some((f) => f.unpriced) ? `${money(value, plan.currency)} to buy` : `${plural(sum(from.map((f) => f.orders)), "order")} to place`, bad: false });
    } else if (p.type === "supplier") out.set(p.id, { text: "nothing to buy", bad: false });
    else if (wanted[i].length) out.set(p.id, { text: "all on time", bad: false });
  });
  return out;
}

export interface Port { y: number; width: number }

/** Where each line leaves and arrives. Lines on one side of a place stand side by side in the order of their other ends,
 *  as wide as their share, so the widest side just fits the place's height. Without values every line is thin. */
export function stackLines(lines: { id: string; from: string; to: string; value: number }[], middle: (place: string) => number, room: number): Map<string, { out: Port; in: Port; width: number }> {
  const side = (key: "from" | "to") => {
    const m = new Map<string, typeof lines>();
    for (const l of lines) m.set(l[key], [...(m.get(l[key]) ?? []), l]);
    return m;
  };
  const outs = side("from"), ins = side("to");
  const most = Math.max(0, ...[...outs.values(), ...ins.values()].map((ls) => sum(ls.map((l) => l.value))));
  const THIN = 1.5;
  const width = (l: { value: number }) => (most > 0 ? Math.max(THIN, (l.value / most) * room) : THIN);
  const port = new Map<string, { out: Port; in: Port; width: number }>(lines.map((l) => [l.id, { out: { y: 0, width: 0 }, in: { y: 0, width: 0 }, width: width(l) }]));
  for (const [groups, end, other] of [[outs, "out", "to"], [ins, "in", "from"]] as const) {
    for (const [place, ls] of groups) {
      const sorted = [...ls].sort((a, b) => middle(a[other]) - middle(b[other]));
      const gap = most > 0 ? 1 : 0;
      let y = middle(place) - (sum(sorted.map(width)) + gap * (sorted.length - 1)) / 2;
      for (const l of sorted) {
        const w = width(l);
        port.get(l.id)![end] = { y: y + w / 2, width: w };
        y += w + gap;
      }
    }
  }
  return port;
}
