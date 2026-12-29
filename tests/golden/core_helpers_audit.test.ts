// Hand-worked behavioral regression tests for Wave 1 core canonical helpers (ED-9, EP-29, ED-10, ED-19, ED-23, ED-33, ED-35, ED-39, ED-40, ED-41).
import assert from "node:assert/strict";
import { test } from "node:test";
import { clearEngineCache, memoizeEngine } from "../../server/engine/cache.ts";
import { buildNetworkView, fxRateLookup, fxRateOf, requireFxRate, requirementPrice, sellingPriceOf } from "../../server/engine/core.ts";
import { splitBetween, stateName, supplyPlace } from "../../server/engine/gst.ts";
import { currencyDigits, moneyRounder } from "../../server/engine/money.ts";
import { buildHistory, dayNum, grid, spread } from "../../server/engine/periods.ts";
import { postedProblem } from "../../server/engine/posted.ts";
import { lineRate, priceLine, taxParts } from "../../server/engine/prices.ts";
import { reversalTarget, signedQty, tupleKey } from "../../server/engine/reversals.ts";
import { isDay, money } from "../../server/engine/say.ts";
import type { Dataset } from "../../server/types.ts";

const dsBase = (over: Partial<Dataset> = {}): Dataset =>
  ({
    settings: { planning_start: "2026-11-30", horizon_days: 56, bucket: "week", currency: "INR" },
    locations: [],
    products: [],
    history: [],
    ...over,
  }) as unknown as Dataset;

test("ED-39: moneyRounder uses scaled sign-aware half-away-from-zero rounding and say.money respects minor units", () => {
  const rINR = moneyRounder("INR");
  // 35.855 -> 35.86 (binary float 35.855 * 100 === 3585.4999999999995 previously rounded to 35.85)
  assert.equal(rINR(35.855), 35.86);
  assert.equal(rINR(-35.855), -35.86);
  assert.equal(rINR(1.005), 1.01);
  assert.equal(rINR(-1.005), -1.01);
  assert.equal(rINR(100.05 * 0.18), 18.01);
  assert.equal(rINR(35.854), 35.85);
  assert.ok(Object.is(rINR(-0), 0));
  assert.ok(Number.isNaN(rINR(Number.NaN)));

  const rJPY = moneyRounder("JPY");
  assert.equal(currencyDigits("JPY"), 0);
  assert.equal(rJPY(1234.5), 1235);

  const rKWD = moneyRounder("KWD");
  assert.equal(currencyDigits("KWD"), 3);
  assert.equal(rKWD(1.2345), 1.235);

  assert.equal(money(1234, "JPY"), "¥1,234");
  assert.match(money(1.234, "KWD"), /1\.234$/);
  assert.equal(money(2299, "INR"), "₹2,299.00");
});

test("ED-39: isDay and dayNum reject rolled-over calendar dates", () => {
  assert.equal(isDay("2026-02-30"), false);
  assert.equal(isDay("2026-02-29"), false);
  assert.equal(isDay("2024-02-29"), true);
  assert.equal(isDay("2026-04-31"), false);
  assert.equal(isDay("2026-13-01"), false);
  assert.equal(isDay("2026-01-05"), true);
  assert.equal(isDay("2026-01-05T00:00:00Z"), false);
  assert.ok(Number.isNaN(dayNum("2026-02-30")));
  assert.equal(dayNum("2026-01-05"), 20458); // 1970-01-01 to 2026-01-05: 56 yrs (14 leap yrs) + 4 days = 56*365+14+4 = 20458
});

test("ED-40: gst state validation rejects non-states/unknown codes and aliases UT 25 -> 26", () => {
  assert.equal(supplyPlace(null, "West"), "");
  assert.equal(splitBetween({ region: "West" }, { region: "West" }), "igst");
  assert.equal(splitBetween({ tax_id: "99ABCDE1234F1Z5" }, { tax_id: "99XYZAB5678G1Z2" }), "igst");
  assert.equal(supplyPlace("27AAECW8891M1Z2", "West"), "27");
  assert.equal(supplyPlace("25AABCA1111D1Z5", null), "26");
  assert.equal(supplyPlace(null, "Daman and Diu"), "26");
  assert.equal(splitBetween({ tax_id: "25AABCA1111D1Z5" }, { tax_id: "26AABCT2222E1Z8" }), "cgst_sgst");
  assert.equal(splitBetween({ region: "Daman and Diu" }, { region: "Dadra and Nagar Haveli" }), "cgst_sgst");
  assert.equal(stateName("25AABCA1111D1Z5"), "26-Dadra and Nagar Haveli and Daman and Diu");
});

