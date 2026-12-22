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

/** The page has stopped changing: its text and height are the same for 400 ms. */
export async function settled(page: Page) {
  await page.waitForFunction(() => {
    const w = window as unknown as { __seen?: { key: string; at: number } };
    const main = document.querySelector("main");
    const key = `${location.hash}|${main?.textContent?.length}|${document.documentElement.scrollHeight}`;
    if (w.__seen?.key !== key) { w.__seen = { key, at: performance.now() }; return false; }
    return performance.now() - w.__seen.at > 400;
  }, undefined, { polling: 100, timeout: 20_000 });
}
