// The last list before the merge, 124 to 129: the plan's own orders made firm, what waits beside free goods, what doesn't keep, and what a cancelled bill leaves
// behind. Every expected value is worked out by hand in the comment above it. 4 January 2027 is a Monday, the first day of the plan.
import assert from "node:assert/strict";
import { test } from "node:test";
import { T, base, buy, lp, res } from "./fixtures.ts";
import { dice, workshop } from "./random.ts";
import { answers, examples, lateInPlan, saved } from "./cases.ts";
import { purchasingAction } from "../../server/engine/buying.ts";
import { buildAccountingView } from "../../server/engine/commercial.ts";
import { computePlanBundle } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { firmOrders } from "../../server/engine/orders.ts";
import { applySchedule, runSchedule } from "../../server/engine/schedule.ts";
import { buildSalesView } from "../../server/engine/selling.ts";
import { outcome } from "../../scp/web/src/pages/schedule/shared.ts";

const press = (ds: any, days = 9999): any => firmOrders(ds, { within_days: days, plan_sha256: computePlanBundle(ds).plan.firming_sha256 }).dataset!; // "Make orders firm", nothing changed
const partsLate = (ds: any) => computePlanBundle(ds).plan.exceptions.filter((e) => e.code === "FIRM_PARTS_LATE").map((e) => `${e.product}: ${e.message.split(": ")[1].split(". ")[0]}`);
const bought = (ds: any) => computePlanBundle(ds).plan.orders.filter((o) => o.kind === "buy").reduce((t, o) => t + o.qty, 0);

// ---- 124: 70 motors are in stock: 70 fans, ready for the customer on Fri 8 Jan. The 60 pumps are only for the reserve, their motors take 14 days and come on
// Mon 18 Jan, and the plan dates the pumps then. All of it made firm changes nothing for the customer, and no firm run is there before its parts.
T("LAST-124 all orders made firm as planned: the customer still has the fans on the day", [{ "SO-1": [70, "2027-01-08"] }, { "SO-1": [70, "2027-01-08"] }, []],
  () => { const ds = saved("all-made-firm"), firm = press(ds); return [answers(ds), answers(firm), partsLate(firm)]; });
// The line makes 80 a day. Of G 60 are wanted on the 5th, 6th and 7th, made the day before each. That leaves 20 a day for B on the 4th, 5th and 6th: with a day on the
// road they are at the depot in time for the 7th, 8th and 9th, as planned and made firm.
const onTime = { G0: [60, "2027-01-05"], G1: [60, "2027-01-06"], G2: [60, "2027-01-07"], B0: [20, "2027-01-07"], B1: [20, "2027-01-08"], B2: [20, "2027-01-09"] };
T("LAST-124-LINE a run spread over the free hours hands over each day's work when it is made firm too", [onTime, onTime], () => { const ds = saved("firm-as-planned"); return [answers(ds), answers(press(ds))]; });
// 100 a day from Mon 28 Dec, 200 parts in stock, 100 more on Tue 29 Dec. Wednesday's 100 have theirs: 300 on Wed 30 Dec, and no part comes late.
T("LAST-124-PART parts for the last day may come on the second", [{ SO1: [300, "2026-12-30"] }, { SO1: [300, "2026-12-30"] }, []], () => { const ds = saved("part-arrives-mid-run"), firm = press(ds); return [answers(ds), answers(firm), partsLate(firm)]; });
// The examples of the list: made firm as they stand, nobody is late who was in time in the plan. All of it, or the first two weeks. (The car parts have a shipment that
// is short of goods: decided for 7 Nov, it goes before what is wanted at the plant from the 9th on. So there only the first two weeks change nothing.)
for (const [name, ...days] of [["cpg_fresh_dairy", 9999, 14], ["auto_tier1_ev", 14], ["apparel_omnichannel", 9999, 14]] as [string, ...number[]][]) T(`LAST-124 ${name}: made firm as planned nobody waits`, days.map(() => 0), () => {
  const ds = examples().find(([n]) => n === name)![1], was = lateInPlan(ds);
  return days.map((n) => Math.round(Math.max(0, lateInPlan(press(ds, n)) - was)));
});

// ---- 125: 100 fans come on Thu 7 Jan and 50 are kept in reserve. 60 go out on Wed 13 Jan, on time, and leave 40; SO-2 takes 10 in February. To have the 50 again
// 20 have to be made, of 20 motors.
T("LAST-125 what is there goes to a customer before it fills the reserve", [{ "SO-1": [60, "2027-01-13"], "SO-2": [10, "2027-02-13"] }, 20], () => { const ds = saved("n1-below-safety-stock-made-here"); return [answers(ds), bought(ds)]; });

