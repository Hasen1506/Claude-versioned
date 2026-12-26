import { expect, openExample, settled, test } from "./base";

test("the map says one thing about each place, opens it from the keyboard, and the browser's Back closes it", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "network");
  await settled(page);
  const map = page.getByTestId("network-flow-svg"), plant = map.getByRole("link", { name: /^Sriperumbudur pump assembly/ });
  await expect(plant).toHaveAccessibleName("Sriperumbudur pump assembly fullest machine 100%, plant");
  await expect(map.getByRole("link", { name: /^Singapore project buyer \d+ units late, customer$/ })).toBeVisible();
  await plant.focus();
  await page.keyboard.press("Enter");
  const place = page.getByTestId("place");
  await expect(place.getByRole("heading", { name: "What is wrong here" })).toBeVisible();
  await expect(place.getByRole("link", { name: "Hosur motor works" })).toBeVisible();   // names, never codes
  await expect(place.getByText("SUP-HOSUR-MOTOR")).toHaveCount(0);
  await expect(page.getByText("is supplied by 4 places, and 4 places depend on it")).toBeVisible();
  await page.goBack();
  await expect(place).toHaveCount(0);
});

test("choosing a product draws only what the plan moves of it", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "network");
  await settled(page);
  const foundry = page.getByTestId("network-flow-svg").getByRole("link", { name: /^Coimbatore foundry/ });
  const said = async () => (await foundry.getAttribute("aria-label"))!;
  await expect(foundry).toHaveAccessibleName(/to buy, supplier$/);   // the plan has arrived
  const all = await said();
  await page.getByLabel("Show one product").selectOption({ label: "Impeller (bronze)" });
  await expect.poll(said).not.toBe(all);
  await expect(page.getByText("the more of it the plan moves along it")).toBeVisible();
  await page.getByLabel("Show one product").selectOption({ label: "All products" });
  await expect.poll(said).toBe(all);
});

test("the moving lines can be stopped, and stand still for someone who asked for less motion", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "network");
  await settled(page);
  const moving = page.locator(".net .edge-flow"), running = () => moving.first().evaluate((e) => getComputedStyle(e).animationName);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(running).not.toBe("none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(running).toBe("none");
  await page.getByLabel("Moving lines").uncheck();
  await expect(moving).toHaveCount(0);
});
