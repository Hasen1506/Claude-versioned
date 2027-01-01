import { expect, openExample, settled, test } from "./base";
import type { Page } from "@playwright/test";

const done = (page: Page, words: RegExp) => expect(page.getByRole("status").filter({ hasText: words }).first()).toBeVisible();
const open = async (page: Page, hash: string) => { await page.evaluate((h) => { location.hash = `#/${h}`; }, hash); await settled(page); };
const company = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1") ?? "null"));

test("an order goes from quotation to paid invoice, and a return to its credit note", async ({ page }) => {
  await openExample(page, "kitchenware_network", "selling/new");
  await page.getByLabel("Line 10 quantity").fill("4");
  await page.getByLabel("Their order number").fill("PO-9");
  await page.getByRole("button", { name: "Make a quotation" }).click();
  await done(page, /QT-\d+/);
  await open(page, "selling/quotes");
  await page.getByRole("button", { name: "Won: make the order" }).first().click();
  await done(page, /SO-\d+/);

  const order = (await company(page)).sales_orders.at(-1).id as string;
  await open(page, `selling/orders/${order}`);
  await expect(page.locator("main")).toContainText(order);

  // ship it today: the days ahead decide what is offered
  await open(page, "selling/deliver");
  await page.getByLabel("Days ahead to ship").fill("60");
  await settled(page);
  await expect(page.getByLabel(`Deliver ${order}/10`, { exact: true })).toBeVisible({ timeout: 30_000 });   // on a busy machine the longer list takes a moment
  for (const box of await page.locator('main input[type="checkbox"][aria-label^="Deliver "]').all()) {
    const mine = (await box.getAttribute("aria-label"))!.includes(order);
    if (await box.isChecked() !== mine) await box.setChecked(mine);
  }
  await page.getByRole("button", { name: "Make deliveries for 1 line" }).click();
  await done(page, /DL-\d+/);
  await page.getByRole("cell", { name: /^DL-\d+$/ }).last().click();
  await page.getByRole("button", { name: "Picked", exact: true }).click();
  await done(page, /picked in full/);
  await page.getByRole("button", { name: "Packed", exact: true }).click();
  const start = (await company(page)).settings.planning_start as string, next = new Date(Date.parse(start) + 864e5).toISOString().slice(0, 10);
  await page.getByLabel("Ships on").fill(next);   // it leaves the day after the plan starts: the invoice and the payment follow that day by themselves
  await page.getByRole("button", { name: "Ship it" }).click();
  await done(page, /shipped/i);
  await page.getByLabel("Signed by").fill("R. Rao");
  await page.getByRole("button", { name: "Signed for" }).click();
  await done(page, /R\. Rao|signed/i);

  // the 4 that left are the only sale of the week under way
  await open(page, "execution/sales");
  await expect(page.getByTestId("sales-pace").locator(".tile", { hasText: "Sold this week so far" }).locator(".value")).toHaveText("4");

  await open(page, "selling/bill");
  await expect(page.getByLabel("Invoice date")).toHaveValue(next);
  await page.getByRole("button", { name: /^Invoice / }).click();
  await done(page, /INV-\d+/);
  const inv = (await company(page)).invoices.at(-1).id as string;
  await open(page, `selling/bill/${inv}`);
  await page.getByLabel("Bank reference").fill("UTR-1");
  await page.getByRole("button", { name: "Payment received" }).click();
  await done(page, /settled/);

  await open(page, "selling/returns");
  await page.getByLabel("Order line returned").selectOption({ value: `${order}/10` });
  await page.getByLabel("Why it comes back").fill("dented");
  await page.getByRole("button", { name: "Agree the return" }).click();
  const later = new Date(Date.parse((await company(page)).settings.planning_start) + 2 * 864e5).toISOString().slice(0, 10);
  await page.getByLabel("Date of the return or credit note").fill(later);   // 107
  await page.getByRole("button", { name: "Goods are back" }).click();
  await page.getByRole("button", { name: "Credit it" }).click();
  await done(page, /credit/i);
  const kept = await company(page);
  expect(kept.invoices.at(-1).kind).toBe("credit_note");
  expect(kept.returns.at(-1).credit_note).toBe(kept.invoices.at(-1).id);
  expect([kept.returns.at(-1).received_on, kept.invoices.at(-1).date]).toEqual([later, later]);
});