// ---- 126: 100 fruit come on Mon 18 Jan and keep for 30 days, to 17 Feb. SO-0 wants 10 yogurts on 7 Jan: they are made on the 18th. The 80 of 12 Feb are made while
// the fruit is good. 90 of the 100 are used, nothing is bought.
T("LAST-126 what doesn't keep is good from the day it comes, not the day it is wished for", [{ "SO-0": [0, "2027-01-18"], "SO-1": [80, "2027-02-12"] }, 0], () => { const ds = saved("n2-shelf-life-from-wished-day"); return [answers(ds), bought(ds)]; });
// The firm transfer brings 80 to the depot on Wed 6 Jan: 50 for SO-1 on the 18th and 30 for the reserve. Fans keep for 27 days, so they are good on the 18th.
// The 80 forecast at the store on the 25th are made for it: there is time and 1,000 motors.
T("LAST-126-FIRM a transfer made firm as planned leaves its customer on time", { "SO-1": [50, "2027-01-18"], "FC-1": [80, "2027-01-25"] }, () => answers(saved("n5-after-firm")));

// ---- 127: SO-1 wants 50 on Fri 8 Jan, 100 come on Tue 12 Jan. A new run has to be of 200 and its motors take 28 days, to 1 Feb. So SO-1 has 50 of the
// 100 on the 12th; the other 50 and the run are there for the 100 of 5 Feb.
T("LAST-127 a new run is no reason to wait when its parts come after the goods on their way", { "SO-1": [0, "2027-01-12"], "SO-2": [100, "2027-02-05"] }, () => answers(saved("n4-minimum-lot-open-order")));

// The books: in stock (1400), received and not billed (2110, owed is negative) and price differences (5220).
const inBooks = (ds: any) => { const v = buildAccountingView(ds); return [v.checks.filter((c) => !c.ok).map((c) => c.what), ...["1400", "2110", "5220"].map((a) => Math.round((v.balances.find((b) => b.account === a)?.balance ?? 0) * 100) / 100)]; };
const supplier = (ds: any, r: object) => { const x = purchasingAction(ds, r as never); if (!x.report.ok) throw new Error(x.report.message); return x.dataset as any; };
const post = (ds: any, r: object) => { const x = postActual(ds, r as never); if (!x.report.ok) throw new Error(x.report.message); return x.dataset as any; };

// ---- 128: kept by the app as it was before. 20 at 100 come on 4 Nov and are billed on the 5th without the delivery. On the 6th the bill is cancelled and entered again with 400
// of delivery: the 20 have cost 2,400, all of it still in stock, nothing is left to bill and nothing is a price difference. Opened, and nothing posted.
T("LAST-128 a bill cancelled and entered again on one day, before the update: the stock is worth what it was", [[], 2400, 0, 0], () => inBooks(saved("bill-again-same-day")));
// 20 of 40 at 100 come on Mon 4 Jan, and are billed at 100 on Wed the 6th: 2,000, kept as it was before the update. Then the other 20 are billed at 120, ahead of the goods. That
// bill is for the 20 that are not here: what is here stays at 2,000, and 2,400 is billed for goods still to come.
T("LAST-128-NEXT a new bill comes after those that were there", [[], 2000, 2400, 0], () => {
  const ds0 = base({ location_products: [lp({ unit_cost: 100 })], purchasing_sources: [buy({ price: 100 })], receipts: [{ id: "PO1", kind: "purchase", source: "PU", location: "P", product: "FG", qty: 40, due_date: "2027-01-08", price: 100 }] });
  const bill = (ds: any, date: string, price: number) => supplier(ds, { action: "enter_invoice", date, tax: 0, lines: [{ id: "PO1", qty: 20, price }] });
  const one = bill(post(ds0, { action: "receive", order: "PO1", qty: 20, date: "2027-01-04" }), "2027-01-06", 100);
  delete one.supplier_invoices[0].booked_after;
  return inBooks(bill(one, "2027-01-06", 120));
});