test("ED-9 + EP-29: rolled_weeks journal sales do not extend monthly or unrelated series", () => {
  const ds = dsBase({
    settings: { planning_start: "2026-11-30", horizon_days: 56, bucket: "week", currency: "INR" },
    locations: [{ id: "P", name: "Plant", type: "plant" }],
    products: [{ id: "M1", type: "FG" }, { id: "W1", type: "FG" }, { id: "W2", type: "FG" }],
    history: [
      // M1: monthly Jun/Jul/Aug 2026 -> dataEnd must stay 2026-09-01 (3 months, untouched by Nov journal sale)
      { location: "P", product: "M1", date: "2026-06-01", qty: 100, period_days: 30 },
      { location: "P", product: "M1", date: "2026-07-01", qty: 100, period_days: 31 },
      { location: "P", product: "M1", date: "2026-08-01", qty: 100, period_days: 31 },
      // W1: weekly ending week of 2026-10-05 (end 2026-10-12), no journal sales in rolled week Nov 9..16
      { location: "P", product: "W1", date: "2026-09-28", qty: 10, period_days: 7 },
      { location: "P", product: "W1", date: "2026-10-05", qty: 20, period_days: 7 },
      // W2: weekly with a journal sale on Tue 2026-11-10 inside rolled week [2026-11-09, 2026-11-16)
      { location: "P", product: "W2", date: "2026-10-05", qty: 15, period_days: 7 },
      { location: "P", product: "W2", date: "2026-11-10", qty: 5, from_journal: true },
    ],
    rolled_weeks: [{ start: "2026-11-09", end: "2026-11-16", forecast: [] }],
  });

  const hist = buildHistory(ds, "week", dayNum("2026-11-30"));
  const m1 = hist.find((s) => s.product === "M1")!;
  const w1 = hist.find((s) => s.product === "W1")!;
  const w2 = hist.find((s) => s.product === "W2")!;

  assert.equal(m1.dataEnd, dayNum("2026-09-01"));
  assert.deepEqual(m1.raw, [100, 100, 100]);
  // W1 must NOT be extended to 2026-11-16 (rolled_weeks end) by W2's journal sale
  assert.ok(w1.dataEnd < dayNum("2026-11-16"), `W1 dataEnd ${w1.dataEnd} should be < Nov 16`);
  // W2 posted in rolled week [Nov 9, Nov 16), so it extends to Nov 16
  assert.equal(w2.dataEnd, dayNum("2026-11-16"));
});

test("ED-10: spread guards to <= from and buildHistory preserves qty on period_days <= 0", () => {
  const start = dayNum("2026-11-02");
  const g = grid("week", start);
  // Boundary and mid-period from === to keep full qty without NaN
  assert.deepEqual(spread(g, start, start, 42), [[0, 42]]);
  assert.deepEqual(spread(g, start + 3, start + 3, 42), [[0, 42]]);
  assert.deepEqual(spread(g, start + 3, start + 3, 42, () => true), [[0, 42]]);
  // Inverted span returns empty
  assert.deepEqual(spread(g, start + 3, start, 42), []);

  const ds = dsBase({
    settings: { planning_start: "2026-11-23", horizon_days: 28, bucket: "week", currency: "INR" },
    locations: [{ id: "P", name: "Plant", type: "plant" }],
    products: [{ id: "FG", type: "FG" }],
    history: [
      { location: "P", product: "FG", date: "2026-11-02", qty: 10, period_days: 7 },
      { location: "P", product: "FG", date: "2026-11-09", qty: 50, period_days: 0 },
      { location: "P", product: "FG", date: "2026-11-16", qty: 10, period_days: -3 },
    ],
  });
  const [series] = buildHistory(ds, "week", dayNum("2026-11-23"));
  assert.deepEqual(series.raw, [10, 50, 10]);
});

