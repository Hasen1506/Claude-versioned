// The week moves on and back: what the forecast, the plan and the accuracy say then. The working stands above each case.
import assert from "node:assert/strict";
import test from "node:test";
import { computePlanBundle, runPlan } from "../../server/engine/core.ts";
import { postActual, rollForward } from "../../server/engine/execution.ts";
import { releaseForecast } from "../../server/engine/planning.ts";
import { runActuals } from "../../server/engine/planning.ts";
import { addDays } from "../../server/engine/core.ts";
import { base, buy, dem, lp, T } from "./fixtures.ts";
import { dice, inUse } from "./random.ts";
import { merge } from "../../server/company/merge.ts";

const wanted = (ds: any): number => +computePlanBundle(ds).requirements.filter((r) => r.parent_order === null && r.kind !== "expiry").reduce((t, r) => t + r.qty, 0).toFixed(6);
const bought = (ds: any): number => runPlan(ds).orders.filter((o) => o.kind === "buy").reduce((t, o) => t + o.qty, 0);
const to = (ds: any, ...days: string[]): any => days.reduce((d, day) => rollForward(d, day).dataset, ds);
const fc = (qty: number, date: string, o: any = {}) => dem(qty, date, { id: "F" + date.slice(5), kind: "forecast", period_days: 7, ...o });
const weeks = (n: number, qty: number, from: string, o: any = {}) => [...Array(n).keys()].map((k) => fc(qty, addDays(from, 7 * k), o));
const forecastOf = (ds: any) => ds.demand.filter((d: any) => d.kind === "forecast").map((d: any) => [d.date, d.period_days, d.qty]).sort();

// ---- 49. 40 a week are forecast and 80 are there. 60 ordered for 22 Dec and delivered: 20 are left. In the new week of 28 Dec the forecast is made
// again: whatever it says, all of it is still to be sold, for the 60 are over. At 40 a week for eight weeks: 320 wanted, 320 - 20 = 300 to buy.
const extra = () => {
  const ds = base({ settings: { planning_start: "2026-12-21", horizon_days: 56 }, location_products: [lp({ on_hand: 80 })], purchasing_sources: [buy()],
    history: [...Array(30).keys()].map((w) => ({ location: "P", product: "FG", date: addDays("2026-12-14", -7 * w), qty: 40 })), demand: [...weeks(8, 40, "2026-12-21"), dem(60, "2026-12-22", { id: "SO" })] });
  const r = postActual(ds, { action: "deliver", order: "SO", ship_from: "P", qty: 60, date: "2026-12-22" } as never);
  return to(r.dataset, "2026-12-28");
};
T("WEEK-49 a forecast made again is not cut by last week's extra sales", [320, 300], () => {
  const ds: any = releaseForecast(extra()).dataset;
  for (const d of ds.demand) if (d.kind === "forecast") d.qty = 40;   // the forecast itself is not what is tested here
  return [wanted(ds), bought(ds)];
});
// The forecast nobody made again still counts the 20 more as part of the week after: 7 weeks x 40 - 20 = 260 to be sold, 240 to buy.
T("WEEK-49-SAME one nobody made again counts them in the next week", [260, 240], () => [wanted(extra()), bought(extra())]);
// An order for a day after the forecast was made still comes out of it: 10 for Tue 29 Dec, 320 wanted all told.
T("WEEK-49-NEW an order that comes after it is part of it", 320, () => {
  const ds: any = releaseForecast(extra()).dataset;
  for (const d of ds.demand) if (d.kind === "forecast") d.qty = 40;
  return wanted({ ...ds, demand: [...ds.demand, dem(10, "2026-12-29", { id: "NEW" })] });
});

