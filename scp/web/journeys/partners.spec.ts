import { expect, openExample, settled, test } from "./base";
import type { Page } from "@playwright/test";

const open = async (page: Page, hash: string) => { await page.evaluate((h) => { location.hash = `#/${h}`; }, hash); await settled(page); };
const company = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1") ?? "null"));
const says = (page: Page, words: RegExp) => expect(page.getByRole("status").filter({ hasText: words }).first()).toBeVisible();
type Row = { location: string; product: string; on_hand: number };
const onHand = async (page: Page, location: string, product: string) => (await company(page)).location_products.find((r: Row) => r.location === location && r.product === product).on_hand as number;

test("parts go to a job worker, come back as goods, and the job worker's charge waits for its invoice", async ({ page }) => {
  await openExample(page, "kitchenware_network", "outside/jobwork");
  const wire = await onHand(page, "PLT-PUNE", "RM-CU-WIRE"), motorsBefore = await onHand(page, "PLT-PUNE", "MOT-750");
  await page.getByLabel("Production order", { exact: true }).selectOption("MO-100461");
  await page.getByLabel("Job worker", { exact: true }).selectOption("SUP-WIND");
  await page.getByLabel("Job charge per unit").fill("85");
  await page.getByRole("button", { name: "Send on a challan" }).click();
  await says(page, /JW-00001/);
  const sent = (await company(page)).challans[0].lines.find((l: { product: string }) => l.product === "RM-CU-WIRE").qty;
  expect(sent).toBeGreaterThan(0);
  expect(await onHand(page, "PLT-PUNE", "RM-CU-WIRE")).toBeCloseTo(wire - sent, 3);
  await page.getByLabel("Back processed JW-00001").fill("240");
  await page.getByRole("button", { name: "Goods back JW-00001" }).click();
  await says(page, /240 of Motor assembly 750 W back/);
  expect(await onHand(page, "PLT-PUNE", "MOT-750")).toBe(motorsBefore + 240);
  expect((await company(page)).receipts.find((r: { id: string }) => r.id === "MO-100461").qty).toBe(360);
  // 240 at 85 is waiting on Buying for the job worker's invoice
  await open(page, "buying/invoices");
  await expect(page.getByText("JW-00001").first()).toBeVisible();
  await expect(page.getByText("20,400.00").first()).toBeVisible();
});

test("an order a supplier ships for us is sent, dispatched and billed, and touches no stock of ours", async ({ page }) => {
  await openExample(page, "kitchenware_network", "outside/dropship");
  const stock = (await company(page)).location_products;
  await page.getByLabel("Customer", { exact: true }).selectOption("CUS-ECOM");
  await page.getByLabel("Product", { exact: true }).selectOption("KT-15");
  await page.getByLabel("Shipped by").selectOption("SUP-STAMP");
  await page.getByLabel("Quantity", { exact: true }).fill("400");
  await page.getByLabel("Purchase price").fill("610");
  await page.getByRole("button", { name: "Take the order" }).click();
  await page.getByRole("button", { name: "Sent to supplier TP-00001" }).click();
  await page.getByLabel("Quantity dispatched TP-00001").fill("500");
  await page.getByRole("button", { name: "Dispatched TP-00001" }).click();
  await expect(page.getByRole("alert").filter({ hasText: /400/ })).toBeVisible();   // more than was ordered
  await page.getByLabel("Quantity dispatched TP-00001").fill("250");
  await page.getByRole("button", { name: "Dispatched TP-00001" }).click();
  await says(page, /150 still to come/);
  expect((await company(page)).location_products).toEqual(stock);
  await open(page, "selling/bill");
  await expect(page.getByText("TP-00001").first()).toBeVisible();
  // the lorry never left: the dispatch is taken back, with a reason, and there is nothing to bill any more
  await open(page, "outside/dropship");
  await page.getByRole("button", { name: "Reverse dispatch 1 of TP-00001" }).click();
  await expect(page.getByRole("button", { name: "Reverse it" })).toBeDisabled();
  await page.getByLabel("Why dispatch 1 of TP-00001 is reversed").fill("the lorry broke down");
  await page.getByRole("button", { name: "Reverse it" }).click();
  await says(page, /400 on TP-00001 are to be dispatched again/);
  await expect(page.getByText(/the lorry broke down/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Dispatched TP-00001" })).toBeVisible();
  await open(page, "selling/bill");
  await expect(page.getByText("TP-00001")).toHaveCount(0);
});

test("goods sent to the group's other company are billed, part paid and then settled", async ({ page }) => {
  await openExample(page, "kitchenware_network", "group/billing");
  const ds = await company(page);
  const r = await page.request.post("/api/actuals/post", { data: { dataset: ds, action: "ship", order: "STO-2201", qty: 200, ship_from: "PLT-PUNE" } });
  await page.evaluate((d) => localStorage.setItem("scp.dataset.v1", JSON.stringify(d)), (await r.json()).dataset);
  await page.reload();
  await page.getByRole("button", { name: "Bill 1 shipment" }).click();
  await says(page, /No GST rate is set for Electric kettle/);
  await open(page, "group/invoices");
  const open0 = 97000.6;   // 200 at the cost of 457.55 plus 6%, 485.003
  await page.getByLabel("Amount paid on IC/0001").fill("50000");
  await page.getByRole("button", { name: "Settle IC/0001" }).click();
  await expect(page.getByText(new RegExp((open0 - 50000).toLocaleString("en-IN", { minimumFractionDigits: 2 }))).first()).toBeVisible();
  await page.getByRole("button", { name: "Settle IC/0001" }).click();
  await expect(page.getByText("settled", { exact: true })).toBeVisible();
});
