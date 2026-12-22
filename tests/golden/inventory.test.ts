// Safety stock, where to hold it, and buffers. Every expected value is worked out in the comment above it, never read off the engine.
import assert from "node:assert/strict";
import test from "node:test";
import { applyInventoryPolicy, applyPlacement, runInventory, runInventoryPolicy, runPurchasing, serviceFrontier } from "../../server/engine/planning.ts";
import { runPlan } from "../../server/engine/core.ts";
import { placeStock, type Stage } from "../../server/engine/placement.ts";
import { base, buy, dem, lp, std, T } from "./fixtures.ts";

const r2 = (n: number) => Math.round(n * 100) / 100;
const node = (r: any, loc: string, prod = "FG") => r.nodes.find((n: any) => n.location === loc && n.product === prod);
const everyDay = { workweek: [0, 1, 2, 3, 4, 5, 6] };
// 10 a day for four weeks, all as sales orders
const steady = (loc: string, qty = 10) => Array.from({ length: 28 }, (_, i) =>
  dem(qty, new Date(Date.UTC(2027, 0, 4 + i)).toISOString().slice(0, 10), { location: loc }));
const service = (o: any = {}) => ({ method: "service_level", service_level: 0.975, demand_cv: 0.3, review_period_days: 0, ...o });

// 10 a day, weekly variation 30%: one day varies by 0.3 x 70 / sqrt(7) = 7.937. Over 9 days: 7.937 x 3 = 23.81.
// 97.5% of a normal curve is 1.95996 (the old table used 97%'s 1.881): 1.95996 x 23.81 = 46.67 units.
T("H-SS-975", [46.67, 46.67], () => {
  const ds = std({ calendars: [{ id: "ALL", ...everyDay }], purchasing_sources: [buy({ lead_time_days: 9, calendar: "ALL" })],
    demand: steady("P"), location_products: [lp({ safety_stock: service() })] });
  for (const l of ds.locations) l.calendar = "ALL";
  return [r2(node(runInventory(ds), "P").single_ss), r2(runInventoryPolicy(ds).rows[0].safety_stock)];
});

// Three stages in a row, 4, 4 and 4 days, the last sells from stock. Covering t days costs c x sqrt(t).
// c = 1, 1.2, 10. The dear last stage wants as few days as it can get: 4 (its own), 20.00, if the middle quotes 0.
//   first quotes 0: 1 x 2 + middle 1.2 x 2 = 4.40      first passes its 4 days on: middle 1.2 x sqrt(8) = 3.39   -> 23.39
T("H-PLACE-SERIAL", { cost: 23.39, net: [0, 8, 4] }, () => {
  const s = (id: string, up: string[], c: number, max: number | null = null): Stage =>
    ({ id, leadTime: 4, upstream: up, maxService: max, noStock: false, holding: (t) => c * Math.sqrt(t) });
  const p = placeStock([s("a", [], 1), s("b", ["a"], 1.2), s("c", ["b"], 10, 0)]);
  return { cost: r2(p.objective), net: ["a", "b", "c"].map((x) => p.net.get(x)) };
});

// One supplier stage (6 days, c = 5) feeds A (1 day, c = 1, sells from stock) and B (3 days, c = 1, may quote 5 days).
//   it quotes 0:  5 x sqrt(6) = 12.25, A sqrt(1) = 1, B 0            -> 13.25
//   it quotes 2:  5 x sqrt(4) = 10.00, A sqrt(3) = 1.73, B 2+3-5 = 0 -> 11.73
//   it quotes 6:  0, A sqrt(7) = 2.65, B 6+3-5 = 4 days, 2           ->  4.65, so passing all on is best here.
// With the supplier allowed to quote at most 2 days, the answer is the part-way 2, which "nothing or everything" with a 6-day cap misses.
T("H-PLACE-PARTWAY", { cost: 11.73, net: { up: 4, A: 3, B: 0 } }, () => {
  const p = placeStock([
    { id: "up", leadTime: 6, upstream: [], maxService: 2, noStock: false, holding: (t) => 5 * Math.sqrt(t) },
    { id: "A", leadTime: 1, upstream: ["up"], maxService: 0, noStock: false, holding: (t) => Math.sqrt(t) },
    { id: "B", leadTime: 3, upstream: ["up"], maxService: 5, noStock: false, holding: (t) => Math.sqrt(t) }]);
  return { cost: r2(p.objective), net: Object.fromEntries(p.net) };
});

