import test from "node:test";
import assert from "node:assert/strict";
import { situations } from "../scp/web/src/lib/situations";
import { firmCandidates, addDays } from "../scp/web/src/lib/firm";

const ds = (over = {}) => ({
  settings: { planning_start: "2026-09-28", currency: "INR" },
  locations: [{ id: "P", name: "Plant" }, { id: "S", name: "Supplier" }], products: [{ id: "A", name: "Part A" }],
  ...over,
}) as never;
const order = (id: string, kind: string, start: string) => ({
  id, kind, product: "A", location: "P", from_location: "S", qty: 10, start_date: start, due_date: addDays(start, 7), late: false,
});
const plan = (orders: unknown[]) => ({ orders, exceptions: [], kpis: {} }) as never;

test("planned purchases to place within seven days are the first thing a planner is told to do", () => {
  // Monday 28 Sep is day 0, so Sunday 4 Oct (day 6) is this week and Monday 5 Oct (day 7) is not
  const out = situations(plan([order("B1", "buy", "2026-09-28"), order("B2", "buy", "2026-10-04"), order("B3", "buy", "2026-10-05")]), ds());
  const buy = out.find((s) => s.code === "BUY_THIS_WEEK");
  assert.ok(buy, "the purchases are listed");
  assert.match(buy.title, /\b2\b/);
  assert.ok(buy.actions.some((a) => a.to.includes("buying")), "and lead to the page where they are ordered");
});

test("with nothing to order this week the planner is not told to buy", () => {
  assert.equal(situations(plan([order("B3", "buy", "2026-10-05")]), ds()).some((s) => s.code === "BUY_THIS_WEEK"), false);
});

// 145: the line says what is missing and when it comes, whatever full stops and colons stand in the part's own code
test("a firm order's late part is named in full", () => {
  const says = (part: string, id = "PR-1") => situations({ orders: [], kpis: {}, exceptions: [{ code: "FIRM_PARTS_LATE", severity: "warning", order_id: id, location: "P", product: "A", qty: 10, date: "2026-10-05",
    message: `${id}: 40 of ${part} it needs come only on 2026-10-12. It is planned for 2026-10-13, not 2026-10-06` }] } as never, ds()).find((s) => s.code === "FIRM_PARTS_LATE")!.items[0].detail;
  for (const part of ["ROTOR", "M.No. 5 MOTOR", "Size: 5. It fits all"]) assert.equal(says(part), `40 of ${part} it needs come only on 2026-10-12`);
  assert.equal(says("M.No. 5 MOTOR", "Job: 7"), "40 of M.No. 5 MOTOR it needs come only on 2026-10-12");
});

test("a planned order that waits for a part names the part and its day", () => {
  const all = situations({ orders: [], kpis: {}, exceptions: [{ code: "PARTS_LATE", severity: "warning", order_id: "MO-1", location: "P", product: "A", qty: 10, date: "2026-10-05",
    message: "MO-1: the ROTOR it needs comes only on 2026-10-12. It is available 2026-10-13, 8 d after it is needed" }] } as never, ds()), s = all.find((x) => x.code === "PARTS_LATE")!;
  assert.match(s.title, /1 planned order whose parts come too late/);
  assert.match(s.items[0].detail!, /ROTOR it needs comes only on 2026-10-12/);
  assert.ok(s.items[0].to!.includes("MO-1"), "and leads to the order");
});

test("the late units listed one by one add up to the total above them", () => {
  // 10.4 + 10.4 + 10.4 = 31.2, so 31 in the title; rounding each by itself would list 10 + 10 + 10 = 30
  const s = situations({ orders: [], kpis: {}, exceptions: ["P", "S", "P"].map((location) => ({ code: "DEMAND_AT_RISK", severity: "error", location, product: "A", qty: 10.4, date: "2026-10-05", message: "" })) } as never, ds())[0];
  assert.match(s.title, /^31 units/);
  assert.deepEqual(s.items.map((i) => parseInt(i.label)), [11, 10, 10]);
});
