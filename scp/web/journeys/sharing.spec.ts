import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import type { Dataset } from "../../../server/types.ts";
import { createPurchaseOrders } from "../../../server/engine/buying.ts";
import { runPlan } from "../../../server/engine/core.ts";
import { postActual } from "../../../server/engine/execution.ts";
import { ordered, plant } from "../../../tests/access/plant.ts";
import { expect, openExample, settled, test } from "./base";
import { PASSWORD, person } from "./people";

// Two people on one company, and what becomes of a change that could not be saved.
type Person = Awaited<ReturnType<typeof person>>;
const COOKIE = { "X-SCP-Session": "cookie" };
async function shared(owner: Person, dataset: object, planner: Person) {
  const { id } = await owner.send("POST", "/api/companies", { dataset });
  const people = await owner.send("POST", `/api/companies/${id}/members`, { email: planner.email, role: "planner" });
  await planner.send("POST", "/api/auth/invites/accept", { token: people.find((p: { email: string }) => p.email === planner.email).invite_link.split("/").pop() });
  return id as string;
}
async function open(page: Page, name = "Test Plant") {
  await page.goto("/#/account");
  await page.getByRole("button", { name: `Open ${name}`, exact: true }).click();
  await expect(page).toHaveURL(/#\/home/);
  await settled(page);
}
const now = async (p: Person, id: string) => (await (await p.request.get(`/api/companies/${id}`, { headers: COOKIE })).json()) as { dataset: Dataset; meta: { revision: number } };
/** A change made and saved in another browser. */
async function saves(p: Person, id: string, edit: (ds: Dataset) => Dataset) {
  const was = await now(p, id);
  await p.send("PUT", `/api/companies/${id}`, { dataset: edit(was.dataset), base_revision: was.meta.revision, note: "" });
}
const STOCK = "/#/data/location_products/PLANT%7CMOTOR", BLENDERS = "/#/data/location_products/PLANT%7CBLENDER";
const onHand = (page: Page) => page.locator("#on_hand");
const setStock = async (page: Page, n: number, at = STOCK) => { await page.goto(at); await onHand(page).fill(String(n)); await onHand(page).press("Tab"); };
const stock = (ds: Dataset, product: string) => ds.location_products.find((r) => r.location === "PLANT" && r.product === product)!.on_hand;
const banner = (page: Page) => page.locator(".save-banner");
const signOutElsewhere = (p: Person) => p.send("POST", "/api/auth/signout", {});
const failSaves = (page: Page) => page.route("**/api/companies/*", (r) => (r.request().method() === "PUT" ? r.abort() : r.fallback()));
const closeRecord = (page: Page) => page.goto("/#/home");
const ourStock = async (page: Page) => { await closeRecord(page); await page.locator(".twin-switcher-btn").click(); return page.getByRole("menuitem", { name: /Test Plant/ }); };

test("103: a suggestion a colleague already ordered is not ordered twice: the page shows both, and orders mine too when asked", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]);
  const id = await shared(asha, plant(), ravi);
  await open(ravi.page);
  await ravi.page.goto("/#/buying");
  await expect(ravi.page.getByRole("button", { name: /^Create purchase orders/ })).toBeVisible();
  await saves(asha, id, (ds) => {
    const r = createPurchaseOrders(ds, runPlan(ds).orders.filter((o) => o.kind === "buy").map((o) => ({ id: o.id })), "2026-01-06");
    expect(r.dataset!.purchase_orders).toHaveLength(1);
    return r.dataset as Dataset;
  });
  await ravi.page.getByRole("button", { name: /^Create purchase orders/ }).click();
  const both = ravi.page.getByRole("alert", { name: "Ordered by both of you" });
  await expect(both).toContainText("Asha ordered the same goods first", { timeout: 15_000 });
  await expect(both.getByRole("listitem")).toHaveCount(1);
  await expect(both.getByRole("listitem")).toContainText(/Asha's order: 30 due .*PO-00001.*Yours, left out: 30 due/);
  expect((await now(asha, id)).dataset.purchase_orders).toHaveLength(1);
  await ravi.page.reload();                              // it waits for an answer
  await expect(both).toBeVisible();
  await both.getByRole("button", { name: "Order mine too" }).click();
  await expect(both).toHaveCount(0);
  await expect.poll(async () => (await now(asha, id)).dataset.receipts!.map((r) => [r.po, r.qty]), { timeout: 15_000 }).toEqual([["PO-00001", 30], ["PO-00002", 30]]);
});

