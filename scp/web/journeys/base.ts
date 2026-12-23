import { test as base, expect, type Page } from "@playwright/test";

/** Every journey stays on this machine: a request to any other host is refused, as it is for a planner behind a
 *  strict company firewall. */
export const test = base.extend({
  page: async ({ page }, use) => {
    await page.route((url) => url.hostname !== "127.0.0.1" && url.protocol.startsWith("http"), (r) => r.abort());
    await use(page);
  },
});
export { expect };

/** The page has stopped changing: no plan is being worked out, and its text and height are the same for 400 ms. */
export async function settled(page: Page) {
  await page.waitForFunction(() => {
    const w = window as unknown as { __seen?: { key: string; at: number } };
    const main = document.querySelector("main");
    if (main?.querySelector(".status.running, [aria-busy=true]")) { w.__seen = undefined; return false; }   // one slow step can take longer than 400 ms
    const key = `${location.hash}|${main?.textContent?.length}|${document.documentElement.scrollHeight}`;
    if (w.__seen?.key !== key) { w.__seen = { key, at: performance.now() }; return false; }
    return performance.now() - w.__seen.at > 400;
  }, undefined, { polling: 100, timeout: 30_000 });
}

/** Open an example company (planned) on the given page. */
export async function openExample(page: Page, example: string, hash = "home") {
  const ds = await (await page.request.get(`/api/examples/${example}`)).json();
  await page.addInitScript((d) => { if (!localStorage.getItem("scp.dataset.v1")) localStorage.setItem("scp.dataset.v1", d); }, JSON.stringify(ds));
  await page.goto(`/#/${hash}`);
  await expect(page.locator("main h1").first()).toBeVisible();
  await settled(page);
}
