/** What the pages say about money: one figure on every page, and none where there is nothing to say. */
import assert from "node:assert/strict";
import test from "node:test";
import { getExample } from "../server/examples.ts";
import { runFinance, runTower } from "../server/engine/analytics.ts";
import { createPurchaseOrders } from "../server/engine/buying.ts";
import { runPlan } from "../server/engine/core.ts";
import { runPurchasing } from "../server/engine/planning.ts";
import { buildSalesView } from "../server/engine/selling.ts";
import { earnings } from "../scp/web/src/lib/earnings.ts";
import { buildMsmeDigest } from "../scp/web/src/lib/msmeModel.ts";
import * as sheets from "../scp/web/src/lib/sheets.ts";
import { buildExecutiveDigest } from "../scp/web/src/lib/workspaceMode.ts";
import { base } from "./golden/fixtures.ts";

const brief = (ds: any) => buildExecutiveDigest(ds, runPlan(ds) as never, runFinance(ds) as never, runTower(ds) as never);

test("the manager's brief shows the margin Home and Money show, before and after the purchase orders are made", () => {
  const ds = getExample("chennai_port_pumps")! as any;
  const home = (d: any) => { const e = earnings(runFinance(d).serve as never); return e.margin / e.revenue; };
  assert.ok(Math.abs(brief(ds).marginPct! - home(ds)) < 1e-9, `${brief(ds).marginPct} is not ${home(ds)}`);
  const asks = runPurchasing(ds).requisitions.map((r) => ({ requisition_id: r.id }));
  const made = createPurchaseOrders(ds, asks as never, ds.settings.planning_start).dataset!;
  assert.ok(Math.abs(brief(made).marginPct! - home(made)) < 1e-9, `${brief(made).marginPct} is not ${home(made)}`);
});

test("a company with no demand is not told that all of it is covered", () => {
  const ds = base();
  assert.equal(brief(ds).otif, null);
  assert.equal(buildMsmeDigest(ds, runPlan(ds) as never, null, null, null).ordersOnTimePct, null);
});

test("a credit note is money we owe, not money to collect", () => {
  // 1,000 billed and due, 300 credited on another sale: 1,000 to collect, 300 to pay out.
  const doc = (id: string, kind: string, qty: number) => ({ id, kind, customer: "C", date: "2026-12-01", due_date: "2026-12-31", tax_rate: 0, tax_split: "igst", payments: [], lines: [{ product: "FG", qty, price: 100 }] });
  const ds = base({ invoices: [doc("INV-1", "invoice", 10), doc("CN-1", "credit_note", 3)] });
  const d = buildMsmeDigest(ds, runPlan(ds) as never, buildSalesView(ds, "2027-01-04") as never, null, null);
  assert.equal(d.cashReceivable, 1000);
  const owed = d.billingQueue.find((b) => b.id === "CN-1")!;
  assert.deepEqual([owed.kind, owed.amount], ["to_pay_out", -300]);
});

test("the next purchase is the one to order first, wherever it stands in the list", () => {
  assert.equal(sheets.nextOrderDate([{ order_date: "2027-01-20" }, { order_date: "2027-01-06" }, { order_date: "2027-01-11" }]), "2027-01-06");
  assert.equal(sheets.nextOrderDate([]), "");
});