test("goods both received on one line: the page says why the two can't be merged, and offers no way to count them twice", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]);
  const { ds, line } = ordered(), id = await shared(asha, ds, ravi), page = ravi.page;
  await open(page);
  await page.goto("/#/execution/orders");
  await expect(page.getByRole("button", { name: `Receive ${line}`, exact: true })).toBeVisible();
  await saves(asha, id, (d) => postActual(d, { action: "receive", order: line, qty: 25, date: "2026-01-05" } as never).dataset as Dataset);
  await page.getByRole("button", { name: `Receive ${line}`, exact: true }).click();
  await expect(banner(page)).toContainText(`Asha posted goods on ${line} at the same time`, { timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Merge both" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Replace theirs with mine" })).toHaveCount(0);
  expect(stock((await now(asha, id)).dataset, "MOTOR")).toBe(25);
});

test("85: goods scrapped once are scrapped once, though the answer to the save was lost and a colleague saved meanwhile", async ({ browser }) => {
  const [asha, bala] = await Promise.all([person(browser, "Asha"), person(browser, "Bala")]);
  const start = plant(), id = await shared(asha, { ...start, location_products: start.location_products.map((r) => (r.product === "MOTOR" ? { ...r, on_hand: 60 } : r)) }, bala), page = bala.page;
  await open(page);
  let lost = 0;
  await page.route("**/api/companies/*", async (r) => {
    if (r.request().method() !== "PUT" || lost++) return r.fallback();
    expect((await r.fetch()).status()).toBe(200);          // the server has it, and a colleague saves before the browser tries again
    await saves(asha, id, (d) => ({ ...d, settings: { ...d.settings, company_name: "Test Plant Two" } }));
    return r.abort();
  });
  await page.goto("/#/execution/journal");
  await page.getByRole("button", { name: "Post goods without an order" }).click();
  await page.locator("select").filter({ hasText: "Scrapped" }).selectOption("scrap");
  await page.getByLabel("Place", { exact: true }).selectOption("PLANT");
  await page.getByLabel("Product", { exact: true }).selectOption("MOTOR");
  await page.getByLabel("How many").fill("5");
  await page.getByLabel("Why").fill("Broken");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect.poll(async () => (await now(asha, id)).dataset.settings.company_name, { timeout: 20_000 }).toBe("Test Plant Two");
  // the page tries again by itself after 15 seconds; on a reload it would send it once more on its way out, and the message could go with the old page
  await expect(banner(page)).toContainText(/Asha saved while you were working/, { timeout: 40_000 });
  const { dataset } = await now(asha, id);
  expect([stock(dataset, "MOTOR"), dataset.movements!.filter((m) => m.type === "scrap").length]).toEqual([55, 1]);
});

test("139: a page closed before the answer to its save came opens again with the invoice saved, once", async ({ browser }) => {
  const [asha, bala] = await Promise.all([person(browser, "Asha"), person(browser, "Bala")]);
  const id = await shared(asha, postActual(plant(), { action: "deliver", order: "SO-00001", qty: 30, date: "2026-01-05" } as never).dataset as Dataset, bala), page = bala.page;
  await open(page);
  let lost = 0;
  await page.context().route("**/api/companies/*", async (r) => {
    if (r.request().method() !== "PUT" || lost++) return r.fallback();
    expect((await r.fetch()).status()).toBe(200);          // the server has it; the page never hears
    return r.abort();
  });
  await page.goto("/#/selling/bill");
  await page.getByRole("button", { name: /^Invoice/ }).first().click();
  await expect.poll(async () => (await now(asha, id)).dataset.invoices?.length, { timeout: 20_000 }).toBe(1);
  const next = await page.context().newPage();
  await page.close();
  await open(next);
  await expect(next.locator("header, .topbar").first()).toContainText(/Saved/, { timeout: 20_000 });
  await expect(banner(next).filter({ hasText: "Not saved" })).toHaveCount(0);
  expect((await now(asha, id)).dataset.invoices!.map((i) => i.lines.map((l) => l.qty))).toEqual([[30]]);
});

