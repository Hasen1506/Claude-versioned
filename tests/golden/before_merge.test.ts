// The last list before the merge, 124 to 129: the plan's own orders made firm, what waits beside free goods, what doesn't keep, and what a cancelled bill leaves
// behind. Every expected value is worked out by hand in the comment above it. 4 January 2027 is a Monday, the first day of the plan.
import assert from "node:assert/strict";
import { test } from "node:test";
import { T, base, buy, lp, res } from "./fixtures.ts";
import { dice } from "./random.ts";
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
// Mon 18 Jan. All of it made firm changes nothing for the customer. Only the pumps are without their motors, and that is said.
T("LAST-124 all orders made firm as planned: the customer still has the fans on the day", [{ "SO-1": [70, "2027-01-08"] }, { "SO-1": [70, "2027-01-08"] }, ["PUMP: 60.0 of MOTOR it needs come only on 2027-01-18"]],
  () => { const ds = saved("all-made-firm"), firm = press(ds); return [answers(ds), answers(firm), partsLate(firm)]; });
// The line makes 80 a day. Of G 60 are wanted on the 5th, 6th and 7th, made the day before each. That leaves 20 a day for B on the 4th, 5th and 6th: with a day on the
// road they are at the depot in time for the 7th, 8th and 9th, as planned and made firm.
const onTime = { G0: [60, "2027-01-05"], G1: [60, "2027-01-06"], G2: [60, "2027-01-07"], B0: [20, "2027-01-07"], B1: [20, "2027-01-08"], B2: [20, "2027-01-09"] };
T("LAST-124-LINE a run spread over the free hours hands over each day's work when it is made firm too", [onTime, onTime], () => { const ds = saved("firm-as-planned"); return [answers(ds), answers(press(ds))]; });
// 100 a day from Mon 28 Dec, 200 parts in stock, 100 more on Tue 29 Dec. Wednesday's 100 have theirs: 300 on Wed 30 Dec, and no part comes late.
T("LAST-124-PART parts for the last day may come on the second", [{ SO1: [300, "2026-12-30"] }, { SO1: [300, "2026-12-30"] }, []], () => { const ds = saved("part-arrives-mid-run"), firm = press(ds); return [answers(ds), answers(firm), partsLate(firm)]; });
// The examples of the list. Nothing is late in their plans, so nothing may be when they are made firm as they stand, all of it or the first two weeks: in whole percent of what is
// wanted, as firm runs that wait for parts take the hours the others leave, and don't change places with them.
for (const name of ["cpg_fresh_dairy", "auto_tier1_ev", "apparel_omnichannel"]) T(`LAST-124 ${name}: made firm as planned nobody waits`, [0, 0, 0], () => {
  const ds = examples().find(([n]) => n === name)![1], wanted = computePlanBundle(ds).plan.kpis.independent_demand;
  return [ds, press(ds), press(ds, 14)].map((d) => Math.round((100 * lateInPlan(d)) / wanted));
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

// ---- Four levels below three finished products, five items a level, each item made from three of the next, on one machine. Nothing is in stock. Every product needs all five
// bought items in the end, and the last of them takes 18 days: Fri 22 Jan. Then a working day for each of C, B, A and the product: ready on Thu 28 Jan. The 60 orders are for
// 1,074 in all, and those wanted before the 28th are for 945: they are late, whatever is done. A plan for 60 orders is there in a moment, not after more than a minute.
test("LAST-DEEP a recipe of many levels with late parts is planned in seconds, with no more late than has to be", () => {
  const d = dice(1), day = (n: number) => new Date(Date.parse("2027-01-04") + n * 864e5).toISOString().slice(0, 10), levels = ["A", "B", "C", "D"], five = [0, 1, 2, 3, 4], made = ["X0", "X1", "X2"];
  const make = (product: string, below: string, i: number) => ({ id: `M-${product}`, location: "P", product, fixed_lead_time_days: 1, operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.01 }], components: [0, 1, 2].map((k) => ({ product: `${below}${(i + k) % 5}`, qty: 1 })) });
  const items = levels.flatMap((l) => five.map((i) => `${l}${i}`));
  const ds = base({ settings: { horizon_days: 84 }, products: [...made.map((id) => ({ id, type: "FG", price: 1000 })), ...items.map((id) => ({ id, type: id[0] === "D" ? "RM" : "SFG", price: 10 }))],
    location_products: [...made, ...items].map((product) => lp({ product })), resources: [res()],
    production_sources: [...made.map((p, i) => make(p, "A", i)), ...levels.slice(0, -1).flatMap((l, n) => five.map((i) => make(`${l}${i}`, levels[n + 1], i)))],
    purchasing_sources: five.map((i) => buy({ id: `B-D${i}`, product: `D${i}`, lead_time_days: 14 + i })),
    demand: Array.from({ length: 60 }, (_, i) => ({ id: `SO${i}`, kind: "sales_order", location: "P", product: made[i % 3], qty: d.int(10, 25), date: day(d.int(0, 27)) })) });
  const wanted = (before: string) => ds.demand.filter((x: any) => x.date < before).reduce((t: number, x: any) => t + x.qty, 0);
  assert.deepEqual([wanted("2027-01-28"), wanted("2028-01-01")], [945, 1074]);
  const from = performance.now(), late = lateInPlan(ds), took = performance.now() - from;
  assert.equal(Math.round(late), 945);
  assert.ok(took < 10_000, `planned in ${Math.round(took)} ms`);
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

// 100 motors come on Mon 18 Jan. The run that needs them, two days, is made firm for Tue 5 to Thu 7 Jan and the transfer of its fans, a day, for the 7th: the customer at the depot asked
// for them on Fri 8 Jan. Done on Wed 20 Jan at the earliest, on the road that day: there on the 21st, 13 days late. Home says so as the plan did, and both firm orders are named.
// Once the run has the Schedule's dates it is fine as it stands: only the transfer still has a day to be moved.
const waiting = () => base({ locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc" }], products: [{ id: "FAN", type: "FG", price: 100 }, { id: "MOTOR", type: "RM", price: 10 }], resources: [res()],
  location_products: [lp({ product: "FAN" }), lp({ product: "MOTOR" }), lp({ location: "DC", product: "FAN" })], lanes: [{ id: "PD", origin: "P", destination: "DC", modes: [{ mode: "road", transit_days: 1 }] }],
  production_sources: [{ id: "MK", location: "P", product: "FAN", fixed_lead_time_workdays: 2, components: [{ product: "MOTOR", qty: 1 }], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.01 }] }],
  receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "MOTOR", qty: 100, due_date: "2027-01-18" }], demand: [{ id: "SO-1", kind: "sales_order", location: "DC", product: "FAN", qty: 100, date: "2027-01-08" }] });
