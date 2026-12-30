// A plan with its Schedule stays quick. The time is counted in turns of a fixed piece of work done on the same computer just before, so that
// a slow computer doesn't fail it and a fast one doesn't hide a draft that got slower. Measured when this was written: `was`; more than half as much again fails.
import assert from "node:assert/strict";
import test from "node:test";
import { computePlanBundle } from "../server/engine/core.ts";
import { runSchedule } from "../server/engine/schedule.ts";
import { base, buy, lp, res } from "./golden/fixtures.ts";
import { dice } from "./golden/random.ts";

const day = (n: number) => new Date(Date.UTC(2027, 0, 4 + n)).toISOString().slice(0, 10);

/** `n` orders for products made of two parts each, on machines asked for more hours than they have, with parts that come late. */
function shortOfHours(n: number): any {
  const d = dice(1000), P = Math.round(n / 12), M = Math.round(P / 4), each = Array.from({ length: P }, (_, i) => i), bought = each.slice(0, Math.ceil(P / 2)), hours = (57 * 8 * 1.08) / ((n * 32) / M);
  const make = (product: string, machine: number, parts: string[]) => ({ id: `M-${product}`, location: "P", product, operations: [{ seq: 10, resource: `R${machine % M}`, setup_hours: 0.2, run_hours_per_unit: +(hours * (0.7 + d.int(0, 60) / 100)).toFixed(4) }], components: parts.map((x) => ({ product: x, qty: 1 })) });
  return base({ settings: { horizon_days: 98, capacity_constrained: true, default_calendar: "C5" }, calendars: [{ id: "C5", workdays: [0, 1, 2, 3, 4], holidays: [] }],
    products: [...each.map((i) => ({ id: `F${i}`, type: "FG", price: 10 })), ...each.map((i) => ({ id: `S${i}`, type: "SFG" })), ...bought.map((i) => ({ id: `B${i}`, type: "RM" }))],
    location_products: [...each.flatMap((i) => [lp({ product: `F${i}`, on_hand: 5 }), lp({ product: `S${i}`, on_hand: 5 })]), ...bought.map((i) => lp({ product: `B${i}`, on_hand: 40 }))],
    resources: Array.from({ length: M }, (_, i) => res({ id: `R${i}` })), purchasing_sources: bought.map((i) => buy({ id: `BUY${i}`, product: `B${i}`, lead_time_days: d.int(5, 25) })),
    production_sources: [...each.map((i) => make(`F${i}`, i, [`S${i}`, `S${(i * 7 + 1) % P}`])), ...each.map((i) => make(`S${i}`, i * 3 + 1, [`B${i % bought.length}`]))],
    demand: Array.from({ length: n }, (_, i) => ({ id: `SO-${i}`, kind: "sales_order", location: "P", product: `F${d.int(0, P - 1)}`, qty: d.int(2, 30), date: day(d.int(5, 80)), priority: d.int(1, 5) })) });
}

/** `n` orders, 60 in four weeks, for three products over four levels of parts, all on one machine; what is bought takes 14 to 18 days. */
function manyLevels(n: number): any {
  const d = dice(1), levels = ["A", "B", "C", "D"], five = [0, 1, 2, 3, 4], made = ["X0", "X1", "X2"], items = levels.flatMap((l) => five.map((i) => `${l}${i}`));
  const make = (product: string, below: string, i: number) => ({ id: `M-${product}`, location: "P", product, fixed_lead_time_days: 1, operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.01 }], components: [0, 1, 2].map((k) => ({ product: `${below}${(i + k) % 5}`, qty: 1 })) });
  return base({ settings: { horizon_days: 180, capacity_constrained: true }, products: [...made.map((id) => ({ id, type: "FG", price: 1000 })), ...items.map((id) => ({ id, type: id[0] === "D" ? "RM" : "SFG", price: 10 }))],
    location_products: [...made, ...items].map((product) => lp({ product })), resources: [res()], purchasing_sources: five.map((i) => buy({ id: `BUY${i}`, product: `D${i}`, lead_time_days: 14 + i })),
    production_sources: [...made.map((p, i) => make(p, "A", i)), ...levels.slice(0, -1).flatMap((l, n) => five.map((i) => make(`${l}${i}`, levels[n + 1], i)))],
    demand: Array.from({ length: n }, (_, i) => ({ id: `SO${i}`, kind: "sales_order", location: "P", product: made[i % 3], qty: d.int(10, 25), date: day(d.int(0, Math.round((n * 27) / 60))) })) });
}

/** The time the processor worked on it, in ms: other programs on the computer count for little. */
const cost = (f: () => void) => {
  const from = process.cpuUsage();
  f();
  const { user, system } = process.cpuUsage(from);
  return (user + system) / 1000;
};
let turn = 0;
/** Work of the same kind as planning, and with as much to remember: numbers kept by name, put in order, looked up and added. (With a tenth of
 *  the rows it all stayed in the processor's own memory, and one computer took 23 ms for it and then 32.) */
const fixed = () => {
  let x = 1, sum = 0;
  const rows = Array.from({ length: 200_000 }, (_, i) => ((x = (x * 48271) % 2147483647), { id: `N${x % 50_000}`, at: x % 977, i })), by = new Map<string, { id: string; at: number; i: number }[]>();
  for (const r of rows.sort((a, b) => a.at - b.at || a.i - b.i)) (by.get(r.id) ?? by.set(r.id, []).get(r.id)!).push(r);
  for (const list of by.values()) for (const r of list) sum += r.at;
  assert.ok(sum > 0);
};
const least = (n: number, f: () => number) => Math.min(...Array.from({ length: n }, f));

const quick = (name: string, was: number, times: number, company: () => any, warm = times) => test(name, () => {
  const plan = () => {
    const ds = company();
    ds.products[0].price += (turn += 1); // another company each time: a plan kept from the time before would take no time
    return cost(() => { assert.ok(computePlanBundle(ds).plan.orders.length > 0); assert.ok(runSchedule(ds).orders.length > 0); });
  };
  least(warm, plan); least(2, () => cost(fixed)); // (the first ten rounds or so are slower: Node is still compiling the planner)
  // turn about, and the middle one of each: whatever else the computer does meets both
  const both = Array.from({ length: times }, () => [plan(), cost(fixed)]), middle = (k: number) => both.map((x) => x[k]).sort((a, b) => a - b)[times >> 1], ms = middle(0), unit = middle(1), took = ms / unit;
  console.log(`${name}: ${took.toFixed(2)} (${Math.round(ms)} ms, unit ${unit.toFixed(1)} ms)`);
  assert.ok(took <= was * 1.5, `took ${took.toFixed(2)} turns of the fixed work (${Math.round(ms)} ms here), against ${was} when it was measured`);
});
// 8.2, 0.55 and 1.6 until 30 December 2026: where customers are late the planner makes one more plan, in which every run begins with the parts that are really there.
// 4.7 until Schedule made the plan once more with the dates it would send, to count who is late as Home does then.
quick("SPEED-1000 a thousand orders short of machine hours and parts, plan and Schedule", 10.5, 5, () => shortOfHours(1000));
// 0.4 until 26 December 2026, when it had been 0.49 to 0.62 on GitHub for a while and 0.5 to 0.65 here: the planner does more than when it was first measured.
quick("SPEED-LEVELS sixty orders over four levels of parts, plan and Schedule", 0.7, 11, () => manyLevels(60));
// (run by itself, this one gets quicker for about 30 rounds)
quick("SPEED-LEVELS-300 three hundred orders over four levels of parts, plan and Schedule", 2.6, 11, () => manyLevels(300), 45);
