import { expect, openExample, settled, test } from "./base";

const at = async (page: import("@playwright/test").Page, hash: string) => {
  await page.evaluate((h) => { location.hash = `#/${h}`; }, hash);
  await settled(page);
};

test("the tabs used now and then wait under More, and the open one stands in the row", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "buying");
  await settled(page);
  const tabs = page.getByRole("tab"), more = page.getByRole("button", { name: "More tabs" });
  await expect(tabs.filter({ hasText: "Returns" })).toHaveCount(0);
  await more.click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem", { name: /^Returns/ })).toHaveCount(0);
  await expect(more).toBeFocused();
  await more.press("Enter");
  await page.getByRole("menuitem", { name: /^Returns/ }).click();
  await expect(page).toHaveURL(/#\/buying\/returns/);
  await expect(tabs.filter({ hasText: "Returns" })).toHaveAttribute("aria-selected", "true");
  await more.click();
  await expect(page.getByRole("menuitem", { name: /^Returns/ })).toHaveCount(0);
});

test("the quantity to buy says why it is that number", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "buying");
  await settled(page);
  const why = page.getByRole("button", { name: "Why 68?" });
  await expect(why).toHaveAttribute("aria-expanded", "false");
  await why.click();
  await expect(why).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".why-row")).toContainText("PR-0010-01");
});

test("a line left out of the purchase orders is counted out, and the button says how many are left", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "buying");
  await settled(page);
  await expect(page.getByRole("button", { name: "Create purchase orders (4)" })).toBeEnabled();
  await page.getByRole("checkbox", { name: "Order PR-0010-01" }).uncheck();
  await expect(page.getByRole("button", { name: "Create purchase orders (3)" })).toBeEnabled();
});

test("the planning board shows the fence only when released runs are kept in place", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "schedule");
  await settled(page);
  const board = page.getByTestId("ppds-gantt");
  await expect(board).toBeVisible();
  await expect(board.getByText(/stay put until/)).toHaveCount(0);
  await at(page, "schedule/settings");
  const days = page.getByLabel(/^Days that stay as they are/).first();
  await days.fill("3");
  await days.blur();
  await at(page, "schedule");
  const start = await page.evaluate(() => JSON.parse(localStorage.getItem("scp.dataset.v1")!).settings.planning_start as string);
  const until = new Date(Date.parse(`${start}T00:00:00Z`) + 3 * 86_400_000).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });
  await expect(board.getByText(`Released runs stay put until ${until}`)).toBeVisible();
});

test("the board's time buttons and switches say which is on", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "schedule");
  await settled(page);
  const week = page.getByRole("button", { name: "Week", exact: true });
  await expect(week).toHaveAttribute("aria-pressed", "false");
  await week.click();
  await expect(week).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "2 weeks" })).toHaveAttribute("aria-pressed", "false");
});
