// The pages before the app: what the landing page says and does, and every state of signing in.
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, openExample, settled, test } from "./base";
import { PASSWORD, person } from "./people";

const figures = JSON.parse(readFileSync("src/lib/landingFigures.json", "utf8")) as { plans: { delay: number; shift: boolean; late: number }[] };
const late = (delay: number, shift: boolean) => figures.plans.find((p) => p.delay === delay && p.shift === shift)!.late;
const AXE = readFileSync("../../node_modules/axe-core/axe.min.js", "utf8");

/** Nothing sticks out of a phone, and nothing a screen reader or a keyboard would trip over. */
async function sound(page: Page) {
  await page.evaluate(AXE);
  const found = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (o: unknown, p: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } }).axe;
    return (await axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] })).violations.map((v) => `${v.id}: ${v.nodes[0].html.slice(0, 120)}`);
  });
  expect(found).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
}
const fill = async (page: Page, email: string, password: string) => {
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel(/^Password/).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
};

for (const [size, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`${size}: delaying a ship and adding a shift turn the board to that plan`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const said = page.getByTestId("landing-late"), last = page.locator(".lb-board .flap-row").last();
    const board = async (n: number) => {
      await expect(said).toContainText(`${n} pumps late`);
      await expect(last).toHaveText(new RegExp(`^${n}\\s*PUMPS\\s*LATE`));
    };
    await board(late(0, false));
    await page.getByLabel("Days the ships run late").focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
    await board(late(10, false));
    await page.getByRole("button", { name: "Add a night shift" }).click();
    await board(late(10, true));
    await sound(page);
  });
}

test("the words of the first page are in the HTML before any script, and are the ones on screen", async ({ page }) => {
  const html = await (await page.request.get("/")).text();
  await page.goto("/");
  await expect(page.getByTestId("landing-page")).toBeVisible();
  for (const at of ["h1", ".lb-faq summary", ".lb-gives h3"]) for (const words of await page.locator(at).allTextContents()) expect(html).toContain(words);
  const data = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/.exec(html)![1]) as { "@type": string }[];
  expect(data.map((d) => d["@type"])).toEqual(["SoftwareApplication", "FAQPage"]);
  expect((await page.request.get("/share.png")).headers()["content-type"]).toBe("image/png");
});

test("a wrong password says so, keeps the address, and leads to a new one", async ({ page }) => {
  await page.request.post("/api/auth/signup", { data: { email: "wrong@example.test", name: "Asha", password: PASSWORD } });
  await page.context().clearCookies();
  await page.goto("/#/account");
  await sound(page);
  await fill(page, "wrong@example.test", "not this one at all");
  await expect(page.getByRole("alert")).toContainText("Wrong e-mail or password");
  await expect(page.getByLabel(/^Password/)).toBeFocused();
  await sound(page);
  await page.getByRole("button", { name: "set a new password" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Set a new password" })).toBeVisible();
  await expect(page.getByLabel("E-mail")).toHaveValue("wrong@example.test");
});

test("with two steps on, the code is asked for next, and a wrong one can be typed again", async ({ page }) => {
  await page.route("**/api/auth/signin", (r) => r.fulfill({ json: { token: null, user: { id: "u", email: "two@example.test", name: "Two" }, expires_at: "", csrf: null, second_step: "ticket" } }));
  await page.route("**/api/auth/signin/second", (r) => r.fulfill({ status: 401, json: { detail: "That code is not right. Enter the one your app shows now.", two_step: true } }));
  await page.goto("/#/account");
  await fill(page, "two@example.test", PASSWORD);
  await expect(page.getByRole("heading", { level: 1, name: "Enter your code" })).toBeVisible();
  await page.getByLabel("Code from the app").fill("000000");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("That code is not right");
  await expect(page.getByLabel("Code from the app")).toHaveValue("000000");
  await sound(page);
});

test("a server that sleeps is waited for: the page says so, keeps what was typed and carries on by itself", async ({ page }) => {
  const email = `sleep-${Date.now()}@example.test`;
  await page.request.post("/api/auth/signup", { data: { email, name: "Asha", password: PASSWORD } });
  await page.context().clearCookies();
  await page.route("**/api/auth/**", (r) => r.abort());
  await page.goto("/#/account");
  await expect(page.getByText("The server is not answering")).toBeVisible();
  await fill(page, email, PASSWORD);
  await expect(page.getByRole("alert")).toContainText("What you typed is still here");
  await expect(page.getByLabel("E-mail")).toHaveValue(email);
  await page.unroute("**/api/auth/**");
  await expect(page.getByText("The server is not answering")).toHaveCount(0, { timeout: 15_000 });
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Signed in as Asha")).toBeVisible();
});

test("somebody invited makes an account and joins, and the page offers the way in without one", async ({ page, browser }) => {
  const owner = await person(browser, "Owner"), stamp = Date.now();
  const { id } = await owner.send("POST", "/api/companies", { dataset: await (await owner.request.get("/api/examples/single_product_plant")).json() });
  const people = await owner.send("POST", `/api/companies/${id}/members`, { email: `guest-${stamp}@example.test`, role: "planner" });
  const link = people.find((p: { email: string }) => p.email.startsWith("guest")).invite_link as string;
  await page.goto(`/${link.slice(link.indexOf("#"))}`);
  await expect(page.getByRole("heading", { level: 1, name: "You are invited to a company" })).toBeVisible();
  await page.getByLabel("E-mail").fill(`guest-${stamp}@example.test`);
  await page.getByLabel("Your name").fill("Guest");
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Make the account" }).click();
  await page.getByRole("button", { name: "Accept the invitation" }).click();
  await expect(page.getByText(/^You joined/)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Open / }).first()).toBeVisible();
});

test("sign-in offers a way back to the work, and an example without an account", async ({ page }) => {
  await openExample(page, "chennai_port_pumps", "buying");
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Sign in" }).click();
  await page.getByRole("link", { name: /Back to Buying/ }).click();
  await expect(page).toHaveURL(/#\/buying$/);
  await page.goto("/#/account");
  await page.getByRole("button", { name: "Open an example plan" }).click();
  await expect(page).toHaveURL(/#\/home$/);
  await settled(page);
});
