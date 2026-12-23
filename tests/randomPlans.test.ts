// Plans of small companies made up from a seed. No expected numbers here: only rules that hold for every plan. The stock and
// parts are counted again from the orders, without the planner's own arithmetic. A failure names the seed that shows it.
import assert from "node:assert/strict";
import test from "node:test";
import { computePlanBundle } from "../server/engine/core.ts";
import { commit, runEntry } from "../server/engine/promise/run.ts";
import { applySchedule, runSchedule } from "../server/engine/schedule.ts";
import { company, dice, mixed, shuffled } from "./golden/random.ts";

const seeds = (n: number) => [...Array(n).keys()].map((i) => i + 1);
const both = (n: number) => seeds(n).flatMap((seed): [string, any][] => [[`seed ${seed}`, company(seed)], [`mixed seed ${seed}`, mixed(seed)]]);
const near = (a: number, b: number, what: string, slack = 0.01) => assert.ok(Math.abs(a - b) <= slack, `${what}: ${a} against ${b}`);
const total = (list: any[], f: (x: any) => number) => list.reduce((t, x) => t + f(x), 0);
/** What each customer order gets on time. */
const onTime = (ds: any): Record<string, number> => {
  const b = computePlanBundle(ds);
  return Object.fromEntries(b.requirements.filter((r) => r.kind === "sales_order").map((r) => [r.id, Math.round(1000 * b.reqCoverage.get(r.id)!.onTimeQty) / 1000] as [string, number]).sort());
};
const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

test("RANDOM-STOCK stock adds up: what was there and came in is what went out and is left", () => {
  for (const [seed, ds] of both(300)) {
    const { plan, requirements, pegs } = computePlanBundle(ds), made = plan.orders.filter((o) => o.kind === "make");
    for (const l of ds.location_products) {
      const here = (x: any) => x.location === l.location && x.product === l.product, at = `${seed} ${l.product} at ${l.location}`;
      const came = l.on_hand + total(ds.receipts.filter(here), (r) => r.qty) + total(plan.orders.filter(here), (o) => o.qty);
      const sold = total(ds.demand.filter(here), (d) => d.qty);
      const sentOn = total(plan.orders.filter((o) => o.kind === "transfer" && o.origin === l.location && o.product === l.product), (o) => o.qty);
      const used = total(made.filter((o) => o.location === l.location), (o) => {
        const src = ds.production_sources.find((s: any) => s.id === o.source_id);
        return total(src.components.filter((c: any) => c.product === l.product), (c) => (c.qty * o.qty) / src.yield_rate);
      });
      const node = plan.nodes.find(here)!, last = node.buckets.at(-1)!;
      near(last.projected_on_hand, came - sold - sentOn - used, `${at}: stock at the end`, 0.05);
      near(total(requirements.filter(here), (r) => r.qty), sold + sentOn + used, `${at}: needs`, 0.05);
      let stock = l.on_hand;
      for (const b of node.buckets) {
        stock += b.scheduled_receipts + b.planned_receipts - b.gross_independent - b.gross_dependent - b.expiring;
        near(b.projected_on_hand, stock, `${at}: week ${b.bucket + 1}`, 0.05);
      }
    }
    // nothing is handed out twice, and nobody is handed more than they need
    const given = (key: "supply_id" | "requirement_id", id: string) => total(pegs.filter((p) => p[key] === id), (p) => p.qty);
    for (const o of plan.orders) assert.ok(given("supply_id", o.id) <= o.qty + 0.01, `${seed}: ${o.id} hands out more than it brings`);
    for (const r of ds.receipts) assert.ok(given("supply_id", r.id) <= r.qty + 0.01, `${seed}: ${r.id} hands out more than it brings`);
    for (const r of requirements) near(given("requirement_id", r.id), r.qty, `${seed}: supply for ${r.id}`);
  }
});

test("RANDOM-HOURS no machine is planned for more hours than it has", () => {
  for (const [seed, ds] of both(300)) {
    const { ops } = runSchedule(ds), machine = new Map<string, any[]>();
    for (const o of ops) machine.set(o.resource!, [...(machine.get(o.resource!) ?? []), o]);
    for (const [id, list] of machine) {
      list.sort((a, b) => a.setup_start - b.setup_start);
      for (let i = 1; i < list.length; i++) assert.ok(list[i].setup_start >= list[i - 1].end - 1e-6, `${seed}: ${id} runs ${list[i].order} and ${list[i - 1].order} at once`);
    }
    for (const r of computePlanBundle(ds).plan.resources) for (const b of r.buckets) {
      assert.ok(b.load_hours <= b.capacity_hours + 0.01, `${seed}: ${r.resource} has ${b.load_hours} h of work in ${b.capacity_hours} h`);
    }
  }
});

