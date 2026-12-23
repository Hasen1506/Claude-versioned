// The forms against the calculations: what a form shows for a field nobody filled in is the value the calculation
// uses. Writing the shown value into the record must therefore change nothing, for every field of every form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CALLS } from "../server/api/calls.ts";
import { getExample } from "../server/examples.ts";
import { DATASET_SCHEMA_DEFS as DEFS } from "../server/schema_defs.ts";
import { runPlan } from "../server/engine/core.ts";
import { createOneOffPo } from "../server/engine/buying.ts";
import { shownValue, withValue } from "../scp/web/src/schema/fieldValue";
import { bom, buy, std } from "./golden/fixtures.ts";

type Rec = Record<string, any>;
const EXAMPLES = ["kitchenware_network", "chennai_port_pumps"];

/** The answer of a calculation, without its running time and without the settings and price records handed back as entered. */
async function ask(path: string, ds: Rec): Promise<string> {
  const out = await CALLS[path]({ b: { dataset: ds }, q: {}, by: "" } as never);
  return JSON.stringify(out, (k, v) => (/second|elapsed|_ms$|sha|hash|^settings$|^info_records$/.test(k) || (typeof v === "string" && / s\)\.$/.test(v)) ? undefined : typeof v === "number" ? +v.toPrecision(9) : v));
}
/** The fields a form shows with a value of their own while the record says nothing. */
const shown = (def: string, rec: Rec) => Object.entries((DEFS[def] as Rec).properties as Rec)
  .filter(([k, f]) => f.default !== undefined && rec[k] === undefined && ![...f["x-also"] ?? [], ...f["x-loss"] ?? []].some((n: string) => rec[n] !== undefined));

const SETTINGS: [string, string, string[]][] = [
  ["settings", "Settings", ["/plan", "/inventory", "/finance"]], ["forecasting", "ForecastSettings", ["/forecast", "/inventory/policy"]],
  ["sop", "SopSettings", ["/sop"]], ["scheduling", "ScheduleSettings", ["/schedule", "/plan"]], ["inventory", "InventorySettings", ["/inventory", "/plan"]],
  ["promising", "PromiseSettings", ["/promise", "/promise/bop"]], ["purchasing", "PurchasingSettings", ["/purchasing", "/plan"]],
  ["sales", "SalesSettings", ["/sales"]], ["execution", "ExecutionSettings", ["/plan", "/actuals", "/valuation"]],
  ["transport", "TransportSettings", ["/transport"]], ["tower", "TowerSettings", ["/tower"]], ["finance", "FinanceSettings", ["/finance"]],
];
for (const [part, def, paths] of SETTINGS) {
  test(`FORM-01 ${def}: the values an empty form shows are the ones in use`, async () => {
    const ds: Rec = structuredClone(getExample(EXAMPLES[0]));
    const kept = part === "settings" ? { planning_start: ds.settings.planning_start, currency: ds.settings.currency, fx_rates: ds.settings.fx_rates, horizon_days: ds.settings.horizon_days } : {};
    ds[part] = kept;
    const wrong: string[] = [];
    const before = Object.fromEntries(await Promise.all(paths.map(async (p) => [p, await ask(p, ds)])));
    for (const [k, f] of shown(def, kept)) {
      if (k === "company_name") continue;
      const filled = { ...ds, [part]: { ...kept, [k]: f.default } };
      for (const p of paths) if ((await ask(p, filled)) !== before[p]) wrong.push(`${k} = ${JSON.stringify(f.default)} changes ${p}`);
    }
    assert.deepEqual(wrong, []);
  });
}

const RECORDS: [string, string, string[]][] = [
  ["locations", "Location", ["/plan"]], ["products", "Product", ["/plan", "/purchasing"]], ["location_products", "LocationProduct", ["/plan", "/inventory"]],
  ["resources", "Resource", ["/plan", "/schedule"]], ["production_sources", "ProductionSource", ["/plan", "/schedule"]], ["purchasing_sources", "PurchasingSource", ["/plan", "/inventory", "/purchasing"]],
  ["lanes", "TransportLane", ["/plan", "/transport"]], ["vendors", "Vendor", ["/purchasing", "/plan"]], ["customers", "Customer", ["/sales", "/promise"]],
  ["changeovers", "Changeover", ["/schedule"]], ["demand", "DemandRecord", ["/plan", "/promise"]], ["events", "DemandEvent", ["/forecast"]], ["npi", "NpiRule", ["/forecast"]],
  ["allocations", "Allocation", ["/promise"]], ["calendars", "Calendar", ["/plan"]], ["mrp_groups", "MrpGroup", ["/plan"]], ["receipts", "ScheduledReceipt", ["/plan"]],
  ["storage_types", "StorageType", ["/warehouse"]], ["bins", "Bin", ["/warehouse"]], ["carriers", "Carrier", ["/transport"]], ["payment_terms", "PaymentTerms", ["/finance"]],
];
for (const [list, def, paths] of RECORDS) {
  test(`FORM-02 ${def}: the value shown for an empty field is the one in use`, async () => {
    const wrong: string[] = [];
    for (const name of EXAMPLES) {
      const ds: Rec = getExample(name);
      const rows: Rec[] = ds[list] ?? [];
      if (!rows.length) continue;
      const before = Object.fromEntries(await Promise.all(paths.map(async (p) => [p, await ask(p, ds)])));
      const fields = Object.keys((DEFS[def] as Rec).properties);
      for (const k of fields) {
        let some = false;
        const next = rows.map((r) => { const f = shown(def, r).find(([n]) => n === k); if (!f) return r; some = true; return { ...r, [k]: f[1].default }; });
        if (!some) continue;
        for (const p of paths) if ((await ask(p, { ...ds, [list]: next })) !== before[p]) wrong.push(`${name}: ${k} changes ${p}`);
      }
    }
    assert.deepEqual(wrong, []);
  });
}

