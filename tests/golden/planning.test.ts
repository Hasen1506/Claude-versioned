// Hand-worked planning cases. The working is in the comment above each case; the expected value comes from the working.
// 2027-01-04 is a Monday. Weekly buckets: W1 01-04..10, W2 01-11..17, W3 01-18..24, W4 01-25..31. Weekends don't work.
import test from "node:test";
import * as an from "../../server/engine/analytics.ts";
import * as buying from "../../server/engine/buying.ts";
import * as com from "../../server/engine/commercial.ts";
import { buildSalesView } from "../../server/engine/selling.ts";
import * as core from "../../server/engine/core.ts";
import * as exe from "../../server/engine/execution.ts";
import * as forecast from "../../server/engine/forecast.ts";
import { LinearProgram } from "../../server/engine/lp.ts";
import * as outside from "../../server/engine/outside.ts";
import * as planning from "../../server/engine/planning.ts";
import * as pb from "../../server/engine/tower.ts";
import * as qm from "../../server/engine/quality.ts";
import * as risk from "../../server/engine/risk.ts";
import * as sopm from "../../server/engine/sop.ts";
import * as transport from "../../server/engine/transport.ts";
import { base, bom, buy, dem, lp, res, route, std, T } from "./fixtures.ts";
const { runPlan } = core as any;

const hist = (vals: number[], end = "2026-12-28", step = 7) => vals.map((q, i) => {
  const d = new Date(end + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - step * (vals.length - 1 - i));
  return { location: "P", product: "FG", date: d.toISOString().slice(0, 10), qty: q };
});
const fc = (h: any[], o: any = {}) => (forecast as any).runForecast(base({ history: h, ...o, settings: { horizon_days: 56, ...(o.settings || {}) } }));
const q = (p: any, prod = "FG", loc?: string) => p.orders.filter((o: any) => o.product === prod && (!loc || o.location === loc)).reduce((s: number, o: any) => s + o.qty, 0);
const qtys = (p: any) => p.orders.map((o: any) => o.qty);
const r3 = (x: number) => Math.round(x * 1000) / 1000;