const named = (ds: any) => computePlanBundle(ds).plan.exceptions.filter((e) => e.code === "FIRM_PARTS_LATE").map((e) => [e.order_id, /be there on (\S+),/.exec(e.message)?.[1]]).sort();
T("NEXT-HOME what is late stays late when it is made firm, and the transfer is named too", [100, 100, [["STO-0001", "2027-01-21"], ["WO-0001", "2027-01-20"]], [["STO-0001", "2027-01-21"]]], () => {
  const late = (ds: any) => { const k = computePlanBundle(ds).plan.kpis; return k.independent_demand - k.on_time_qty; }, ds = waiting(), firm = press(ds);
  return [late(ds), late(firm), named(firm), named(applySchedule(firm).dataset)];
});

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
// The page says what became of it. A and B are on the line, B is put first: it starts on Mon 4 Jan at 06:00 instead of 08:00, still at 08:00, or not before A.
T("NEXT-142 the page says where a moved step is and when it starts", ["It starts on Mon 04 Jan 06:00.", "It still starts on Mon 04 Jan 08:00: it was not the order on this machine that held it.", "It could not go there: A still runs before it. It still starts on Mon 04 Jan 08:00."], () => {
  const lane = (list: string[], b: number): any => ({ origin: "2027-01-04", resources: [{ id: "LINE", sequence: list }], ops: [{ key: "A:10", setup_start: 6 }, { key: "B:10", setup_start: b }] }), was = lane(["A:10", "B:10"], 8), wanted = ["B:10", "A:10"];
  return [lane(wanted, 6), lane(wanted, 8), was].map((now) => outcome(was, now, "B:10", "LINE", wanted));
});
// The dates sent to the plan are the Schedule's own. Scheduled again, no more is late than when they were sent.
T("NEXT-SENT what was sent is as late as it was when it is scheduled again", [], () => examples().filter(([n]) => ["chennai_port_pumps", "kitchenware_network", "cpg_fresh_dairy", "pharma_cold_chain"].includes(n)).flatMap(([n, ds]) => {
  const was = runSchedule(ds), again = runSchedule(applySchedule(ds, { asRun: was.as_run }).dataset!);
  return again.kpis.late_qty > was.kpis.late_qty + 1e-6 ? [`${n}: ${was.kpis.late_qty} late, then ${again.kpis.late_qty}`] : [];
}));

