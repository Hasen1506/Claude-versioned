import { expect, openExample, settled, test } from "./base";
import { ordered } from "../../../tests/access/plant";
import { person } from "./people";

// What is in the books stays there, and the two doors that led to the wrong place.
const kept = (page: import("@playwright/test").Page) => page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1")!));

test("a posted invoice can't be deleted from master data", async ({ page }) => {
  const ds = await (await page.request.get("/api/examples/chennai_port_pumps")).json();
  const customer = ds.locations.find((l: { type: string }) => l.type === "customer").id, date = ds.settings.planning_start;
  ds.invoices = [{ id: "INV-1", kind: "invoice", customer, date, due_date: date, tax_rate: 0.18, tax_split: "igst", payments: [], lines: [{ product: ds.products[0].id, qty: 1, price: 100 }] }];
  await page.addInitScript((d) => { if (!localStorage.getItem("scp.dataset.v1")) localStorage.setItem("scp.dataset.v1", d); }, JSON.stringify(ds));
  await page.goto("/#/data/invoices/INV-1");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: /^(Confirm delete|Delete \()/ }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Invoice INV-1 is posted and can't be deleted" }).first()).toBeVisible();
  expect((await kept(page)).invoices).toHaveLength(1);
});

test("a refused upload doesn't say it worked, and keeps the file", async ({ page }) => {
  const ds = await (await page.request.get("/api/examples/chennai_port_pumps")).json(), lp = ds.location_products[0];
  ds.movements = [{ id: "MOV-00001", type: "receipt", date: ds.settings.planning_start, location: lp.location, product: lp.product, qty: 10, reference: "PO-1", note: "" }];
  await page.addInitScript((d) => { if (!localStorage.getItem("scp.dataset.v1")) localStorage.setItem("scp.dataset.v1", d); }, JSON.stringify(ds));
  await page.goto("/#/data/movements");
  await page.getByRole("button", { name: /^Upload/ }).first().click();
  const file = (qty: number, id = "MOV-00001") => ({ name: "moves.csv", mimeType: "text/csv", buffer: Buffer.from(`id,type,date,location,product,qty,reference\n${id},receipt,${ds.settings.planning_start},${lp.location},${lp.product},${qty},PO-1`) });
  await page.getByLabel("Choose a file").setInputFiles(file(99));
  await page.getByTestId("import-commit-btn").click();
  await expect(page.getByTestId("import-panel").getByRole("alert")).toContainText("Nothing was imported");
  await expect(page.getByTestId("import-done-banner")).toHaveCount(0);
  await expect(page.getByTestId("import-commit-btn")).toBeVisible();   // the file is still there to be put right
  expect((await kept(page)).movements.map((m: { qty: number }) => m.qty)).toEqual([10]);
});

test("a new company from your files is a new one, not an update of the one that is open", async ({ page }) => {
  await openExample(page, "single_product_plant", "home");
  await page.getByTestId("twin-switcher-btn").click();
  await page.getByTestId("twin-menu-new-company").click();
  await page.getByLabel("Files to bring in").setInputFiles({ name: "stock.csv", mimeType: "text/csv", buffer: Buffer.from("SKU,Location,On hand\nA1,Pune Plant,10") });
  await expect(page.getByLabel("Make a new company")).toBeChecked();
  await expect(page.locator("#start-name")).toBeVisible();
});

test("a supplier's new date tried in a scenario is published to the shared company's plan", async ({ browser }) => {
  const { page, send, request } = await person(browser, "Asha"), { ds, po } = ordered();
  const made = await send("POST", "/api/companies", { dataset: ds });
  await page.goto("/#/account");
  await page.getByRole("button", { name: /^Open / }).last().click();
  await settled(page);
  await page.goto("/#/versions");
  await page.getByRole("button", { name: "Save as base version" }).click();
  await page.getByRole("button", { name: /^Branch / }).first().click();
  await expect(page.getByRole("button", { name: /^Save to / })).toBeVisible();
  await page.goto(`/#/buying/orders/${po}`);
  await page.getByRole("button", { name: "Record confirmation" }).click();
  await page.locator('input[type="date"]').last().fill("2026-01-20");
  await page.getByRole("button", { name: "Save confirmation" }).click();
  await settled(page);
  await page.goto("/#/versions");
  await page.getByRole("button", { name: /^Save to / }).click();
  await page.getByRole("button", { name: /^Publish / }).click();
  await page.getByRole("button", { name: "Approve and publish" }).click();
  await expect.poll(async () => (await (await request.get(`/api/companies/${made.id}`, { headers: { "X-SCP-Session": "cookie" } })).json()).dataset.receipts[0].confirmed_date, { timeout: 15_000 }).toBe("2026-01-20");
});