// ---- 129: 20 at 100 are billed at 200 by mistake, and moved to the depot at 200. The bill is cancelled: the 20 at the depot cost 2,000, and 2,000 is received and not billed. The
// 2,000 too much were never owed: no price difference is left.
const cancelled = (name: string) => inBooks(supplier(saved(name), { action: "cancel_invoice", po: "SI-00001", date: "2026-11-09" }));
T("LAST-129 a wrong bill cancelled takes its price off goods that have moved on", [[], 2000, -2000, 0], () => cancelled("wrong-bill-goods-moved"));
// 20 at 100 billed; the right bill, with 400 of delivery, is entered before the first is cancelled. What is left is one bill of 2,400 for 20 that are here.
T("LAST-129-RIGHT the right bill entered first counts once the wrong one is cancelled", [[], 2400, 0, 0], () => cancelled("right-bill-before-cancelling"));
// 10 come at 100 and are billed at 200. 4 go back to the supplier, the bill is cancelled, and the return is taken back: 10 are here at 100, and all 1,000 still to be billed.
T("LAST-129-BACK a return taken back after its bill was cancelled leaves all of it to be billed", [[], 1000, -1000, 0], () => {
  const day = "2027-01-04", ds0 = base({ location_products: [lp({ unit_cost: 100 })], purchasing_sources: [buy({ price: 100 })], receipts: [{ id: "PO1", kind: "purchase", source: "PU", location: "P", product: "FG", qty: 10, due_date: day, price: 100 }] });
  const billed = supplier(post(ds0, { action: "receive", order: "PO1", qty: 10, date: day }), { action: "enter_invoice", date: day, tax: 0, lines: [{ id: "PO1", qty: 10, price: 200 }] });
  const back = supplier(billed, { action: "return_goods", date: day, lines: [{ id: "PO1", qty: 4 }], stock_type: "unrestricted", replace: false, note: "wrong size" });
  const off = supplier(back, { action: "cancel_invoice", po: billed.supplier_invoices[0].id, date: day });
  return inBooks(post(off, { action: "reverse", movement: back.movements.at(-1).id, date: day }));
});

// ---- Four levels below three finished products, five items a level, each item made from three of the next, on one machine. Nothing is in stock. The last bought item takes
// 18 days: Fri 22 Jan. One product takes 1 + 3 + 9 + 27 = 40 pieces of 0.01 h, so the 60 orders for 1,074 are 429.6 hours: 53.7 days of 8 hours. From Fri 22 Jan the 54th
// working day is Wed 7 Apr (1 + 5 in January, 20 in February, 23 in March, 5 in April): nobody has to wait longer than that. A plan for 60 orders is there in a moment.
test("LAST-DEEP a recipe of many levels with late parts is planned in seconds, and nobody waits longer than all the work takes", () => {
  const d = dice(1), day = (n: number) => new Date(Date.parse("2027-01-04") + n * 864e5).toISOString().slice(0, 10), levels = ["A", "B", "C", "D"], five = [0, 1, 2, 3, 4], made = ["X0", "X1", "X2"];
  const make = (product: string, below: string, i: number) => ({ id: `M-${product}`, location: "P", product, fixed_lead_time_days: 1, operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.01 }], components: [0, 1, 2].map((k) => ({ product: `${below}${(i + k) % 5}`, qty: 1 })) });
  const items = levels.flatMap((l) => five.map((i) => `${l}${i}`));
  const ds = base({ settings: { horizon_days: 120 }, products: [...made.map((id) => ({ id, type: "FG", price: 1000 })), ...items.map((id) => ({ id, type: id[0] === "D" ? "RM" : "SFG", price: 10 }))],
    location_products: [...made, ...items].map((product) => lp({ product })), resources: [res()],
    production_sources: [...made.map((p, i) => make(p, "A", i)), ...levels.slice(0, -1).flatMap((l, n) => five.map((i) => make(`${l}${i}`, levels[n + 1], i)))],
    purchasing_sources: five.map((i) => buy({ id: `B-D${i}`, product: `D${i}`, lead_time_days: 14 + i })),
    demand: Array.from({ length: 60 }, (_, i) => ({ id: `SO${i}`, kind: "sales_order", location: "P", product: made[i % 3], qty: d.int(10, 25), date: day(d.int(0, 27)) })) });
  assert.equal(ds.demand.reduce((t: number, x: any) => t + x.qty, 0), 1074);
  const from = performance.now(), b = computePlanBundle(ds), took = performance.now() - from, last = b.requirements.filter((r) => r.kind === "sales_order").map((r) => b.reqCoverage.get(r.id)!.availDate).sort().at(-1)!;
  assert.ok(last <= "2027-04-08", `the last one has it on ${last}`); // made on the 7th, there the next morning at the latest
  assert.ok(took < 3_000, `planned in ${Math.round(took)} ms`);
});

