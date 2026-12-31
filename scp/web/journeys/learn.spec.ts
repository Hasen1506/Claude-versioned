import { expect, openExample, settled, test } from "./base";

test("a newcomer does one week's work, each step ticked by doing it, with the plan's own figures", async ({ page }) => {
  test.slow();
  await openExample(page, "kitchenware_network");
  await page.getByRole("button", { name: "Learn by doing one week" }).click();
  const lesson = page.getByTestId("lesson"), main = page.locator("main");
  await expect(lesson).toContainText("1 of 6");
  await settled(page);
  await expect(main.getByText("182 units")).toBeVisible();
  await main.getByRole("link", { name: "See which, and why" }).click();
  await expect(lesson).toContainText("2 of 6");
  await expect(main.getByText("1 machine or line asked for more hours than it has")).toBeVisible();
  await main.getByRole("link", { name: "See the weekly load" }).click();
  await expect(lesson).toContainText("3 of 6");
  await main.getByLabel(/use the machines' overtime/).check();
  await expect(lesson).toContainText("4 of 6");
  await page.getByRole("button", { name: "Recalculate all" }).click();
  await expect(lesson).toContainText("5 of 6");
  await expect(lesson).toContainText(/Late units went from 182 to 123, and the plan costs ₹[\d.]+K more/);
  await lesson.getByRole("link", { name: "Take me there" }).click();
  await settled(page);
  await main.getByRole("button", { name: /^Create purchase orders/ }).click();
  await expect(lesson).toContainText("6 of 6");
  await lesson.getByRole("link", { name: "Take me there" }).click();
  await settled(page);
  await main.getByRole("button", { name: "Take the order" }).click();
  await expect(lesson).toContainText("That is a planner's week");
  await lesson.getByRole("button", { name: "Close" }).click();
  await expect(lesson).toHaveCount(0);
});

test("the lesson can be stopped, stays away, and survives a reload while it runs", async ({ page }) => {
  await openExample(page, "chennai_port_pumps");
  await page.getByRole("button", { name: "Learn by doing one week" }).click();
  const lesson = page.getByTestId("lesson");
  await expect(lesson).toBeVisible();
  await page.reload();
  await expect(lesson).toContainText("1 of 6");
  await lesson.getByRole("button", { name: "Stop" }).click();
  await page.reload();
  await settled(page);
  await expect(lesson).toHaveCount(0);
});

test("the week is worked from the keyboard: go, move, open, tick, search", async ({ page }) => {
  await openExample(page, "chennai_port_pumps");
  await page.keyboard.press("g");
  await page.keyboard.press("w");
  await expect(page).toHaveURL(/plan\/week$/);
  await settled(page);
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  const rows = page.locator("main table.t tbody tr");
  await expect(rows.nth(1).locator(":focus")).toHaveCount(1);
  await page.keyboard.press("k");
  await expect(rows.nth(0).locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/plan\/week\/MO-0007-01$/);
  await page.keyboard.press("g");
  await page.keyboard.press("b");
  await settled(page);
  await expect(page.getByRole("button", { name: "Create purchase orders (4)" })).toBeEnabled();
  await page.keyboard.press("j");
  await page.keyboard.press("x");
  await expect(page.getByRole("button", { name: "Create purchase orders (3)" })).toBeEnabled();
  await page.keyboard.press("/");
  await expect(page.getByTestId("command-palette")).toBeVisible();
});

test("a letter goes to a page only after g, also in the first second after opening the app", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "plan/week");
  await settled(page);
  await page.evaluate(() => { performance.now = () => 900; });
  await page.keyboard.press("k");
  await expect(page.locator("main table.t tbody tr").first().locator(":focus")).toHaveCount(1);
  await expect(page).toHaveURL(/plan\/week$/);
});

test("while the first plan is worked out the page says so, and is not taken for finished", async ({ page }) => {
  await page.route(/\/api\/plan\?/, async (r) => { await new Promise((done) => setTimeout(done, 2_000)); await r.continue(); });
  const opened = openExample(page, "chennai_port_pumps", "plan/week");
  await expect(page.locator("main .empty h2")).toHaveText("Working out the plan…");
  await opened;
  expect(await page.locator("main table.t tbody tr").count()).toBeGreaterThan(0);
});

test("the keys leave typing alone and can be switched off", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "buying");
  const find = page.locator("main").getByLabel("Find requisitions");
  await find.fill("");
  await find.pressSequentially("gh?");
  await expect(find).toHaveValue("gh?");
  await expect(page).toHaveURL(/buying$/);
  await find.fill("");
  await find.blur();
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard" });
  await help.getByLabel("Use these keys").uncheck();
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);
  await page.keyboard.press("g");
  await page.keyboard.press("h");
  await page.keyboard.press("?");
  await expect(help).toHaveCount(0);
  await expect(page).toHaveURL(/buying$/);
});

test("compact rows show more of a list, and stay after a reload", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "plan/orders");
  const height = () => page.locator("main table.t tbody").first().evaluate((e) => (e as HTMLElement).offsetHeight);
  const roomy = await height();
  await page.getByTestId("appearance-btn").click();
  await page.getByRole("group", { name: "Rows" }).getByRole("button", { name: "Compact" }).click();
  await expect.poll(height).toBeLessThan(roomy * 0.8);
  await page.reload();
  await settled(page);
  await expect.poll(height).toBeLessThan(roomy * 0.8);
});
