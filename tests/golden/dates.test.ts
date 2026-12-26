// Customer dates, schedule and planning: the same order is late, or not, on every page. Every expected value is worked out by
// hand in the comment above it. Mon 4 Jan 2027 is the planning start; a machine runs 8 h a day, Monday to Friday.
import { addDays, computePlanBundle, runPlan } from "../../server/engine/core.ts";
import { rollForward } from "../../server/engine/execution.ts";
import { releaseForecast, runForecast } from "../../server/engine/forecast.ts";
import { commitPromise, salesOrder } from "../../server/engine/orders.ts";
import { runEntry } from "../../server/engine/promise/run.ts";
import { applySchedule, runSchedule } from "../../server/engine/schedule.ts";
import { T, base, bom, buy, dem, lp, res, route, std } from "./fixtures.ts";

const day = (hours: number, o: any = {}) => ({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: hours }], ...o });
const limited = { capacity_constrained: true, horizon_days: 56 };
const asked = (ds: any) => ds.demand.reduce((t: number, d: any) => t + d.qty, 0);
/** What each order gets on time, by the plan and by Promise dates. */
const planned = (ds: any) => {
  const b = computePlanBundle(ds);
  return Object.fromEntries(b.requirements.filter((r) => r.kind === "sales_order").map((r) => [r.id.slice(2), b.reqCoverage.get(r.id)!.onTimeQty] as [string, number]).sort());
};
const promised = (ds: any) => Object.fromEntries(runEntry(ds).orders.map((o) => [o.order, o.lines.filter((l) => l.on_time).reduce((t, l) => t + l.qty, 0)] as [string, number]).sort());
const sent = (ds: any) => applySchedule(ds).dataset as any;

// ---- 14: one line, 0.4 h a unit, so 20 units a day. A wants 100 and a rush order 30 on Fri 8 Jan, B wants 60 on Fri 15 Jan.
// By the evening of the 8th the line has run five days: 5 × 20 = 100 of the 130. 30 are late. The last 30 take until Tue 12 Jan
// at noon, and B's 60 take 24 h: from then to Fri 15 Jan at noon, the day they are wanted. Late: 30, whoever is asked.
const line = (settings: any = limited) => base({ settings, location_products: [lp()], resources: [res()], production_sources: [route(day(0.4))],
  demand: [dem(100, "2027-01-08", { id: "A" }), dem(30, "2027-01-08", { id: "RUSH", priority: 1 }), dem(60, "2027-01-15", { id: "B" })] });
const late = (ds: any) => ({ plan: asked(ds) - runPlan(ds).kpis.on_time_qty, promise: asked(ds) - Object.values(promised(ds)).reduce((t, q) => t + q, 0), schedule: runSchedule(ds).kpis.late_qty });
T("DATE-14 a full line is 30 units late on the plan, on Promise dates and on Schedule", { plan: 30, promise: 30, schedule: 30 }, () => late(line()));
T("DATE-14-PLAIN and with the plan's machine limits switched off", { plan: 30, promise: 30, schedule: 30 }, () => late(line({ horizon_days: 56 })));
T("DATE-14-SENT and after the schedule is sent to the plan", { plan: 30, promise: 30, schedule: 30 }, () => late(sent(line())));

// 20 units take 8 h: started Mon 4 Jan at 06:00 they are done at 14:00. Wanted on Tue 5 Jan, by midnight: 34 h to spare.
T("DATE-14-SPARE a run that is done early says how much time is left", [-34], () => runSchedule(base({ settings: limited, location_products: [lp()], resources: [res()],
  production_sources: [route(day(0.4))], demand: [dem(20, "2027-01-05")] })).orders.map((o) => o.lateness_hours));

