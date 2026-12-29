import type { Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { expect, openExample, settled, test } from "./base";
import { PAGES } from "../src/lib/nav";

const AXE = fileURLToPath(new URL("../../../node_modules/axe-core/axe.min.js", import.meta.url));

test("a number tile draws nothing that has no data behind it", async ({ page }) => {
  await openExample(page, "kitchenware_network", "quality");
  for (const id of ["quality", "msme", "variants"]) {
    await page.evaluate((r) => { location.hash = `#/${r}`; }, id);
    // quality shows its figures as a plain sentence, with no tiles
    if (id !== "quality") await expect(page.locator("main .tile").first(), id).toBeVisible();
    await settled(page);
    await expect(page.locator("main .tile [aria-hidden]"), id).toHaveCount(0);
  }
});

test("the shell is a rail and one tab row, and each page is headed with its name in the navigation", async ({ page }) => {
  await openExample(page, "kitchenware_network", "plan");
  await expect(page.locator(".flow-ribbon, .crumb-trail .crumb-now, .rail select")).toHaveCount(0);
  await expect(page.locator(".section-tabs")).toHaveCount(1);
  await expect(page.locator(".rail .rail-mode-bar")).toHaveCount(0);
  for (const p of PAGES.filter((p) => !["home", "data"].includes(p.id))) {
    await page.evaluate((r) => { location.hash = `#/${r}`; }, p.id);
    await expect(page.locator("main h1").first(), p.id).toHaveText(p.label);
  }
  // a kitchenware maker is not a process plant
  await expect(page.locator(".rail")).not.toContainText("Recall");
  await page.getByTestId("appearance-btn").click();
  await page.getByTestId("mode-btn-guided").click();
  await expect(page.locator(".rail-item", { hasText: "Stock" })).toHaveCount(1);
});

const go = async (page: Page, route: string) => {
  await page.evaluate((r) => { location.hash = `#/${r}`; }, route);
  await settled(page);
};
const ROUTES = [...PAGES.map((p) => p.id), "plan/orders", "plan/firm", "schedule/orders", "msme/billing", "setup/erp-import", "setup/hygiene"];

test("a page change moves the reader to the new heading, and the skip link to the content", async ({ page }) => {
  await openExample(page, "kitchenware_network", "home");
  await go(page, "promise");
  await expect(page.locator("main h1").first()).toBeFocused();
  await page.locator(".skip-link").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("main")).toBeFocused();
  expect(new URL(page.url()).hash).toBe("#/promise");
});

test("a list row can be picked from the keyboard", async ({ page }) => {
  await openExample(page, "kitchenware_network", "plan/orders");
  const pick = page.locator("main tbody .row-pick").first();
  const id = (await pick.textContent())!.trim();
  await pick.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("main [data-detail]")).toContainText(id);
});

test("a dialog takes the focus, keeps it, closes on Escape and gives the focus back", async ({ page }) => {
  await openExample(page, "kitchenware_network", "home");
  const opener = page.getByRole("button", { name: /search/i }).first();
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.locator('[aria-modal="true"]');
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("the shop-floor board shows a team of operators as one row, not one per person", async ({ page }) => {
  await openExample(page, "kitchenware_network", "schedule");
  await expect(page.locator("main svg").first()).toBeVisible();
  await expect(page.getByText(/Parallel unit \d{2}/)).toHaveCount(0);
  await expect(page.getByText("shared team")).toHaveCount(1);
});

test.describe("WCAG AA (axe injection)", () => {
  test.use({ bypassCSP: true });
  for (const theme of ["mono", "classic", "sepia", "noir", "water"]) {
    test(`every page meets WCAG AA in the ${theme} theme, as far as a machine can tell`, async ({ page }) => {
      test.setTimeout(240_000);
      await page.addInitScript((t) => localStorage.setItem("scp.theme", t), theme);
      await openExample(page, "kitchenware_network", "home");
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.addScriptTag({ path: AXE });
      const found: string[] = [];
      for (const r of ROUTES) {
        await go(page, r);
        const hits = await page.evaluate(async () => {
          const axe = (window as unknown as { axe: { run: (o: unknown, p: unknown) => Promise<{ violations: { id: string; nodes: { html: string; any: { message: string }[] }[] }[] }> } }).axe;
          const res = await axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] });
          return res.violations.map((v) => `${v.id} ×${v.nodes.length}: ${v.nodes.slice(0, 4).map((n) => `${n.html.slice(0, 110)} | ${n.any[0]?.message.slice(0, 120) ?? ""}`).join(" || ")}`);
        });
        found.push(...hits.map((h) => `${r}: ${h}`));
      }
      expect(found).toEqual([]);
    });
  }
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("no page is wider than the screen", async ({ page }) => {
    test.setTimeout(120_000);
    await openExample(page, "kitchenware_network", "home");
    // A wide typeface stands in for whatever a phone falls back to when the web font has not arrived.
    await page.addStyleTag({ content: "*:not(code):not(.mono) { font-family: 'DejaVu Sans', Verdana, sans-serif !important }" });
    const wide: string[] = [];
    for (const r of ROUTES) {
      await go(page, r);
      const over = await page.evaluate(() => {
        const out = [...document.querySelectorAll<HTMLElement>("main h1, main .btn, main .tile, main .panel, .topbar *")].filter((e) => {
          const b = e.getBoundingClientRect();
          if (!b.width || b.right <= innerWidth + 1) return false;
          for (let p = e.parentElement; p; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX) && p.tagName !== "MAIN" && p.tagName !== "BODY") return false;
          return true;
        });
        return out.slice(0, 2).map((e) => `${e.tagName}.${e.className} "${e.textContent?.slice(0, 30)}"`);
      });
      if (over.length) wide.push(`${r}: ${over.join(", ")}`);
    }
    expect(wide).toEqual([]);
  });

  test("picking a row shows its detail, and there is a way back to the list", async ({ page }) => {
    await openExample(page, "kitchenware_network", "plan/orders");
    const pick = page.locator("main tbody .row-pick").nth(3);
    await pick.scrollIntoViewIfNeeded();
    await pick.tap();
    await expect(page.locator("main [data-detail]")).toBeInViewport();
    const back = page.getByRole("button", { name: /Back to the list/ });
    if (await back.count()) { await back.tap(); await expect(pick).toBeInViewport(); }
  });

  test("the menu closes on Escape and hands the focus back to its button", async ({ page }) => {
    await openExample(page, "kitchenware_network", "home");
    await page.locator(".nav-toggle").tap();
    await expect(page.locator(".nav-toggle")).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(page.locator(".nav-toggle")).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".nav-toggle")).toBeFocused();
  });
});

test("no page asks for a colour or size that does not exist", async ({ page }) => {
  await openExample(page, "kitchenware_network", "home");
  const missing = new Set<string>();
  for (const r of ROUTES) {
    await go(page, r);
    for (const m of await page.evaluate(() => {
      const css = [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules].map((x) => x.cssText); } catch { return []; } }).join("\n");
      const inline = [...document.querySelectorAll("main [style], main svg *")].map((e) => [...e.attributes].map((a) => `${a.name}: ${a.value}`).join("; ")).join("\n");
      const known = new Set([...(css + inline).matchAll(/(--[\w-]+)\s*:/g)].map((x) => x[1]));
      return [...new Set([...(css + inline).matchAll(/var\((--[\w-]+)\)/g)].map((x) => x[1]))].filter((v) => !known.has(v));
    })) missing.add(m);
  }
  expect([...missing]).toEqual([]);
});