test("a planner made a viewer keeps the unsaved change through a colleague's save, and can keep it as a copy", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]), page = ravi.page;
  const id = await shared(asha, plant(), ravi);
  await open(page);
  await page.goto(STOCK);
  await expect(onHand(page)).toHaveValue("0");
  await asha.send("POST", `/api/companies/${id}/members`, { email: ravi.email, role: "viewer" });
  await onHand(page).fill("77");
  await onHand(page).press("Tab");
  await expect(banner(page)).toContainText("You can only look at Test Plant now", { timeout: 15_000 });
  await saves(asha, id, (ds) => ({ ...ds, location_products: ds.location_products.map((r) => (r.product === "BLENDER" ? { ...r, on_hand: 21 } : r)) }));
  await page.waitForTimeout(1_500);   // the colleague's save has been announced by now
  await expect(onHand(page)).toHaveValue("77");
  await page.reload();
  await expect(onHand(page)).toHaveValue("77");
  await banner(page).getByRole("button", { name: "Keep them as my own copy" }).click();
  await expect(banner(page)).toHaveCount(0);
  await expect(onHand(page)).toHaveValue("0");
  await (await ourStock(page)).click();
  await expect(page.getByText(/In this browser only/).first()).toBeVisible();
  await page.goto(STOCK);
  await expect(onHand(page)).toHaveValue("77");
  expect(stock((await now(asha, id)).dataset, "MOTOR")).toBe(0);
});

test("a sign-in that ends in mid-edit is made again from the page, and the change is then saved", async ({ browser }) => {
  const asha = await person(browser, "Asha"), page = asha.page;
  const { id } = await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await page.goto(STOCK);
  await expect(onHand(page)).toHaveValue("0");
  await signOutElsewhere(asha);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));   // back to the tab
  await expect(banner(page)).toContainText("Everything is saved. Sign in again");
  await setStock(page, 77);
  await expect(banner(page)).toContainText("Not saved. Your sign-in has ended", { timeout: 15_000 });
  await expect(page.getByText("Engine not answering")).toHaveCount(0);
  await banner(page).getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Sign in again" })).toBeVisible();
  await expect(page.getByLabel(/^E-?mail/i)).toHaveValue(asha.email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${STOCK.replace(/^.*#/, "#")}$`));   // back on the page they were changing
  await expect(onHand(page)).toHaveValue("77");
  await expect(banner(page)).toHaveCount(0);
  await expect.poll(async () => stock((await now(asha, id)).dataset, "MOTOR"), { timeout: 15_000 }).toBe(77);
});

test("somebody else signing in there gets neither the company nor the first person's changes", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]), page = asha.page;
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await page.goto(STOCK);
  await signOutElsewhere(asha);
  await setStock(page, 77);
  await banner(page).getByRole("button", { name: "Sign in" }).click();
  await page.getByLabel(/^E-?mail/i).fill(ravi.email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Signed in as Ravi")).toBeVisible();
  await expect(page.getByText("Test Plant")).toHaveCount(0);
  await page.goto("/#/");
  await expect(page.getByText("Test Plant")).toHaveCount(0);
});

test("an example opened over a change that could not be saved asks first, and keeps the change", async ({ browser }) => {
  const asha = await person(browser, "Asha"), page = asha.page;
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await failSaves(page);
  await setStock(page, 77);
  await expect(banner(page)).toContainText("Not saved", { timeout: 15_000 });
  const pumps = async () => { await closeRecord(page); await page.locator(".twin-switcher-btn").click(); await page.getByRole("menuitem", { name: /Pumps/ }).first().click(); };
  await pumps();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText("Test Plant has changes that are not saved");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await page.goto(STOCK);
  await expect(onHand(page)).toHaveValue("77");
  await pumps();
  await ask.getByRole("button", { name: "Open anyway" }).click();
  await expect(page.locator(".twin-switcher-btn")).toContainText("Coromandel");   // (it says "Switching…" until the example is there, with the menu still open)
  await (await ourStock(page)).click();
  await page.goto(STOCK);
  await expect(onHand(page)).toHaveValue("77");
});