const props = (def: string) => (DEFS[def] as Rec).properties as Rec;
const planned = (ds: Rec) => runPlan(ds as never).orders.filter((o: Rec) => o.kind === "buy").reduce((t: number, o: Rec) => t + o.qty, 0);

test("FORM-03 a minimum order an import called moq is shown in the form, and changing it there changes the plan", () => {
  // 100 wanted, the supplier's minimum is 500: 500 are bought. With the minimum changed to 300 in the form: 300.
  const source = buy({ moq: 500 }), field = props("PurchasingSource").min_order_qty;
  assert.equal(shownValue(field, source, "min_order_qty"), 500);
  assert.equal(planned(std({ purchasing_sources: [source] })), 500);
  const changed = withValue(field, source, "min_order_qty", 300);
  assert.deepEqual([changed.moq, shownValue(field, changed, "min_order_qty")], [undefined, 300]);
  assert.equal(planned(std({ purchasing_sources: [changed] })), 300);
});

test("FORM-04 a loss an import called assembly_scrap is shown as the yield, and changing the yield replaces it", () => {
  // 20 % lost is a yield of 80 %: 80 good ones need 100 started, 2 parts each: 200 parts. A yield of 50 %: 160 started, 320 parts.
  const make = { id: "MK", location: "P", product: "FG", components: [{ product: "RM", qty: 2 }], operations: [], assembly_scrap: 0.2 }, field = props("ProductionSource").yield_rate;
  const need = (ps: Rec) => planned(bom({}, {}, { production_sources: [ps], demand: [{ kind: "sales_order", location: "P", product: "FG", qty: 80, date: "2027-01-18" }] }));
  assert.equal(shownValue(field, make, "yield_rate"), 0.8);
  assert.equal(need(make), 200);
  assert.equal(need(withValue(field, make, "yield_rate", 0.5)), 320);
});

test("FORM-05 a pack size under its other name counts when a purchase order is written, as it does in the plan", () => {
  // 100 wanted in packs of 12: 9 packs, 108
  const ds = std({ purchasing_sources: [buy({ order_multiple: 1, rounding_qty: 12 })] });
  assert.equal(planned(ds), 108);
  const { dataset } = createOneOffPo(ds, "PU", 100) as Rec;
  assert.equal(dataset.receipts.reduce((t: number, r: Rec) => t + r.qty, 0), 108);
});

test("FORM-06 a customer group made in the form takes only the orders it names", async () => {
  // 100 in stock. An urgent order for 100 due the 11th, a low one for 100 due the 8th. The group "may be cut" takes
  // priority 9 only, "keep" takes priority 1: the urgent order gets the stock although the other is due first.
  const order = (id: string, priority: number, date: string) => ({ id, kind: "sales_order", location: "P", product: "FG", qty: 100, date, priority });
  const ds = std({ purchasing_sources: [], location_products: [{ location: "P", product: "FG", on_hand: 100 }], demand: [order("LOW", 9, "2027-01-08"), order("TOP", 1, "2027-01-11")] });
  const group = (o: Rec) => ({ ...Object.fromEntries(Object.entries(props("BopSegment")).map(([k, f]) => [k, f.default])), ...o });
  ds.promising = { bop_segments: [group({ name: "May be cut", priorities: [9], strategy: "lose" }), group({ name: "Keep", priorities: [1], strategy: "win" })] };
  const out = await CALLS["/promise/bop"]({ b: { dataset: ds }, q: {}, by: "" } as never) as Rec;
  assert.deepEqual(Object.fromEntries(out.bop.map((r: Rec) => [r.order, [r.segment, r.after_confirmed]])), { TOP: ["Keep", 100], LOW: ["May be cut", 0] });
});
