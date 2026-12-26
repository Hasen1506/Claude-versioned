import test from "node:test";
import assert from "node:assert/strict";
import { STEPS, advance, beginLesson, type Lesson, type Moment } from "../scp/web/src/lib/lesson";

const ds = { settings: { company_name: "Pumps" }, receipts: [{ kind: "purchase" }, { kind: "production" }], sales_orders: [{}] } as never;
const at = (m: Partial<Moment>): Moment => ({ page: "home", overtime: false, bought: 1, sold: 1, outcome: null, ...m });

test("a step of the lesson is done only when the work is, and what was there before does not count", () => {
  let l: Lesson = beginLesson(ds);
  assert.deepEqual([l.step, l.bought, l.sold], [0, 1, 1]);   // one purchase and one order are the example's own
  const go = (m: Partial<Moment>) => { l = advance(l, at(m)); return l.step; };
  assert.equal(go({ outcome: { late: 182, cost: 1000 } }), 0);
  assert.equal(go({ page: "buying" }), 0);                    // another page does not skip a step
  assert.equal(go({ page: "plan" }), 1);
  assert.equal(go({ page: "capacity" }), 2);
  assert.equal(go({ page: "capacity", overtime: true }), 3);  // changed, not planned yet
  assert.equal(go({ page: "capacity", overtime: true, outcome: { late: 123, cost: 1005 } }), 4);
  assert.deepEqual([l.before, l.after], [{ late: 182, cost: 1000 }, { late: 123, cost: 1005 }]);
  assert.equal(go({ page: "buying", overtime: true }), 4);
  assert.equal(go({ page: "buying", overtime: true, bought: 5 }), 5);
  assert.equal(go({ page: "home", overtime: true, bought: 5, outcome: { late: 90, cost: 1200 } }), 5);
  assert.deepEqual(l.after, { late: 123, cost: 1005 });       // later plans do not rewrite what the overtime did
  assert.equal(go({ page: "selling", overtime: true, bought: 5, sold: 2 }), STEPS.length);
});

test("nothing new leaves the lesson as it is", () => {
  const l = beginLesson(ds);
  assert.equal(advance(l, at({})), l);
});