// ---- 15: 40 units each of two products, an hour a unit, for the same Tue 12 Jan at DC, a day away. They leave P on Mon 11 Jan, so
// the line has Mon 4 to Fri 8 Jan: 40 h, enough for one. Priority 1 goes before priority 8, whatever the products are called.
const shared = (first: string, second: string) => base({ settings: limited, products: ["A1", "B1"].map((id) => ({ id, type: "FG" })), resources: [res()],
  location_products: ["A1", "B1"].flatMap((product) => [lp({ product }), lp({ product, location: "DC" })]),
  production_sources: ["A1", "B1"].map((product) => route({ id: "MK-" + product, product })),
  lanes: [{ id: "P-DC", origin: "P", destination: "DC", products: null, modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 1, default: true }] }],
  demand: [dem(40, "2027-01-12", { id: "LOW", product: first, location: "DC", priority: 8 }), dem(40, "2027-01-12", { id: "TOP", product: second, location: "DC", priority: 1 })] });
T("DATE-15 the line goes to the order with priority when goods travel to the customer", { LOW: 0, TOP: 40 }, () => planned(shared("A1", "B1")));
T("DATE-15-CODES and still does with the product codes the other way round", { LOW: 0, TOP: 40 }, () => planned(shared("B1", "A1")));

// ---- 16: 30 in stock, the part takes 14 days. A has 20 of the 30 for Tue 12 Jan, C the other 10 for the 18th. Saving A as it is, or
// with a new price, asks for nothing new: A keeps the 12th and C keeps what it was promised. A for 15 instead of 20 needs less of what it
// already has, so it keeps the 12th too, and C loses nothing.
const open = () => bom({ qty: 1 }, day(0.1), { settings: { horizon_days: 56 }, resources: [res()], purchasing_sources: [buy({ product: "RM", id: "PR", lead_time_days: 14 })],
  location_products: [lp({ on_hand: 30 })], demand: [dem(20, "2027-01-12", { id: "A" }), dem(60, "2027-01-18", { id: "C" })] });
const dates = (ds: any) => Object.fromEntries(runEntry(ds).orders.map((o) => [o.order, o.lines.map((l) => [l.date, l.qty])]));
const saved = (changes: any) => {
  const ds = commitPromise(open(), "entry").dataset as any, before = dates(ds);
  const after = dates(salesOrder(ds, { action: "change", id: "A", changes } as any).dataset);
  return { A: after.A, same: JSON.stringify(after.C) === JSON.stringify(before.C) };
};
T("DATE-16 saving an order unchanged keeps its date and everybody else's", { A: [["2027-01-12", 20]], same: true }, () => saved({}));
T("DATE-16-PRICE a new price does not move a date", { A: [["2027-01-12", 20]], same: true }, () => saved({ price: 90 }));
T("DATE-16-LESS an order for less keeps its date", { A: [["2027-01-12", 15]], same: true }, () => saved({ qty: 15 }));

// ---- 17: 40 of the part in stock, 60 more on Thu 14 Jan. B wants 30 on Wed 6 Jan, A wants 60 on Thu 7 Jan. At 0.1 h a unit the machine
// is no limit. B comes first and takes 30; 10 are left for A in time and its other 50 wait for the 14th. One shortage, one late customer.
const short = () => bom({ qty: 1 }, day(0.1), { settings: limited, resources: [res()], purchasing_sources: [buy({ product: "RM", id: "PR", lead_time_days: 21 })],
  location_products: [lp(), lp({ product: "RM", on_hand: 40 })], receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "RM", qty: 60, due_date: "2027-01-08", confirmed_date: "2027-01-14", source: "PR" }],
  demand: [dem(60, "2027-01-07", { id: "A" }), dem(30, "2027-01-06", { id: "B" })] });
T("DATE-17 one part shortage makes one customer late, the same one on both pages", { plan: { A: 10, B: 30 }, promise: { A: 10, B: 30 } }, () => ({ plan: planned(short()), promise: promised(short()) }));