// ---- 50. Six working days, 40 a week for six weeks from Mon 28 Dec: 240. 40 are there, ordered for the 28th and delivered: 0 left, and the first week is
// sold. From Wed 30 Dec: 5 x 40 = 200 wanted, two packs of 100. 40 x 4/6 = 26.6667 of the first week are left on the record, all of it sold already.
const six = (o: any = {}) => base({ settings: { planning_start: "2026-12-28", horizon_days: 42, default_calendar: "SIX" }, calendars: [{ id: "SIX", workdays: [0, 1, 2, 3, 4, 5] }],
  location_products: [lp()], purchasing_sources: [buy({ moq: 100, rounding_qty: 100 })], demand: weeks(6, 40, "2026-12-28"),
  closed_orders: [{ kind: "sales", id: "SO", location: "P", product: "FG", ordered_qty: 40, delivered_qty: 40, due_date: "2026-12-28", closed_on: "2026-12-28" }], ...o });
T("WEEK-50 no pack is bought for the rounding of a thousandth", [200, 200], () => { const ds = to(six(), "2026-12-30"); return [wanted(ds), bought(ds)]; });
T("WEEK-50-TWICE nor after two short weeks", [200, 200], () => { const ds = to(six(), "2026-12-29", "2026-12-31"); return [wanted(ds), bought(ds)]; });
// Typed by hand after the new week, 30 for the days left are 30: 5 x 40 + 30 less the 40 x 4/6 of them that were sold = 203.3333.
T("WEEK-50-TYPED what somebody types stays as typed", 203.333333, () => {
  const ds = to(six(), "2026-12-30");
  ds.demand.find((d: any) => d.date === "2026-12-30").qty = 30;
  return wanted(ds);
});

// ---- 51. 70 a week from Wed 16 Dec for eight weeks: 560. The first day is moved to 30 Dec by mistake, back to 16 Dec, then to 23 Dec: one week is over,
// 7 x 70 = 490 are left.
const eight = () => base({ settings: { planning_start: "2026-12-16", horizon_days: 84 }, location_products: [lp()], purchasing_sources: [buy()], demand: weeks(8, 70, "2026-12-16") });
T("WEEK-51 a first day typed wrong and put back leaves the forecast as it was", [420, 560, 490], () => [["2026-12-30"], ["2026-12-30", "2026-12-16"], ["2026-12-30", "2026-12-16", "2026-12-23"]].map((d) => wanted(to(eight(), ...d))));
// From Wed 30 Dec back to Fri 18 Dec: 14 are wanted a working day, two of the five of the first week are over: 560 - 28 = 532.
T("WEEK-51-PART and put back to the middle of a closed week", 532, () => wanted(to(eight(), "2026-12-30", "2026-12-18")));
test("WEEK-51-SAYS going back says what is not kept any more", () => {
  const gone = to(eight(), "2026-12-30");
  for (const f of gone.rolled_weeks[0].forecast) delete f.was;      // closed by an earlier version of the app
  const r = rollForward(gone, "2026-12-16");
  assert.match(r.report.warnings.join(" "), /forecast of 2 periods that ended before 2026-12-30 is not kept/);
  assert.equal(rollForward(to(eight(), "2026-12-30"), "2026-12-16").report.forecast_back, 2);
  // days before anything was planned
  assert.match(rollForward(eight(), "2026-12-09").report.warnings.join(" "), /days before 2026-12-16 is not kept/);
});

// ---- 76. A week forecast at 60 sold 90: 30 off on 90 is 67 % right. Measured once, however often the week is closed.
const measuredOnce = () => base({ settings: { planning_start: "2026-12-21", horizon_days: 56 }, location_products: [lp({ on_hand: 500 })], purchasing_sources: [buy()], demand: weeks(8, 60, "2026-12-21"),
  history: [{ location: "P", product: "FG", date: "2026-12-22", qty: 90 }] });