test("ED-19: a 0 on the order is free, a 0 kept on the product or the customer is no price, customer_prices.discount applied when price is null, taxParts conserves total tax", () => {
  const ds = dsBase({
    products: [{ id: "P", type: "FG", price: 1000, tax_rate: 0.18 }, { id: "FREE", type: "FG", price: 0, tax_rate: 0 }],
    customers: [{ customer: "C1", discount: 0.1 }],
    customer_prices: [
      { customer: "C1", product: "P", price: null, discount: 0.15 },
      { customer: "C2", product: "P", price: 0, discount: 0 },
    ],
    demand: [{ id: "SO-ZERO", kind: "sales_order", location: "C1", product: "P", date: "2026-11-30", qty: 1, price: 0 }],
  });

  // product.price 0 is what an unfilled product holds: no price, so an invoice asks for one instead of billing nothing
  assert.equal(priceLine(ds, "C2", "FREE", 1).net, null);
  assert.equal(sellingPriceOf(ds, "C2", "FREE"), null);
  // a 0 agreed for this line is free
  assert.equal(priceLine(ds, "C2", "FREE", 1, 0).net, 0);
  // the customer's price row left at its default 0: the product's 1000 counts
  assert.equal(priceLine(ds, "C2", "P", 1).net, 1000);
  assert.equal(sellingPriceOf(ds, "C2", "P"), 1000);
  // demand.price === 0 preserved through requirementPrice
  assert.equal(requirementPrice(ds)({ id: "D:SO-ZERO", location: "C1", product: "P" }), 0);
  // agreed.price === null with discount 0.15 and customer discount 0.10: 1000 * 0.85 * 0.90 = 765
  assert.equal(sellingPriceOf(ds, "C1", "P"), 765);
  assert.equal(priceLine(ds, "C1", "P", 1).net, 765);

  // taxParts conservation invariant: 100.05 * 0.18 = 18.009 -> 18.01 -> CGST 9.01 + SGST 9.00 = 18.01 (matches TAX-01/TAX-03)
  const parts = taxParts([{ amount: 100.05, rate: 0.18 }], "cgst_sgst", moneyRounder("INR"));
  assert.deepEqual(parts.map((p) => [p.name, p.amount]), [["CGST", 9.01], ["SGST", 9]]);
  assert.equal(moneyRounder("INR")(parts[0].amount + parts[1].amount), 18.01);

  // Documented intentional policy: customer.tax_rate overrides product.tax_rate (export/exemption)
  const expDs = dsBase({
    products: [{ id: "EX", type: "FG", tax_rate: 0 }, { id: "STD", type: "FG", tax_rate: 0.18 }],
    customers: [{ customer: "EXPORT", tax_rate: 0 }, { customer: "CUST18", tax_rate: 0.18 }],
  });
  assert.equal(lineRate(expDs, "EXPORT", "STD"), 0);
  assert.equal(lineRate(expDs, "CUST18", "EX"), 0.18);
});