/** Every whole-day combination, one after the other. */
function byTrying(stages: Stage[]): number {
  let best = Infinity;
  const total = stages.reduce((s, x) => s + x.leadTime, 0);
  const walk = (i: number, quotes: Map<string, number>, cost: number) => {
    if (i === stages.length) { best = Math.min(best, cost); return; }
    const s = stages[i];
    const inbound = Math.max(0, ...s.upstream.map((u) => quotes.get(u)!));
    const least = s.noStock ? inbound + s.leadTime : 0;
    for (let q = least; q <= Math.min(inbound + s.leadTime, s.noStock ? total : s.maxService ?? total); q++) {
      walk(i + 1, new Map(quotes).set(s.id, q), cost + s.holding(inbound + s.leadTime - q));
    }
  };
  walk(0, new Map(), 0);
  return best;
}
test("H-PLACE-BRUTE: the placement is the cheapest of every whole-day combination, on 60 small networks", () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
  for (let k = 0; k < 60; k++) {
    const n = 2 + rnd(4);
    const curved = k % 3 === 0; // a cost that also bends upwards, as part-day lead times and fill rates make it
    const stages: Stage[] = Array.from({ length: n }, (_, i) => {
      const c = 1 + rnd(20);
      return { id: `s${i}`, leadTime: rnd(5), upstream: Array.from({ length: i }, (_, j) => `s${j}`).filter(() => rnd(2) === 0),
        maxService: i === n - 1 ? rnd(3) : rnd(4) === 0 ? rnd(4) : null, noStock: i < n - 1 && rnd(6) === 0,
        holding: (t) => (t ? c * (curved ? Math.sqrt(t - 0.8) + 0.05 * t * t : Math.sqrt(t)) : 0) };
    });
    const got = placeStock(stages);
    const want = byTrying(stages);
    assert.equal(got.status, Number.isFinite(want) ? "optimal" : "infeasible", `network ${k}`);
    if (Number.isFinite(want)) assert.ok(Math.abs(got.objective - want) < 1e-5 * (1 + want), `network ${k}: ${got.objective} against ${want}`);
  }
});

// Two depots, each 10 a day and equally variable, 4 days from the plant. Kept apart: 2 x z x s x sqrt(4) = 4zs.
// As one: z x sqrt(2) x s x sqrt(4) = 2.83zs. Saving 1 - 1/sqrt(2) = 29.3%.
T("H-POOL", 0.293, () => {
  const ds = base({ locations: [{ id: "P", type: "plant" }, { id: "D1", type: "dc" }, { id: "D2", type: "dc" }, { id: "SUP", type: "supplier" }],
    purchasing_sources: [buy()], demand: [...steady("D1"), ...steady("D2")], location_products: [lp(), lp({ location: "D1" }), lp({ location: "D2" })],
    lanes: ["D1", "D2"].map((x) => ({ id: `P-${x}`, origin: "P", destination: x, modes: [{ transit_days: 4 }] })) });
  return Math.round(runInventory(ds).pooling[0].saving_pct * 1000) / 1000;
});

