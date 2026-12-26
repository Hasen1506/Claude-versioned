// Hand-worked cases for promising, postings, money and freight. The working is in the comment above each case; the
// expected value comes from the working. 2027-01-04 is a Monday; weekends don't work.
import { runFinance } from "../../server/engine/analytics.ts";
import { buildAccountingView } from "../../server/engine/commercial.ts";
import { carryingRate, runPlan as plan } from "../../server/engine/core.ts";
import { postActual } from "../../server/engine/execution.ts";
import { runPromise } from "../../server/engine/planning.ts";
import { runSop } from "../../server/engine/sop.ts";
import { runTower, runTowerFix } from "../../server/engine/tower.ts";
import { executeTransportAction, runTransportEngine } from "../../server/engine/transport.ts";
import { base, bom, buy, dem, lp, res, route, std, T } from "./fixtures.ts";

const runPlan = plan as any;
const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86400000;
const stock = (ds: any, location: string) => ds.location_products.find((x: any) => x.location === location)?.on_hand ?? 0;
/** Post one after another; a refused posting changes nothing. */
const post = (ds: any, ...steps: any[]) => {
  const said: boolean[] = [];
  for (const step of steps) {
    const r = (postActual as any)(ds, step);
    said.push(r.report.ok);
    if (r.report.ok) ds = r.dataset;
  }
  return { ds, said };
};
const transfer = (qty: number, o: any = {}) => base({
  lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 2 }] }],
  location_products: [lp({ on_hand: 100, unit_cost: 7 }), lp({ location: "DC", unit_cost: 7 })],
  receipts: [{ id: "TR1", kind: "transfer", location: "DC", source: "L", product: "FG", qty, due_date: "2027-01-08" }], ...o });

// make to order, 15 in stock that belong to no order, 40 ordered: 40 - 15 = 25 to make
T("H-MTO-FREESTOCK", [25], () => runPlan(base({ location_products: [lp({ on_hand: 15, strategy: "MTO" })], production_sources: [route({ operations: [], lead_time_days: 2 })], demand: [dem(40, "2027-01-18", { id: "S1" })] })).orders.map((o: any) => o.qty));

// 8 h a day at 0.2 h a unit = 40 a day, so 200 units take 5 days. Two such orders, nothing in stock: the first fills
// 01-04..08, the second 01-11..15, exactly a week behind it
T("H-CTP-QUEUE", 7, () => {
  const r: any = runPromise(base({ location_products: [lp()], resources: [res()], production_sources: [route({ operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 0.2 }] })],
    demand: [dem(200, "2027-01-05", { id: "A" }), dem(200, "2027-01-05", { id: "B" })] }) as any, "entry");
  const last = r.orders.map((o: any) => o.lines.map((c: any) => c.date).sort().at(-1)).sort();
  return days(last[0], last[1]);
});

// 40 of 100 shipped and received: 60 left at the plant, 40 arrived, 60 still to come; 70 more is refused, 60 closes it
T("H-TRANSFER-PART", [60, 40, 60, false, 0, 100], () => {
  const a = post(transfer(100), { action: "ship", order: "TR1", qty: 40 }, { action: "receive", order: "TR1", qty: 40 });
  const b = post(a.ds, { action: "receive", order: "TR1", qty: 70 });
  const c = post(b.ds, { action: "receive", order: "TR1", qty: 60 });
  return [stock(a.ds, "P"), stock(a.ds, "DC"), a.ds.receipts[0].qty, b.said[0], stock(c.ds, "P"), stock(c.ds, "DC")];
});

// an order for 10 delivered in full is closed with 90 left; taking the delivery back opens it for 10 with 100 in stock
T("H-REVERSE-REOPENS", [90, 0, 100, 10], () => {
  const a = post(base({ location_products: [lp({ on_hand: 100 })], demand: [dem(10, "2027-01-08", { id: "S1" })] }), { action: "deliver", order: "S1", qty: 10, ship_from: "P" });
  const open = (ds: any) => ds.demand.filter((d: any) => d.id === "S1").reduce((s: number, d: any) => s + d.qty, 0);
  const b = post(a.ds, { action: "reverse", movement: a.ds.movements.at(-1).id });
  return [stock(a.ds, "P"), open(a.ds), stock(b.ds, "P"), open(b.ds)];
});

// 100 worth 7 each leave the plant: 700 is in transit until they arrive, then 0; every voucher balances
T("H-LEDGER-TRANSIT", [700, 0, true], () => {
  const inTransit = (ds: any) => (buildAccountingView(ds) as any).vouchers.flatMap((v: any) => v.lines).filter((l: any) => l.account === "1410").reduce((s: number, l: any) => s + l.debit - l.credit, 0);
  const a = post(transfer(100), { action: "ship", order: "TR1" });
  const b = post(a.ds, { action: "receive", order: "TR1" });
  const balanced = (buildAccountingView(b.ds) as any).vouchers.every((v: any) => Math.abs(v.lines.reduce((s: number, l: any) => s + l.debit - l.credit, 0)) < 0.005);
  return [inTransit(a.ds), inTransit(b.ds), balanced];
});

