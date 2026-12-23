import { readFileSync } from "node:fs";
import { expect, settled, test } from "./base";

const FILES = ["stock", "products", "suppliers", "open_orders", "sales_history"].map((n) => `../../tests/fixtures/planner-files/${n}.csv`);

test("the first page opens an example that is planned, and asks no other site for anything", async ({ page }) => {
  const outside: string[] = [], google: string[] = [];
  page.on("request", (r) => {
    if (!/^(data:|blob:)/.test(r.url()) && new URL(r.url()).hostname !== "127.0.0.1") outside.push(r.url());
    if (/firebase/i.test(r.url())) google.push(r.url());
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("what to buy");
  await page.getByTestId("landing-example").click();
  await expect(page.locator("main .status")).toBeVisible();   // the example's Home, not the landing page
  await settled(page);
  await expect(page.locator("main")).toContainText("Everything is up to date");
  expect(outside).toEqual([]);
  expect(google, "Google's code is loaded only when somebody signs in with Google").toEqual([]);
});

test("a planner's own files become a plan, each order says why, and the list goes to Excel", async ({ page }) => {
  await page.goto("/#/start");
  await page.getByLabel("Files to bring in").setInputFiles(FILES);
  await expect(page.getByTestId("start-file")).toHaveCount(5);
  await page.locator("#start-name").fill("Meera Appliances");
  await page.getByTestId("start-save").click();
  await expect(page).toHaveURL(/#\/home/);
  await settled(page);
  // These files hold no purchase prices: the page says so rather than show a cost of 0 and a margin of 100%.
  await expect(page.locator("main")).toContainText("products have no cost yet");
  await expect(page.locator("main")).not.toContainText("100%");
  await page.goto("/#/buying");
  const why = page.getByRole("button", { name: /^Why / }).first();
  await why.click();
  const box = page.getByTestId("why");
  // the parts add up to the order
  const number = (s: string) => Number(s.replace(/[^\d.]/g, ""));
  const parts = (await box.locator("ul").first().locator("li b").allTextContents()).map(number);
  expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(number(await box.locator("h4").first().innerText()), 0);
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export CSV" }).first().click()]);
  const rows = readFileSync(await file.path(), "utf8").trim().split(/\r?\n/);
  expect(rows[0]).toContain("Order by,Supplier");
  expect(rows.length).toBeGreaterThan(1);
});

test("opening an example does not destroy a signed-out planner's own company", async ({ page }) => {
  await page.goto("/#/start");
  await page.getByLabel("Files to bring in").setInputFiles(FILES);
  await page.locator("#start-name").fill("Meera Appliances");
  await page.getByTestId("start-save").click();
  await expect(page).toHaveURL(/#\/home/);
  await settled(page);
  await page.goto("/#/");
  await page.getByTestId("landing-example").click();
  await expect(page).toHaveURL(/#\/home/);
  await expect(page.getByTestId("twin-switcher-btn")).toContainText("Coromandel");
  await page.reload();
  await page.getByTestId("twin-switcher-btn").click();
  await page.getByRole("menuitem", { name: /^Meera Appliances/ }).click();
  await expect(page.getByTestId("twin-switcher-btn")).toContainText("Meera Appliances");
  await page.goto("/#/buying");
  await expect(page.getByRole("button", { name: /^Why / }).first()).toBeVisible();
});

test("a saved company file opens, and a file that is not one says so", async ({ page }) => {
  const ds = await (await page.request.get("/api/examples/single_product_plant")).json();
  ds.settings.company_name = "Kept in a file";
  await page.goto("/#/start");
  const pick = page.getByLabel("Files to bring in");
  await pick.setInputFiles({ name: "x.json", mimeType: "application/json", buffer: Buffer.from("[1,2") });
  await expect(page.getByRole("alert")).toBeVisible();
  await pick.setInputFiles({ name: "company.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(ds)) });
  await expect(page.getByTestId("twin-switcher-btn")).toContainText("Kept in a file");
});

test("messy files: what can be read two ways is asked, and the answers change the plan's figures", async ({ page }) => {
  const file = (name: string, text: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from(text) });
  await page.goto("/#/start");
  await page.getByLabel("Files to bring in").setInputFiles([
    file("places.csv", "Code,Name,Type\nPUNE,Pune Plant,Plant\nDELHI,Delhi Depot,Warehouse"),
    file("stock.csv", "Shree Metals\nStock as on 20/12/2026\n\nItem,Stock Value (Rs),Closing Qty,Unit\nMG,45000,1000,pcs\nMG,900,20,pcs\nTotal,45900,1020,"),
    file("orders.csv", "SO No,Customer,Item,Order Date,Deliver by,Qty,Unit\nSO-101,Zenith,MG,20/12/2026,28-Mar-27,2,ctn"),
  ]);
  await expect(page.getByTestId("start-file")).toHaveCount(3);
  const main = page.locator("main");
  await expect(main).toContainText("The headings are in row 4");
  await expect(main).toContainText("Which place is stock about?");
  await expect(main).toContainText("Add their quantities up?");
  await expect(main).toContainText("How many pieces are in 1 ctn of MG?");
  await page.getByLabel(/How many pieces are in 1 ctn of MG/).fill("24");
  await page.locator("#start-name").fill("Shree Metals");
  await page.getByTestId("start-save").click();
  await expect(page).toHaveURL(/#\/home/);
  await settled(page);
  const ds = await page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1")!));
  expect(ds.location_products.filter((x: { on_hand: number }) => x.on_hand).map((x: { location: string; on_hand: number }) => [x.location, x.on_hand])).toEqual([["PUNE", 1020]]);
  expect(ds.demand.map((d: { order: string; date: string; qty: number }) => [d.order, d.date, d.qty])).toEqual([["SO-101", "2027-03-28", 48]]);

  // the same reader behind Upload on a table: it asks which place, and leaves out the title and the total
  await page.goto("/#/demand/plan");
  await settled(page);
  await page.getByRole("button", { name: /upload/i }).first().click();
  const panel = page.getByTestId("import-panel");
  await panel.getByLabel("Choose a file", { exact: true }).setInputFiles(file("plan.csv", "Plan for the year\n\nItem,Jan-27,Feb-27,Total\nMG,0,40,40\nTotal,0,40,40"));
  await expect(panel).toContainText("The headings are in row 3");
  await expect(panel).toContainText("Which place is it about?");
  await expect(panel.getByTestId("import-commit-btn")).toBeDisabled();
  await panel.getByTestId("import-place").selectOption("PUNE");
  await expect(panel.getByTestId("import-commit-btn")).toHaveText("Import 2 rows");
});