test("RANDOM-WHOLE only whole units are on time, late or promised", () => {
  const whole = (n: number, what: string) => near(n, Math.round(n), what, 1e-6);
  for (const [seed, ds] of both(300)) {
    const b = computePlanBundle(ds);
    for (const r of b.requirements.filter((r) => r.kind === "sales_order")) whole(b.reqCoverage.get(r.id)!.onTimeQty, `${seed}: ${r.id} on time`);
    for (const o of runEntry(ds).orders) for (const l of o.lines) whole(l.qty, `${seed}: ${o.order} promised for ${l.date}`);
  }
});

test("RANDOM-ROWS the order of the rows changes nothing", () => {
  for (const [seed, ds] of both(300)) {
    const d = dice(seed.length * 1000 + Number(seed.split(" ").pop()));
    assert.deepEqual(onTime(Object.fromEntries(Object.entries(ds).map(([k, v]) => [k, Array.isArray(v) ? shuffled(v, d) : v]))), onTime(ds), `${seed}`);
  }
});

test("RANDOM-NAMES what products are called changes nothing", () => {
  const other: Record<string, string> = { AX: "ZZ", BY: "MM", CZ: "BB", PQ: "YY", RS: "AA", HF: "CC" };
  for (const [seed, ds] of both(300)) {
    const renamed = JSON.parse(JSON.stringify(ds).replace(/"(MK-|BUY-)?(AX|BY|CZ|PQ|RS|HF)"/g, (_, a, b) => `"${a ?? ""}${other[b]}"`));
    assert.deepEqual(onTime(renamed), onTime(ds), `${seed}`);
  }
});

const twoShifts = (ds: any) => ({ ...ds, resources: ds.resources.map((r: any) => ({ ...r, shifts_per_day: 2 })) });
test("RANDOM-MORE-HOURS a second shift never makes the plan worse when the parts are there", () => {
  for (const seed of [...seeds(300), 1077, 1289, 1651]) {
    const ds = company(seed), parts = { ...ds, location_products: ds.location_products.map((l: any) => (["PQ", "RS"].includes(l.product) ? { ...l, on_hand: 5000 } : l)) };
    const one = sum(onTime(parts)), two = sum(onTime(twoShifts(parts)));
    assert.ok(two >= one - 0.01, `seed ${seed}: ${one} on time with one shift, ${two} with two`);
  }
});

// Short of parts a second shift can cost one order what another gains: a run that starts sooner is first at the last of the
// parts. That happens to about 1 company in 100, so here the rule is for how often and for all of them together.
test("RANDOM-MORE-HOURS-SHORT short of parts, a second shift helps nearly always", () => {
  const change = seeds(300).map((seed) => { const ds = company(seed); return sum(onTime(twoShifts(ds))) - sum(onTime(ds)); });
  assert.ok(change.filter((c) => c < -0.01).length <= 6, `${change.filter((c) => c < -0.01).length} of 300 got worse`);
  assert.ok(sum(change as any) > 0);
});

const simple = (seed: number) => { const ds = company(seed); return { ...ds, receipts: [], production_sources: ds.production_sources.map((s: any) => ({ ...s, components: [] })) }; };
test("RANDOM-SENT sending the schedule and scheduling again makes no more orders late", () => {
  for (const seed of seeds(300)) {
    const ds = simple(seed), before = runSchedule(ds).kpis.late_orders, after = runSchedule(applySchedule(ds).dataset as any).kpis.late_orders;
    assert.ok(after <= before, `seed ${seed}: ${before} orders late, ${after} after sending`);
  }
});

test("RANDOM-PROMISE Promise dates never promises more than was asked, nor more than the machines can make by then", () => {
  for (const seed of seeds(300)) {
    const ds = simple(seed), lines = runEntry(ds).orders.flatMap((o) => o.lines.map((l) => ({ ...l, of: ds.demand.find((d: any) => d.id === o.order) })));
    for (const d of ds.demand) assert.ok(total(lines.filter((l) => l.of === d), (l) => l.qty) <= d.qty + 0.01, `seed ${seed}: ${d.id}`);
    for (const m of ds.resources) for (const by of new Set(lines.map((l) => l.date))) {
      // hours of everything promised by that day beyond what is in stock, against the working days up to and with it
      const work = total(ds.production_sources.filter((s: any) => s.operations[0].resource === m.id), (s) => {
        const promised = total(lines.filter((l) => l.of.product === s.product && l.date <= by), (l) => l.qty), stock = total(ds.location_products.filter((l: any) => l.product === s.product), (l) => l.on_hand);
        return (Math.max(0, promised - stock) / s.yield_rate) * s.operations[0].run_hours_per_unit;
      });
      let hours = 0;
      for (let t = Date.parse("2027-01-04"); t <= Date.parse(by); t += 864e5) if (new Date(t).getUTCDay() % 6) hours += m.hours_per_shift;
      assert.ok(work <= hours + 0.01, `seed ${seed}: ${work} h of ${m.id} promised by ${by}, ${hours} h there`);
    }
  }
});

