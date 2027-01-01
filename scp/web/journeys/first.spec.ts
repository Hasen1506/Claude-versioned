import { readFileSync } from "node:fs";
import { expect, openExample, settled, test } from "./base";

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
  await page.getByLabel("Show later ones too").check();   // the company starts today, and on some days its first purchase is a week away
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
  await page.getByLabel("Show later ones too").check();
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

test("the reminder's \"Update it\" closes the days that are over: their forecast is not bought again", async ({ page }) => {
  // 70 a week from Wed 16 Dec, eight weeks. On Thu 24 Dec the first week is over, and one of the second week's five working
  // days (the Wednesday): 4/5 of 70 = 56 are left of it, so 56 + 6 x 70 = 476 are still to come. There are 35 in stock and
  // 40 + 70 = 110 on order: buy 476 - 35 - 110 = 331.
  await page.clock.setFixedTime(new Date("2026-12-24T10:00:00+05:30"));
  const day = (n: number) => new Date(Date.UTC(2026, 11, 16 + n)).toISOString().slice(0, 10);
  const ds = { settings: { company_name: "Test Traders", currency: "INR", planning_start: "2026-12-16", horizon_days: 84, bucket: "week", default_lot_policy: "L4L" },
    locations: [{ id: "PUNE", name: "Pune", type: "dc" }, { id: "S", name: "Sunrise", type: "supplier" }], products: [{ id: "A", name: "Tin" }],
    location_products: [{ location: "PUNE", product: "A", on_hand: 0 }], purchasing_sources: [{ id: "PA", supplier: "S", product: "A", location: "PUNE", price: 40, lead_time_days: 2 }],
    demand: [...Array(8).keys()].map((w) => ({ id: `F${w}`, kind: "forecast", location: "PUNE", product: "A", qty: 70, date: day(7 * w), period_days: 7 })) };
  await page.addInitScript((d) => { if (!localStorage.getItem("scp.dataset.v1")) localStorage.setItem("scp.dataset.v1", d); }, JSON.stringify(ds));
  await page.goto("/#/home");
  await settled(page);
  await page.getByRole("link", { name: "Update it" }).click();
  const file = (name: string, text: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from(text) });
  await page.getByLabel("Files to bring in").setInputFiles([
    file("stock.csv", "Item,Location,Stock\nA,PUNE,35"),
    file("open purchase orders.csv", "PO No,Supplier,Item,Location,Open Qty,Due Date\nPO-1,Sunrise,A,PUNE,40,2026-12-28\nPO-2,Sunrise,A,PUNE,70,2026-12-30"),
  ]);
  await expect(page.locator("main")).toContainText("Start the plan today, 24 Dec 2026?");
  await page.getByTestId("start-save").click();
  await expect(page).toHaveURL(/#\/home/);
  await settled(page);
  const now = await page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1")!));
  expect([now.settings.planning_start, now.location_products[0].on_hand, now.receipts.map((r: { qty: number }) => r.qty)]).toEqual(["2026-12-24", 35, [40, 70]]);
  const plan = await (await page.request.post("/api/plan", { data: now })).json();
  expect(plan.orders.filter((o: { kind: string }) => o.kind === "buy").reduce((a: number, o: { qty: number }) => a + o.qty, 0)).toBeCloseTo(331, 6);
});

for (const [where, set] of [["the company form", "form"], ["Company settings", "list"]] as const) test(`a later first day typed into ${where} closes the days before it as well`, async ({ page }) => {
  await openExample(page, "single_product_plant", set === "form" ? "setup/company" : "data/settings");
  const kept = () => page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1")!));
  const was = await kept(), to = new Date(Date.parse(was.settings.planning_start) + 7 * 864e5).toISOString().slice(0, 10);
  const over = (ds: { demand: { kind: string; date: string }[] }) => ds.demand.filter((d) => d.kind === "forecast" && d.date < to).length;
  expect(over(was)).toBeGreaterThan(0);
  await page.locator('input[type="date"]').first().fill(to);
  await page.getByRole("button", { name: set === "form" ? "Save" : /^Start on / }).first().click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText(/the forecast of [\d,]+ periods? is dropped/);
  await ask.getByRole("button", { name: "Start on this day" }).click();
  await expect.poll(async () => { const ds = await kept(); return [ds.settings.planning_start, over(ds)]; }).toEqual([to, 0]);
});