// 100 FG need 200 RM at 10 = 2,000. The supplier sells at least 250, so 2,500 is bought and 500 serves nobody.
// Making costs 100 x 3 = 300. Sold at 100 each: 10,000 - 2,000 - 300 = 7,700 (no holding cost here)
T("H-COSTTOSERVE", [2500, 2000, 500, 300, 10000, 7700, true], () => {
  const f: any = runFinance(bom({}, { conversion_cost_per_unit: 3 }, { settings: { wacc: 0, holding_spread: 0 }, purchasing_sources: [buy({ product: "RM", id: "PR", moq: 250 })] }) as any);
  const line = f.reconciliation.lines.find((l: any) => l.category === "purchase");
  const row = f.serve[0];
  return [line.plan, line.served, line.unabsorbed, row.costs.production, row.revenue, row.margin, f.reconciliation.reconciled];
});

// lane tariff 20,000 a truck of 10 t; loads of 6, 5 and 4 t: 6 + 4 fill one truck and 5 needs another = 40,000
const three = () => base({ products: [{ id: "FG", type: "FG", weight_kg: 1000 }], location_products: [lp({ on_hand: 100 })],
  lanes: [{ id: "L", origin: "P", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_shipment: 20000, vehicle_capacity_kg: 10000 }] }],
  receipts: [6, 5, 4].map((qty, i) => ({ id: `T${i}`, kind: "transfer", source: "L", location: "DC", product: "FG", qty, due_date: "2027-01-08" })) });
T("H-LOADS", [40000, [10000, 5000], [1, 0.5]], () => {
  const g: any = runTransportEngine(three() as any).groups[0];
  return [g.cost, g.vehicles.map((v: any) => v.weight_kg), g.vehicles.map((v: any) => v.fill)];
});
// the truck with 6 + 4 leaves: 10 of the 100 units are off the plant's stock
T("H-FREIGHT-SHIP", [90, "shipped"], () => {
  const planned: any = executeTransportAction(three() as any, "plan", {});
  const full = planned.dataset.freight_orders.find((f: any) => f.weight_kg === 10000).id;
  const out: any = executeTransportAction(planned.dataset, "ship", { order: full }).dataset;
  return [stock(out, "P"), out.freight_orders.find((f: any) => f.id === full).status];
});

// a week's forecast is one order by default: 70 a week for 2 weeks = 70 and 70, not one order a day
T("H-DEFAULT-WEEKLOT", [70, 70], () => runPlan(std({ demand: ["01-11", "01-18"].map((d) => dem(70, `2027-${d}`, { kind: "forecast", period_days: 7 })) })).orders.map((o: any) => o.qty));

// the medium-term plan buys what the parts list needs: 100 made x 2 RM = 200, 50 are in stock, 150 x 10 = 1,500;
// the 7-day lead time is one weekly bucket
T("H-SOP-PARTS", [100, 150, 1500, 1], () => {
  const r: any = runSop(bom({}, {}, { sop: { mode: "cost", bucket: "week" }, location_products: [lp(), lp({ product: "RM", on_hand: 50 })], demand: [dem(100, "2027-01-25")] }) as any);
  const total = (kind: string) => r.flows.filter((f: any) => f.kind === kind).reduce((s: number, f: any) => s + f.qty.reduce((a: number, x: number) => a + x, 0), 0);
  return [total("make"), total("buy"), r.economics.purchase, r.flows.find((f: any) => f.kind === "buy").lead_buckets];
});

const kpis = (ds: any, ...ids: string[]) => { const all = runTower(ds).kpis; return ids.map((id) => { const v = all.find((k) => k.id === id)!.value; return v === null ? null : Math.round(v * 1000) / 1000; }); };
// 100 on hand at 10 each. 60 were sold 50 days ago and 40 sold 20 days ago, so stock was 140 for 30 days and 100 for
// 20: (140 x 30 + 100 x 20) / 50 = 124 = 1,240. Goods sold cost 100 x 10 = 1,000 in 50 days.
// Days of inventory = 1,240 / 1,000 x 50 = 62; turns = 1,000 x 365 / 50 / 1,240 = 5.887
const journal = ([["2026-11-15", 60], ["2026-12-15", 40]] as const).map(([date, qty], i) => ({ id: `M${i}`, date, type: "sale", location: "P", product: "FG", qty }));
T("H-DIO", [62, 5.887], () => kpis(std({ location_products: [lp({ on_hand: 100 })], movements: journal }), "dio", "inventory_turns"));

// Order A: 10 of 10 on the day. B: 10 of 10, two days late. C: 8 of 10 on the day. D: cancelled, nothing delivered, so
// it is no delivery. On time in full: 1 of 3. Units on time: 10 + 0 + 8 of 30 = 0.6
const shut = (id: string, delivered: number, on: string | null, o: any = {}) => ({ id, kind: "sales", location: "P", product: "FG", ordered_qty: 10, delivered_qty: delivered,
  due_date: "2026-12-21", first_delivery: on, last_delivery: on, closed_on: on ?? "2026-12-21", cancelled: false, ...o });