test("opening the same company again over a change that could not be saved keeps a copy of the change", async ({ browser }) => {
  const asha = await person(browser, "Asha"), page = asha.page;
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await failSaves(page);
  await setStock(page, 77);
  await expect(banner(page)).toContainText("Not saved", { timeout: 15_000 });
  await page.goto("/#/account");
  await page.getByRole("button", { name: "Open Test Plant", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Open anyway" }).click();
  await expect(page).toHaveURL(/#\/home/);
  await page.goto(STOCK);
  await expect(onHand(page)).toHaveValue("0");
  await (await ourStock(page)).click();
  await page.goto(STOCK);
  await expect(onHand(page)).toHaveValue("77");
});

/** Asha's change could not be saved; she opened something else and then her kept copy again. */
async function openedCopy(page: Page) {
  await open(page);
  await failSaves(page);
  await setStock(page, 77);
  await expect(banner(page)).toContainText("Not saved", { timeout: 15_000 });
  await closeRecord(page);
  await page.locator(".twin-switcher-btn").click();
  await page.getByRole("menuitem", { name: /Pumps/ }).first().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Open anyway" }).click();
  await expect(page.locator(".twin-switcher-btn")).toContainText("Coromandel");   // (it says "Switching…" until the example is there, with the menu still open)
  await (await ourStock(page)).click();
  await expect(page.locator(".twin-switcher-btn")).toContainText("Test Plant");
}
const signsIn = async (page: Page, who: Person, name: string) => { await page.getByLabel(/^E-?mail/i).fill(who.email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click(); await expect(page.getByText(`Signed in as ${name}`)).toBeVisible(); };
async function seesNothing(page: Page) {
  await expect(page.getByText("Test Plant")).toHaveCount(0);
  await page.goto("/#/home");
  await expect(page.getByText("Test Plant")).toHaveCount(0);
  expect(await page.evaluate(() => Object.values({ ...localStorage }).filter((v) => String(v).includes("Test Plant")).length)).toBe(0);
}

test("29: a kept copy that was opened still belongs to its person: signing out takes it along", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]), page = asha.page;
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await openedCopy(page);
  await page.reload();
  await expect(page.locator(".twin-switcher-btn")).toContainText("Test Plant");   // still there for her
  await page.goto("/#/account");
  await page.getByRole("button", { name: "Sign out", exact: true }).first().click();
  const ask = page.getByRole("alertdialog");
  await expect.soft(ask).toContainText("Test Plant");   // said first: signing out removes it
  if (await ask.isVisible()) await ask.getByRole("button", { name: "Sign out" }).click();
  await signsIn(page, ravi, "Ravi");
  await seesNothing(page);
});

test("29: somebody else signing in over a sign-in that ended doesn't get the opened copy, and its person gets it back", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]), page = asha.page;
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await openedCopy(page);
  await signOutElsewhere(asha);
  await page.goto("/#/account");
  await expect(page.getByRole("heading", { name: "Sign in again" })).toBeVisible();
  await signsIn(page, ravi, "Ravi");
  await seesNothing(page);
  await page.goto("/#/account");
  await page.getByRole("button", { name: "Sign out", exact: true }).first().click();
  await signsIn(page, asha, "Asha");
  await page.goto("/#/");
  await page.getByRole("button", { name: "Open an example plan" }).first().click();
  await (await ourStock(page)).click();
  await page.goto(STOCK);
  await expect(onHand(page)).toHaveValue("77");
});

test("29: the bank details one person typed for their company are not another's, whose company has the same name", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]), page = asha.page;
  await Promise.all([asha, ravi].map((p) => p.send("POST", "/api/companies", { dataset: plant() })));
  const number = async () => { await page.goto("/#/msme/billing"); await page.getByRole("button", { name: /bank/i }).first().click(); return page.locator("label", { hasText: /account n/i }).locator("input"); };
  await open(page);
  await (await number()).fill("5010001234");
  await page.reload();
  await expect(await number()).toHaveValue("5010001234");
  await page.goto("/#/account");
  await page.getByRole("button", { name: "Sign out", exact: true }).first().click();
  await signsIn(page, ravi, "Ravi");
  await page.getByRole("button", { name: "Open Test Plant", exact: true }).click();
  await expect(page).toHaveURL(/#\/home/);
  await expect(await number()).toHaveValue("");
});

