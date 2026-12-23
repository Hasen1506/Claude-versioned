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
