/**
 * [IMP-1] Permanent anti-regression domain & pack invariant gate.
 * Pure behavioral checks (zero source/HTML string greps per CLAUDE.md rule 7).
 * Reuses `leastLate` from `tests/golden/bound.ts` rather than duplicating LP bound logic.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { getExample, listExamples } from "../server/examples.ts";
import { shapeErrors } from "../server/checkShape.ts";
import { runPlan, validateDataset } from "../server/engine/core.ts";
import { runPromise, runSop, releaseSop } from "../server/engine/planning.ts";
import { buildAccountingView, exportEinvoiceJson } from "../server/engine/commercial.ts";
import { runForecast } from "../server/engine/forecast.ts";
import type { Dataset } from "../server/types.ts";
import { leastLate } from "./golden/bound.ts";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function assertAllFinite(value: unknown, trail: string): void {
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), `Non-finite number ${value} at ${trail}`);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertAllFinite(value[i], `${trail}[${i}]`);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertAllFinite(v, `${trail}.${k}`);
  }
}

const examples = () => listExamples().map((item) => [item.name, getExample(item.name)!] as const);

test("INV-1: every shipped example has 0 shape errors, blocking=false, and 0 validation issues (incl. GSTIN_CHECKSUM)", () => {
  const all = examples();
  assert.ok(all.length >= 12, `Expected >= 12 examples, got ${all.length}`);
  for (const [name, ds] of all) {
    assert.ok(ds, `Missing example ${name}`);
    const shape = shapeErrors(ds);
    assert.deepEqual(shape, [], `${name} shapeErrors: ${JSON.stringify(shape)}`);
    const v = validateDataset(ds);
    assert.equal(v.blocking, false, `${name} blocking errors: ${JSON.stringify(v.issues)}`);
    assert.deepEqual(v.issues, [], `${name} unexpected validation issues: ${JSON.stringify(v.issues)}`);
  }
});

test("INV-2: runPlan is deterministic and never mutates frozen input datasets across all examples", () => {
  for (const [name, ds] of examples()) {
    const snapBefore = JSON.stringify(ds);
    const frozen = deepFreeze(structuredClone(ds));
    const p1 = runPlan(frozen);
    const p2 = runPlan(frozen);
    assert.equal(JSON.stringify(ds), snapBefore, `${name} input mutated`);
    assert.equal(JSON.stringify(p1), JSON.stringify(p2), `${name} runPlan is non-deterministic`);
  }
});

test("INV-3: runPlan outputs are finite, conserve mass per bucket, have non-negative order qtys, start <= due, and respect LP leastLate bound", () => {
  for (const [name, ds] of examples()) {
    const p = runPlan(ds);
    assertAllFinite(p, `plan:${name}`);
    for (const o of p.orders) {
      assert.ok(o.qty >= 0, `${name} negative order qty on ${o.id}: ${o.qty}`);
      assert.ok(o.start_date <= o.due_date, `${name} start > due on ${o.id}: ${o.start_date} > ${o.due_date}`);
    }
    for (const node of p.nodes) {
      let opening = node.on_hand;
      for (const b of node.buckets) {
        const expected = opening + b.scheduled_receipts + b.planned_receipts - b.gross_independent - b.gross_dependent - b.expiring;
        const diff = Math.abs(expected - b.projected_on_hand);
        assert.ok(
          diff <= 1e-6,
          `${name} mass imbalance on ${node.location}/${node.product} bucket ${b.bucket}: expected ${expected}, got ${b.projected_on_hand} (diff ${diff})`,
        );
        opening = b.projected_on_hand;
      }
    }
  }

  // Reuses tests/golden/bound.ts LP lower bound on a minimal constrained plant (no lot-sizing shortcuts).
  const tiny: Dataset = {
    schema_version: "1",
    settings: {
      company_name: "LP Bound Co",
      currency: "USD",
      planning_start: "2027-01-04",
      horizon_days: 14,
      bucket: "day",
      capacity_constrained: true,
    },
    calendars: [{ id: "C5", name: "Mon-Fri", workdays: [0, 1, 2, 3, 4], holidays: [] }],
    locations: [
      { id: "PLT", name: "Plant", type: "plant" },
      { id: "CUS", name: "Customer", type: "customer" },
    ],
    products: [{ id: "FG", name: "FG", type: "FG", unit_value: 10 }],
    location_products: [{ location: "PLT", product: "FG", on_hand: 20 }],
    resources: [{ id: "M1", name: "M1", location: "PLT", kind: "machine", shifts_per_day: 1, hours_per_shift: 8, efficiency: 1, units: 1, calendar: "C5" }],
    production_sources: [{
      id: "PS-FG",
      location: "PLT",
      product: "FG",
      yield_rate: 1,
      fixed_lead_time_workdays: 0,
      components: [],
      operations: [{ seq: 10, name: "Op", resource: "M1", setup_hours: 0, run_hours_per_unit: 1 }],
    }],
    purchasing_sources: [],
    lanes: [{ id: "L1", origin: "PLT", destination: "CUS", modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 1 }] }],
    receipts: [],
    demand: [{ id: "SO-1", kind: "sales_order", location: "CUS", product: "FG", date: "2027-01-06", qty: 50 }],
  } as unknown as Dataset;
  const bound = leastLate(tiny, [{ location: "CUS", product: "FG", date: "2027-01-06", qty: 50 }]);
  const pr = runPromise(tiny);
  const promisedLate = pr.kpis.qty - pr.kpis.on_time_qty;
  assert.ok(promisedLate + 1e-6 >= bound, `promised late ${promisedLate} beat LP lower bound ${bound}`);
});

test("INV-4: promising satisfies total_confirmed <= total_supply and order-quantity identities", () => {
  // Finite supply case (no replenishment sources, no RLT): cannot confirm more than on_hand + scheduled receipts.
  const finiteDs: Dataset = {
    schema_version: "1",
    settings: {
      company_name: "Finite Supply",
      currency: "USD",
      planning_start: "2027-01-04",
      horizon_days: 28,
      bucket: "day",
    },
    locations: [
      { id: "DC", name: "DC", type: "dc" },
      { id: "C1", name: "C1", type: "customer" },
    ],
    products: [{ id: "SKU", name: "SKU", type: "FG", unit_value: 10 }],
    location_products: [{ location: "DC", product: "SKU", on_hand: 30 }],
    production_sources: [],
    purchasing_sources: [],
    lanes: [{ id: "L1", origin: "DC", destination: "C1", modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 1 }] }],
    receipts: [{ id: "PO-1", kind: "po", location: "DC", product: "SKU", qty: 20, due_date: "2027-01-10" }],
    demand: [
      { id: "SO-1", kind: "sales_order", location: "C1", product: "SKU", date: "2027-01-06", qty: 25, priority: 1 },
      { id: "SO-2", kind: "sales_order", location: "C1", product: "SKU", date: "2027-01-08", qty: 20, priority: 2 },
      { id: "SO-3", kind: "sales_order", location: "C1", product: "SKU", date: "2027-01-12", qty: 30, priority: 3 },
    ],
  } as unknown as Dataset;
  const totalSupply = 30 + 20;
  const fp = runPromise(finiteDs);
  assert.ok(
    fp.kpis.confirmed_qty <= totalSupply + 1e-6,
    `confirmed ${fp.kpis.confirmed_qty} exceeded total_supply ${totalSupply}`,
  );
  assert.equal(fp.kpis.confirmed_qty, 50);
  assert.equal(fp.kpis.unconfirmed_qty, 25);

  for (const [name, ds] of examples()) {
    const pr = runPromise(ds);
    assertAllFinite(pr.kpis, `promise:${name}:kpis`);
    assert.ok(pr.kpis.on_time_qty <= pr.kpis.confirmed_qty + 1e-6, `${name} on_time > confirmed`);
    assert.ok(pr.kpis.confirmed_qty <= pr.kpis.qty + 1e-6, `${name} confirmed > qty`);
    assert.ok(Math.abs(pr.kpis.confirmed_qty + pr.kpis.unconfirmed_qty - pr.kpis.qty) <= 1e-6, `${name} confirmed + unconfirmed != qty`);
    // Every ATP-method line draws strictly from opening stock + receipts + planned supply; check aggregate ATP <= total supply.
    const planSupplyByProduct = new Map<string, number>();
    const addSupply = (prod: string, qty: number) => planSupplyByProduct.set(prod, (planSupplyByProduct.get(prod) ?? 0) + qty);
    for (const lp of ds.location_products ?? []) addSupply(lp.product, Math.max(0, lp.on_hand ?? 0));
    for (const r of ds.receipts ?? []) addSupply(r.product, Math.max(0, r.qty ?? 0));
    for (const o of runPlan(ds).orders) addSupply(o.product, Math.max(0, o.qty));
    const atpByProduct = new Map<string, number>();
    for (const ord of pr.orders) {
      for (const l of ord.lines) {
        if (l.method === "atp") atpByProduct.set(ord.product, (atpByProduct.get(ord.product) ?? 0) + l.qty);
      }
    }
    for (const [prod, used] of atpByProduct) {
      const cap = planSupplyByProduct.get(prod) ?? 0;
      assert.ok(used <= cap + 1e-6, `${name} product ${prod}: ATP confirmed ${used} > total supply ${cap}`);
    }
  }
});

test("INV-5: double-entry accounting vouchers balance to sum === 0 across all examples", () => {
  for (const [name, ds] of examples()) {
    const view = buildAccountingView(ds);
    for (const v of view.vouchers) {
      const diff = v.lines.reduce((acc, l) => acc + l.debit - l.credit, 0);
      assert.ok(Math.abs(diff) <= 1e-6, `${name} voucher ${v.number} unbalanced by ${diff}`);
    }
  }
});

test("INV-6: releaseSop conserves constrained demand without double-counting sales_orders (ED-2)", () => {
  const ds: Dataset = {
    schema_version: "1",
    settings: {
      company_name: "SOP Co",
      currency: "USD",
      planning_start: "2027-01-04",
      horizon_days: 28,
      bucket: "week",
    },
    locations: [
      { id: "PLT", name: "Plant", type: "plant" },
      { id: "DC", name: "DC", type: "dc" },
    ],
    products: [{ id: "FG", name: "FG", type: "FG", price: 100, unit_value: 40 }],
    location_products: [
      { location: "PLT", product: "FG", on_hand: 1000 },
      { location: "DC", product: "FG", on_hand: 0 },
    ],
    production_sources: [],
    purchasing_sources: [],
    lanes: [{ id: "L1", origin: "PLT", destination: "DC", modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 1 }] }],
    demand: [{ id: "SO-1", kind: "sales_order", location: "DC", product: "FG", date: "2027-01-06", qty: 500 }],
  } as unknown as Dataset;
  const sop = runSop(ds);
  assert.equal(sop.ok, true);
  const expectedTotal = sop.demand.reduce((s, d) => s + d.sales.reduce((a, b) => a + b, 0), 0);
  const rel = releaseSop(ds);
  const start = sop.buckets[0].start;
  const end = sop.buckets[sop.buckets.length - 1].end;
  const actualTotal = (rel.dataset.demand ?? [])
    .filter((d) => d.date >= start && d.date <= end)
    .reduce((s, d) => s + d.qty, 0);
  assert.ok(
    Math.abs(actualTotal - expectedTotal) <= 1e-3,
    `releaseSop demand ${actualTotal} != constrained S&OP total ${expectedTotal}`,
  );
});

test("INV-7: GST e-invoice sum(ItemList.*) === ValDtls.* at 0.00 tolerance (ED-13)", () => {
  for (const tax_split of ["cgst_sgst", "igst"] as const) {
    const custGstin = tax_split === "cgst_sgst" ? "27AAGCV2290Q1ZM" : "06AAJCK7716N1ZZ";
    const ds: Dataset = {
      schema_version: "1",
      settings: {
        company_name: "Kaveri Test Pvt Ltd",
        company_tax_id: "27AAJCK4821M1Z5",
        company_address: "1 Mill Road, Pune 411001",
        company_region: "Maharashtra",
        currency: "INR",
        planning_start: "2026-01-05",
        horizon_days: 28,
        bucket: "week",
      },
      locations: [
        { id: "PLT", name: "Pune Plant", type: "plant", tax_id: "27AAJCK4821M1Z5", address: "1 Mill Road, Pune 411001", region: "Maharashtra" },
        { id: "CUS", name: "Buyer Ltd", type: "customer", tax_id: custGstin, address: "10 Park Rd, Mumbai 400001", region: tax_split === "cgst_sgst" ? "Maharashtra" : "Haryana" },
      ],
      products: [{ id: "P1", name: "Widget", type: "FG", base_uom: "EA", hsn: "7323", price: 33.36, tax_rate: 0.18 }],
      location_products: [],
      production_sources: [],
      purchasing_sources: [],
      lanes: [],
      invoices: [{
        id: "INV-1",
        kind: "invoice",
        date: "2026-01-10",
        customer: "CUS",
        currency: "INR",
        tax_rate: 0.18,
        tax_split,
        lines: [
          { product: "P1", qty: 1, price: 33.36, tax_rate: 0.18 },
          { product: "P1", qty: 1, price: 33.36, tax_rate: 0.18 },
          { product: "P1", qty: 1, price: 33.36, tax_rate: 0.18 },
        ],
      }],
    } as unknown as Dataset;

    const exp = exportEinvoiceJson(ds);
    const docs = JSON.parse(exp.text) as {
      ItemList: { AssAmt: number; CgstAmt: number; SgstAmt: number; IgstAmt: number; TotItemVal: number }[];
      ValDtls: { AssVal: number; CgstVal: number; SgstVal: number; IgstVal: number; TotInvVal: number };
    }[];
    assert.equal(docs.length, 1);
    const { ItemList, ValDtls } = docs[0];
    const sum = (f: (x: (typeof ItemList)[number]) => number) => Math.round(ItemList.reduce((a, x) => a + f(x), 0) * 100) / 100;
    assert.equal(sum((x) => x.AssAmt), ValDtls.AssVal, `${tax_split}: AssAmt != AssVal`);
    assert.equal(sum((x) => x.CgstAmt), ValDtls.CgstVal, `${tax_split}: CgstAmt != CgstVal`);
    assert.equal(sum((x) => x.SgstAmt), ValDtls.SgstVal, `${tax_split}: SgstAmt != SgstVal`);
    assert.equal(sum((x) => x.IgstAmt), ValDtls.IgstVal, `${tax_split}: IgstAmt != IgstVal`);
    assert.equal(sum((x) => x.TotItemVal), ValDtls.TotInvVal, `${tax_split}: TotItemVal != TotInvVal`);
  }
});

test("INV-8: aerospace_mro_spares forecast demand and model forecast velocity stay <= 3x sparse history (ED-49)", () => {
  const ds = getExample("aerospace_mro_spares")!;
  const fcWeeks = Math.round(ds.settings.horizon_days / 7);
  const bySeries = new Map<string, { loc: string; prod: string; hist: number }>();
  for (const h of ds.history ?? []) {
    const k = `${h.location}|${h.product}`;
    bySeries.set(k, { loc: h.location, prod: h.product, hist: (bySeries.get(k)?.hist ?? 0) + h.qty });
  }
  const fcRes = runForecast(ds);
  for (const s of bySeries.values()) {
    const histWeekly = s.hist / 52;
    const fcDemand = (ds.demand ?? [])
      .filter((d) => d.kind === "forecast" && d.location === s.loc && d.product === s.prod)
      .reduce((a, d) => a + d.qty, 0);
    const fcDemandWeekly = fcDemand / fcWeeks;
    const ratio = fcDemandWeekly / histWeekly;
    assert.ok(ratio <= 3, `${s.prod} forecast demand/wk ${fcDemandWeekly.toFixed(2)} exceeds 3x history/wk ${histWeekly.toFixed(2)} (${ratio.toFixed(2)}x)`);
    assert.ok(ratio >= 0.2, `${s.prod} forecast demand/wk ${fcDemandWeekly.toFixed(2)} unexpectedly low vs history/wk ${histWeekly.toFixed(2)}`);

    const modelSeries = fcRes.series.find((x) => x.location === s.loc && x.product === s.prod);
    assert.ok(modelSeries, `Missing model forecast series for ${s.loc}/${s.prod}`);
    const modelWeekly = modelSeries.forecast.reduce((a, b) => a + b.final, 0) / modelSeries.forecast.length;
    assert.ok(modelWeekly / histWeekly <= 3, `${s.prod} model forecast/wk ${modelWeekly.toFixed(2)} exceeds 3x history/wk ${histWeekly.toFixed(2)}`);
  }
});