test("a first day typed wrong is asked about, and put back brings the forecast back", async ({ page }) => {
  // 70 a week from Wed 16 Dec for eight weeks. Moved to the 30th by mistake, back to the 16th, then to the 23rd: seven weeks of 70 are left.
  const day = (n: number) => new Date(Date.UTC(2026, 11, 16 + n)).toISOString().slice(0, 10);
  const ds = { settings: { company_name: "Test Traders", currency: "INR", planning_start: "2026-12-16", horizon_days: 84, bucket: "week" },
    locations: [{ id: "PUNE", name: "Pune", type: "dc" }], products: [{ id: "A", name: "Tin" }], location_products: [{ location: "PUNE", product: "A", on_hand: 35 }],
    demand: [...Array(8).keys()].map((w) => ({ id: `F${w}`, kind: "forecast", location: "PUNE", product: "A", qty: 70, date: day(7 * w), period_days: 7 })) };
  await page.addInitScript((d) => { if (!localStorage.getItem("scp.dataset.v1")) localStorage.setItem("scp.dataset.v1", d); }, JSON.stringify(ds));
  await page.goto("/#/setup/company");
  await settled(page);
  const kept = () => page.evaluate(() => { const d = JSON.parse(localStorage.getItem("scp.dataset.v1")!); return [d.settings.planning_start, d.demand.reduce((t: number, x: { qty: number }) => t + x.qty, 0)]; });
  const move = async (to: string, says: RegExp, answer: RegExp) => {
    await page.locator('input[type="date"]').first().fill(to);
    await page.getByRole("button", { name: "Save", exact: true }).first().click();
    const ask = page.getByRole("alertdialog");
    await expect(ask).toContainText(says);
    await ask.getByRole("button", { name: answer }).click();
    await expect(ask).toHaveCount(0);
  };
  await move("2026-12-30", /the forecast of 2 periods is dropped/, /^Keep /);
  expect(await kept()).toEqual(["2026-12-16", 560]);
  await expect(page.locator("main")).toContainText(/Nothing was saved. The plan still starts on .*16 Dec/);
  await move("2026-12-30", /the forecast of 2 periods is dropped/, /^Start on this day$/);
  await expect.poll(kept).toEqual(["2026-12-30", 420]);
  await move("2026-12-16", /2 forecast periods from before .*30 Dec.* come back/, /^Start on this day$/);
  await expect.poll(kept).toEqual(["2026-12-16", 560]);
  await move("2026-12-23", /the forecast of 1 period is dropped/, /^Start on this day$/);
  await expect.poll(kept).toEqual(["2026-12-23", 490]);
});

test("the same stock brought in again can still start the plan today, and says what becomes of the forecast", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-23T09:00:00"));
  const day = (n: number) => new Date(Date.UTC(2026, 11, 16 + n)).toISOString().slice(0, 10);
  const ds = { settings: { company_name: "Test Traders", currency: "INR", planning_start: "2026-12-16", horizon_days: 84, bucket: "week" },
    locations: [{ id: "PUNE", name: "Pune", type: "dc" }], products: [{ id: "A", name: "Tin" }], location_products: [{ location: "PUNE", product: "A", on_hand: 35 }],
    demand: [...Array(8).keys()].map((w) => ({ id: `F${w}`, kind: "forecast", location: "PUNE", product: "A", qty: 70, date: day(7 * w), period_days: 7 })) };
  await page.addInitScript((d) => { if (!localStorage.getItem("scp.dataset.v1")) localStorage.setItem("scp.dataset.v1", d); }, JSON.stringify(ds));
  await page.goto("/#/start");
  await page.getByLabel("Files to bring in").setInputFiles([{ name: "stock.csv", mimeType: "text/csv", buffer: Buffer.from("Item,Location,Stock\nA,PUNE,35") }]);
  await expect(page.getByTestId("start-moves")).toContainText(/starts on .*23 Dec.* instead of .*16 Dec.*the forecast of 1 period is dropped/);
  await page.getByTestId("start-save").click();
  await expect(page).toHaveURL(/#\/home/);
  await settled(page);
  expect(await page.evaluate(() => { const d = JSON.parse(localStorage.getItem("scp.dataset.v1")!); return [d.settings.planning_start, d.demand.length]; })).toEqual(["2026-12-23", 7]);
});

