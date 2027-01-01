import { expect, openExample, settled, test } from "./base";
import type { Page } from "@playwright/test";

const open = async (page: Page, hash: string) => { await page.evaluate((h) => { location.hash = `#/${h}`; }, hash); await settled(page); };
const company = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1") ?? "null"));
const says = (page: Page, words: RegExp) => expect(page.getByRole("status").filter({ hasText: words }).first()).toBeVisible();
type Row = { location: string; product: string; on_hand: number };
const onHand = async (page: Page, location: string, product: string) => (await company(page)).location_products.find((r: Row) => r.location === location && r.product === product).on_hand as number;

test("a new company's stock agrees with its movements, and the plan starts where it says", async ({ page }) => {
  await openExample(page, "kitchenware_network", "execution");
  await expect(page.getByText("stock matches them everywhere")).toBeVisible();
  const start = (await company(page)).settings.planning_start;
  await open(page, "execution/roll");
  await page.getByRole("button", { name: "Move the plan to this date" }).click();
  await expect.poll(async () => (await company(page)).settings.planning_start).not.toBe(start);
  // nobody entered any sales, so the week is not held against the forecast
  await expect(page.getByText(/No sales are recorded/)).toBeVisible();
});

test("actual sales: what sold last week against the forecast, by product and as a whole", async ({ page }) => {
  await openExample(page, "kitchenware_network", "execution/sales");
  const ds = await company(page), last = ds.history.map((h: { date: string }) => h.date).sort().at(-1), sum = (rows: Record<string, number>[], f: string) => rows.reduce((t, r) => t + r[f]!, 0);
  const sold = ds.history.filter((h: { date: string }) => h.date === last), forecast = ds.accuracy.filter((r: { start: string }) => r.start === last), figure = (n: number) => n.toLocaleString("en-IN");
  const tile = (name: string) => page.getByTestId("sales-pace").locator(".tile", { hasText: name });
  await expect(tile("Sold in the last week").locator(".value")).toHaveText(figure(sum(sold, "qty")));
  await expect(tile("Against the forecast")).toContainText(`${figure(sum(forecast, "forecast"))} were forecast`);
  await page.getByLabel("Find a product").fill("MG-750");
  const table = page.getByRole("table", { name: "What is selling" });
  await expect(table.locator("tbody tr")).toHaveCount(2);   // sold from two depots
  await table.locator("tbody tr", { hasText: "Delhi" }).getByRole("button").first().click();
  await expect(page.getByRole("heading", { name: /from .*Delhi.*sold each week/ })).toBeVisible();
});

test("a company without sales is told how they get here", async ({ page }) => {
  const ds = { ...(await (await page.request.get("/api/examples/single_product_plant")).json()), history: [] };
  await page.addInitScript((d) => localStorage.setItem("scp.dataset.v1", d), JSON.stringify(ds));
  await page.goto("/#/execution/sales");
  await expect(page.getByRole("heading", { name: "No sales entered yet" })).toBeVisible();
  await expect(page.getByTestId("sales-pace")).toHaveCount(0);
});

test("goods without an order change the stock, and can be taken back", async ({ page }) => {
  await openExample(page, "kitchenware_network", "execution/journal");
  const before = await onHand(page, "PLT-PUNE", "PK-CARTON-S");
  await page.getByRole("button", { name: "Post goods without an order" }).click();
  await page.getByLabel("Place", { exact: true }).selectOption("PLT-PUNE");
  await page.getByLabel("Product", { exact: true }).selectOption("PK-CARTON-S");
  await page.getByLabel("How many").fill("40");
  await expect(page.getByRole("button", { name: "Post", exact: true })).toBeDisabled();   // it needs a reason
  await page.getByLabel("Why").fill("Samples");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await says(page, /40/);
  expect(await onHand(page, "PLT-PUNE", "PK-CARTON-S")).toBe(before + 40);
  await page.getByRole("button", { name: /^Reverse / }).first().click();
  await expect.poll(() => onHand(page, "PLT-PUNE", "PK-CARTON-S")).toBe(before);
});

test("84: more than was ordered is received with the reason that was typed", async ({ page }) => {
  // 20 nuts were ordered and 28 came: with a reason, all 28 are in stock
  const line = (id: string, product: string) => ({ id: `${id}-10`, po: id, kind: "purchase", location: "P", product, qty: 20, ordered_qty: 20, due_date: "2026-12-23", source: null, price: 100 });
  const order = (id: string) => ({ id, kind: "standard", supplier: "V", location: "P", order_date: "2026-12-21", currency: "INR", approved: true, approvals: [], sent_on: "2026-12-21" });
  const ds = { schema_version: "1", settings: { company_name: "Six", currency: "INR", planning_start: "2026-12-21", horizon_days: 84, bucket: "week", default_calendar: "C" }, calendars: [{ id: "C", workdays: [0, 1, 2, 3, 4, 5, 6] }],
    locations: [{ id: "P", name: "Works", type: "plant" }, { id: "V", name: "Vel Metals", type: "supplier" }], products: ["BELT", "NUT"].map((id) => ({ id, name: id, type: "FG", price: 90 })),
    location_products: ["BELT", "NUT"].map((product) => ({ location: "P", product, on_hand: 0 })), purchase_orders: [order("PO-00001"), order("PO-00002")], receipts: [line("PO-00001", "BELT"), line("PO-00002", "NUT")], demand: [], history: [] };
  await page.addInitScript((d) => { if (!localStorage.getItem("scp.dataset.v1")) localStorage.setItem("scp.dataset.v1", d); }, JSON.stringify(ds));
  await page.goto("/#/execution/orders");
  await settled(page);
  await page.getByRole("row", { name: /PO-00002-10/ }).getByRole("button").last().click();
  await page.getByLabel("Quantity for PO-00002-10").fill("28");
  await page.getByLabel("Why keep the extra PO-00002-10").fill("Bala agreed to keep them");
  await page.getByRole("button", { name: "Receive 28", exact: true }).click();
  await expect.poll(() => onHand(page, "P", "NUT")).toBe(28);
});