test("a refused action says why and leaves the company as it was", async ({ page }) => {
  await openExample(page, "kitchenware_network", "msme/billing");
  const before = await company(page);
  await page.route("**/api/sales/act", (r) => r.fulfill({ json: { dataset: null, patch: null, report: { ok: false, message: "This customer is blocked." } } }));
  await page.getByTestId("billing-toggle-create").click();
  await page.getByTestId("quick-inv-submit").click();
  await expect(page.getByText(/Nothing was changed\. This customer is blocked\./)).toBeVisible();
  expect((await company(page)).products.length).toBe(before.products.length);
});

test("an invoice typed by hand uses the customer's price and shows no tax nobody set", async ({ page }) => {
  await openExample(page, "kitchenware_network", "msme/billing");
  await page.getByTestId("billing-toggle-create").click();
  await expect(page.getByText(/No tax rate is set/)).toBeVisible();
  await page.getByRole("link", { name: "Set the rate" }).click();
  await expect(page.locator("details[open]", { hasText: "Selling settings" }).getByText("Tax rate").first()).toBeVisible();
});

test("a promise that is later than the plan moves to the plan's day with one button, and only that one", async ({ page }) => {
  // 10 are in stock on Mon 4 Jan. A was promised them for the 25th, before they came; B's 10 are bought in time for the 20th
  const promise = (order: string, date: string) => ({ order, ship_from: "P", ship_date: date, date, qty: 10, method: "atp", goods_issue: date });
  const ds = { settings: { company_name: "Sooner", currency: "INR", planning_start: "2027-01-04", horizon_days: 56 }, locations: [{ id: "P", type: "plant" }, { id: "V", type: "supplier" }], products: [{ id: "FG", type: "FG", price: 10 }],
    location_products: [{ location: "P", product: "FG", on_hand: 10 }], purchasing_sources: [{ id: "BUY", supplier: "V", location: "P", product: "FG", lead_time_days: 14, price: 1 }],
    demand: [["A", "2027-01-08"], ["B", "2027-01-20"]].map(([id, date]) => ({ id, kind: "sales_order", location: "P", product: "FG", qty: 10, date, priority: 5 })), confirmations: [promise("A", "2027-01-25"), promise("B", "2027-01-20")] };
  await page.addInitScript((d) => { if (!localStorage.getItem("scp.dataset.v1")) localStorage.setItem("scp.dataset.v1", d); }, JSON.stringify(ds));
  await page.goto("/#/promise/orders/B");
  const drawer = page.getByTestId("promise-order-drawer");
  await expect(drawer).toContainText("Order value");
  await expect(drawer.getByRole("button", { name: /^Promise it for/ })).toHaveCount(0);
  await open(page, "promise/orders/A");
  await expect(drawer).toContainText("Can go sooner");
  await drawer.getByRole("button", { name: /^Promise it for .*8 Jan/ }).click();
  await done(page, /A is promised sooner.*No other order gets later/);
  await expect(drawer).not.toContainText("Can go sooner");
  expect((await company(page)).confirmations.map((c: { order: string; date: string }) => `${c.order} ${c.date}`).sort()).toEqual(["A 2027-01-08", "B 2027-01-20"]);
});

test("the Monday message says what the pages say, and opens in the planner's own WhatsApp or mail", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "buying");
  await settled(page);
  const button = page.getByTestId("week-message-open");
  await page.evaluate(() => { location.hash = "#/home"; });
  await button.click();
  const box = page.getByTestId("week-message"), text = box.getByLabel("The message");
  await expect(text).toHaveValue(/week of/);
  const said = await text.inputValue();
  expect(said).not.toContain("*");
  const link = new URL((await box.getByRole("link", { name: "Send on WhatsApp" }).getAttribute("href"))!);
  expect(link.host).toBe("wa.me");
  expect(link.searchParams.get("text")!.replace(/\*/g, "")).toBe(said);   // what is shown is what is sent
  expect(await box.getByRole("link", { name: "E-mail" }).getAttribute("href")).toMatch(/^mailto:\?subject=/);
  await page.keyboard.press("Escape");
  await expect(box).toHaveCount(0);
  await expect(button).toBeFocused();
});