const right = (ds: any) => { const a = runActuals(ds).accuracy; return a.accuracy === null ? null : Math.round(a.accuracy * 100); };
T("WEEK-76 a week closed, opened and closed again is measured once", [67, null, 67], () => [["2026-12-28"], ["2026-12-28", "2026-12-21"], ["2026-12-28", "2026-12-21", "2026-12-28"]].map((d) => right(to(measuredOnce(), ...d))));

// ---- 78. 60 forecast, 45 posted in the week and 15 more on the Monday after, for the Wednesday before: 60 sold, 100 % right, not 1 - 15/45 = 67 %.
const lateSale = (first: number) => {
  let ds = measuredOnce();
  Object.assign(ds, { history: [], demand: [...ds.demand, dem(45, "2026-12-22", { id: "A" }), dem(15, "2026-12-23", { id: "B" })] });
  const send = (order: string, qty: number, date: string) => { ds = postActual(ds, { action: "deliver", order, ship_from: "P", qty, date } as never).dataset; };
  if (first) send("A", first, "2026-12-22");
  ds = to(ds, "2026-12-28");
  const before = right(ds);
  send("B", 15, "2026-12-23");
  if (!first) send("A", 45, "2026-12-22");
  return [before, right(ds)];
};
T("WEEK-78 a sale posted after its week was closed counts in that week", [67, 100], () => lateSale(45));
T("WEEK-78-NONE also when nothing had been posted by then", [null, 100], () => lateSale(0));

// ---- Whatever a company holds: closing weeks and opening them again gives back the forecast, the plan and the accuracy; a week closed in two steps is
// one closed in one; and a forecast made after a new week is not touched by what was sold before it.
test("WEEK-RANDOM weeks closed and opened again, in 200 companies", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed + 4000), ds: any = inUse(seed), start = ds.settings.planning_start, day = (n: number) => addDays(start, n);
    for (const x of ds.demand) if (x.kind === "forecast") x.period_days = d.pick([1, 5, 7, 14, 31]);
    ds.history.push(...[1, 3, 8].map((n) => ({ location: "P", product: ds.products[0].id, date: day(n), qty: d.int(1, 50) })));
    const a = d.int(1, 9), b = a + d.int(1, 9), once = to(ds, day(b)), twice = to(ds, day(a), day(b));
    const near = (x: any, y: any, what: string) => assert.deepEqual(JSON.parse(JSON.stringify(x), (_, v) => (typeof v === "number" ? Math.round(v * 50) / 50 + 0 : v)), JSON.parse(JSON.stringify(y), (_, v) => (typeof v === "number" ? Math.round(v * 50) / 50 + 0 : v)), `seed ${seed}: ${what}`);
    near(forecastOf(to(once, start)), forecastOf(ds), "opened again");
    near(forecastOf(to(twice, start)), forecastOf(ds), "opened again after two steps");
    near(forecastOf(to(twice, day(a))), forecastOf(to(ds, day(a))), "opened again as far as the first step");
    near(forecastOf(to(once, day(a))), forecastOf(to(ds, day(a))), "opened again to a day in between");
    near(wanted(twice), wanted(once), "two steps are one");
    assert.equal(wanted(to(once, start, day(b))), wanted(once), `seed ${seed}: there and back`);
    assert.deepEqual(runActuals(to(once, start, day(b))).accuracy, runActuals(once).accuracy, `seed ${seed}: measured once`);
    // the forecast made anew: as if no week had been closed and no forecast order of before had ever been delivered
    const anew = structuredClone(once);
    anew.demand = [...anew.demand.filter((x: any) => x.kind !== "forecast"), ...weeks(4, d.int(1, 5) * 10, day(b), { product: ds.products[0].id, made_on: day(b) })];
    anew.closed_orders = [...(anew.closed_orders ?? []), { kind: "sales", id: "GONE", location: "P", product: ds.products[0].id, ordered_qty: 500, delivered_qty: 500, due_date: day(b - 1), closed_on: day(b - 1) }];
    const clean = structuredClone(anew);
    clean.rolled_weeks = []; clean.closed_orders = [];
    assert.equal(wanted(anew), wanted(clean), `seed ${seed}: sold before the forecast was made`);
  }
});