// ---- basics ----
// net 100 - 30 on hand = 70; 7 calendar days before Mon 01-18 = 01-11
T("G-NET", [70, "2027-01-11", "2027-01-18"], () => { const o = runPlan(std({ location_products: [lp({ on_hand: 30 })] })).orders[0]; return [o.qty, o.start_date, o.due_date]; });
// FIXED lot 50, net 120 -> 3 orders of the fixed size, as SAP lot size FX
T("G-FIXEDLOT", [50, 50, 50], () => qtys(runPlan(std({ location_products: [lp({ lot_sizing: { policy: "FIXED", fixed_qty: 50 } })], demand: [dem(120, "2027-01-18")] }))));
// max lot 40, need 100 -> 40+40+20
T("G-MAXSPLIT", [40, 40, 20], () => qtys(runPlan(std({ location_products: [lp({ lot_sizing: { max_qty: 40 } })] }))));
// 2 GR workdays before Mon 01-18 = Thu 01-14; minus 7 calendar days = 01-07
T("G-GRDAYS", "2027-01-07", () => runPlan(std({ location_products: [lp({ gr_processing_days: 2 })] })).orders[0].start_date);
// 3 workdays before Mon 01-18 with Thu 01-14 holiday: Fri15, Wed13, Tue12 -> start 01-12
T("G-CALENDAR", "2027-01-12", () => runPlan(bom({}, { lead_time_days: 3 }, { calendars: [{ id: "K", workdays: [0, 1, 2, 3, 4], holidays: ["2027-01-14"] }], settings: { default_calendar: "K" } })).orders[0].start_date);
// ceil(100*2 / (1-0.1)) = 223 (field name "scrap", used by the Setup screen)
T("G-BOMSCRAP", 223, () => q(runPlan(bom({ scrap: 0.1 })), "RM"));
// weekly demand 70 (=10/day), cv .25 -> sigma_week 17.5; LT 7 + review 7 = 2 weeks; z(95%)=1.6449; 1.6449*17.5*sqrt2 = 40.7 -> 41
T("G-SAFETYSTOCK", 41, () => runPlan(std({ location_products: [lp({ safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0.25, lead_time_std_days: 0 } })], demand: ["01-04", "01-11", "01-18", "01-25"].map((d) => dem(70, "2027-" + d, { kind: "forecast" })) })).nodes.find((n: any) => n.product === "FG" && n.location === "P").buckets[0].safety_stock);
// forecast consumption: SO 30 inside fc 100 -> 100 total; SO 130 -> 130
for (const [so, tot] of [[30, 100], [130, 130]]) T("G-CONSUME-" + so, tot, () => runPlan(std({ demand: [dem(100, "2027-01-11", { kind: "forecast" }), dem(so, "2027-01-13")] })).kpis.independent_demand);
// The plant's forecast stands for all its customers. C has no forecast of its own, so C's order of 30 is one of the
// 100 forecast: 100 to buy, not 130. An order of 130 beats the forecast: 130. The order is 2 days after the week's start.
const served = (o: any[]) => std({ location_products: [lp(), lp({ location: "C" })], lanes: [{ id: "L", origin: "P", destination: "C", modes: [{ mode: "truck", transit_days: 0, cost_per_unit: 0 }] }], demand: [dem(100, "2027-01-18", { kind: "forecast" }), ...o] });
const bought = (ds: any) => runPlan(ds).orders.filter((o: any) => o.kind === "buy").reduce((s: number, o: any) => s + o.qty, 0);
for (const [so, tot] of [[30, 100], [130, 130]]) T("G-CONSUME-CUSTOMER-" + so, tot, () => bought(served([dem(so, "2027-01-20", { location: "C" })])));
// C forecast 40 itself, so the plant's 100 is for the others: C needs max(40, 30) = 40, together 140.
T("G-CONSUME-CUSTOMER-OWN", 140, () => bought(served([dem(40, "2027-01-20", { kind: "forecast", location: "C" }), dem(30, "2027-01-20", { location: "C" })])));
// DRP: DC needs 100 on 01-25, lane 7d -> transfer starts 01-18 -> plant buy due 01-18, starts 01-11; freight 100*2
T("G-DRP", [["transfer", "2027-01-18", "2027-01-25"], ["buy", "2027-01-11", "2027-01-18"], 200], () => { const p = runPlan(base({ location_products: [lp({ location: "DC" }), lp()], purchasing_sources: [buy()], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 7, cost_per_unit: 2 }] }], demand: [dem(100, "2027-01-25", { location: "DC" })] })); return [...p.orders.map((o: any) => [o.kind, o.start_date, o.due_date]), p.kpis.transport_cost]; });
// constant and period-4 seasonal history forecast exactly
T("G-FC-LEVEL", [100, 100, 100, 100], () => fc(hist(Array(20).fill(100))).series[0].forecast.slice(0, 4).map((p: any) => p.final));
T("G-FC-SEASON", [10, 20, 30, 40], () => fc(hist(Array.from({ length: 32 }, (_, i) => [10, 20, 30, 40][i % 4])), { forecasting: { season_length: 4 } }).series[0].forecast.slice(0, 4).map((p: any) => p.final));