test("ED-23: postedProblem blocks mutation of note, batch, stock_type, serials, counterparty on posted movements", () => {
  const before = dsBase({
    movements: [
      {
        id: "MOV-00001", type: "receipt", date: "2026-11-30", location: "P", product: "FG", qty: 10,
        reference: "PO-1", note: "Original", batch: "B1", stock_type: "unrestricted", serials: ["S1"], counterparty: "V1",
      },
    ],
  });
  assert.equal(postedProblem(before, structuredClone(before)), null);
  for (const [field, nextVal] of [
    ["note", "Reversal of MOV-00000"],
    ["batch", "B-EVIL"],
    ["stock_type", "blocked"],
    ["serials", ["S2"]],
    ["counterparty", "V2"],
    ["reversal_of", "MOV-00000"],
  ] as const) {
    const after = structuredClone(before);
    (after.movements![0] as Record<string, unknown>)[field] = nextVal;
    const msg = postedProblem(before, after);
    assert.ok(msg && /can't be changed/.test(msg), `Expected ${field} mutation to be blocked, got ${msg}`);
  }
});

test("ED-33: memoizeEngine distinguishes NaN/±Infinity/null/undefined and freezes Set mutators", () => {
  clearEngineCache();
  let calls = 0;
  const tag = (v: unknown) =>
    memoizeEngine("ed33", { val: v } as unknown as Dataset, "", () => ({ id: ++calls, v }));

  assert.equal(tag(null).id, 1);
  assert.equal(tag(Number.NaN).id, 2);
  assert.equal(tag(Infinity).id, 3);
  assert.equal(tag(-Infinity).id, 4);
  assert.equal(tag(undefined).id, 5);
  // Repeating hits cache cleanly
  assert.equal(tag(null).id, 1);
  assert.equal(tag(Number.NaN).id, 2);

  // Key order invariance
  const o1 = memoizeEngine("ed33k", { a: 1, b: 2 } as unknown as Dataset, "", () => ({ id: ++calls }));
  const o2 = memoizeEngine("ed33k", { b: 2, a: 1 } as unknown as Dataset, "", () => ({ id: ++calls }));
  assert.equal(o1.id, o2.id);

  // Shared cached Set and Map must reject mutations
  const shared = memoizeEngine("ed33s", dsBase(), "", () => ({ s: new Set(["x"]), m: new Map([["k", { v: 1 }]]) }), true);
  assert.throws(() => shared.s.add("y"), TypeError);
  assert.throws(() => shared.s.delete("x"), TypeError);
  assert.throws(() => shared.s.clear(), TypeError);
  assert.throws(() => shared.m.set("k2", { v: 2 }), TypeError);
  assert.throws(() => { shared.m.get("k")!.v = 9; }, TypeError);
});

test("ED-35: tupleKey is collision-free and buildNetworkView detects real SCC cycles without key splitting", () => {
  assert.notEqual(tupleKey("a|b", "c"), tupleKey("a", "b|c"));
  assert.notEqual(tupleKey("a", null), tupleKey("a", undefined));
  assert.notEqual(tupleKey("a", Number.NaN), tupleKey("a", null));

  const colliding = dsBase({
    locations: [{ id: "P|1", name: "L1", type: "plant" }, { id: "P", name: "L2", type: "plant" }],
    products: [{ id: "A", type: "FG" }, { id: "1|A", type: "FG" }],
    location_products: [
      { location: "P|1", product: "A", on_hand: 1 },
      { location: "P", product: "1|A", on_hand: 1 },
    ],
  });
  const netCol = buildNetworkView(colliding);
  assert.deepEqual(
    netCol.nodes.map((n) => [n.location, n.product]),
    [["P", "1|A"], ["P|1", "A"]],
  );
  assert.deepEqual(netCol.cycles, []);

  // 2-node make cycle A <-> B and self-loop S -> S
  const cyclic = dsBase({
    locations: [{ id: "P", name: "Plant", type: "plant" }],
    products: [{ id: "A", type: "SFG" }, { id: "B", type: "SFG" }, { id: "S", type: "SFG" }],
    production_sources: [
      { id: "MA", location: "P", product: "A", components: [{ product: "B", qty_per: 1 }] },
      { id: "MB", location: "P", product: "B", components: [{ product: "A", qty_per: 1 }] },
      { id: "MS", location: "P", product: "S", components: [{ product: "S", qty_per: 1 }] },
    ],
  });
  const netCyc = buildNetworkView(cyclic);
  assert.deepEqual(netCyc.cycles, [[["P", "A"], ["P", "B"]], [["P", "S"]]]);
});

test("ED-41: FX lookup handles case-insensitively and never returns 1 for missing (strict) or invalid rates", () => {
  const missing = dsBase({ settings: { planning_start: "2026-11-30", horizon_days: 28, bucket: "week", currency: "INR", fx_rates: {} } });
  assert.equal(fxRateLookup(missing, "INR"), 1);
  assert.equal(fxRateLookup(missing, "USD"), null);
  assert.throws(() => requireFxRate(missing, "USD"), RangeError);

  const mixed = dsBase({ settings: { planning_start: "2026-11-30", horizon_days: 28, bucket: "week", currency: "INR", fx_rates: { Usd: 84 } } });
  assert.equal(fxRateLookup(mixed, "usd"), 84);
  assert.equal(requireFxRate(mixed, "USD"), 84);
  assert.equal(fxRateOf(mixed, "USD"), 84);

  for (const bad of [-80, 0, Number.NaN, Infinity, -Infinity]) {
    const dsBad = dsBase({ settings: { planning_start: "2026-11-30", horizon_days: 28, bucket: "week", currency: "INR", fx_rates: { USD: bad } } });
    assert.throws(() => fxRateOf(dsBad, "USD"), RangeError, `Expected throw for FX rate ${bad}`);
    assert.throws(() => requireFxRate(dsBad, "USD"), RangeError);
  }
});

test("reversals.ts: reversalTarget prefers reversal_of over note and signedQty matches stockbooks polarity", () => {
  assert.equal(reversalTarget({ reversal_of: "M1", note: "Custom note" }), "M1");
  assert.equal(reversalTarget({ reversal_of: "M1", note: "Reversal of M2" }), "M1");
  assert.equal(reversalTarget({ reversal_of: null, note: "Reversal of M3" }), "M3");
  assert.equal(reversalTarget({ reversal_of: "", note: "Reversal of M4" }), "M4");
  assert.equal(reversalTarget({ note: "Normal receipt" }), null);

  assert.equal(signedQty({ type: "receipt", qty: 10 }), 10);
  assert.equal(signedQty({ type: "receipt", qty: 10, reversal_of: "M1" }), -10);
  assert.equal(signedQty({ type: "sale", qty: 5 }), -5);
  assert.equal(signedQty({ type: "sale", qty: 5, reversal_of: "M2" }), 5);
  assert.equal(signedQty({ type: "status", qty: 10 }), 0);
  assert.equal(signedQty({ type: "adjustment", qty: -3 }), -3);
  assert.equal(signedQty({ type: "adjustment", qty: -3, reversal_of: "M3" }), 3);
});
