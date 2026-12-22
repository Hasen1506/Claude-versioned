import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { expect, settled, test } from "./base";

// A company on the server is what a reload shows and what an edit changes, whatever this browser managed to keep.
const PASSWORD = "correct-horse-battery-1";
const company = (name: string, onHand: number, extra: object = {}) => ({
  settings: { company_name: name, currency: "INR", planning_start: "2026-12-21" },
  locations: [{ id: "A", name: "Plant A", type: "plant" }, { id: "C", name: "Customer C", type: "customer" }],
  products: [{ id: "P", name: "Part P" }], location_products: [{ location: "A", product: "P", on_hand: onHand }], ...extra });

/** Someone with their own account, sitting at their own browser. */
async function person(browser: Browser, name: string) {
  const context = await browser.newContext();
  await context.route((url) => url.hostname !== "127.0.0.1" && url.protocol.startsWith("http"), (r) => r.abort());
  const email = `${name.toLowerCase()}-${Math.random().toString(36).slice(2, 9)}@example.test`;
  const signup = await context.request.post("/api/auth/signup", { data: { email, name, password: PASSWORD }, headers: { "X-SCP-Session": "cookie" } });
  expect(signup.ok()).toBe(true);
  const { user } = await signup.json();
  await context.addInitScript((u) => { localStorage.setItem("scp.session.v1", JSON.stringify({ token: "cookie:x", user: u })); }, user);
  const csrf = (await context.cookies()).find((c) => c.name === "scp_csrf")!.value;
  const send = async (method: string, url: string, data: object) => {
    const r = await context.request.fetch(url, { method, data, headers: { "X-CSRF-Token": csrf, "X-SCP-Session": "cookie" } });
    expect(r.ok(), `${method} ${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  return { email, page: await context.newPage(), request: context.request, send };
}
type Person = Awaited<ReturnType<typeof person>>;
async function join(owner: Person, company: string, who: Person) {
  const people = await owner.send("POST", `/api/companies/${company}/members`, { email: who.email, role: "planner" });
  await who.send("POST", "/api/auth/invites/accept", { token: people.find((p: { email: string }) => p.email === who.email).invite_link.split("/").pop() });
}
async function open(page: Page, name: string) {
  await page.goto("/#/account");
  await page.getByRole("button", { name: `Open ${name}`, exact: true }).click();
  const anyway = page.getByRole("button", { name: "Open anyway" });
  await expect(page.getByText(`${name}`).first()).toBeVisible();
  if (await anyway.isVisible()) await anyway.click();
  await settled(page);
}
const stock = (page: Page) => page.locator("#on_hand");
const toStock = async (page: Page) => { await page.goto("/#/data/location_products/A%7CP"); await expect(stock(page)).toBeVisible(); };
const setStock = async (page: Page, n: number) => { await toStock(page); await stock(page).fill(String(n)); await stock(page).press("Tab"); };
const kept = async (r: APIRequestContext, id: string) => (await (await r.get(`/api/companies/${id}`, { headers: { "X-SCP-Session": "cookie" } })).json()).dataset;

test("a company too big for this browser comes back as itself after a reload, and an edit changes it alone", async ({ browser }) => {
  const { page, request, send } = await person(browser, "Asha");
  await send("POST", "/api/companies", { dataset: company("Small Works", 7) });
  const big = await send("POST", "/api/companies", { dataset: company("Big Works", 100, { events: [{ id: "E1", name: "x".repeat(6_000_000) }] }) });
  await open(page, "Small Works");
  await open(page, "Big Works");
  await page.reload();
  await toStock(page);
  await expect(stock(page)).toHaveValue("100");
  await setStock(page, 90);
  await expect.poll(async () => (await kept(request, big.id)).location_products[0].on_hand, { timeout: 15_000 }).toBe(90);
  const now = await kept(request, big.id);
  expect(now.settings.company_name).toBe("Big Works");
  expect(now.events).toHaveLength(1);
});

test("two windows on two companies each come back to their own", async ({ browser }) => {
  const { page, send } = await person(browser, "Dev");
  await send("POST", "/api/companies", { dataset: company("North", 11) });
  await send("POST", "/api/companies", { dataset: company("South", 22) });
  await open(page, "North");
  const second = await page.context().newPage();
  await open(second, "South");
  await page.reload();
  await toStock(page);
  await expect(stock(page)).toHaveValue("11");
});

test("a change that needs approval says so, and shows the figure the company still has", async ({ browser }) => {
  const owner = await person(browser, "Omar"), planner = await person(browser, "Pia");
  const c = await owner.send("POST", "/api/companies", { dataset: company("Careful Co", 10) });
  await join(owner, c.id, planner);
  await owner.send("PUT", `/api/companies/${c.id}/approval`, { approval: true });
  await open(planner.page, "Careful Co");
  await planner.page.goto("/#/data/products/P");
  const name = planner.page.locator("#name");
  await name.fill("Part Q");
  await name.press("Tab");
  await expect(planner.page.getByRole("status").filter({ hasText: "waits for a second person's approval" }).last()).toBeVisible({ timeout: 15_000 });
  await expect(name).toHaveValue("Part P");
  expect((await kept(owner.request, c.id)).products[0].name).toBe("Part P");
});

test("a colleague's save is announced while you look at the same company", async ({ browser }) => {
  const owner = await person(browser, "Omar"), mate = await person(browser, "Mina");
  const c = await owner.send("POST", "/api/companies", { dataset: company("Shared Co", 10) });
  await join(owner, c.id, mate);
  await open(owner.page, "Shared Co");
  await open(mate.page, "Shared Co");
  await expect(owner.page.getByTestId("presence-avatars")).toContainText("1 live");
  await setStock(mate.page, 33);
  await expect(owner.page.getByText(/Mina saved Shared Co/)).toBeVisible({ timeout: 15_000 });
  await owner.page.getByRole("button", { name: "Show their changes" }).click();
  await toStock(owner.page);
  await expect(stock(owner.page)).toHaveValue("33");
});