test("a change made in a new scenario stays in the scenario", async ({ browser }) => {
  const asha = await person(browser, "Asha"), page = asha.page;
  const { id } = await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await page.goto("/#/versions");
  await page.getByRole("button", { name: "Save as base version" }).click();
  await page.getByRole("button", { name: /^Save as new scenario/ }).click();
  await expect(page.getByText("You are looking at")).toBeVisible();
  await setStock(page, 98, BLENDERS);
  await page.waitForTimeout(3_000);   // longer than a change waits before it is saved
  expect(stock((await now(asha, id)).dataset, "BLENDER")).toBe(20);
  await page.goto("/#/versions");
  await page.getByRole("button", { name: /^Save to/ }).click();
  await expect(page.getByText("modified", { exact: true })).toHaveCount(0);
  expect(stock((await now(asha, id)).dataset, "BLENDER")).toBe(20);
});

test("Enter in a supplier, product or place that was only passed through changes nothing", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "data/purchasing_sources/PIR-M5");
  for (const field of ["supplier", "product", "location"]) {
    const box = page.locator(`#${field}`), was = await box.inputValue();
    expect(was).not.toBe("");
    await box.focus();
    await box.press("Enter");
    await expect(box).toHaveValue(was);
    await expect(page.getByRole("listbox")).toHaveCount(0);
  }
  // and it still picks: with the arrows, or what was typed
  const box = page.locator("#supplier"), was = await box.inputValue();
  await box.focus();
  await box.press("ArrowDown");
  await expect(page.locator(".entity-ac-opt.hi")).toContainText(was);
  await box.press(await page.locator(".entity-ac-opt").last().evaluate((e) => e.classList.contains("hi")) ? "ArrowUp" : "ArrowDown");
  await box.press("Enter");
  await expect(box).not.toHaveValue(was);
});

test("goods that can't be posted are announced as refused", async ({ page }) => {
  const ds = plant();
  await page.addInitScript((d) => localStorage.setItem("scp.dataset.v1", d), JSON.stringify(ds));
  await page.goto("/#/execution/orders");
  await settled(page);
  await page.getByRole("button", { name: "Deliver SO-00001" }).click();   // 80 ordered, 50 in stock
  await expect(page.getByRole("alert").filter({ hasText: "Not posted" })).toContainText("50");
});

const refuse = (page: Page, status: number, detail: string) => page.route("**/api/companies/*", (r) => (r.request().method() === "PUT" ? r.fulfill({ status, json: { detail } }) : r.fallback()));

test("a save the server refuses says the server's own reason", async ({ browser }) => {
  const asha = await person(browser, "Asha"), page = asha.page;
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await refuse(page, 503, "The database's free amount for today is used up. It starts again at midnight Pacific time.");
  await setStock(page, 5);
  await closeRecord(page);
  await expect(banner(page)).toContainText("The database's free amount for today is used up", { timeout: 15_000 });
  await expect(banner(page)).not.toContainText("could not be reached");
});

test("\"Saved\" on Your company waits for the server", async ({ browser }) => {
  const asha = await person(browser, "Asha"), page = asha.page;
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await failSaves(page);
  await page.goto("/#/setup/company");
  const name = page.getByLabel("Company name", { exact: true }).or(page.locator("main input.input").first()).first();
  await name.fill("Test Plant Two");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const note = page.locator("main .content > .banner").first();
  await expect(note).toContainText("Not saved yet", { timeout: 15_000 });
  await expect(note.getByText("Saved", { exact: true })).toHaveCount(0);
  await page.unroute("**/api/companies/*");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(note.getByText("Saved", { exact: true })).toBeVisible({ timeout: 15_000 });
});