// ---- 18: 60 of the part in stock and 50 confirmed for Fri 22 Jan, for B's 30 on Mon 11 Jan and A's 40 on Wed 20 Jan: a run of 40 and a run of 30.
// The run of 40 goes first and takes 40 of the 60. It serves B's 30 and 10 of A's. The run of 30 has 20 parts and waits for the other
// 10 until the 22nd at 06:00 (hour 18 × 24 + 6 = 438), so 30 of A's are late. The other way round all 40 would be.
const waiting = () => bom({ qty: 1 }, day(0.2), { settings: limited, resources: [res()], purchasing_sources: [buy({ product: "RM", id: "PR", lead_time_days: 21 })],
  location_products: [lp(), lp({ product: "RM", on_hand: 60 })], receipts: [{ id: "PO-1", kind: "purchase", location: "P", product: "RM", qty: 50, due_date: "2027-01-05", confirmed_date: "2027-01-22", source: "PR" }],
  demand: [dem(40, "2027-01-20", { id: "A" }), dem(30, "2027-01-11", { id: "B" })] });
T("DATE-18 a run waits for the purchase order its parts are on, and is late", [[30, true, [["PO-1", 438]]], [40, false, []]], () => runSchedule(waiting()).orders
  .map((o) => [o.qty, o.tardy, o.parts_from.map((p) => [p.supply, p.available])]).sort((a, b) => Number(a[0]) - Number(b[0])));

// ---- 19: 20 of A at 0.1 h with an hour to set up for Mon 11 Jan, 20 of B at 0.4 h with an hour to set up for Tue 12 Jan: 3 h + 9 h, done in two
// days, both on time. Sending that to the plan and scheduling again changes nothing: none late before, none late after, twice.
const two = () => base({ settings: limited, products: ["A", "B"].map((id) => ({ id, type: "FG" })), resources: [res()], location_products: ["A", "B"].map((product) => lp({ product })),
  production_sources: [["A", 0.1], ["B", 0.4]].map(([product, h]) => route({ id: "MK-" + product, product, operations: [{ seq: 10, resource: "R1", run_hours_per_unit: h, setup_hours: 1 }] })),
  demand: [dem(20, "2027-01-11", { id: "SO-A", product: "A" }), dem(20, "2027-01-12", { id: "SO-B", product: "B" })] });
T("DATE-19 sending the schedule and scheduling again makes nothing late", [0, 0, 0], () => {
  const once = sent(two());
  return [two(), once, sent(once)].map((ds) => runSchedule(ds).kpis.late_orders);
});

// ---- 20: half of what is started is good. 150 good ones need 150 ÷ 0.5 = 300 started: 300 × 0.1 h = 30 h on the machine.
T("DATE-20 the schedule runs what has to be started, not what comes out good", [300, 30], () => {
  const [op] = runSchedule(base({ settings: limited, location_products: [lp()], resources: [res()], production_sources: [route(day(0.1, { yield_rate: 0.5 }))], demand: [dem(150, "2027-01-18")] })).ops;
  return [op.qty, op.run_hours];
});

// ---- 21: an ink and a pump, neither in a family. They have nothing in common, so each is forecast as if the other were not there.
const sales = (product: string, f: (week: number) => number) => [...Array(30).keys()].map((i) => ({ location: "P", product, date: addDays("2027-01-04", 7 * (i - 30)), qty: f(i) }));
const ink = sales("INK", (i) => (i % 2 ? 94 : 80)), pump = sales("PUMP", (i) => (i % 3) * 40 + i * 8);
const forecasts = (history: any[], family?: string) => Object.fromEntries(runForecast(base({ products: ["INK", "PUMP"].map((id) => ({ id, type: "FG", family })),
  location_products: ["INK", "PUMP"].map((product) => lp({ product })), history })).series.map((s) => [s.product, s.forecast.map((x) => x.final)]));
T("DATE-21 products without a family do not share a forecast", true, () => [undefined, "", " "].every((none) => {
  const both = forecasts([...ink, ...pump], none);
  return JSON.stringify([both.INK, both.PUMP]) === JSON.stringify([forecasts(ink).INK, forecasts(pump).PUMP]);
}));

