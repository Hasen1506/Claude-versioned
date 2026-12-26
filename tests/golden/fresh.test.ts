// Goods with a last day of use, and orders whose day has gone by: what may be promised, and what the plan makes for it.
// Every number is worked out by hand in the comment above it. 4 January 2027 is a Monday, the first day of the plan.
import { computePlanBundle } from "../../server/engine/core.ts";
import { postActual, rollForward } from "../../server/engine/execution.ts";
import { runEntry } from "../../server/engine/promise/run.ts";
import { createQmLot, recordQmDecision } from "../../server/engine/quality.ts";
import { lotsAt } from "../../server/engine/stocklots.ts";
import { base, buy, dem, lp, T } from "./fixtures.ts";

const truck = (origin: string, destination: string, transit_days: number) => ({ id: `${origin}-${destination}`, origin, destination, products: ["FG"], modes: [{ mode: "truck", transit_days }] });
/** 300 of one batch at P, good until `last`; from P to the depot and to the customer in two days each. */
const batch = (last: string, demand: any[], o: any = {}) => base({ products: [{ id: "FG", type: "FG", price: 100, shelf_life_days: 60 }], location_products: [lp({ on_hand: 300 }), lp({ location: "DC" })],
  batches: [{ id: "B1", product: "FG", made_on: "2026-12-01", expires_on: last }], movements: [{ id: "GM-00001", date: "2027-01-01", type: "opening", location: "P", product: "FG", qty: 300, batch: "B1" }],
  lanes: [truck("P", "C", 2), truck("P", "DC", 2)], demand, ...o });
/** Per order: its status, and its lines by the day the customer has them. */
const promised = (ds: any) => Object.fromEntries(runEntry(ds).orders.map((o) => [o.order, [o.status, o.lines.map((l) => [l.date, l.qty])]]));
/** What the plan orders new, by the day it is there. */
const bought = (ds: any) => computePlanBundle(ds).plan.orders.filter((o) => o.kind === "buy").map((o) => [o.available_date, o.qty]);
const toC = (qty: number, date: string, id = "S") => dem(qty, date, { id, location: "C" });

// ---- 19: good until Tue 5 Jan, two days on the road, wanted on Wed 6 Jan. It leaves on the 4th and would arrive a day after its last day.
T("FRESH-01 goods that would expire on the way are not promised", { S: ["unconfirmed", []] }, () => promised(batch("2027-01-05", [toC(100, "2027-01-06")])));
// Good until the 6th, it is still good on the day it arrives.
T("FRESH-01-GOOD goods still good on arrival are", { S: ["on_time", [["2027-01-06", 100]]] }, () => promised(batch("2027-01-06", [toC(100, "2027-01-06")])));
// The plan buys the 100 for the customer: ordered today they are at P on the 11th (7 days). The 300 serve nobody and are not counted on.
const shop = { purchasing_sources: [buy()] };
T("FRESH-02 the plan buys new goods for them", [[["2027-01-11", 100]], { S: ["late", [["2027-01-13", 100]]] }], () => { const ds = batch("2027-01-05", [toC(100, "2027-01-06")], shop); return [bought(ds), promised(ds)]; });
// The customer 2 days away wants 100 on the 6th, the shop at the gate 300 on the 5th. The gate can have all 300, which are still good then,
// so only the 100 for the customer are bought.
T("FRESH-03 what can't travel still serves someone nearer", [[["2027-01-11", 100]], { S: ["late", [["2027-01-13", 100]]], GATE: ["on_time", [["2027-01-05", 300]]] }],
  () => { const ds = batch("2027-01-05", [toC(100, "2027-01-06"), dem(300, "2027-01-05", { id: "GATE" })], shop); return [bought(ds), promised(ds)]; });

// Through the depot: good until Fri 8 Jan. Order A wants 100 at the depot on the 6th: they leave on the 4th and are good. Order B wants 100
// there on Tue 12 Jan: that batch is four days past its last day by then, whatever day it was moved. New goods: bought by Fri 8 Jan is not
// possible (7 days: the 11th), so they leave on the 11th and are there on the 13th, a day late.
const A = dem(100, "2027-01-06", { id: "A", location: "DC" }), B = dem(100, "2027-01-12", { id: "B", location: "DC" });
T("FRESH-04 a batch keeps its last day when it is moved to a depot", [[["2027-01-11", 100]], { A: ["on_time", [["2027-01-06", 100]]], B: ["late", [["2027-01-13", 100]]] }],
  () => { const ds = batch("2027-01-08", [A, B], shop); return [bought(ds), promised(ds)]; });
// A firm transfer of 300 is on the road with that batch, due on the 6th. The same: it serves A, not B.
const road = { receipts: [{ id: "TO-1", kind: "transfer", location: "DC", product: "FG", qty: 300, due_date: "2027-01-06", source: "P-DC" }], location_products: [lp(), lp({ location: "DC" })],
  movements: [{ id: "GM-00001", date: "2027-01-01", type: "opening", location: "P", product: "FG", qty: 300, batch: "B1" }, { id: "GM-00002", date: "2027-01-03", type: "transfer_out", location: "P", product: "FG", qty: 300, batch: "B1", reference: "TO-1" }] };