T("H-OTIF", [0.333, 0.6], () => kpis(std({ closed_orders: [shut("A", 10, "2026-12-21"), shut("B", 10, "2026-12-23"), shut("C", 8, "2026-12-21"), shut("D", 0, null, { cancelled: true })] }), "otif_requested", "fill_rate"));

// 100 sold at 100 are late because the parts take 30 days. The late part, the late assembly and the late sales order
// are one problem for the customer: 100 x 100 = 10,000 once, although several items each hold it up
T("H-LATE-ONCE", [10000, true], () => {
  const t = runTower(bom({}, {}, { purchasing_sources: [buy({ product: "RM", id: "PR", lead_time_days: 30 })], demand: [dem(100, "2027-01-11", { id: "S1" })] }));
  const late = t.worklist.filter((w) => w.money_at_risk > 0);
  return [t.money_at_risk, late.length > 1 && late.every((w) => w.money_at_risk === 10000)];
});

// 100 are due on 25 January but the customer wants them on the 11th, and a new order takes 30 days. Bringing the order
// forward to the 11th delivers all 100: 10,000 at risk before, nothing after
T("H-FIX-EXPEDITE", ["2027-01-11", 10000, 0], () => {
  const ds = std({ purchasing_sources: [buy({ lead_time_days: 30 })], demand: [dem(100, "2027-01-11", { id: "S1" })],
    receipts: [{ id: "PO1", kind: "purchase", source: "PU", location: "P", product: "FG", qty: 100, due_date: "2027-01-25" }] });
  const f = runTowerFix(ds, runTower(ds).worklist.find((w) => w.order_id === "PO1")!.key);
  return [f.edits[0]?.value, f.before_total, f.after_total];
});

// 1,000 billed 10 days ago and 500 billed 30 days ago, of which 250 is paid: 1,250 owed. Counting back: 10 days use up
// the 1,000, 19 days had no billing, and the 250 left is half of the 500 billed on the 30th day: 10 + 19 + 0.5 = 29.5
T("H-DSO", [29.5], () => kpis(std({ invoices: [["I1", "2026-12-25", 1000, 0], ["I2", "2026-12-05", 500, 250]].map(([id, date, amount, paid]) => ({
  id, kind: "invoice", customer: "C", date, due_date: "2027-01-31", cancelled: false, lines: [{ product: "FG", qty: 1, price: amount, amount, tax: 0 }],
  payments: paid ? [{ id: "R1", date: "2026-12-20", amount: paid }] : [] })) }), "dso"));

// List price 100, this customer's price 90 less 10%, and 5% off everything they buy: 90 x 0.9 x 0.95 = 76.95.
// 100 sold = 7,695 in the finance view and in the promise
T("H-ONE-PRICE", [7695, 7695], () => {
  const ds = std({ locations: [{ id: "P", type: "plant" }, { id: "SUP", type: "supplier" }, { id: "C", type: "customer" }],
    lanes: [{ id: "L", origin: "P", destination: "C", modes: [{ mode: "truck_ftl", transit_days: 1 }] }], location_products: [lp({ on_hand: 100 })],
    customers: [{ customer: "C", discount: 0.05 }], customer_prices: [{ customer: "C", product: "FG", price: 90, discount: 0.1 }],
    demand: [dem(100, "2027-01-18", { id: "S1", location: "C" })] });
  return [runFinance(ds).serve[0].revenue, runPromise(ds, "entry").orders[0].value];
});

// No rates entered: capital 12% + holding 8% = 20% a year. 100 units worth 36.50 for one week = 3,650 x 0.20 x 7/365 = 14
T("H-DEFAULT-HOLDING", [0.2, 14], () => {
  const ds: any = base({ location_products: [lp({ on_hand: 100, unit_cost: 36.5 })], demand: [] });
  delete ds.settings.wacc; delete ds.settings.holding_spread;
  return [carryingRate(ds), Math.round(runPlan(ds).nodes[0].buckets[0].holding_cost * 100) / 100];
});

// A company that gives no horizon plans 182 days ahead. This plan orders 60 and 40 to fill two gaps; the base plan before
// it ordered 60 and 50. The 60 kept its date and quantity, the 40 did not: 1 of 2.
T("KPI-STABILITY-NO-HORIZON", [0.5, 1, 2], () => {
  const company = (second: number): any => {
    const ds: any = base({ location_products: [lp()], purchasing_sources: [buy()], demand: [dem(60, "2027-01-25", { id: "D1" }), dem(second, "2027-02-08", { id: "D2" })] });
    delete ds.settings.horizon_days;
    return ds;
  };
  const k = runTower(company(40), { previous: { label: "V1", dataset: company(50) } }).kpis.find((x) => x.id === "plan_stability")!;
  return [k.value, k.numerator, k.denominator];
});
