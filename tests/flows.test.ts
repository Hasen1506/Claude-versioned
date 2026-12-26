import test from "node:test";
import assert from "node:assert/strict";
import { flowsOf, oneLineEach, placeWords, stackLines } from "../scp/web/src/lib/flows";

const b = (x: Record<string, number> = {}) => ({ gross_independent: 0, at_risk: 0, below_safety: 0, ...x });
const plan = {
  ok: true, currency: "INR",
  nodes: [
    { location: "P", product: "BOLT", unit_value: 2, buckets: [b()] },
    { location: "P", product: "OIL", unit_value: 100, buckets: [b()] },
    { location: "P", product: "PUMP", unit_value: 1000, buckets: [b()] },
    { location: "W", product: "PUMP", unit_value: 1100, buckets: [b({ below_safety: 3 })] },
    { location: "C1", product: "PUMP", unit_value: 0, buckets: [b({ gross_independent: 10, at_risk: 1.4 })] },
    { location: "C2", product: "PUMP", unit_value: 0, buckets: [b({ gross_independent: 10, at_risk: 1.4 })] },
    { location: "C3", product: "PUMP", unit_value: 0, buckets: [b({ gross_independent: 10 })] },
  ],
  orders: [
    { origin: "S", location: "P", product: "BOLT", qty: 500 }, { origin: "S", location: "P", product: "BOLT", qty: 500 },
    { origin: "S", location: "P", product: "OIL", qty: 30 }, { origin: "T", location: "P", product: "RAG", qty: 4 },
    { origin: null, location: "P", product: "PUMP", qty: 9 }, { origin: "P", location: "W", product: "PUMP", qty: 9 }, { origin: "W", location: "C1", product: "PUMP", qty: 5 },
  ],
  resources: [{ location: "P", buckets: [{ utilization: 0.6 }, { utilization: 1 }] }],
} as never;

test("what moves between two places is valued with the plan's own unit values, and litres are never added to pieces", () => {
  const f = flowsOf(plan);
  // 1000 bolts at 2 + 30 l of oil at 100 = 2,000 + 3,000
  assert.deepEqual(f.get("S|P"), { value: 5000, orders: 3, unpriced: false, lines: [{ product: "BOLT", qty: 1000 }, { product: "OIL", qty: 30 }] });
  assert.equal(f.get("P|W")!.value, 9900);           // 9 × 1,100, its worth where it arrives
  assert.equal(f.get("W|C1")!.value, 5500);          // a customer keeps no value, so its worth where it leaves: 5 × 1,100
  assert.equal(f.get("T|P")!.unpriced, true);
  assert.equal(f.size, 4);                            // what is made at P moves nowhere
  assert.equal(flowsOf(null).size, 0);
  assert.deepEqual([...flowsOf(plan, new Set(["OIL"]))].map(([k, x]) => [k, x.value]), [["S|P", 3000]]);   // one product chosen: only its own
});

test("each place says the one thing to know about it", () => {
  const w = placeWords(plan, [["S", "supplier"], ["T", "supplier"], ["P", "plant"], ["W", "warehouse"], ["C1", "customer"], ["C2", "customer"], ["C3", "customer"], ["X", "customer"]].map(([id, type]) => ({ id, type })));
  assert.equal(w.get("S")!.text, "₹5K to buy");
  assert.equal(w.get("T")!.text, "1 order to place");   // no price, so no value is claimed
  assert.deepEqual(w.get("P"), { text: "fullest machine 100%", bad: true, load: 1 });
  assert.deepEqual(w.get("W"), { text: "1 product runs low", bad: true });
  // 1.4 + 1.4 = 2.8 late, so 3 in all: one place says 2 and the other 1
  assert.deepEqual([w.get("C1")!.text, w.get("C2")!.text].sort(), ["1 unit late", "2 units late"]);
  assert.deepEqual(w.get("C3"), { text: "all on time", bad: false });
  assert.equal(w.has("X"), false);
});

test("lines are as wide as their share and stand side by side at a place", () => {
  const y: Record<string, number> = { A: 0, B: 100, P: 50 };
  const m = stackLines([{ id: "b", from: "B", to: "P", value: 10 }, { id: "a", from: "A", to: "P", value: 30 }], (p) => y[p], 40);
  // 30 of 40 and 10 of 40, over a room of 40: 30 and 10 wide, 1 apart, so 41 in all around 50: from 29.5
  assert.deepEqual([m.get("a")!.width, m.get("b")!.width], [30, 10]);
  assert.deepEqual([m.get("a")!.in.y, m.get("b")!.in.y], [44.5, 65.5]);
  assert.equal(m.get("a")!.out.y, 0);
  assert.equal(stackLines([{ id: "a", from: "A", to: "P", value: 0 }], (p) => y[p], 40).get("a")!.width, 1.5);
});

test("two places are joined by one line, whether goods are bought or moved along it", () => {
  const e = (kind: string, products: string[] | null, transit_days: number | null) => ({ origin: "S", destination: "P", kind, ids: [kind], products, modes: kind === "lane" ? ["sea"] : [], transit_days });
  const [one, ...rest] = oneLineEach([e("lane", ["A"], 21), e("purchase", ["A", "B"], null), { ...e("lane", null, 2), destination: "Q" }]);
  assert.deepEqual(one, { origin: "S", destination: "P", kind: "purchase", ids: ["lane", "purchase"], products: ["A", "B"], modes: ["sea"], transit_days: 21 });
  assert.equal(rest.length, 1);
});
