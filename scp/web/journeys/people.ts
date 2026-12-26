import { expect, type Browser } from "@playwright/test";

export const PASSWORD = "correct-horse-battery-1";

/** Someone with their own account, sitting at their own browser. */
export async function person(browser: Browser, name: string) {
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
