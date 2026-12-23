import { expect, openExample, settled, test } from "./base";
import type { Page } from "@playwright/test";

const open = async (page: Page, hash: string) => { await page.evaluate((h) => { location.hash = `#/${h}`; }, hash); await settled(page); };
const company = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1") ?? "null"));

test("while a choice is worked out, the price of the last one isn't shown for it", async ({ page }) => {
  await openExample(page, "kitchenware_network", "variants");
  const tile = page.locator(".tile", { hasText: "Unit price" }).first();
  await expect(tile).toContainText("₹");
  let answer = () => {}; const held = new Promise<void>((r) => { answer = r; });
  await page.route("**/api/**", async (route) => { if (route.request().url().includes("variant")) await held; await route.continue(); });
  await page.getByTestId("variants-qty-input").fill("25");
  await expect(tile).toContainText("Calculating");
  await expect(tile).not.toContainText("₹");
  await expect(tile).not.toContainText("no selling price");
  answer();
  await expect(tile).toContainText("₹");
});

test("a variant is made only from options the company entered, and its order reaches the plan", async ({ page }) => {
  await openExample(page, "kitchenware_network", "variants");
  // nothing is offered before the company says what it offers
  await expect(page.locator(".var-choice")).toHaveCount(0);
  await page.getByRole("button", { name: "Add an option" }).first().click();
  await page.getByLabel("What is chosen").fill("Finish");
  await page.getByLabel("Option", { exact: true }).fill("Coated");
  await page.getByLabel("Price change per unit").fill("80");
  await page.getByRole("button", { name: /^Save/ }).click();
  const tile = page.locator(".tile", { hasText: "Unit price" }).first();
  const price = async () => Number((await tile.locator(".value").innerText()).replace(/[^\d.]/g, ""));
  await page.locator(".var-choice", { hasText: "Standard" }).click();
  await settled(page);
  const plain = await price();
  await page.locator(".var-choice", { hasText: "Coated" }).click();
  await expect.poll(price).toBe(plain + 80);
  await page.getByRole("button", { name: "Take this order" }).click();
  await expect.poll(async () => (await company(page)).demand.filter((d: { product: string }) => d.product.includes("-CFG-")).length).toBe(1);
});

test("the risk test plans again and says how much would be late", async ({ page }) => {
  await openExample(page, "single_product_plant", "whatif/risk");
  await page.getByRole("combobox", { name: "Runs" }).selectOption("50");
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("Share delivered on time in 50 runs")).toBeVisible();
  await expect(page.getByText("Which risk costs most")).toBeVisible();
  // moving a chance does not change old results without saying so
  await page.getByLabel(/^Chance a supplier is late/).fill("40");
  await expect(page.getByText(/earlier chances/)).toBeVisible();
});

test("a price test without price history says that it rests on an assumption", async ({ page }) => {
  await openExample(page, "kitchenware_network", "demand/intelligence");
  await page.getByRole("tab", { name: "Price and promotion" }).click();
  await expect(page.getByText(/This is an estimate/)).toBeVisible();
  await expect(page.getByTestId("price-test").getByText("assumed").first()).toBeVisible();
  await expect(page.getByText("Pays for itself at")).toBeVisible();
});