// ==== After the merge: the rest of the list, 134 to 145, and what was found beside it ================================================================================
// 11 castings at 100 come on Mon 4 Jan: 1,100 in stock, not billed. One of them is billed at 120 with 40 of delivery on the 5th (160, so 60 more in stock: 1,160 and 1,000 not billed) and
// that bill is cancelled on the 6th: 1,100 and 1,100 again. That is how the books of the 6th stand, kept before the update. The right bill, 11 at 95 in all 1,045, is entered on the 12th:
// from then the stock is 1,045 and nothing is left to bill. The books of the 6th stay.
T("NEXT-BOOKS-UPDATE the first bill after the update leaves the days before it alone", [[1100, -1100], [1100, -1100], [1045, 0]], () => {
  const ds0 = base({ location_products: [lp({ unit_cost: 100 })], purchasing_sources: [buy({ price: 100 })], receipts: [{ id: "PO1", kind: "purchase", source: "PU", location: "P", product: "FG", qty: 11, due_date: "2027-01-04", price: 100 }] });
  const until = (ds: any, to?: string) => ["1400", "2110"].map((a) => Math.round((buildAccountingView(ds, undefined, to).balances.find((b) => b.account === a)?.balance ?? 0) * 100) / 100);
  const bill = (ds: any, date: string, r: object) => supplier({ ...ds, settings: { ...ds.settings, planning_start: date } }, { action: "enter_invoice", date, tax: 0, ...r });
  const wrong = supplier(bill(post(ds0, { action: "receive", order: "PO1", qty: 11, date: "2027-01-04" }), "2027-01-05", { delivery_costs: 40, lines: [{ id: "PO1", qty: 1, price: 120 }] }), { action: "cancel_invoice", po: "SI-00001", date: "2027-01-06" });
  const kept = { ...wrong, supplier_invoices: wrong.supplier_invoices.map(({ booked_after: _, booked_on: __, cancelled_entry: ___, ...i }: any) => i) }, now = bill(kept, "2027-01-12", { lines: [{ id: "PO1", qty: 11, price: 95 }] });
  return [until(kept, "2027-01-06"), until(now, "2027-01-06"), until(now)];
});

// ---- the day of the update itself. 12 castings at 100 come on Mon 4 Jan: 1,200. They are billed at 130 on the 5th, wrongly: 1,560. On the 6th that bill is cancelled, 1,200 again, and
// the app is updated. The right bill, 12 at 120, comes in on the same 6th: 1,440, all of it in stock. Then, still on the 6th, all 12 go to the shop. They cost what was paid for them:
// 1,440, with nothing left in stock, nothing to bill and no price difference. Sold before the update instead, the books of that day have them going out ahead of the cancellation, and that
// stays: at 1,560, less the 360 of the wrong bill, and with the 240 of the right one. The 120 too much are taken off as a price difference (5220): 1,440 in all.
T("BOOKS-UPDATE-DAY a bill entered on the day of the update is in the stock before goods sold after it", [[0, 0, 1440, 0], [0, 0, 1560, -120]], () => [false, true].map((before) => {
  const ds0 = base({ location_products: [lp({ unit_cost: 100 })], purchasing_sources: [buy({ price: 100 })], receipts: [{ id: "PO1", kind: "purchase", source: "PU", location: "P", product: "FG", qty: 12, due_date: "2027-01-04", price: 100 }],
    locations: [{ id: "P", type: "plant" }, { id: "SUP", type: "supplier" }, { id: "C", type: "customer" }], demand: [{ id: "SO1", kind: "sales_order", location: "C", product: "FG", qty: 12, date: "2027-01-08" }], lanes: [{ id: "PC", origin: "P", destination: "C", modes: [{ mode: "road", transit_days: 1 }] }] });
  const bill = (ds: any, date: string, price: number) => supplier({ ...ds, settings: { ...ds.settings, planning_start: date } }, { action: "enter_invoice", date, tax: 0, lines: [{ id: "PO1", qty: 12, price }] });
  const sell = (ds: any) => post(ds, { action: "deliver", order: "SO1", ship_from: "P", qty: 12, date: "2027-01-06" });
  const wrong = supplier(bill(post(ds0, { action: "receive", order: "PO1", qty: 12, date: "2027-01-04" }), "2027-01-05", 130), { action: "cancel_invoice", po: "SI-00001", date: "2027-01-06" }), old = before ? sell(wrong) : wrong;
  const kept = { ...old, supplier_invoices: old.supplier_invoices.map(({ booked_after: _, booked_on: __, cancelled_entry: ___, ...i }: any) => i) }, right = bill(kept, "2027-01-06", 120), all = before ? right : sell(right);
  return ["1400", "2110", "5100", "5220"].map((a) => Math.round((buildAccountingView(all).balances.find((b) => b.account === a)?.balance ?? 0) * 100) / 100);
}));

