// Incoming and stock checks: what is on record is what somebody entered.
import assert from "node:assert/strict";
import test from "node:test";
import { buildQmView, createQmLot, recordQmDecision, toggleProductInspection } from "../server/engine/quality.ts";
import { buildBusinessPartnerDirectory } from "../scp/web/src/lib/masterDataAudit";
import { base, lp } from "./golden/fixtures.ts";

const held = () => createQmLot(base({ location_products: [lp({ on_hand: 100 })] }), { location: "P", product: "FG", qty: 40 });

test("QU-01 a check nobody answered isn't recorded as passed, and no inspector is made up", () => {
  const open = held();
  assert.equal(open.lot!.inspector || "", "");
  const { lot } = recordQmDecision(open.dataset, { lot_id: open.lot!.id, pass_qty: 40 });
  assert.ok(lot!.characteristics.length > 0);
  assert.deepEqual([...new Set(lot!.characteristics.map((c) => c.result))], ["pending"]);
  assert.equal(lot!.decisions[0].inspector, "");
});

test("QU-02 the answers and the name that were entered are the ones on record", () => {
  const open = held(), answers = open.lot!.characteristics.map((c, i) => ({ ...c, result: i ? "pass" as const : "fail" as const }));
  const { lot } = recordQmDecision(open.dataset, { lot_id: open.lot!.id, pass_qty: 30, scrap_qty: 10, defect_code: "Scratched", inspector: "Asha", characteristics: answers });
  assert.deepEqual(lot!.characteristics.map((c) => c.result), answers.map((c) => c.result));
  assert.deepEqual([lot!.decisions[0].inspector, lot!.decisions[0].defect_code], ["Asha", "Scratched"]);
});

test("QU-03 40 held: 30 good, 10 scrapped leave 90 in stock and nothing waiting", () => {
  const open = held(), { dataset, view } = recordQmDecision(open.dataset, { lot_id: open.lot!.id, pass_qty: 30, scrap_qty: 10 });
  assert.equal(dataset.location_products![0].on_hand, 90);
  assert.deepEqual([view.kpis.units_in_qa, view.kpis.open_lots, view.kpis.first_pass_yield_pct], [0, 0, 75]);
});

test("QU-04 every product can be set to be checked on arrival, however many there are", () => {
  const products = Array.from({ length: 40 }, (_, i) => ({ id: `P${i}`, type: "RM" }));
  const { ok, dataset } = toggleProductInspection(base({ products }), "P39", true);
  assert.equal(ok, true);
  assert.deepEqual(buildQmView(dataset).inspect_enabled_products, ["P39"]);
});

test("QU-05 a supplier or customer without a commercial record shows no number, terms or team", () => {
  const rows = buildBusinessPartnerDirectory(base());
  assert.deepEqual(rows.map((r) => r.locationId).sort(), ["C", "SUP", "SUP2"]);
  for (const r of rows) assert.deepEqual([r.bpNumber, r.orgCode, r.incoterms, r.paymentTerms, r.accountGroup, r.creditLimit], ["", "", "", "", "", null]);
});
