// Small companies for the hand-worked cases, and the one-line way to state a case.
import assert from "node:assert/strict";
import test from "node:test";

// ---------------- fixtures (every call returns a fresh object) ----------------
export const base = (o: any = {}): any => ({
  locations: [{ id: "P", type: "plant" }, { id: "DC", type: "dc" }, { id: "SUP", type: "supplier" }, { id: "SUP2", type: "supplier" }, { id: "C", type: "customer" }],
  products: [{ id: "FG", type: "FG", price: 100 }, { id: "RM", type: "RM", price: 10 }],
  location_products: [], purchasing_sources: [], production_sources: [], lanes: [], resources: [], demand: [], receipts: [], history: [],
  ...o,
  settings: { company_name: "T", currency: "INR", planning_start: "2027-01-04", horizon_days: 28, bucket: "week", wacc: 0.12, holding_spread: 0.06, ...(o.settings || {}) },
});
export const buy = (o: any = {}) => ({ id: "PU", supplier: "SUP", location: "P", product: "FG", lead_time_days: 7, price: 10, ...o });
export const dem = (qty: number, date: string, o: any = {}) => ({ kind: "sales_order", location: "P", product: "FG", qty, date, ...o });
export const lp = (o: any = {}) => ({ location: "P", product: "FG", on_hand: 0, ...o });
export const std = (o: any = {}) => base({ purchasing_sources: [buy()], location_products: [lp()], demand: [dem(100, "2027-01-18")], ...o });
export const bom = (comp: any = {}, ps: any = {}, o: any = {}) => base({
  location_products: [lp()], demand: [dem(100, "2027-01-18")], purchasing_sources: [buy({ product: "RM", id: "PR" })],
  production_sources: [{ id: "MK", location: "P", product: "FG", components: [{ product: "RM", qty: 2, ...comp }], operations: [], ...ps }], ...o,
});
export const res = (o: any = {}) => ({ id: "R1", location: "P", units: 1, shifts_per_day: 1, hours_per_shift: 8, finite: true, cost_per_hour: 100, ...o });
export const route = (o: any = {}) => ({ id: "MK", location: "P", product: "FG", components: [], operations: [{ seq: 10, resource: "R1", run_hours_per_unit: 1 }], ...o });
export function T(id: string, expected: unknown, f: () => any, ok?: (a: any) => boolean) {
  test(id, async () => {
    const actual = await f();
    if (ok) assert.ok(ok(actual), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    else assert.deepEqual(actual, expected);
  });
}