// ---- 138: SO-1 is due at the depot itself on Fri 8 Jan, two days on the road from the factory. It is picked up at the depot, from the 30 there, on the 8th; on the list for three
// days ahead it stands from Tue 5 Jan on, not on the 4th. SO-2 goes to a customer a day from the depot: it leaves there on the 7th for the 8th, so it stands on the list on the 4th already.
T("NEXT-138 an order due at a depot leaves from the depot on its day, not from the factory before it", [[["SO-2", "DC", "2027-01-07", 10]], [["SO-2", "DC", "2027-01-07", 10], ["SO-1", "DC", "2027-01-08", 20]]], () => {
  const ds = base({ locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc" }, { id: "C", type: "customer" }], location_products: [lp({ on_hand: 500 }), lp({ location: "DC", on_hand: 30 })],
    lanes: [{ id: "PD", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 2 }] }, { id: "DC-C", origin: "DC", destination: "C", modes: [{ mode: "road", transit_days: 1 }] }],
    demand: [{ id: "SO-1", kind: "sales_order", location: "DC", product: "FG", qty: 20, date: "2027-01-08" }, { id: "SO-2", kind: "sales_order", location: "C", product: "FG", qty: 10, date: "2027-01-08" }] });
  return ["2027-01-04", "2027-01-05"].map((day) => buildSalesView(ds, day).to_deliver.map((t) => [t.order, t.ship_from, t.ship_date, t.available]));
});