T("FRESH-05 nor is it renewed on the road", { A: ["on_time", [["2027-01-06", 100]]], B: ["unconfirmed", []] }, () => promised(batch("2027-01-08", [A, B], road)));
// On from the depot to the customer, two days more: good until the 8th, wanted on Sat 9 Jan. P to the depot 5-7, on to the customer 7-9: one day
// past its last day. Wanted on the 8th it is good.
const onward = (date: string) => batch("2027-01-08", [toC(100, date)], { lanes: [truck("P", "DC", 2), truck("DC", "C", 2)] });
T("FRESH-06 the last day is checked at the end of the whole way", [{ S: ["unconfirmed", []] }, { S: ["on_time", [["2027-01-08", 100]]] }], () => [promised(onward("2027-01-09")), promised(onward("2027-01-08"))]);

// ---- 17: 30 promised from stock for Tue 5 Jan and never shipped. The new week starts on Mon 11 Jan: at the gate they can be had that day, six
// days late. A customer two days away was to have them on the 6th; what leaves on the 11th is there on the 13th.
const kept = (o: any, ship_date: string, date: string, day = "2027-01-11") => rollForward(base({ location_products: [lp({ on_hand: 300 })], lanes: [truck("P", "C", 2)], demand: [o],
  confirmations: [{ order: "S", ship_from: "P", ship_date, date, qty: 30, method: "atp" }] }) as any, day).dataset;
T("FRESH-07 an order past its date is late, and promised from today", { S: ["late", [["2027-01-11", 30]]] }, () => promised(kept(dem(30, "2027-01-05", { id: "S" }), "2027-01-05", "2027-01-05")));
T("FRESH-07-ROAD the days on the road are counted from today too", { S: ["late", [["2027-01-13", 30]]] }, () => promised(kept(toC(30, "2027-01-06"), "2027-01-04", "2027-01-06")));
// Promised for the 12th to leave on the 10th; not gone by the 11th, it comes on the 13th: late, though the 12th is still ahead.
T("FRESH-07-LEFT nor can it still arrive on the day when it should have left", { S: ["late", [["2027-01-13", 30]]] }, () => promised(kept(toC(30, "2027-01-12"), "2027-01-10", "2027-01-12")));

// ---- 20: the 300 are held for a check and all of them go to rework on Mon 4 Jan, ready the same day. It is the same batch, good until the 5th:
// an order for the 5th can have them, one for the 20th can't, and the plan buys 100 for that one (7 days: ordered on the 13th).
const rework = (ds: any, qty = 300, batch?: string) => {
  const lot = createQmLot(ds, { location: "P", product: "FG", qty, batch, date: "2027-01-04" } as any).dataset! as any;
  return recordQmDecision(lot, { lot_id: lot.quality_lots[0].id, rework_qty: qty, rework_ready: "2027-01-04", date: "2027-01-04" } as any).dataset! as any;
};
const early = dem(100, "2027-01-05", { id: "E" }), later = dem(100, "2027-01-20", { id: "L" });
T("FRESH-08 rework does not renew the last day of use", { E: ["on_time", [["2027-01-05", 100]]], L: ["unconfirmed", []] }, () => promised(rework(batch("2027-01-05", [early, later]))));
T("FRESH-08-BUY so new goods are bought for whoever wants them later", [["2027-01-20", 100]], () => bought(rework(batch("2027-01-05", [early, later], shop))));
// The same for goods whose date comes from their maker, with no shelf life of our own.
T("FRESH-08-DATED nor that of goods dated by their maker", { E: ["on_time", [["2027-01-05", 100]]], L: ["unconfirmed", []] },
  () => promised(rework(batch("2027-01-05", [early, later], { products: [{ id: "FG", type: "FG", price: 100, batches: true }] }))));
// Two batches of 100, B1 until the 5th and B2 until the 30th. 60 of B2 are reworked: when they are ready, it is 60 of B2 that are free again. The 40 of
// B2 left and those 60 serve the order for 100 on the 20th.
const two = (o: any = {}) => batch("2027-01-05", [later], { location_products: [lp({ on_hand: 200 })], batches: [{ id: "B1", product: "FG", made_on: "2026-12-01", expires_on: "2027-01-05" }, { id: "B2", product: "FG", made_on: "2026-12-20", expires_on: "2027-01-30" }],
  movements: ["B1", "B2"].map((b, i) => ({ id: `GM-0000${i}`, date: "2027-01-01", type: "opening", location: "P", product: "FG", qty: 100, batch: b })), ...o });
T("FRESH-09 the batch that was reworked is the one that comes back", [{ L: ["on_time", [["2027-01-20", 100]]] }, [["B1", "unrestricted", 100], ["B2", "unrestricted", 100]]], () => {
  const ds = rework(two(), 60, "B2");
  const back = postActual(ds, { action: "receive", order: ds.receipts[0].id, qty: 60, date: "2027-01-04" } as any).dataset! as any;
  return [promised(ds), lotsAt(back, "P", "FG", "2027-01-04").map((l) => [l.batch, l.stock_type, l.qty])];
});
// 100 leave on the 4th for the customer two days away. B1 would arrive a day after its last day, so B2 is picked, though B1 expires first.
// The shop at the gate takes its 100 the same day: B1, the first to expire.
T("FRESH-10 a delivery takes the first to expire that is still good on arrival", [["B2", 100], ["B1", 100]], () => [toC(100, "2027-01-06"), dem(100, "2027-01-04", { id: "S" })].map((o) => {
  const left = postActual(two({ demand: [o] }), { action: "deliver", order: "S", qty: 100, date: "2027-01-04", ship_from: "P" } as any).dataset! as any, m = left.movements.at(-1);
  return [m.batch, m.qty];
}));
