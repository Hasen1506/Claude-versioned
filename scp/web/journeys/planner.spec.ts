import { expect, openExample, settled, test } from "./base";
import type { Page } from "@playwright/test";

const open = async (page: Page, hash: string) => { await page.evaluate((h) => { location.hash = `#/${h}`; }, hash); await settled(page); };

test("the hours asked for show before the plan, and which week's work makes them", async ({ page }) => {
  // With no pumps in stock the first week asks for 143 x 0.35 + 86.83 x 0.9 = 128.2 hours of the assembly line, which has 68: 60.2 short, with no week before it.
  const ds = await (await page.request.get("/api/examples/chennai_port_pumps")).json();
  for (const lp of ds.location_products) if (lp.product.startsWith("PUMP")) lp.on_hand = 0;
  await page.addInitScript((d) => { if (!localStorage.getItem("scp.dataset.v1")) localStorage.setItem("scp.dataset.v1", d); }, JSON.stringify(ds));
  await page.goto("/#/capacity");
  await expect(page.getByTestId("week-load-answer")).toContainText(/By .* it is 60\.2 h short/);
  const full = page.getByTestId("week-load").getByRole("button").filter({ hasText: /^1\d\d(\.\d)?\s?%/ }).first();
  await full.click();
  await expect(page.getByTestId("week-load-detail")).toContainText(/asked for .* h, has .* h/);
  await expect(page.getByTestId("week-load-detail").getByRole("listitem").first()).toContainText(/units, .* h/);
});

test("pumps in stock take their hours off the weekly load", async ({ page }) => {
  // 220 and 64 pumps are there: the first week asks for (86.83 - 64) x 0.9 = 20.6 hours, and the two full weeks later have room before them.
  await openExample(page, "chennai_port_pumps", "capacity");
  await expect(page.getByTestId("week-load-answer")).toContainText(/in 2 weeks.*working ahead is enough/);
  await expect(page.getByTestId("week-load-answer")).not.toContainText("h short");
});

test("a late order has one date in Orders and Promise dates, and Improve changes nothing in the plan", async ({ page }) => {
  await openExample(page, "kitchenware_network", "selling/orders/SO-88221");
  const row = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "By the plan" }) }).getByRole("row").filter({ hasText: "SO-88221" });
  const [wanted, , planned] = await Promise.all([6, 7, 8].map(async (i) => (await row.getByRole("cell").nth(i).innerText()).trim()));
  expect(planned).toMatch(/\d+ \w{3}/);
  expect(planned).not.toBe(wanted);
  const day = /\d+ \w{3}/.exec(planned)![0];
  await open(page, "promise");
  await expect(page.getByRole("main").getByRole("row").filter({ hasText: "SO-88221" }).filter({ hasText: day }).first()).toBeVisible();

  const plan = () => page.evaluate(() => localStorage.getItem("scp.dataset.v1"));
  const before = await plan();
  await open(page, "schedule");
  const run = page.getByRole("button", { name: /^(Run|Schedule)/ }).first(), improve = page.getByTestId("optimize-sa-btn");
  await expect(async () => {   // the schedule may come by itself in the moment the page opens
    if (!(await improve.isVisible())) await run.click({ timeout: 1_000 });
    await expect(improve).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 40_000 });
  await settled(page);
  await improve.click();
  await settled(page);
  await expect(page.getByRole("button", { name: "Back to the plan's own" })).toBeVisible();
  expect(await plan()).toBe(before);
  await page.getByRole("button", { name: "Back to the plan's own" }).click();
  await settled(page);
  await expect(page.getByRole("button", { name: "Back to the plan's own" })).toHaveCount(0);
});