// ---- 142: a step moved on the Schedule goes where it is put. The lists of the other machines, sent along as they were, don't keep it back: a run goes over all its machines in one turn.
T("NEXT-142 a step dragged to another place in its machine's list is in that place", [], () => {
  const wrong: string[] = [];
  for (const name of ["chennai_port_pumps", "kitchenware_network", "auto_tier1_ev", "semicon_electronics"]) {
    const ds = examples().find(([n]) => n === name)![1], was = runSchedule(ds), sequence = Object.fromEntries(was.resources.map((r) => [r.id, r.sequence]));
    for (const [machine, list] of Object.entries(sequence).filter(([, l]) => l.length > 2)) for (const [from, to] of [[0, 2], [list.length - 1, 0], [1, list.length - 1]]) {
      const wanted = list.filter((_, i) => i !== from);
      wanted.splice(to, 0, list[from]);
      const now = runSchedule(ds, { sequence: { ...sequence, [machine]: wanted }, hold: was.holds, asRun: was.as_run });
      if (now.resources.find((r) => r.id === machine)!.sequence.join() !== wanted.join()) wrong.push(`${name} ${list[from]} to place ${to + 1} on ${machine}`);
    }
  }
  return wrong;
});
// The page says what became of it, and why. A and B are on the line, B is put first: it starts on Mon 4 Jan at 06:00 instead of 08:00; still at 08:00 for its parts
// come then, or it is released then, or C is on the machine until then; or not before A, that makes its parts, or what goes into the C they are made from.
T("NEXT-142 the page says where a moved step is and when it starts", [
  "It starts on Mon 04 Jan 06:00.", "It still starts on Mon 04 Jan 08:00: its parts are not all there before Mon 04 Jan 08:00.", "It still starts on Mon 04 Jan 08:00: it is not released before Mon 04 Jan 08:00.", "It still starts on Mon 04 Jan 08:00, after C on the same machine.",
  "It could not go there: A makes parts of B and has to run before it. It still starts on Mon 04 Jan 08:00.", "It could not go there: A makes what goes into the parts of B and has to run before it. It still starts on Mon 04 Jan 08:00.",
], () => {
  const op = (order: string, setup_start: number, end: number) => ({ key: `${order}:10`, order, seq: 10, resource: "LINE", unit: 0, setup_start, end }), run = (id: string, made_from: string[], release = 0, parts_ready = 0) => ({ id, made_from, release, parts_ready, hold: null });
  const lane = (list: string[], b: number, orders = [run("A", []), run("B", [])], more: object[] = []): any => ({ origin: "2027-01-04", resources: [{ id: "LINE", sequence: list }], ops: [list.indexOf("A:10") < list.indexOf("B:10") ? op("A", 6, 8) : op("A", b + 2, b + 4), op("B", b, b + 2), ...more], orders }), was = lane(["A:10", "B:10"], 8), wanted = ["B:10", "A:10"];
  return [lane(wanted, 6), lane(wanted, 8, [run("B", [], 6, 8)]), lane(wanted, 8, [run("B", [], 8, 8)]), lane(["C:10", ...wanted], 8, [run("B", [], 6, 6)], [op("C", 6, 8)]), lane(["A:10", "B:10"], 8, [run("A", []), run("B", ["A"])]), lane(["A:10", "B:10"], 8, [run("A", []), run("C", ["A"]), run("B", ["C"])])]
    .map((now) => outcome(was, now, "B:10", "LINE", wanted));
});
// Five runs of S share line L: 01, 02, 03, 04, 05. 05 is put second, before 02. Nothing they need is made on another line, so it is second. A run on the
// other line that could have the goods of 02 sooner than its own took 02 ahead of it, and 05 came third.
T("NEXT-142 a run is not taken ahead of the one that was put before it", ["MO-0004-01:10", "MO-0004-05:10", "MO-0004-02:10", "MO-0004-03:10", "MO-0004-04:10"], () => {
  const ds = workshop(70), was = runSchedule(ds), sequence = Object.fromEntries(was.resources.map((r) => [r.id, r.sequence])), rest = sequence.L.filter((k) => k !== "MO-0004-05:10");
  return runSchedule(ds, { sequence: { ...sequence, L: [rest[0], "MO-0004-05:10", ...rest.slice(1)] }, hold: was.holds, asRun: was.as_run }).resources.find((r) => r.id === "L")!.sequence.slice(0, 5);
});
// Every step of 30 workshops, put in some place of the machines it can run on: it is there, or the page names the run that makes its parts, or that is made of it.
T("NEXT-142 a step that is not where it was put is kept from it by a run it is made from or goes into, and the page says which", [], () => {
  const wrong: string[] = [];
  let kept = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const ds = workshop(seed), was = runSchedule(ds), sequence = Object.fromEntries(was.resources.map((r) => [r.id, r.sequence])), d = dice(seed);
    for (const o of was.ops) for (const to of [o.resource, ...o.machines.filter((m) => m !== o.resource)]) {
      const all = { ...sequence, [o.resource]: sequence[o.resource].filter((k) => k !== o.key) }, wanted = [...all[to]], at = d.int(0, wanted.length);
      wanted.splice(at, 0, o.key);
      const now = runSchedule(ds, { sequence: { ...all, [to]: wanted }, hold: was.holds, asRun: was.as_run }), got = now.resources.find((r) => r.id === to)!.sequence, says = outcome(was, now, o.key, to, wanted);
      if (got.join() === wanted.join()) { if (/could not/.test(says)) wrong.push(`${seed} ${o.key} to place ${at + 1}: ${says}`); continue; }
      kept++;
      const m = /^It could not go there: (\S+) makes (?:parts of|what goes into the parts of) (\S+) and has to run before it\./.exec(says), of = new Map(now.orders.map((x) => [x.id, x.made_from]));
      const into = (id: string): string[] => (of.get(id) ?? []).flatMap((x) => [x, ...into(x)]);
      if (!m || !into(m[2]).includes(m[1]) || !m.slice(1).includes(o.order)) wrong.push(`${seed} ${o.key} to place ${at + 1}: ${says}`);
    }
  }
  return kept > 20 ? wrong : [`only ${kept} were kept from their place`];
});
// The dates sent to the plan are the Schedule's own. Scheduled again, no more is late than when they were sent.
T("NEXT-SENT what was sent is as late as it was when it is scheduled again", [], () => examples().filter(([n]) => ["chennai_port_pumps", "kitchenware_network", "cpg_fresh_dairy", "pharma_cold_chain"].includes(n)).flatMap(([n, ds]) => {
  const was = runSchedule(ds), again = runSchedule(applySchedule(ds, { asRun: was.as_run }).dataset!);
  return again.kpis.late_qty > was.kpis.late_qty + 1e-6 ? [`${n}: ${was.kpis.late_qty} late, then ${again.kpis.late_qty}`] : [];
}));