// ---- 141: goods past their last day are nobody's, however late the customer is served already
// 30 wanted at C on Wed 6 Jan; 80 at the plant, two days from the depot, which is two days from C. Sent on Mon 4 Jan they are at the depot on the 6th
// and at C on the 8th. Good until the 8th they will do. Good until the 7th they will not: 30 are bought on the 4th, there after 24 days on Thu 28 Jan,
// at the depot on Sat 30, leave on Mon 1 Feb and are at C on Wed 3 Feb.
T("NEXT-141 a customer who waits does not get goods that go off on the way", { "2027-01-08": [0, "2027-01-08"], "2027-01-07": [30, "2027-02-03"] }, () => Object.fromEntries(["2027-01-08", "2027-01-07"].map((last) => {
  const lane = (origin: string, destination: string) => ({ id: `${origin}-${destination}`, origin, destination, modes: [{ mode: "road", transit_days: 2 }] });
  const ds = base({ settings: { horizon_days: 56 }, products: [{ id: "FG", type: "FG", price: 100, shelf_life_days: 60 }],
    location_products: [lp({ on_hand: 80 }), lp({ location: "DC" })], purchasing_sources: [buy({ lead_time_days: 24 })], lanes: [lane("P", "DC"), lane("DC", "C")],
    batches: [{ id: "B1", product: "FG", made_on: "2026-12-01", expires_on: last }], movements: [{ id: "GM-1", date: "2027-01-01", type: "opening", location: "P", product: "FG", qty: 80, batch: "B1" }],
    demand: [{ id: "SO", kind: "sales_order", location: "C", product: "FG", qty: 30, date: "2027-01-06" }] });
  return [last, [bought(ds), computePlanBundle(ds).plan.orders.find((o) => o.location === "C")!.projected_available_date]];
})));

// ---- 137: a firm run whose machine stands still on its days
// 16 units of an hour each, 8 hours a day from 06:00. Firm for Mon 11 and Tue 12 Jan, the customer wants them on Wed 13, and the machine is repaired from Mon 11 to
// Fri 15. The last 16 hours before that are Thu 7 (hour 78 of the plan) and Fri 8 Jan (until hour 110). After it they would come on Tue 19. A second run of 8
// for the 12th goes before the first or after it: Wed 6 to Fri 8 for both, from hour 54. Without the repair the run keeps its day: Mon 11 (174) and Tue 12 (206).
T("NEXT-137 it runs before the stop when it would be late after it", [[[78, 110]], [54, 110, 0], [[174, 206]]], () => {
  const ds = (stop: boolean, second = 0) => base({ settings: { capacity_constrained: true }, location_products: [lp()], production_sources: [{ id: "MK", location: "P", product: "FG", components: [], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 1 }] }],
    resources: [res({ capacity_changes: stop ? [{ valid_from: "2027-01-11", valid_to: "2027-01-15", units: 0 }] : [] })], demand: [{ id: "SO", kind: "sales_order", location: "P", product: "FG", qty: 16 + second, date: "2027-01-13" }],
    receipts: [["WO-1", 16, "2027-01-11"], ...(second ? [["WO-2", second, "2027-01-12"]] : [])].map(([id, qty, start_date]) => ({ id, kind: "production", location: "P", product: "FG", qty, source: "MK", start_date, due_date: "2027-01-12" })) });
  const ops = (x: any) => runSchedule(x).ops.map((o) => [o.setup_start, o.end]), two = runSchedule(ds(true, 8));
  return [ops(ds(true)), [Math.min(...two.ops.map((o) => o.setup_start)), Math.max(...two.ops.map((o) => o.end)), two.kpis.late_qty], ops(ds(false))];
});

// ---- 134: one machine makes the part and the product
// One line of 8 hours. A motor is 0.1 h, the fan made of it 0.04 h. The wire is ordered on Mon 4 Jan and is there 10 days later, Thu 14; motors start on Fri 15.
// The 40 of SO-1, wanted first, by the 6th and the only ones of priority 1: 4 h of motors and 1.6 h of fans, 5.6 of the 8 hours of Fri 15 Jan. The motors for later
// orders (1,140 of them, 114 h) can all wait those 1.6 hours.
T("NEXT-134 an urgent order does not wait for the parts of later ones", ["2027-01-15", 0], () => {
  const step = (h: number) => [{ seq: 10, resource: "L", setup_hours: 0, run_hours_per_unit: h }], make = (id: string, product: string, h: number, part: string) => ({ id, location: "P", product, operations: step(h), components: [{ product: part, qty: 1 }] });
  const b = computePlanBundle(base({ settings: { horizon_days: 84, capacity_constrained: true }, resources: [res({ id: "L" })],
    products: [{ id: "FG", type: "FG" }, { id: "M", type: "SFG" }, { id: "W", type: "RM" }], location_products: [lp(), lp({ product: "M" }), lp({ product: "W" })],
    production_sources: [make("MF", "FG", 0.04, "M"), make("MM", "M", 0.1, "W")], purchasing_sources: [{ id: "B", product: "W", location: "P", supplier: "SUP", lead_time_days: 10, price: 1 }],
    demand: [[40, "2027-01-06"], [320, "2027-01-18"], [280, "2027-01-22"], [280, "2027-01-29"], [260, "2027-02-05"]].map(([qty, date], i) => ({ id: `SO-${i + 1}`, kind: "sales_order", location: "P", product: "FG", qty, date, priority: i ? 5 : 1 })) }));
  const got = [...b.reqCoverage].find(([id]) => id.includes("SO-1"))![1];
  return [got.availDate, got.onTimeQty];
});