test("a new dollar rate, in a company kept in this browser, leaves an older dollar invoice at what it stood at", async ({ page }) => {
  // 20 castings at 3 USD, billed when a dollar was 87 and saved without that rate: it keeps 87 when the dollar goes to 99.6.
  await openExample(page, "single_product_plant", "home");
  await page.evaluate(() => {
    const ds = JSON.parse(localStorage.getItem("scp.dataset.v1")!);
    ds.settings.fx_rates = { USD: 87 };
    ds.supplier_invoices = [{ id: "SI-OLD", kind: "invoice", supplier: ds.locations.find((l: { type: string }) => l.type === "supplier")?.id ?? "SUP", date: ds.settings.planning_start, due_date: "2027-02-01", currency: "USD", tax: 0, lines: [{ order: "PO-OLD", product: ds.products[0].id, qty: 20, price: 3 }], payments: [] }];
    localStorage.setItem("scp.dataset.v1", JSON.stringify(ds));
  });
  await page.goto("/#/setup/company");
  await page.reload();
  await settled(page);
  await page.getByLabel(/ per USD$/).fill("99.6");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  await expect.poll(async () => { const d = await kept(page); return [d.settings.fx_rates.USD, d.supplier_invoices[0].fx_rate]; }).toEqual([99.6, 87]);
});

test("a payment rate with a slipped decimal point is asked about before it is booked", async ({ page }) => {
  await openExample(page, "single_product_plant", "home");
  await page.evaluate(() => {
    const ds = JSON.parse(localStorage.getItem("scp.dataset.v1")!);
    ds.settings.fx_rates = { USD: 95.1 };
    ds.supplier_invoices = [{ id: "SI-USD", kind: "invoice", supplier: ds.locations.find((l: { type: string }) => l.type === "supplier").id, date: ds.settings.planning_start, due_date: "2027-02-01", currency: "USD", fx_rate: 95.1, released_by: "Asha", released_on: ds.settings.planning_start, tax: 0, lines: [{ order: "PO-OLD", product: ds.products[0].id, qty: 20, price: 3 }], payments: [] }];
    localStorage.setItem("scp.dataset.v1", JSON.stringify(ds));
  });
  await page.goto("/#/buying/invoices/SI-USD");
  await page.reload();
  await settled(page);
  const paid = async () => (await kept(page)).supplier_invoices[0].payments.map((p: { fx_rate: number }) => p.fx_rate);
  const rate = page.getByLabel("Exchange rate the bank used"), pay = page.getByRole("button", { name: /^Pay / });
  await rate.fill("9510");
  await pay.click();
  await expect(page.getByRole("alertdialog")).toContainText("9510 INR for 1 USD is far from the 95.1 known here");
  await page.getByRole("button", { name: "Change it" }).click();
  expect(await paid()).toEqual([]);
  await rate.fill("96");
  await pay.click();
  await expect.poll(paid).toEqual([96]);
  // The rate in the settings is asked about the same way.
  await page.goto("/#/setup/company");
  await page.getByLabel(/ per USD$/).fill("9510");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  await expect(page.getByRole("alertdialog")).toContainText("far from the 95.1");
  await page.getByRole("button", { name: "Change it" }).click();
  expect((await kept(page)).settings.fx_rates.USD).toBe(95.1);
});

test("107: the books say what is on the way", async ({ page }) => {
  // 10 at 200 leave the plant for the depot and are not there yet: 2,000 of the 20,000 in the books is on the way
  const ds = { schema_version: "1", settings: { company_name: "T", currency: "INR", planning_start: "2027-01-04", horizon_days: 56, bucket: "week" }, locations: [{ id: "P", name: "Plant", type: "plant" }, { id: "D", name: "Depot", type: "dc" }],
    products: [{ id: "A", name: "A", type: "FG", standard_cost: 200 }], location_products: [{ location: "P", product: "A", on_hand: 100 }, { location: "D", product: "A", on_hand: 0 }],
    lanes: [{ id: "PD", origin: "P", destination: "D", lead_time_days: 2 }], receipts: [{ id: "TO1", kind: "transfer", source: "PD", location: "D", product: "A", qty: 10, due_date: "2027-01-08" }], demand: [] };
  const r = await (await page.request.post("/api/actuals/post", { data: { dataset: ds, action: "ship", order: "TO1", qty: 10, date: "2027-01-04" } })).json();
  expect(r.report.ok, r.report.message).toBe(true);
  await page.goto("/");
  await page.evaluate((d) => localStorage.setItem("scp.dataset.v1", JSON.stringify(d)), r.dataset);
  await page.goto("/#/accounts"); await page.reload();
  await expect(page.getByText(/₹\s?2(,000|(\.0*)?k) on the way/i)).toBeVisible();
});
