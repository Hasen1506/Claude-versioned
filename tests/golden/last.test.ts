// The last small ones of the final list, each worked by hand, then the same rule over random companies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { postActual } from "../../server/engine/execution.ts";
import { runTower } from "../../server/engine/tower.ts";
import { base, dem, lp } from "./fixtures.ts";
import { dice } from "./random.ts";

const START = "2027-01-04";
/** Posted on its day, with the plan's week moved on to it when it is later. */
const must = (was: any, action: string, r: { date?: string } & Record<string, unknown>): any => { const ds = r.date && r.date > was.settings.planning_start ? at(was, r.date) : was, x = postActual(ds, { action, date: START, ...r } as never); assert.ok(x.report.ok, x.report.message); return x.dataset; };
const at = (ds: any, day: string) => ({ ...ds, settings: { ...ds.settings, planning_start: day } });
const kpi = (ds: any, id: string) => runTower(ds).kpis.find((k) => k.id === id)!;

const promise = (order: string, date: string, qty: number) => ({ order, ship_from: "P", ship_date: date, date, qty, method: "atp" });
const shop = (demand: any[], confirmations: any[]): any => base({ locations: [{ id: "P", type: "plant" }, { id: "C", type: "customer" }],
  products: [{ id: "FG", type: "FG", price: 300, standard_cost: 100 }], location_products: [lp({ on_hand: 5000, unit_cost: 100 })],
  lanes: [{ id: "L", from: "P", to: "C", lead_time_days: 0, mode: "road" }], demand, confirmations });

test("LAST-97 a delivery is measured against the day that was confirmed", () => {
  // SO1 wants 10 on the 8th; 4 were confirmed for the 8th and 6 for the 12th. 4 left on the 7th and 6 on the 11th: later than asked, as confirmed.
  // SO2 wants 10 on the 8th, confirmed for the 8th, and left on the 11th: late both ways. SO3 was never confirmed.
  // By the confirmed date 1 of 2, by the date asked for 1 of 3 (SO3); 4 + 10 of 20 were confirmed for the day asked.
  let ds = shop(["SO1", "SO2", "SO3"].map((id) => dem(10, "2027-01-08", { id, location: "C" })), [promise("SO1", "2027-01-08", 4), promise("SO1", "2027-01-12", 6), promise("SO2", "2027-01-08", 10)]);
  ds = must(ds, "deliver", { order: "SO1", ship_from: "P", qty: 4, date: "2027-01-07" });
  ds = must(ds, "deliver", { order: "SO3", ship_from: "P", qty: 10, date: "2027-01-07" });
  for (const id of ["SO1", "SO2"]) ds = must(ds, "deliver", { order: id, ship_from: "P", qty: id === "SO1" ? 6 : 10, date: "2027-01-11" });
  const now = at(ds, "2027-01-14"), of = (id: string) => { const k = kpi(now, id); return [k.numerator, k.denominator]; };
  assert.deepEqual([of("otif_confirmed"), of("otif_requested"), of("confirmation_rate")], [[1, 2], [1, 3], [14, 20]]);
  // SO2's delivery taken back and posted again: it had been confirmed for the 8th, and still was.
  const sale = ds.movements.find((m: any) => m.reference === "SO2" && m.type === "sale").id;
  const again = must(must(ds, "reverse", { movement: sale, date: "2027-01-12" }), "deliver", { order: "SO2", ship_from: "P", qty: 10, date: "2027-01-12" });
  const k = kpi(at(again, "2027-01-14"), "otif_confirmed");
  assert.deepEqual([k.numerator, k.denominator], [1, 2]);
});

test("LAST-97-RANDOM however an order leaves, it is on time when the last of it is there by the last day confirmed", () => {
  let good = 0, all = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const d = dice(seed), day = (n: number) => new Date(Date.parse(START) + n * 864e5).toISOString().slice(0, 10), orders: any[] = [], said: any[] = [];
    let want = 0, count = 0;
    const steps: [number, string, number][] = [];
    for (let k = 1; k <= d.int(1, 5); k++) {
      const parts = Array.from({ length: d.int(0, 3) }, () => [d.int(1, 9), d.int(2, 20)] as const), id = `S${k}`, qty = parts.reduce((t, p) => t + p[1], 0) || 10;
      orders.push(dem(qty, day(d.int(1, 9)), { id, location: "C" }));
      for (const [n, q] of parts) said.push(promise(id, day(n), q));
      let left = qty, last = 0;
      while (left > 0) { const q = Math.min(left, d.int(1, 25)), on = d.int(0, 12); steps.push([on, id, q]); left -= q; last = Math.max(last, on); }
      if (parts.length) { count += 1; if (last <= Math.max(...parts.map((p) => p[0]))) want += 1; }
    }
    let ds = shop(orders, said);
    for (const [on, order, qty] of steps.sort((a, b) => a[0] - b[0])) ds = must(ds, "deliver", { order, ship_from: "P", qty, date: day(on) });
    const got = kpi(at(ds, day(14)), "otif_confirmed");
    assert.deepEqual([got.numerator ?? 0, got.denominator ?? 0], [want, count], `company ${seed}`);
    good += want; all += count;
  }
  assert.ok(good > 40 && all - good > 40);
});