// ---- cases an audit found wrong ----
// P1: overdue order 100 must still be demand (SAP: past-due requirements stay in MRP, flagged)
T("P1-PASTDUE", [100, 100], () => { const p = runPlan(std({ demand: [dem(100, "2027-01-01")] })); return [p.kpis.independent_demand, q(p)]; });
// P2: 10,000 h, one 8 h line, 15 workdays before 01-25 = 120 h -> cannot be 100% on time
T("P2-FINITE", "fill<=0.05", () => runPlan(base({ settings: { capacity_constrained: true }, location_products: [lp()], resources: [res()], production_sources: [route()], demand: [dem(10000, "2027-01-25")] })).kpis.on_time_fill_rate, (a) => a <= 0.05);
// P3: 100 every 4th week, zero weeks not sent = 25/week -> 8 weeks about 200
T("P3-ZEROWEEKS", "sum 8 wks 150..250", () => fc(hist(Array.from({ length: 24 }, (_, i) => (i % 4 === 3 ? 100 : 0))).filter((h) => h.qty)).series[0].forecast.reduce((s: number, p: any) => s + p.final, 0), (a) => a >= 150 && a <= 250);
// P4: 100 units x 1 t on 10 t trucks = 10 trips x 20,000 = 200,000
T("P4-TRUCKS", 200000, () => runPlan(base({ products: [{ id: "FG", type: "FG", weight_kg: 1000 }], location_products: [lp({ location: "DC" }), lp({ on_hand: 100 })], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_unit: 0, cost_per_shipment: 20000, vehicle_capacity_kg: 10000 }] }], demand: [dem(100, "2027-01-25", { location: "DC" })] })).kpis.transport_cost);
// Policy: SAP "check with RLT" can confirm at RLT even without a source; picked: no source = nothing to promise.
// P5: 100 in stock, no supply source, order 300 -> only 100 can be confirmed (SAP ATP)
T("P5-NOSOURCE", 100, () => (planning as any).runPromise(base({ location_products: [lp({ on_hand: 100 })], demand: [dem(300, "2027-01-18", { id: "S1" })] }), "entry").orders[0].confirmed);
// P6/P7/P9: 20% assembly scrap -> 200/0.8 = 250; price break from 50 at 60 -> 6000; supplier can make 40 a week, 100 ordered in one week -> the planner is told
T("P6-ASSEMBLYSCRAP", 250, () => q(runPlan(bom({}, { assembly_scrap: 0.2 })), "RM"));
T("P7-PRICEBREAK", 6000, () => runPlan(std({ purchasing_sources: [buy({ price: 100, price_scales: [{ from_qty: 50, price: 60 }] })] })).kpis.purchase_cost);
T("P9-SUPPLIERCAP", "a message about the supplier's limit", () => (runPlan(std({ purchasing_sources: [buy({ capacity_per_week: 40 })] }))).exceptions.map((e: any) => `${e.code} ${e.message}`), (a) => a.some((m: string) => /supplier/i.test(m) && /capacity|limit/i.test(m)));
// (on-hand without a batch date is treated as made on planning start)
// P8: stock with 7-day shelf life today cannot serve demand two weeks later
T("P8-SHELFLIFE", 100, () => q(runPlan(std({ products: [{ id: "FG", type: "FG", shelf_life_days: 7 }], location_products: [lp({ on_hand: 100 })] }))));
// P10: PO of 100 due next week for a need this week -> reschedule-in message, no second PO (SAP exception 10)
T("P10-RESCHEDULE", [0, true], () => { const p = runPlan(std({ receipts: [{ id: "R", kind: "purchase", location: "P", product: "FG", qty: 100, due_date: "2027-01-25" }] })); return [q(p), p.exceptions.some((e: any) => /RESCHED|EXPEDIT/.test(e.code))]; });
// P11: receipt two months overdue must raise a message
T("P11-OVERDUERECEIPT", true, () => runPlan(std({ receipts: [{ id: "R", kind: "purchase", location: "P", product: "FG", qty: 100, due_date: "2026-11-01" }] })).exceptions.length > 0);
T("P12-BADDATA", "issues for negative stock + duplicate", () => (core as any).validateDataset(std({ location_products: [lp({ on_hand: -5 }), lp({ on_hand: 1 })] })).issues.map((i: any) => i.code), (a) => a.length >= 2);
// P13: turning promising rules off must change the answer (cache key)
T("P13-CACHE", [100, 0], () => { const d = () => std({ purchasing_sources: [buy({ lead_time_days: 30 })], demand: [dem(100, "2027-01-11", { id: "S1" })] }); const a = (planning as any).runPromise(d(), "entry").orders[0].confirmed; const b = (planning as any).runPromise({ ...d(), promising: { include_planned_orders: false, confirm_beyond_rlt: false, ctp: false } }, "entry").orders[0].confirmed; return [a, b]; });
// P14 / BUG-013: 100 units, two orders of 100 (plant and its DC), no supply -> 100 confirmed in total
T("P14-DOUBLEPROMISE", 100, () => (planning as any).runPromise(base({ location_products: [lp({ on_hand: 100 }), lp({ location: "DC" })], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ transit_days: 0 }] }], demand: [dem(100, "2027-01-18", { id: "S1" }), dem(100, "2027-01-18", { id: "S2", location: "DC" })] }), "entry").orders.reduce((s: number, o: any) => s + o.confirmed, 0));
// P15 / BUG-011: 1000 FG x 10 RM, supplier MOQ 100; LP serves all on time, MILP must too
T("P15-MILP", 1, () => (sopm as any).runSop(base({ settings: { horizon_days: 56 }, sop: { mode: "cost", bucket: "week", milp: true }, location_products: [lp()], purchasing_sources: [buy({ product: "RM", id: "PR", price: 1, moq: 100 })], production_sources: [{ id: "MK", location: "P", product: "FG", components: [{ product: "RM", qty: 10 }], fixed_lead_time_workdays: 1 }], demand: [dem(1000, "2027-01-25")] })).kpis.on_time_rate);
// P16 / BUG-014: 50% scrap: start 200 to get 100 good; W4 needs its own 200 -> two orders, closing 0
T("P16-SCRAPSTOCK", [[200, 200], 0], () => { const p = runPlan(bom({ qty: 1 }, { scrap_rate: 0.5 }, { demand: [dem(100, "2027-01-18"), dem(100, "2027-01-25")] })); return [p.orders.filter((o: any) => o.product === "FG").map((o: any) => o.start_qty), p.nodes.find((n: any) => n.product === "FG").buckets[2].projected_on_hand]; });
// P17 / BUG-010: 0 >= 10 is infeasible
T("P17-EMPTYROW", "infeasible", () => { const l = new LinearProgram(); l.var("a", 1, 0, Infinity); l.row("e", {}, 10, Infinity); return l.solve().status; });
// BUG-009: 100 @50 on hand, receive 10 @50 -> inventory 110*50 = 5500
T("BUG009-GR", 5500, () => { const r = (exe as any).postActual(std({ location_products: [lp({ on_hand: 100, unit_cost: 50 })], purchasing_sources: [buy({ price: 50 })], demand: [], receipts: [{ id: "PO1", kind: "purchase", location: "P", product: "FG", qty: 10, due_date: "2027-01-04", source: "PU" }] }), { action: "receive", order: "PO1", date: "2027-01-04" }); return (com as any).buildAccountingView(r.dataset).balances.find((b: any) => b.account === "1400").balance; });
T("BUG012-NEGPAY", false, () => (buying as any).purchasingAction(base({ supplier_invoices: [{ id: "S1", supplier: "SUP", date: "2027-01-04", due_date: "2027-02-04", currency: "INR", cancelled: true, lines: [{ product: "FG", location: "P", qty: 10, price: 10 }], payments: [] }] }), { action: "pay_invoice", po: "S1", amount: -100 }).report.ok);
T("BUG015-KWD", 1.125, () => (buildSalesView as any)(base({ settings: { currency: "KWD" }, invoices: [{ id: "I", customer: "C", date: "2027-01-04", due_date: "2027-02-04", currency: "KWD", lines: [{ product: "FG", qty: 1, price: 1.125 }], payments: [] }] })).customers[0].receivable);
T("BUG016-POISON", "<>999999", () => { const d = () => std(); runPlan(d()).kpis.total_cost = 999999; return runPlan(d()).kpis.total_cost; }, (a) => a !== 999999);
// BUG-030: finance "reconciled" lines must add to the plan cost when lane handling cost exists
T("BUG030-RECON", 0, () => { const d = base({ locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc", handling_cost_per_unit: 5 }, { id: "SUP", type: "supplier" }], location_products: [lp({ location: "DC" }), lp({ on_hand: 100 })], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ transit_days: 2 }] }], demand: [dem(100, "2027-01-25", { location: "DC" })] }); const r = (an as any).runFinance(d).reconciliation; return Math.round(r.total_plan - r.lines.reduce((s: number, l: any) => s + l.plan, 0)); });
// BUG-031: invoice 100 + credit memo 100 -> net spend 0, open AP 0
T("BUG031-CREDITMEMO", [0, 0], () => { const inv = (o: any) => ({ supplier: "SUP", date: "2027-01-04", due_date: "2027-02-04", currency: "INR", lines: [{ product: "FG", location: "P", qty: 10, price: 10 }], payments: [], ...o }); const r = (planning as any).runPurchasing(base({ supplier_invoices: [inv({ id: "I1", kind: "invoice" }), inv({ id: "CM1", kind: "credit_memo" })] })); return [r.payables.open_value, r.spend.spent]; });
T("BUG032-GSTR1CANCEL", false, () => JSON.stringify((com as any).exportGstr1Csv(base({ invoices: [{ id: "INV-CANCEL", cancelled: true, customer: "C", date: "2027-01-04", due_date: "2027-02-04", lines: [{ product: "FG", qty: 2, price: 100 }], payments: [] }] }))).includes("INV-CANCEL"));
// BUG-033: the same 10-unit transfer must not ship twice
T("BUG033-SHIPTWICE", false, () => { const a = (exe as any).postActual(std({ location_products: [lp({ on_hand: 10 })], receipts: [{ id: "TR1", kind: "transfer", location: "DC", source: "P", product: "FG", qty: 10, due_date: "2027-01-11" }] }), { action: "ship", order: "TR1", ship_from: "P" }); return (exe as any).postActual(a.dataset, { action: "ship", order: "TR1", ship_from: "P" }).report.ok; });
T("BUG034-CYCLE", "an issue naming the BOM cycle", () => { const p = runPlan(bom({ qty: 1 }, {}, { production_sources: [{ id: "A", location: "P", product: "FG", components: [{ product: "RM", qty: 1 }] }, { id: "B", location: "P", product: "RM", components: [{ product: "FG", qty: 1 }] }] })); return p.issues.map((i: any) => i.code); }, (a) => a.length > 0);
// BUG-035: one-day outage in a month bucket removes 1 of 20 workdays: 160 -> 152 h
T("BUG035-OUTAGE", 152, () => (sopm as any).runSop(base({ sop: { mode: "cost", bucket: "month" }, location_products: [lp()], resources: [res({ capacity_changes: [{ valid_from: "2027-01-20", valid_to: "2027-01-20", units: 0 }] })], production_sources: [route()], demand: [dem(100, "2027-01-25")] })).resources[0].capacity[0]);
T("BUG036-EQRANGE", [null, null], () => { const l = new LinearProgram(); const a = l.var("a", 1, 0, Infinity); const r = l.row("eq", { [a]: 1 }, 50, 50); const s = l.solve({ rangingRowIndices: [r] }); return [s.rhsUp[r] ?? null, s.rhsDown[r] === 0 ? null : s.rhsDown[r]]; });
// BUG-038: component need with 20% scrap = 100/0.8 = 125 (same rule as MRP)
T("BUG038-JOBWORKSCRAP", 125, () => (outside as any).getOutsideParts(bom({ qty: 1, scrap: 0.2 }, {}, { receipts: [{ id: "MO1", kind: "production", location: "P", product: "FG", qty: 100, due_date: "2027-01-11" }] }), "MO1")[0].qty);
// BUG-039: forecast 100 + order 100 same week = 100 units of demand
T("BUG039-RISKDOUBLE", 100, async () => (await (risk as any).runRisk(std({ demand: [dem(100, "2027-01-18"), dem(100, "2027-01-18", { kind: "forecast" })] }), { trials: 1 })).baseline.demand_units);
// BUG-040: inspection lot without add_stock must not create stock
T("BUG040-QMSTOCK", 50, () => (qm as any).createQmLot(std({ location_products: [lp({ on_hand: 50 })] }), { location: "P", product: "FG", qty: 100, add_stock: false }).dataset.location_products[0].on_hand);
// BUG-041: machine out all year, CTP must not confirm on the requested date
T("BUG041-CTPOUTAGE", 0, () => (planning as any).runPromise(base({ location_products: [lp()], resources: [res({ capacity_changes: [{ valid_from: "2027-01-01", valid_to: "2027-12-31", units: 0 }] })], production_sources: [route({ fixed_lead_time_workdays: 2 })], demand: [dem(40, "2027-01-18", { id: "S" })], promising: { include_planned_orders: false } }), "entry").orders[0].on_time);
// BUG-042: two 3 h operations, R1 and ALT have 4 h/day -> no resource-day above 4 h
T("BUG042-ALTBOOK", "max day<=4", () => Math.max(...runPlan(base({ settings: { capacity_constrained: true }, location_products: [lp()], resources: [res({ hours_per_shift: 4 }), res({ id: "ALT", hours_per_shift: 4 })], production_sources: [route({ lead_time_days: 1, operations: [10, 20].map((seq) => ({ seq, resource: "R1", run_hours_per_unit: 0.3, alternatives: ["ALT"] })) })], demand: [dem(10, "2027-01-25")] })).resources.flatMap((r: any) => Object.values(r.daily_load) as number[])), (a) => a <= 4);

// HYP-004: supplier 30 d; P -> ZDC -> ADC, 2 d each. ADC cannot receive on 01-25 -> fill 0
T("HYP004-DCDC", 0, () => runPlan(base({ locations: [{ id: "P", type: "plant" }, { id: "ZDC", type: "dc" }, { id: "ADC", type: "dc" }, { id: "SUP", type: "supplier" }], location_products: [lp(), lp({ location: "ZDC" }), lp({ location: "ADC" })], purchasing_sources: [buy({ lead_time_days: 30 })], lanes: [{ id: "L1", origin: "P", destination: "ZDC", modes: [{ transit_days: 2 }] }, { id: "L2", origin: "ZDC", destination: "ADC", modes: [{ transit_days: 2 }] }], demand: [dem(100, "2027-01-25", { location: "ADC" })] })).kpis.on_time_fill_rate);
// HYP-005 (refuted): a supply arriving after the order date is not counted on time
T("HYP005-LATE", 0, () => runPlan(std({ purchasing_sources: [buy({ lead_time_days: 30 })] })).kpis.on_time_fill_rate);
// HYP-010: plan is 100% on time with a BOM -> playbook OTIF must be 1 too
T("HYP010-PLAYBOOKOTIF", 1, () => r3((pb as any).compareFixes(bom({ qty: 3 }, {}, { demand: [dem(100, "2027-01-25")] })).on_time));

// plan knows RM arrives 02-03 (30 d) so FG cannot ship 01-18 -> ATP must not say on time
T("PL-01-PROMISEVSPLAN", 0, () => (planning as any).runPromise(bom({ qty: 1 }, {}, { purchasing_sources: [buy({ product: "RM", id: "PR", lead_time_days: 30 })], demand: [dem(100, "2027-01-18", { id: "S1" })] }), "entry").orders[0].on_time);
// supplier MOQ 100 / pack 25 on the purchasing record
T("PL-02-SUPPLIERMOQ", [100], () => qtys(runPlan(std({ purchasing_sources: [buy({ moq: 100 })], demand: [dem(60, "2027-01-18")] }))));
T("PL-02-MINORDERQTY", [100], () => qtys(runPlan(std({ purchasing_sources: [buy({ min_order_qty: 100 })], demand: [dem(60, "2027-01-18")] }))));
T("PL-02-PACKSIZE", [75], () => qtys(runPlan(std({ purchasing_sources: [buy({ rounding_qty: 25, order_multiple: 25 })], demand: [dem(60, "2027-01-18")] }))));
// daily sales of 10 = 70 per week
T("PL-03-DAILYHISTORY", 70, () => fc(hist(Array(56).fill(10), "2027-01-03", 1)).series[0].forecast[0].final);
// schema field names used by Import/SchemaForm
T("PL-04-SCRAP_RATE", 223, () => q(runPlan(bom({ scrap_rate: 0.1 })), "RM"));
T("PL-04-YIELD", 250, () => q(runPlan(bom({}, { yield_rate: 0.8 })), "RM"));
T("PL-04-LANEFIXEDCOST", 700, () => runPlan(base({ location_products: [lp({ location: "DC" }), lp({ on_hand: 100 })], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ transit_days: 2, cost_per_unit: 2, fixed_cost: 500 }] }], demand: [dem(100, "2027-01-25", { location: "DC" })] })).kpis.transport_cost);
T("PL-04-PROCUREMENT-F", ["buy"], () => runPlan(bom({}, {}, { location_products: [lp({ procurement: "external" })], purchasing_sources: [buy()] })).orders.filter((o: any) => o.product === "FG").map((o: any) => o.kind));
T("PL-04-PHANTOM", 0, () => q(runPlan(base({ products: [{ id: "FG", type: "FG" }, { id: "PH", type: "SFG" }, { id: "RM", type: "RM" }], location_products: [lp({ product: "PH", phantom: true })], purchasing_sources: [buy({ product: "RM", id: "PR" })], production_sources: [{ id: "A", location: "P", product: "FG", components: [{ product: "PH", qty: 1 }] }, { id: "B", location: "P", product: "PH", components: [{ product: "RM", qty: 1 }] }], demand: [dem(100, "2027-01-25")] })), "PH"));
// forecast inside a 14-day demand time fence is ignored
T("PL-04-DTF", 0, () => q(runPlan(std({ location_products: [lp({ demand_time_fence_days: 14 })], demand: [dem(100, "2027-01-11", { kind: "forecast" })] }))));
// 7 days safety time: receipt planned a week early
T("PL-04-SAFETYTIME", "2027-01-11", () => runPlan(std({ location_products: [lp({ safety_time_days: 7 })] })).orders[0].due_date);
// source validity and fixed vendor
// QUOTA is a policy choice: SAP splits only with a splitting quota; IBP splits by ratio. Picked: split by ratio.
T("PL-05-EXPIRED", 1000, () => runPlan(std({ purchasing_sources: [buy({ id: "OLD", price: 1, priority: 1, valid_to: "2026-12-31" }), buy({ id: "NEW", supplier: "SUP2", priority: 2 })] })).kpis.purchase_cost);
T("PL-05-FIXEDVENDOR", 2000, () => runPlan(std({ purchasing_sources: [buy({ id: "A", priority: 1 }), buy({ id: "B", supplier: "SUP2", priority: 2, price: 20, fixed_vendor: true })] })).kpis.purchase_cost);
T("PL-05-QUOTA", [60, 40], () => qtys(runPlan(std({ purchasing_sources: [buy({ id: "A", share: 0.6 }), buy({ id: "B", supplier: "SUP2", share: 0.4 })] }))));
// a receipt due long after the horizon must not be netted against this month's demand
T("PL-06-FARRECEIPT", 100, () => q(runPlan(std({ demand: [dem(100, "2027-01-25")], receipts: [{ id: "R", kind: "purchase", location: "P", product: "FG", qty: 100, due_date: "2027-06-01" }] }))));
// releasing statistical forecast must not delete a typed forecast for a series with no history
T("PL-07-RELEASEWIPE", 500, () => (forecast as any).releaseForecast(base({ history: hist(Array(10).fill(100)), products: [{ id: "FG", type: "FG" }, { id: "NEW", type: "FG" }], demand: [dem(500, "2027-01-11", { kind: "forecast", product: "NEW" })] })).dataset.demand.filter((d: any) => d.product === "NEW").reduce((s: number, d: any) => s + d.qty, 0));
// history ends two weeks before the first forecast week: index 32 is skipped -> 20,30,40,10
T("PL-08-SEASONGAP", [20, 30, 40, 10], () => fc(hist(Array.from({ length: 32 }, (_, i) => [10, 20, 30, 40][i % 4]), "2026-12-21"), { forecasting: { season_length: 4 } }).series[0].forecast.slice(0, 4).map((p: any) => p.final));
// 12 calendar months: each month once
T("PL-09-MONTHS", 12, () => { const h: any[] = []; for (const y of [2025, 2026]) for (let m = 1; m <= 12; m++) h.push({ location: "P", product: "FG", date: `${y}-${String(m).padStart(2, "0")}-15`, qty: 100 }); return new Set(fc(h, { forecasting: { period: "month" }, settings: { planning_start: "2027-01-01", horizon_days: 360 } }).periods.map((p: string) => p.slice(0, 7))).size; });
// machine down 60 days must reduce what-if service
T("PL-10-MACHINEDOWN", "service<1", () => (an as any).runWhatIf(base({ settings: { capacity_constrained: true }, resources: [res()], location_products: [lp()], production_sources: [route()], demand: [dem(20, "2027-01-18")] }), [{ label: "b", chips: [] }, { label: "d", chips: [{ kind: "machine_down", resource: "R1", days: 60 }] }]).scenarios[1].service, (a) => a < 1);
// 70 late orders x 10 units x price 100 = 70,000 at risk
T("PL-11-MONEYATRISK", 70000, () => (an as any).runTower(std({ purchasing_sources: [buy({ lead_time_days: 60 })], demand: Array.from({ length: 70 }, (_, i) => dem(10, "2027-01-18", { id: "S" + i })) })).money_at_risk);
// overload with every order on time -> no revenue at risk
T("PL-11-FAKERISK", 0, () => (an as any).runTower(base({ resources: [res()], location_products: [lp()], production_sources: [route()], demand: [dem(100, "2027-01-25")] })).money_at_risk);
// lane tariff 20,000 per shipment must show in the freight view (10 t truck, one 1 t unit)
T("PL-12-FREIGHTVIEW", 20000, () => (transport as any).runTransportEngine(base({ products: [{ id: "FG", type: "FG", weight_kg: 1000 }], lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_shipment: 20000, vehicle_capacity_kg: 10000 }] }], receipts: [{ id: "T1", kind: "transfer", origin: "P", location: "DC", product: "FG", qty: 1, due_date: "2027-01-08" }] })).groups[0].cost);
// foreign-currency price with no rate must be reported, not taken 1:1
T("PL-13-FXMISSING", true, () => { const p = runPlan(std({ purchasing_sources: [buy({ currency: "USD" })] })); return p.issues.length + p.exceptions.length > 0; });
// Policy: SAP alternative-based confirmation needs a configured rule; picked: no lane, no promise.
// no lane from P to DC -> P stock cannot be promised to DC
T("PL-14-NOLANE", 0, () => (planning as any).runPromise(base({ location_products: [lp({ location: "DC" }), lp({ on_hand: 100 })], demand: [dem(100, "2027-01-18", { id: "S1", location: "DC" })] }), "entry").orders[0].on_time);
// Why an order is there. Stock 60 + open order 20 = 80; the customer order takes 100: short 20 (need). Back up to the
// safety stock of 40: +40 (buffer). 60 is bought in steps of 25: 75, so +15 (lot size). 20 + 40 + 15 = 75.
const reqs = (ds: any) => (planning as any).runPurchasing(ds).requisitions;
T("PL-15-WHY", { qty: 75, stock: 60, on_order: 20, for_need: 20, for_buffer: 40, for_lot_size: 15, lot_rule: { kind: "rounding", qty: 25 }, serves: ["S9 100 2027-01-18"] }, () => {
  const [r] = reqs(std({ location_products: [lp({ on_hand: 60, safety_stock: { method: "fixed", qty: 40 } })], purchasing_sources: [buy({ rounding_qty: 25 })],
    receipts: [{ id: "R1", kind: "purchase", location: "P", product: "FG", qty: 20, due_date: "2027-01-08" }], demand: [dem(100, "2027-01-18", { id: "S9" })] }));
  const w = r.why;
  return { qty: r.qty, stock: w.stock, on_order: w.on_order, for_need: w.for_need, for_buffer: w.for_buffer, for_lot_size: w.for_lot_size, lot_rule: w.lot_rule, serves: w.serves.map((s: any) => `${s.id} ${s.qty} ${s.date}`) };
});
// Ordered two weeks at a time: 30 for Mon 01-18 and the 50 of the week after come in one order of 80; 50 is for later.
T("PL-15-WHYPERIOD", [80, 30, 50, { kind: "period", qty: 2 }], () => {
  const [r] = reqs(std({ location_products: [lp({ lot_sizing: { policy: "POQ", periods: 2 } })], demand: [dem(30, "2027-01-18"), dem(50, "2027-01-25")] }));
  return [r.qty, r.why.for_need, r.why.for_lot_size, r.why.lot_rule];
});
// A part is bought for the customer orders of the product it goes into: 2 RM for each of 100 FG on order S9.
T("PL-15-WHYPART", [200, "RM", "S9 FG 100"], () => { const [r] = reqs(bom({}, {}, { demand: [dem(100, "2027-01-18", { id: "S9" })] })); const s = r.why.serves[0]; return [r.why.for_need, r.product, `${s.id} ${s.product} ${s.qty}`]; });
// Ordering what is due leaves nothing to order again, even when it can only arrive late: needed today, 7 days away.
T("PR-01-ORDERTWICE", [1, 1, 0], () => {
  const ds = std({ demand: [dem(100, "2027-01-04")] }), first = reqs(ds);
  const made = (buying as any).createPurchaseOrders(ds, first.map((r: any) => ({ id: r.id })), "2027-01-04");
  return [first.length, made.report.created.length, reqs(made.dataset).length];
});
// Fixed lead time 1 working day, 40 units x 1 h on one 8 h machine = 40 h = 5 machine days. The order cannot be made in its one day.
// It would have to begin on Tue 01-19 to be done on Mon 01-25 at the last moment. A run that can't keep the plan's start has one working day
// in hand (the setting's default): Mon 01-18 to Fri 01-22, there on Sat 01-23, 8 h each day. 8 units = 8 h fit the one day: Fri 01-22 for Mon 01-25.
for (const [n, start, there] of [[40, "2027-01-18", "2027-01-23"], [8, "2027-01-22", "2027-01-25"]] as const) T("PL-16-FIXEDLT-" + n, [start, there, 8], () => {
  const p = runPlan(base({ settings: { capacity_constrained: true }, location_products: [lp()], resources: [res()], production_sources: [route({ lead_time_days: 1 })], demand: [dem(n, "2027-01-25")] }));
  const day = Math.max(...Object.values(p.resources[0].daily_load as Record<string, number>));
  return [p.orders[0].start_date, p.orders[0].available_date, day];
});
// A1 takes 10 h for every Monday and B1 needs 40 h for Mon 02-01 on the same 8 h machine. Counted back from the evening of that Monday B1 has
// to begin on Tue 01-26, so A1 for 02-01 goes before it. A1 for 01-25 has Thu 21 (8 h) and Fri 22 until 8:00 (2 h); the next A1 takes the 6 h left
// of Friday and Mon 25 until 10:00 (4 h). B1 follows at 10:00: 4 h on Mon 25, 32 h Tue to Fri, 4 h on Mon 02-01: done that day, in time, and never
// more than 8 h a day.
T("PL-17-FREEHOURS", ["2027-01-25", "2027-02-01", 1, 8], () => {
  const p = runPlan(base({ settings: { capacity_constrained: true, horizon_days: 56 }, products: ["A1", "B1"].map((id) => ({ id, type: "FG" })), location_products: ["A1", "B1"].map((product) => lp({ product })),
    resources: [res()], production_sources: ["A1", "B1"].map((product) => route({ id: "MK-" + product, product })),
    demand: [...["01-18", "01-25", "02-01"].map((d) => dem(10, "2027-" + d, { product: "A1" })), dem(40, "2027-02-01", { product: "B1" })] }));
  const b = p.orders.find((o: any) => o.product === "B1");
  return [b.start_date, b.available_date, p.kpis.on_time_fill_rate, Math.max(...Object.values(p.resources[0].daily_load as Record<string, number>))];
});
// 200 h wanted in one 40 h week = 500%. The what-if row says so: what doesn't fit is made in other weeks.
T("PL-18-WHATIFNOTE", [true, true], () => [false, true].map((held) => (an as any).runWhatIf(base({ settings: { capacity_constrained: held }, resources: [res()], location_products: [lp()], production_sources: [route({ lead_time_days: 5 })], demand: [dem(200, "2027-01-25")] }), [{ label: "a", chips: [] }]).scenarios[0].note !== ""));