// ---- the rest of 127: as LAST-127, and 200 motors lie there, but 200 pumps are firm for Wed 6 Jan and take them that day. New motors take 28 days, to 1 Feb, so a new run
// of 200 fans cannot come before the 100 on their way: SO-1 has 50 of those on Tue 12 Jan. Pumps firm for 28 Jan leave the motors for a run now
// (200 x 0.02 h = 4 h: SO-1 on its day, Fri 8 Jan), and have the new ones on 1 Feb, 4 hours before the 5th.
T("NEXT-127 motors a firm run takes are not there for a new run", { "2027-01-06": ["2027-01-12", 0], "2027-01-28": ["2027-01-08", 0] }, () => Object.fromEntries([["2027-01-06", "2027-01-08", "2027-01-11"], ["2027-01-28", "2027-02-04", "2027-02-05"]].map(([start_date, due_date, date]) => {
  const ds = structuredClone(saved("n4-minimum-lot-open-order")), place = (product: string, on_hand: number) => ({ location: "P", product, on_hand });
  Object.assign(ds, { products: [...ds.products, { id: "PUMP", type: "FG" }], location_products: [...ds.location_products.filter((x: any) => x.product !== "MOTOR"), place("MOTOR", 200), place("PUMP", 0)],
    production_sources: [...ds.production_sources, { ...ds.production_sources[0], id: "M2", product: "PUMP" }], demand: [...ds.demand, { id: "SO-P", kind: "sales_order", location: "P", product: "PUMP", qty: 200, date }],
    receipts: [...ds.receipts, { id: "WO-1", kind: "production", location: "P", product: "PUMP", qty: 200, source: "M2", start_date, due_date }] });
  const cover = (id: string) => [...computePlanBundle(ds).reqCoverage].find(([k]) => k === `D:${id}`)![1];
  return [start_date, [cover("SO-1").availDate, cover("SO-P").lateQty]];
})));

// ---- 136: whether somebody less urgent may go first
// The part is ordered on Mon 4 Jan and is there on Wed 20. A line of 8 hours, 1 h to set up and 0.04 h a fan. SO-1: 160 for the 5th, priority 9. SO-2: 30 for the 13th,
// priority 3. SO-3: for the 20th, priority 5. The runs, in the order they were wanted: 160 (7.4 h) on Wed 20, 30 (2.2 h) on Thu 21, then SO-3's.
//   SO-3 wants 210 (9.4 h, done on Fri 22). As they stand all 400 are late: 160 x 15 + 30 x 8 + 210 x 2 = 3,060 unit-days. With Wednesday's 160 for SO-3 only its last
//   50 are late, and SO-1 waits until Fri 22: 160 x 17 + 30 x 8 + 50 x 2 = 3,060 as well. 160 fewer late, though SO-3 goes before the 30 of SO-2 (30 x 3 = 90).
//   SO-3 wants 60 (3.4 h, done on Thu 21 with the 30: 5.6 h). Now it would be 60 fewer late for the same 30 that are passed, less than 90: nobody goes first.
T("NEXT-136 a less urgent order goes first where that keeps far more on time, and not for a few", [[["2027-01-22", 160], ["2027-01-21", 30], ["2027-01-22", 50]], [["2027-01-20", 160], ["2027-01-21", 30], ["2027-01-21", 60]]], () => [210, 60].map((last) => {
  const b = computePlanBundle(base({ settings: { horizon_days: 70, capacity_constrained: true }, resources: [res({ id: "L" })],
    products: [{ id: "FG", type: "FG" }, { id: "RM", type: "RM" }], location_products: [lp(), lp({ product: "RM" })],
    production_sources: [{ id: "MF", location: "P", product: "FG", operations: [{ seq: 10, resource: "L", setup_hours: 1, run_hours_per_unit: 0.04 }], components: [{ product: "RM", qty: 1 }] }],
    purchasing_sources: [{ id: "B", product: "RM", location: "P", supplier: "SUP", lead_time_days: 16, price: 1 }],
    demand: [[160, "2027-01-05", 9], [30, "2027-01-13", 3], [last, "2027-01-20", 5]].map(([qty, date, priority], i) => ({ id: `SO-${i + 1}`, kind: "sales_order", location: "P", product: "FG", qty, date, priority })) }));
  return [1, 2, 3].map((n) => { const c = [...b.reqCoverage].find(([id]) => id.includes(`SO-${n}`))![1]; return [c.availDate, c.lateQty]; });
}));
