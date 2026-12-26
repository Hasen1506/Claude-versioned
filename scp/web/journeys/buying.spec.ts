import { expect, openExample, settled, test } from "./base";
import type { Page } from "@playwright/test";

const done = (page: Page, words: RegExp) => expect(page.getByRole("status").filter({ hasText: words }).first()).toBeVisible();
const open = async (page: Page, hash: string) => { await page.evaluate((h) => { location.hash = `#/${h}`; }, hash); await settled(page); };
const company = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1") ?? "null"));

test("a purchase goes from the plan to a paid invoice, and goods sent back to a credit memo", async ({ page }) => {
  await openExample(page, "kitchenware_network", "buying");
  await page.getByText("Purchasing settings").click();
  await page.getByLabel(/^Approval above/).fill("1000");
  await page.keyboard.press("Tab");
  await page.getByRole("button", { name: /^Create purchase orders/ }).click();
  await expect(page.getByTestId("po-result-banner")).toContainText(/created: PO-\d+ .*needs approval/);
  const po = (await company(page)).purchase_orders.at(-1).id as string;

  // over the limit: nothing can be sent until it is released
  await open(page, `buying/orders/${po}`);
  await expect(page.getByRole("button", { name: "Mark as sent" })).toHaveCount(0);
  await page.getByRole("button", { name: "Approve" }).click();
  await done(page, /released|approved/i);
  await page.getByRole("button", { name: "Mark as sent" }).click();
  await done(page, /sent/i);
  await page.getByRole("button", { name: "Record confirmation" }).click();
  await page.getByLabel("Supplier's confirmation no.").fill("AB-77");
  await page.getByRole("button", { name: "Save confirmation" }).click();
  await done(page, /confirm/i);
  await page.getByRole("button", { name: "Receive goods" }).click();
  await page.getByLabel("Delivery note").fill("DN-4471");
  await page.getByRole("button", { name: "Post goods receipt" }).click();
  await done(page, /received/i);
  expect(JSON.stringify((await company(page)).movements.at(-1))).toContain("DN-4471");
  const line = (await company(page)).movements.at(-1), stock = async () => (await company(page)).location_products.find((x: { location: string; product: string }) => x.location === line.location && x.product === line.product).on_hand as number;
  const full = await stock();

  // billed too dear: held until someone releases it
  await open(page, `buying/invoices/${po}`);
  await page.getByLabel("Their invoice number").fill("AS/2291");
  await page.getByLabel(/^Billed price/).first().fill(String(line.unit_cost * 1.2));
  await page.getByRole("button", { name: /^Enter the invoice/ }).click();
  await done(page, /SI-\d+/);
  await open(page, "buying/invoices/SI-00001");
  await expect(page.locator("[data-detail]")).toContainText("Blocked for payment");
  await expect(page.getByRole("button", { name: /^Pay / })).toHaveCount(0);
  await page.getByRole("button", { name: "Release for payment" }).click();
  await done(page, /released/i);
  await page.getByLabel("Bank reference").fill("UTR-1");
  await page.getByRole("button", { name: /^Pay / }).click();
  await done(page, /is recorded. It is settled/);

  await open(page, "buying/returns");
  await page.getByLabel("Order line sent back").selectOption({ value: line.order_ref ?? line.reference ?? `${po}-10` });
  await page.getByLabel("Quantity sent back").fill("5");
  await page.getByLabel("Stock it leaves").selectOption("unrestricted");
  await page.getByLabel("Why it goes back").fill("dented");
  const first = (await company(page)).settings.planning_start as string, later = (n: number) => new Date(Date.parse(first) + n * 864e5).toISOString().slice(0, 10);
  await page.getByLabel("Sent back on").fill(later(1));   // 107: each on its own day
  await page.getByRole("button", { name: "Send them back" }).click();
  await done(page, /RS-\d+|back/i);
  expect(await stock()).toBe(full - 5);
  await page.getByLabel(/^Credit memo date for/).fill(later(2));
  await page.getByRole("button", { name: "Credit memo in" }).click();
  await done(page, /CM-\d+/);
  const kept = await company(page);
  expect(kept.supplier_returns.at(-1).credit_memo).toBe(kept.supplier_invoices.at(-1).id);
  expect([kept.supplier_returns.at(-1).date, kept.supplier_invoices.at(-1).date]).toEqual([later(1), later(2)]);
  expect(kept.supplier_invoices.at(-1).kind).toBe("credit_memo");
});