// ---- 60. 70 a week from Wed 30 Dec. One changes the week of the 30th to 99 while offline; another starts a new week on Sat 2 Jan and saves. Five working
// days, Mon to Fri: Wed, Thu and Fri are over, Mon and Tue are left, two fifths. Merged: 99 x 2/5 = 39.6 in one record, and 7 x 70 after it.
const both = (base: any, mine: any, theirs: any): any => merge(base, mine, theirs, {}, false, "Meena");
const kept = () => base({ settings: { planning_start: "2026-12-30", horizon_days: 84 }, location_products: [lp()], purchasing_sources: [buy()], demand: weeks(8, 70, "2026-12-30") });
const ninety = (ds: any): any => { const d = structuredClone(ds); d.demand.find((x: any) => x.date === "2026-12-30").qty = 99; return d; };
T("WEEK-60 a forecast changed offline and a new week meanwhile are one record", [[["2027-01-02", 4, 39.6], ["2027-01-06", 7, 70]], 0, "2027-01-02", 529.6], () => {
  const r = both(kept(), ninety(kept()), to(kept(), "2027-01-02")), fcs = forecastOf(r.merged);
  return [fcs.slice(0, 2), r.report.clashes.length, r.merged.settings.planning_start, wanted(r.merged)];
});
T("WEEK-60-OTHER whichever of the two started the new week", [[["2027-01-02", 4, 39.6], ["2027-01-06", 7, 70]], 0], () => {
  const r = both(kept(), to(kept(), "2027-01-02"), ninety(kept()));
  return [forecastOf(r.merged).slice(0, 2), r.report.clashes.length];
});
// Both started one, on 31 Dec and on 2 Jan: the later day, the same record.
T("WEEK-60-BOTH both started a new week", [[["2027-01-02", 4, 39.6], ["2027-01-06", 7, 70]], 0], () => {
  const r = both(kept(), to(ninety(kept()), "2026-12-31"), to(kept(), "2027-01-02"));
  return [forecastOf(r.merged).slice(0, 2), r.report.clashes.length];
});
// The new week taken back to 23 Dec again: the week of the 30th is whole and says 99.
T("WEEK-60-BACK the first day was put back meanwhile", ["2026-12-30", 7, 99], () => {
  const late = to(kept(), "2027-01-02"), mine = structuredClone(late);
  mine.demand.find((x: any) => x.date === "2027-01-02").qty = 39.6;
  return forecastOf(both(late, mine, to(late, "2026-12-30")).merged)[0];
});

test("WEEK-60-RANDOM a change and a new week merge to what one after the other gives, in 200 companies", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const d = dice(seed + 9000), ds: any = inUse(seed), start = ds.settings.planning_start;
    for (const x of ds.demand) if (x.kind === "forecast") x.period_days = d.pick([1, 5, 7, 14, 31]);
    const mine = structuredClone(ds), some = mine.demand.filter((x: any) => x.kind === "forecast" && d.int(0, 1));
    for (const x of some) x.qty = d.int(1, 200);
    const days = [addDays(start, d.int(1, 6)), addDays(start, d.int(7, 15))].slice(d.int(0, 1)), right = to(mine, ...days);
    for (const [a, b] of [[mine, to(ds, ...days)], [to(ds, ...days), mine]]) {
      const r = both(ds, a, b);
      assert.deepEqual(r.report.clashes, [], `seed ${seed}: nothing to ask`);
      assert.deepEqual(forecastOf(r.merged), forecastOf(right), `seed ${seed}`);
      assert.equal(wanted(r.merged), wanted(right), `seed ${seed}: wanted`);
      assert.deepEqual(runActuals(r.merged).accuracy, runActuals(right).accuracy, `seed ${seed}: measured`);
    }
  }
});