// 10 a day, 10 days from the supplier. Yellow = 100. Red base = 100 x 0.7 (short lead time) = 70, plus a quarter for
// low variation (30%) = 87.5. Green = the larger of a week's use and the red base = 70. Tops: 87.5, 187.5, 257.5.
// On hand 120, 40 on a released order. Due today 10; tomorrow's 10 is no spike. Net flow = 120 + 40 - 10 = 150.
// 150 is yellow (over 87.5, not over 187.5): order 257.5 - 150 = 107.5.
T("H-DDMRP", { tops: [87.5, 187.5, 257.5], open: 40, qualified: 10, nfp: 150, zone: "yellow", order: 107.5 }, () => {
  const ds = std({ calendars: [{ id: "ALL", ...everyDay }], purchasing_sources: [buy({ lead_time_days: 10, calendar: "ALL" })], demand: steady("P"),
    location_products: [lp({ on_hand: 120, ddmrp_buffer: true })],
    receipts: [{ id: "PO1", kind: "purchase", location: "P", product: "FG", qty: 40, due_date: "2027-01-08" }] });
  for (const l of ds.locations) l.calendar = "ALL";
  const d = runInventory(ds).ddmrp[0];
  return { tops: [d.tor, d.toy, d.tog].map(r2), open: d.open_supply, qualified: d.qualified_demand, nfp: d.nfp, zone: d.zone, order: r2(d.order_qty) };
});

test("H-PLACE-APPLY: applying the placement makes the plan hold exactly that stock, in whole units", () => {
  const ds = std({ demand: steady("P"), location_products: [lp({ safety_stock: service() })] });
  const rec = node(runInventory(ds), "P");
  const { dataset, applied } = applyPlacement(ds, ["P|FG"]);
  const units = Math.ceil(rec.meio_ss);
  assert.equal(applied.changes[0].ss_after, units);
  assert.equal(r2(applied.value_change), r2((units - rec.current_ss) * rec.unit_value));
  assert.equal(node(runInventory(dataset), "P").current_ss, units);
  const last = node(runPlan(dataset), "P").buckets.at(-1);
  assert.ok(last.projected_on_hand >= units, "the plan keeps the applied stock");
  assert.throws(() => applyPlacement(ds, ["P|NOPE"]), /Nothing was changed/);
});

test("H-FRONTIER: the point at the company's own service level is the placement shown for it", () => {
  const ds = std({ settings: { default_service_level: 0.95 }, demand: steady("P"), location_products: [lp({ safety_stock: service({ service_level: null }) })] });
  const at = serviceFrontier(ds).points.find((p) => p.service_level === 0.95)!;
  assert.equal(at.meio_ss_value, runInventory(ds).totals!.meio_ss_value);
});

test("H-POLICY-APPLY: only what is asked for changes, and what can't be done is refused", () => {
  const ds = std({ demand: steady("P"), location_products: [lp({ safety_stock: { method: "fixed", qty: 50 }, reorder_point: 5 })] });
  // reorder point = 10 a day x 7 days + 50 = 120
  const a = applyInventoryPolicy(ds, { keys: ["P|FG"], rule: "reorder_point" });
  const row = runInventoryPolicy(a.dataset).rows[0];
  assert.deepEqual([a.dataset.location_products![0].mrp_type, row.safety_stock, row.rule], ["reorder_point", 50, "sQ"]);
  assert.equal(row.reorder_point, r2(row.mean_daily * row.lead_time_days + 50));
  assert.throws(() => applyInventoryPolicy(ds, { keys: ["P|FG"], service_level: 0.98 }), /not set by a service target/);
  assert.throws(() => applyInventoryPolicy(ds, { keys: ["P|FG"], method: "service_level" }), /how much their demand varies is not known/);
  assert.throws(() => applyInventoryPolicy(ds, { keys: [], method: "none" }), /Choose the products/);
});

// Today is Monday 4 January. An order to place on Monday the 11th is next week's, the eighth day from today.
T("H-THIS-WEEK", 0, () => {
  const ds = std({ demand: [dem(100, "2027-01-18")] }); // due the 18th, 7 days' lead: order on the 11th
  return runPurchasing(ds).totals.due_now;
});