test("a payment taken back leaves the invoice open again", async ({ page }) => {
  await openExample(page, "kitchenware_network", "buying/orders");
  await page.getByRole("button", { name: "New purchase order" }).click();
  await page.getByLabel("Quantity to buy").fill("500");
  await page.getByRole("button", { name: "Create the purchase order" }).click();
  await expect(page.locator("[data-detail]")).toContainText("PO-00001");
  await page.getByRole("button", { name: "Receive goods" }).click();
  await page.getByRole("button", { name: "Post goods receipt" }).click();
  await done(page, /received/i);
  await open(page, "buying/invoices/PO-00001");
  await page.getByRole("button", { name: /^Enter the invoice/ }).click();
  await done(page, /SI-00001/);
  await open(page, "buying/invoices/SI-00001");
  await page.getByRole("button", { name: /^Pay / }).click();
  await done(page, /is recorded. It is settled/);
  await page.getByLabel("Payment to reverse").selectOption({ index: 1 });
  await page.getByLabel("Reversal reason").fill("the bank sent it back");
  await page.getByRole("button", { name: "Reverse payment" }).click();
  await done(page, /reversed/i);
  await expect(page.getByRole("button", { name: /^Pay / })).toBeVisible();
});

test("a dollar invoice is booked at its own rate and paid at the bank's", async ({ page }) => {
  await openExample(page, "kitchenware_network", "buying/orders");
  await page.getByRole("button", { name: "New purchase order" }).click();
  await page.getByLabel("What to buy").selectOption("PIR-HEATER");
  await page.getByLabel("Quantity to buy").fill("1000");
  await page.getByRole("button", { name: "Create the purchase order" }).click();
  await page.getByRole("button", { name: "Receive goods" }).click();
  await page.getByRole("button", { name: "Post goods receipt" }).click();
  await done(page, /received/i);
  const { qty, price } = await page.evaluate(() => { const d = JSON.parse(localStorage.getItem("scp.dataset.v1") ?? "null"), m = d.movements.at(-1); return { qty: m.qty as number, price: 1.35 }; });
  await open(page, "buying/invoices/PO-00001");
  await page.getByLabel("Tax charged").fill("0");
  await page.getByLabel("Exchange rate of the invoice").fill("85");
  await page.getByRole("button", { name: /^Enter the invoice/ }).click();
  await done(page, /SI-00001/);
  await open(page, "buying/invoices/SI-00001");
  await expect(page.locator("[data-detail]")).toContainText("Booked at 85 INR to 1 USD");
  await page.getByLabel("Exchange rate the bank used").fill("86");
  await page.getByRole("button", { name: /^Pay / }).click();
  await done(page, /is recorded. It is settled/);
  await expect(page.locator("[data-detail]")).toContainText("at 86");
  // one rupee more on every dollar: that is the loss in the books
  const books = await (await page.request.post("/api/accounting", { data: { dataset: await company(page) } })).json();
  expect(books.balances.find((b: { account: string }) => b.account === "5250").balance).toBeCloseTo(qty * price, 2);
});

test("more goods than ordered are kept with a reason, and their invoice is not blocked", async ({ page }) => {
  await openExample(page, "kitchenware_network", "buying/orders");
  // a supplier with no agreed tolerance
  const source = await page.evaluate(() => { const d = JSON.parse(localStorage.getItem("scp.dataset.v1") ?? "null"), agreed = new Set((d.vendors ?? []).filter((v: { over_delivery_tolerance?: number }) => v.over_delivery_tolerance != null).map((v: { supplier: string }) => v.supplier)); return d.purchasing_sources.find((s: { supplier: string }) => !agreed.has(s.supplier))?.id as string; });
  await page.getByRole("button", { name: "New purchase order" }).click();
  await page.getByLabel("What to buy").selectOption(source);
  await page.getByLabel("Quantity to buy").fill("1000");
  await page.getByRole("button", { name: "Create the purchase order" }).click();
  await page.getByRole("button", { name: "Receive goods" }).click();
  const box = page.getByLabel(/^Receive quantity/), why = page.getByLabel(/^Why keep the extra/), ordered = Number(await box.inputValue());
  await expect(why).toHaveCount(0);
  await box.fill(String(ordered + 8));
  await page.getByRole("button", { name: "Post goods receipt" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Not done" })).toContainText("send the other 8 back");
  await why.fill("Kept for next month");
  await page.getByRole("button", { name: "Post goods receipt" }).click();
  await done(page, /8 more than ordered came in/);
  await open(page, "buying/invoices/PO-00001");
  await page.getByRole("button", { name: /^Enter the invoice/ }).click();
  await done(page, /SI-00001/);
  const kept = await company(page);
  expect(kept.supplier_invoices[0].lines[0].qty).toBe(ordered + 8);
  await open(page, "buying/invoices/SI-00001");
  await expect(page.getByRole("button", { name: /^Pay / })).toBeVisible();   // not blocked
});
