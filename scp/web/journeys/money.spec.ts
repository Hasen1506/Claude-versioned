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