test("a count sheet is opened, filled in and posted", async ({ page }) => {
  await openExample(page, "kitchenware_network", "execution/count");
  await page.getByLabel("Place to count").selectOption("DC-DELHI");
  await page.getByRole("button", { name: /^Start counting 3 products/ }).click();
  await says(page, /PI-00001/);
  const sheet = (await company(page)).inventory_docs[0];
  expect(sheet.items).toHaveLength(3);
  const boxes = page.getByLabel(/^Counted/);
  for (let i = 0; i < 3; i += 1) await boxes.nth(i).fill(String(sheet.items[i].book_qty - (i === 0 ? 7 : 0)));
  await page.getByRole("button", { name: /^Save/ }).first().click();
  await expect.poll(async () => (await company(page)).inventory_docs[0].items.filter((x: { counted: number | null }) => x.counted !== null).length).toBe(3);
  await page.getByRole("button", { name: /^Post/ }).first().click();
  await expect.poll(async () => (await company(page)).inventory_docs[0].status).toBe("posted");
  expect(await onHand(page, "DC-DELHI", sheet.items[0].product)).toBe(sheet.items[0].book_qty - 7);
});

test("a batch is found, traced, held back and scrapped when it has expired", async ({ page }) => {
  await openExample(page, "kitchenware_network", "execution");
  // the heaters came in two batches: one went off yesterday
  await page.evaluate(() => {
    const ds = JSON.parse(localStorage.getItem("scp.dataset.v1")!), start = Date.parse(ds.settings.planning_start), iso = (n: number) => new Date(start + n * 864e5).toISOString().slice(0, 10);
    const m = ds.movements.find((x: { product: string }) => x.product === "RM-HEATER");
    ds.movements = [...ds.movements.filter((x: unknown) => x !== m), { ...m, id: "GM-90001", qty: 4000, batch: "OLD-1" }, { ...m, id: "GM-90002", qty: 10000, batch: "NEW-1" }];
    ds.batches = [{ id: "OLD-1", product: "RM-HEATER", expires_on: iso(-1), supplier_batch: "TX-88" }, { id: "NEW-1", product: "RM-HEATER", expires_on: iso(200) }];
    localStorage.setItem("scp.dataset.v1", JSON.stringify(ds));
  });
  await page.reload();
  await open(page, "execution/batches");
  await page.getByLabel("Find a batch").fill("TX-88");
  await expect(page.getByRole("button", { name: "Trace batch OLD-1" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Trace batch NEW-1" })).toHaveCount(0);
  await page.getByLabel("Find a batch").fill("");
  await page.getByRole("button", { name: "Trace batch NEW-1" }).click();
  await expect(page.getByText("Customers who got it")).toBeVisible();
  await page.getByRole("button", { name: "Block all that is left of it" }).click();
  await says(page, /10,000 of batch NEW-1 blocked/);
  await page.getByRole("button", { name: "Scrap what has expired" }).click();
  await expect.poll(() => onHand(page, "PLT-PUNE", "RM-HEATER")).toBe(10000);
});

test("three weeks later, the pages people work on say a new week should start, and offer the right one", async ({ page }) => {
  await openExample(page, "kitchenware_network", "home");
  await expect(page.getByTestId("plan-age")).toHaveCount(0);   // the example starts this week
  await page.evaluate(() => {
    const ds = JSON.parse(localStorage.getItem("scp.dataset.v1")!), d = new Date();
    ds.settings.planning_start = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() - 23)).toISOString().slice(0, 10);
    ds.movements = [];
    localStorage.setItem("scp.dataset.v1", JSON.stringify(ds));
  });
  await page.reload();
  await settled(page);
  for (const hash of ["home", "plan", "buying"]) {
    await open(page, hash);
    await expect(page.getByTestId("plan-age")).toContainText("this plan is from 23 days ago");
  }
  await open(page, "execution/roll");
  const start = (await company(page)).settings.planning_start as string;
  // 23 days is three whole weeks and two days: the week under way began 21 days after the start
  await expect(page.getByLabel("Roll forward to")).toHaveValue(new Date(Date.parse(start) + 21 * 864e5).toISOString().slice(0, 10));
  const file = page.waitForEvent("download");
  await page.getByRole("button", { name: "Add a weekly reminder to your calendar" }).click();
  expect((await file).suggestedFilename()).toBe("new-planning-week.ics");
  await page.getByRole("button", { name: "Move the plan to this date" }).click();
  await expect.poll(async () => (await company(page)).settings.planning_start).not.toBe(start);
  await open(page, "home");
  await expect(page.getByTestId("plan-age")).toHaveCount(0);
});