// ---- 22: 24 products sell 100 a week, give or take 10 (the true spread). A spread measured on a year of weeks is itself off by about
// 10 ÷ √(2 × 12) = 2 for a season of 12 misses, so three times that either side is 4 to 16; a forecast that repeats last week misses by
// √2 × 10 = 14, not 10. Half the products or more should be within 3 of the truth, and none below 7: too little stock is the costly side.
T("DATE-22 the spread behind safety stock is steady from product to product", true, () => {
  let seed = 7;
  const chance = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const normal = () => Math.sqrt(-2 * Math.log(1 - chance())) * Math.cos(2 * Math.PI * chance());
  const ids = [...Array(24).keys()].map((i) => `X${String(i).padStart(2, "0")}`);
  const history = ids.flatMap((product) => [...Array(52).keys()].map((w) => ({ location: "P", product, date: addDays("2027-01-04", -7 * (w + 1)), qty: Math.max(0, Math.round((100 + 10 * normal()) * 10) / 10) })));
  const spread = runForecast(base({ products: ids.map((id) => ({ id, type: "FG" })), location_products: ids.map((product) => lp({ product })), history })).series.map((s) => s.sigma_one_step!);
  return Math.min(...spread) > 7 && Math.max(...spread) < 16 && spread.filter((s) => Math.abs(s - 10) <= 3).length >= 12;
});

// ---- 23: batch B1, 60 good until Fri 8 Jan, and B2, 40 good until 5 March. 30 are wanted on Wed 6 Jan: they come out of B1, which goes off first.
// 50 are wanted on Fri 15 Jan: B1's other 30 are gone by then, B2 has 40. To buy: 50 − 40 = 10.
T("DATE-23 the batch that expires first is used first", [[10, "2027-01-15"]], () => runPlan(std({ purchasing_sources: [buy({ lead_time_days: 1 })],
  products: [{ id: "FG", type: "FG", price: 100, shelf_life_days: 60, batches: true }], location_products: [lp({ on_hand: 100 })],
  batches: [{ id: "B1", product: "FG", made_on: "2026-12-01", expires_on: "2027-01-08" }, { id: "B2", product: "FG", made_on: "2026-12-20", expires_on: "2027-03-05" }],
  movements: [["B1", 60], ["B2", 40]].map(([batch, qty], i) => ({ id: `GM-0000${i + 1}`, date: "2027-01-02", type: "opening", location: "P", product: "FG", qty, batch })),
  demand: [dem(30, "2027-01-06"), dem(50, "2027-01-15")] })).orders.map((o) => [o.qty, o.need_date]));

// ---- 24: 100 for Mon 18 Jan with a 7-day lead time start on Mon 11 Jan. A fixed period of 21 days would push that out to Mon 25 Jan or later; firming
// type 0 fixes nothing, so the order stays where it is needed.
T("DATE-24 firming type 0 fixes nothing", ["2027-01-18", false], () => {
  const [o] = runPlan(std({ location_products: [lp({ planning_time_fence_days: 21, firming_type: 0 })] })).orders;
  return [o.available_date, o.fence_shifted];
});

// ---- 25: 120 a week is 24 a working day. A new week that starts on Wed 6 Jan has Wed, Thu and Fri left of the running one: 3 × 24 = 72. The
// history is still 120 a week, so the next forecast says 120 for every full week.
const rolled = (to: string) => {
  const ds = releaseForecast(std({ demand: [], history: [...Array(30).keys()].map((w) => ({ location: "P", product: "FG", date: addDays("2027-01-04", -7 * (w + 1)), qty: 120 })) }) as any) as any;
  const now = ds.dataset ?? ds;
  for (let d = "2027-01-04"; d < to; d = addDays(d, 1)) if (new Date(d).getUTCDay() % 6) now.history.push({ location: "P", product: "FG", date: d, qty: 24, from_journal: true });
  return rollForward(now, to).dataset as any;
};
const inWeek = (ds: any, until: string) => Math.round(computePlanBundle(ds).requirements.filter((r) => r.date <= until).reduce((t, r) => t + r.qty, 0) * 10) / 10;
T("DATE-25 a new week from a Wednesday plans three days of the running week", 72, () => inWeek(rolled("2027-01-06"), "2027-01-10"));
T("DATE-25-FORECAST and the next forecast is still 120 a week", true, () => ["2027-01-06", "2027-01-08", "2027-01-13"].every((to) =>
  runForecast(rolled(to)).series[0].forecast.every((x) => Math.abs(x.final - 120) <= 1)));
