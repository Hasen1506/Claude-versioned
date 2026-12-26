import test from "node:test";
import assert from "node:assert/strict";
import { riverOf, riverShapes } from "../scp/web/src/lib/river";

const weeks = 3;
const node = (location: string, wanted: number[], late: number[]) => ({
  location, product: "A", buckets: wanted.map((q, i) => ({ bucket: i, gross_independent: q, at_risk: late[i] })),
});
const plan = (nodes: unknown[]) => ({ nodes, buckets: Array.from({ length: weeks }, (_, i) => ({ index: i, start: `2026-01-0${i + 1}`, end: `2026-01-0${i + 2}`, label: "" })) }) as never;
const ds = { locations: ["N", "S", "E", "W", "X"].map((id) => ({ id, name: `Shop ${id}` })) } as never;

test("the river adds a customer's products up by week, the biggest customer first, and leaves out places nobody orders for", () => {
  // Shop S wants 10+5, 20, 0 = 35 with 4 late in week 1; shop N wants 1, 2, 3 = 6, none late; the plant W wants nothing itself
  const r = riverOf(plan([node("N", [1, 2, 3], [0, 0, 0]), node("S", [10, 20, 0], [4, 0, 0]), node("S", [5, 0, 0], [0, 0, 0]), node("W", [0, 0, 0], [0, 0, 0])]), ds)!;
  assert.deepEqual(r.bands.map((b) => [b.name, b.asked, b.late, b.total, b.lateTotal]), [["Shop S", [15, 20, 0], [4, 0, 0], 35, 4], ["Shop N", [1, 2, 3], [0, 0, 0], 6, 0]]);
  assert.deepEqual([r.total, r.lateTotal], [41, 4]);
  // S on time, S late, N on time: N has nothing late, so it has no red
  assert.deepEqual(riverShapes(r, 200, 100).map((s) => [s.band, s.late]), [[0, false], [0, true], [1, false]]);
});

test("more customers than a person can tell apart share one band, and nothing of them is lost", () => {
  // 50, 40, 30 stay; 20 + 10 = 30 share a band, with 2 + 1 = 3 late
  const r = riverOf(plan([["N", 50, 0], ["S", 40, 0], ["E", 30, 0], ["W", 20, 2], ["X", 10, 1]].map(([id, q, l]) => node(id as string, [q as number, 0, 0], [l as number, 0, 0]))), ds)!;
  assert.deepEqual(r.bands.map((b) => [b.name, b.total, b.lateTotal]), [["Shop N", 50, 0], ["Shop S", 40, 0], ["Shop E", 30, 0], ["2 others", 30, 3]]);
});

test("rounded shares still add up to the whole", () => {
  // 1.4 + 1.4 + 1.4 = 4.2, so 4: one of them is said as 2
  const r = riverOf(plan(["N", "S", "E"].map((id) => node(id, [1.4, 0, 0], [1.4, 0, 0]))), ds)!;
  assert.equal(r.bands.reduce((a, b) => a + b.lateTotal, 0), 4);
});

test("a plan with no demand has no river", () => assert.equal(riverOf(plan([node("W", [0, 0, 0], [0, 0, 0])]), ds), null));