test("a save that fails after two people's changes were joined is said, not hidden behind that news", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]), page = ravi.page;
  const id = await shared(asha, plant(), ravi);
  await open(page);
  await page.goto(STOCK);
  await expect(onHand(page)).toHaveValue("0");
  await saves(asha, id, (ds) => ({ ...ds, location_products: ds.location_products.map((r) => (r.product === "BLENDER" ? { ...r, on_hand: 21 } : r)) }));
  await setStock(page, 7);
  await closeRecord(page);
  await expect(banner(page)).toContainText("both sets of changes are kept", { timeout: 15_000 });
  await failSaves(page);
  await setStock(page, 9);
  await closeRecord(page);
  await expect(banner(page)).toContainText("Not saved", { timeout: 15_000 });
});

test("an invitation and a new-password link open as they are, on this site", async ({ browser, baseURL }) => {
  const owner = await person(browser, "Ila"), planner = await person(browser, "Jai"), id = await shared(owner, plant(), planner);
  await open(owner.page);
  await owner.page.goto("/#/account");
  await owner.page.getByLabel("Colleague's e-mail").fill("kim@example.test");
  await owner.page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(owner.page.getByLabel("Invitation link")).toHaveValue(/#\/account\/invite\//);
  await owner.page.getByRole("button", { name: "Link to set a new password" }).click();
  for (const label of ["Invitation link", "Link to set a new password"]) {
    const link = await owner.page.getByRole("textbox", { name: label }).inputValue();
    expect(link).toMatch(new RegExp(`^${baseURL}/#/account/(invite|reset)/`));
    await planner.page.goto(link);   // as pasted into another browser
    await expect(planner.page).toHaveURL(link);
  }
  expect(id).toBeTruthy();
});

test("99: a change that waits for approval, or is only in an open version, is not called saved", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]);
  const id = await shared(asha, plant(), ravi), page = ravi.page;
  await asha.send("PUT", `/api/companies/${id}/approval`, { approval: true });
  await open(page);
  await page.goto("/#/setup/company");
  await page.getByLabel("Company name").fill("Another name");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".banner.info")).toContainText("Waits for approval", { timeout: 15_000 });
  await expect(page.locator(".banner.info")).not.toContainText("Saved");
});

test("100: while the follow-up list can't be read, no problem is called open or unassigned", async ({ page }) => {
  await openExample(page, "kitchenware_network");
  await page.route("**/api/tower", async (r) => { const a = await r.fetch(); await r.fulfill({ json: { ...await a.json(), records_away: true } }); });
  await page.goto("/#/tower/worklist");
  await page.getByRole("button", { name: /^(Rec|C)alculate$/ }).click();
  await expect(page.getByText("The follow-up list can't be read just now.")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("By owner", { exact: true })).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText(/problems? (is|are) open/);
  await page.unroute("**/api/tower");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("By owner", { exact: true })).toBeVisible({ timeout: 20_000 });
});

test("101: a change is saved once the server is back, also when a colleague saved just before", async ({ browser }) => {
  const [asha, ravi] = await Promise.all([person(browser, "Asha"), person(browser, "Ravi")]);
  const id = await shared(asha, plant(), ravi), page = ravi.page;
  await open(page);
  await saves(asha, id, (ds) => { ds.location_products.find((r) => r.product === "BLENDER" && r.location === "PLANT")!.on_hand = 5; return ds; });
  // the save is refused for Asha's, and the database goes away before the two are merged
  let away = 0;
  await page.route("**/api/companies/*/merge", (r) => (away++ < 1 ? r.fulfill({ status: 503, json: { detail: "This app can't reach the place where it keeps shared companies" } }) : r.fallback()));
  await setStock(page, 77);
  await expect.poll(async () => { const { dataset } = await now(asha, id); return [stock(dataset, "MOTOR"), stock(dataset, "BLENDER")]; }, { timeout: 40_000 }).toEqual([77, 5]);
  expect(away).toBeGreaterThan(1);
});