test("forty customers are answered for in one go", async ({ page }) => {
  const file = (name: string, text: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from(text) }), who = Array.from({ length: 40 }, (_, i) => `C${i + 1}`);
  // the factory's goods get there in two days straight, and in four by way of the depot: who sends them matters
  // (today as the browser has it: this machine can still be in yesterday; a new company works Monday to Saturday)
  await page.goto("/#/start");
  const day = new Date(await page.evaluate(() => { const d = new Date(); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); }));
  const weekend = day.getUTCDay() === 0 ? 1 : 0, due = new Date(day.getTime() + (weekend + 2) * 864e5).toISOString().slice(0, 10);
  await page.getByLabel("Files to bring in").setInputFiles([
    file("stock.csv", "Item,Plant,Qty\nMG,Pune Plant,900\nMG,Delhi Depot,5"),
    file("suppliers.csv", "Supplier,Item,Plant,Lead Time (Days),Price\nSteel Co,MG,Pune Plant,30,100"),
    file("orders.csv", `SO No,Customer,Item,Delivery Date,Qty\n${who.map((c, i) => `SO-${i},${c},MG,${due},10`).join("\n")}`),
  ]);
  await page.getByLabel(/^All 40 below are served by/).selectOption({ label: "Delhi Depot" });
  const days = page.getByLabel(/^All 40 routes from Delhi Depot/);
  await days.fill("4");
  await expect(days).toHaveValue("4");
  await page.locator("#start-name").fill("Forty");
  await page.getByTestId("start-save").click();
  await expect(page).toHaveURL(/#\/home/);
  await settled(page);
  const lanes = await page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1")!).lanes) as { origin: string; destination: string; priority?: number; modes: { transit_days: number }[] }[];
  expect(who.map((c) => lanes.filter((l) => l.destination === c).sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1)).slice(0, 1).map((l) => [l.origin, l.modes[0].transit_days]))).toEqual(who.map(() => [["DELHI-DEPOT", 4]]));
});

test("143: a file whose orders have all come can be saved: it closes them", async ({ page }) => {
  const file = (name: string, text: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from(text) }), due = new Date(Date.now() + 9 * 864e5).toISOString().slice(0, 10);
  const orders = (got: number) => file("open purchase orders.csv", `PO No,Supplier,Item,Location,Ordered Qty,Received Qty,Due Date\nPO-1,Sunrise,A,PUNE,40,${got},${due}`);
  const bring = async (...files: ReturnType<typeof file>[]) => { await page.goto("/#/start"); await page.getByLabel("Files to bring in").setInputFiles(files); };
  const open = () => page.evaluate(() => (JSON.parse(localStorage.getItem("scp.dataset.v1")!).receipts ?? []).map((r: { qty: number }) => r.qty));
  await bring(file("stock.csv", "Item,Location,Stock\nA,PUNE,35"), orders(10));
  await page.locator("#start-name").fill("Shree Metals");
  await page.getByTestId("start-save").click();
  await expect(page).toHaveURL(/#\/home/);
  await settled(page);
  expect(await open()).toEqual([30]);   // 40 ordered, 10 have come
  await bring(orders(40));
  await expect(page.getByTestId("start-file")).toContainText("all 40 have come");
  await page.getByTestId("start-save").click();
  await expect(page).toHaveURL(/#\/home/);
  await settled(page);
  expect(await open()).toEqual([]);
  // the same file once more says nothing new
  await bring(orders(40));
  await expect(page.getByTestId("start-save")).toBeDisabled();
});
