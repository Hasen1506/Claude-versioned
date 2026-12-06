import test from "node:test";
import assert from "node:assert/strict";
import { getExample, listExamples } from "../server/examples.ts";
import { validateDataset } from "../server/engine/core.ts";
import {
  buildVerticalsHub,
  computeBatchRecallVertical,
  computeDistributionWorkingCapital,
  computeOmnichannelVertical,
  computeSparesMroVertical,
} from "../server/engine/verticals.ts";

test("Gallery exposes all 12 production-ready Industry Digital Twins and every twin validates with 0 blocking errors", () => {
  const list = listExamples();
  assert.ok(list.length >= 12, `Expected at least 12 industry twins, got ${list.length}`);

  const newPacks = [
    "d2c_quick_commerce",
    "wholesale_distributor",
    "aerospace_mro_spares",
    "specialty_chemicals",
  ];
  for (const name of newPacks) {
    assert.ok(
      list.some((x) => x.name === name),
      `Expected industry twin ${name} in listExamples()`,
    );
  }

  for (const item of list) {
    const ds = getExample(item.name);
    assert.ok(ds, `getExample('${item.name}') returned null`);
    const v = validateDataset(ds);
    assert.equal(
      v.blocking,
      false,
      `Dataset '${item.name}' has blocking validation errors: ${JSON.stringify(v.issues.filter((i) => i.severity === "error"))}`,
    );
  }
});

test("Omnichannel D2C & Quick-Commerce vertical computes channel revenue, margin, promos & stockout risk", () => {
  const ds = getExample("d2c_quick_commerce")!;
  const res = computeOmnichannelVertical(ds);
  assert.equal(res.ok, true);
  assert.equal(res.currency, "INR");
  assert.ok(res.summary.total_revenue > 0, "Expected positive channel revenue");
  assert.ok(res.summary.blended_margin_pct > 40, "Expected realistic D2C gross margin > 40%");
  assert.ok(res.summary.active_channels >= 3, "Expected Quick-Commerce, D2C, and Marketplace channels");
  assert.ok(res.summary.promo_event_count >= 10, "Expected promo history spikes");
  assert.ok(res.channels.some((c) => c.channel === "Quick-Commerce"));
});

test("Wholesale Distribution & Working Capital vertical computes Cash-to-Cash CCC, aging & slow stock", () => {
  const ds = getExample("wholesale_distributor")!;
  const res = computeDistributionWorkingCapital(ds);
  assert.equal(res.ok, true);
  assert.equal(res.currency, "INR");
  assert.equal(
    res.summary.ccc_days,
    res.summary.dio_days + res.summary.dso_days - res.summary.dpo_days,
    "CCC must equal DIO + DSO - DPO exactly",
  );
  assert.ok(res.summary.total_inventory_value > 0);
  assert.ok(res.summary.open_receivables > 0);
  assert.equal(res.aging.length, 4);
  assert.ok(res.slow_stock.length >= 1, "Expected slow-moving high-bay LED stock identified for cash release");
});

test("Aerospace MRO Spares vertical classifies lumpy/intermittent demand via Syntetos-Boylan ADI & CV²", () => {
  const ds = getExample("aerospace_mro_spares")!;
  const res = computeSparesMroVertical(ds);
  assert.equal(res.ok, true);
  assert.ok(res.summary.tracked_skus >= 4);
  assert.ok(
    res.summary.lumpy_or_intermittent >= 3,
    `Expected lumpy/intermittent spares classification, got ${res.summary.lumpy_or_intermittent}`,
  );
  const blade = res.skus.find((s) => s.product === "BLADE-HPT-S2");
  assert.ok(blade, "Expected BLADE-HPT-S2 in MRO spares analysis");
  assert.ok(blade.adi >= 1.32, `Expected blade ADI >= 1.32, got ${blade.adi}`);
  assert.equal(blade.criticality, "A-Critical");
});

test("Specialty Chemicals vertical traces forward/backward lot recall & computes Scope-3 modal-shift abatement", () => {
  const ds = getExample("specialty_chemicals")!;
  const res = computeBatchRecallVertical(ds, "BATCH-RTM-2604A");
  assert.equal(res.ok, true);
  assert.equal(res.recall.matched_batch, "BATCH-RTM-2604A");
  assert.equal(res.recall.matched_product, "EPOXY-MAR-200");
  assert.ok(res.recall.upstream_suppliers.length >= 2, "Expected monomer + pigment suppliers traced");
  assert.ok(res.recall.warehouse_stock.length >= 1, "Expected warehouse stock traced");
  assert.ok(res.recall.downstream_customers.length >= 1, "Expected downstream shipyards traced");
  assert.ok(res.carbon.total_co2_kg > 0);
  assert.ok(res.carbon.modal_shift_saving_kg > 0, "Expected truck-to-sea/rail carbon abatement");
});

test("buildVerticalsHub auto-recommends the matching primary vertical per industry twin", () => {
  const hubD2c = buildVerticalsHub(getExample("d2c_quick_commerce")!);
  assert.equal(hubD2c.ok, true);
  assert.ok(["omnichannel", "expiry_rma"].includes(hubD2c.recommended_vertical));

  const hubMro = buildVerticalsHub(getExample("aerospace_mro_spares")!);
  assert.equal(hubMro.recommended_vertical, "spares_mro");

  const hubWhs = buildVerticalsHub(getExample("wholesale_distributor")!);
  assert.equal(hubWhs.recommended_vertical, "working_capital");

  const hubPharma = buildVerticalsHub(getExample("pharma_cold_chain")!);
  assert.equal(hubPharma.recommended_vertical, "expiry_rma");
});