test("102: two windows of one browser, both unsaved: reloading one keeps its change, and both are saved", async ({ browser }) => {
  const asha = await person(browser, "Asha"), page = asha.page;
  const { id } = await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  const other = await page.context().newPage();
  await other.goto("/#/home");
  await settled(other);
  for (const p of [page, other]) await failSaves(p);
  await setStock(page, 77);
  await expect(banner(page)).toContainText("Not saved", { timeout: 15_000 });
  await setStock(other, 5, BLENDERS);
  await expect(banner(other)).toContainText("Not saved", { timeout: 15_000 });
  page.on("dialog", (d) => void d.accept());
  await page.reload();
  await expect(onHand(page)).toHaveValue("77");
  for (const p of [page, other]) await p.unroute("**/api/companies/*");
  await expect.poll(async () => { const { dataset } = await now(asha, id); return [stock(dataset, "MOTOR"), stock(dataset, "BLENDER")]; }, { timeout: 60_000 }).toEqual([77, 5]);
});

test("105: an invoice printed from the opened copy of unsaved work has the company's bank details", async ({ browser }) => {
  const asha = await person(browser, "Asha"), page = asha.page;
  const number = async () => { await page.goto("/#/msme/billing"); await page.getByRole("button", { name: /bank/i }).first().click(); return page.locator("label", { hasText: /account n/i }).locator("input"); };
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await (await number()).fill("5010001234");
  await openedCopy(page);
  await expect(await number()).toHaveValue("5010001234");
});

test("the owner makes a key for Claude on the Connections page; with the address and the key shown there it reads the plan, until the key is withdrawn", async ({ browser, playwright }) => {
  const asha = await person(browser, "Asha"), { page } = asha;
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await page.goto("/#/connections/keys");
  await expect(page.getByText("Claude can only reach the app at its published address")).toBeVisible();   // this one is on the tester's own machine
  await page.getByRole("button", { name: "Make a key for Claude" }).click();
  const address = await page.getByLabel("Address for Claude", { exact: true }).inputValue(), key = await page.getByLabel("Key for Claude", { exact: true }).inputValue();
  await expect(page.getByRole("row", { name: /^Claude.*viewer/ })).toBeVisible();
  const claude = await playwright.request.newContext({ extraHTTPHeaders: { authorization: `Bearer ${key}` } });
  const ask = () => claude.post(address, { data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "what_to_buy", arguments: {} } } });
  expect((await (await ask()).json()).result.structuredContent.rows).toMatchObject([{ product: "MOTOR", qty: 30 }]);
  await page.getByRole("button", { name: "Withdraw Claude" }).click();
  await page.getByRole("button", { name: "Withdraw key" }).click();
  await expect(page.getByText("No key yet.")).toBeVisible();
  expect((await ask()).status()).toBe(401);
});

test("the owner sets up Tally on the Connections page: the program comes with this company's address and no key in it, and what it sends is in the messages", async ({ browser, playwright }) => {
  const asha = await person(browser, "Asha"), { page } = asha;
  await asha.send("POST", "/api/companies", { dataset: plant() });
  await open(page);
  await page.goto("/#/connections/tally");
  await expect(page.getByText("not tried on a real Tally yet")).toBeVisible();
  await page.getByLabel("Sales to customers not here").selectOption("OTHER");
  await page.getByRole("button", { name: "Make a key for Tally" }).click();
  const key = await page.getByLabel("Key for Tally", { exact: true }).inputValue();
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download the program" }).click()]);
  const script = await readFile((await file.path())!, "utf8"), filled = JSON.parse(Buffer.from(/\$Filled = '([^']+)'/.exec(script)![1], "base64").toString("utf8"));
  expect([file.suggestedFilename(), filled.place, filled.others, script.includes(key)]).toEqual(["tally-link.ps1", "PLANT", "OTHER", false]);
  const link = await playwright.request.newContext({ extraHTTPHeaders: { "x-api-key": key } });
  const stock = '<ENVELOPE><BODY><DATA><COLLECTION><STOCKITEM NAME="Blender"><CLOSINGBALANCE> 12 Nos</CLOSINGBALANCE></STOCKITEM></COLLECTION></DATA></BODY></ENVELOPE>';
  expect((await link.post(filled.address, { data: { message_id: "t1", place: filled.place, others: filled.others, from: "2026-01-01", to: "2026-01-05", stock, sales: "" } })).status()).toBe(200);
  await page.goto("/#/connections/messages");
  await expect(page.getByText("stock and sales from Tally").first()).toBeVisible();
});