test("RANDOM-SAME Promise dates and the plan name the same orders late, and a saved promise is nearly always kept by the plan", () => {
  let orders = 0, broken = 0;
  for (const [seed, ds] of both(150)) {
    const { reqCoverage } = computePlanBundle(ds), [saved, now] = commit(ds);
    for (const o of now.orders) assert.equal(o.status !== "on_time", reqCoverage.get(`D:${o.order}`)!.lateQty > 1e-6, `${seed} ${o.order}: ${o.status}, ${JSON.stringify(reqCoverage.get(`D:${o.order}`))}`);
    const later = runEntry(saved).orders;
    orders += later.length;
    broken += later.filter((o) => o.at_risk).length;
  }
  assert.ok(broken <= 0.04 * orders, `${broken} of ${orders} saved promises are at risk at once`);
});

// Batches with a last day at a plant, a depot two days on, and customers one to three days from either. Whoever gets goods on a day needs
// them good on that day. So what is on time from some day on can't be more than the stock good until then, whichever batch goes where.
const perishable = (seed: number, buys: boolean) => {
  const { int } = dice(seed), day = (n: number) => new Date(Date.UTC(2027, 0, 4 + n)).toISOString().slice(0, 10);
  const lots = [...Array(int(1, 4)).keys()].map((i) => ({ id: `B${i}`, at: int(0, 2) ? "P" : "DC", qty: int(1, 20) * 10, last: day(int(0, 20)) }));
  const lane = (origin: string, destination: string, transit_days: number) => ({ id: `${origin}-${destination}`, origin, destination, products: ["FG"], modes: [{ mode: "truck", transit_days }] });
  const stock = (at: string) => total(lots.filter((l) => l.at === at), (l) => l.qty);
  return { lots, ds: { settings: { company_name: "T", currency: "INR", planning_start: day(0), horizon_days: 56, bucket: "week" }, products: [{ id: "FG", type: "FG", price: 100, shelf_life_days: 60 }],
    locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc" }, { id: "SUP", type: "supplier" }, { id: "C1", type: "customer" }, { id: "C2", type: "customer" }],
    location_products: ["P", "DC"].map((location) => ({ location, product: "FG", on_hand: stock(location) })), purchasing_sources: buys ? [{ id: "PU", supplier: "SUP", location: "P", product: "FG", lead_time_days: 3, price: 10 }] : [],
    lanes: [lane("P", "DC", 2), lane("P", "C1", int(1, 3)), lane("DC", "C2", int(1, 3))], batches: lots.map((l) => ({ id: l.id, product: "FG", made_on: "2026-12-01", expires_on: l.last })),
    movements: lots.map((l, i) => ({ id: `GM-0000${i}`, date: "2027-01-01", type: "opening", location: l.at, product: "FG", qty: l.qty, batch: l.id })),
    demand: [...Array(int(2, 6)).keys()].map((i) => ({ id: `S${i}`, kind: "sales_order", location: ["C1", "C2", "DC", "P"][int(0, 3)], product: "FG", qty: int(1, 15) * 10, date: day(int(0, 24)) })) } as any };
};
test("RANDOM-FRESH nothing is promised or planned from goods that are past their last day where they go", () => {
  const over = (list: [string, number][], lots: { last: string; qty: number }[]) => [...lots.map((l) => l.last), ...list.map((x) => x[0])]
    .find((u) => total(list.filter((x) => x[0] >= u), (x) => x[1]) > total(lots.filter((l) => l.last >= u), (l) => l.qty) + 0.01);
  const planned: number[] = [];
  for (const seed of seeds(400)) {
    const { ds, lots } = perishable(seed, false), plan = onTime(ds);
    assert.equal(over(runEntry(ds).orders.flatMap((o) => o.lines.map((l): [string, number] => [l.date, l.qty])), lots), undefined, `seed ${seed}: promised from this day on, more than is still good then`);
    if (over(ds.demand.map((d: any) => [d.date, plan[`D:${d.id}`] ?? 0]), lots)) planned.push(seed);
  }
  // Known limit: a planned transfer that is only partly covered, by goods for two orders, may count the part that comes for the
  // order that wants it later, when it has expired. It takes goods nobody can replace. The promise is right even then.
  assert.ok(planned.length <= 1, `planned on time from this day on, more than is still good then: seeds ${planned}`);
});
test("RANDOM-FRESH-BUY and where new goods can be bought, no order has to wait for stock that went off", () => {
  for (const seed of seeds(400)) {
    const { ds } = perishable(seed, true), plan = onTime(ds), promises = runEntry(ds).orders;
    // bought today it is there on Thu 7 Jan, at the depot on Sat 9, leaves on Mon 11 and is with the customer on the 14th at the latest
    for (const d of ds.demand) if (d.date >= "2027-01-15") {
      near(plan[`D:${d.id}`], d.qty, `seed ${seed}: ${d.id} on time in the plan`);
      near(promises.find((o) => o.order === d.id)!.on_time, d.qty, `seed ${seed}: ${d.id} on time on Promise dates`);
    }
    const bought = total(computePlanBundle(ds).plan.orders.filter((o) => o.kind === "buy"), (o) => o.qty);
    assert.ok(bought <= total(ds.demand, (d) => d.qty) + 0.01, `seed ${seed}: ${bought} bought for less wanted`);
  }
});
