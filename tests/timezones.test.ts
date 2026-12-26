/** A day in the plan is the same day wherever the page is read: in India (ahead of UTC) and in California (behind it). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Dataset, InvoiceView, ScheduleResult } from "../scp/web/src/api/types.ts";
import { buildResourceDailyLoad } from "../scp/web/src/lib/planningViews.ts";
import { statementDocument } from "../scp/web/src/lib/sodoc.ts";
import { when } from "../scp/web/src/pages/schedule/shared.ts";

const inZone = <T>(zone: string, f: () => T): T => { const was = process.env.TZ; process.env.TZ = zone; try { return f(); } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; } };

for (const zone of ["UTC", "Asia/Kolkata", "America/Los_Angeles"]) test(`the shop floor's hours and days, and the day to pay by, read in ${zone}`, () => inZone(zone, () => {
  // the plan starts Mon 5 Jan at 00:00: hour 6 is 06:00 that day, hour 30 is 06:00 on the Tuesday
  assert.deepEqual([when("2026-01-05", 6), when("2026-01-05", 30)], ["Mon 05 Jan 06:00", "Tue 06 Jan 06:00"]);
  const res = { origin: "2026-01-05", span_hours: 48, ops: [], resources: [{ id: "M", units: 1, windows: [[6, 14], [30, 38]] }] } as unknown as ScheduleResult;
  assert.deepEqual(buildResourceDailyLoad(res, "M").map((d) => [d.isoDate, d.dateLabel, d.availableHours]), [["2026-01-05", "05 Jan", 8], ["2026-01-06", "06 Jan", 8]]);
  // a reminder of Mon 5 Jan gives a week to pay: 12 January
  const ds = { settings: { currency: "INR", planning_start: "2026-01-05" }, locations: [{ id: "K", name: "Kumar", type: "customer" }], products: [] } as unknown as Dataset;
  const late = { id: "INV-1", kind: "invoice", customer: "K", date: "2025-12-01", due_date: "2025-12-31", total: 100, open: 100, days_overdue: 5, cancelled: false } as unknown as InvoiceView;
  assert.match(statementDocument("K", [late], "2026-01-05", ds, 1), /by 12 January 2026/);
}));
