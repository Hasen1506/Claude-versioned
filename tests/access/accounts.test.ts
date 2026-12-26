/** Signing in, staying in and getting out: only the person themselves, and only while they should. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, origin, PASSWORD, Person, start, stop, type Json } from "./app.ts";
import { plant } from "./plant.ts";
import { totpCode, totpStep } from "../../server/totp.ts";

before(start);
after(stop);
const signIn = (email: string, password: string, headers = {}) => call("POST", "/api/auth/signin", { email, password }, headers);

test("the codes of an authenticator app are the ones RFC 6238 lists", () => {
  // RFC 6238 appendix B, SHA-1, secret "12345678901234567890"; the last six of the eight digits it prints
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"]] as const) assert.equal(totpCode(secret, Math.floor(seconds / 30)), code);
});

test("guessing a password is stopped, for that address and place, before it gets far", async () => {
  const p = await Person.new("Guessed"), answers = [];
  for (let i = 0; i < 14; i++) answers.push((await signIn(p.email, `wrong password ${i}`)).status);
  assert.equal(answers[0], 401);
  assert.equal(answers.at(-1), 429);
  assert.equal((await signIn((await Person.new("Someone")).email, PASSWORD)).status, 200, "other people still get in");
});

test("a server closed to newcomers takes nobody new, and says no to a short password", async () => {
  await Person.new("First");
  const join = (password: string) => call("POST", "/api/auth/signup", { email: `new${password.length}@example.com`, name: "New", password });
  assert.ok((await join("short")).status >= 400);
  const was = process.env.SCP_SIGNUP;
  process.env.SCP_SIGNUP = "closed";
  try { assert.ok((await join(PASSWORD)).status >= 400); } finally { if (was === undefined) delete process.env.SCP_SIGNUP; else process.env.SCP_SIGNUP = was; }
});

test("an unknown address and a wrong password get the same answer", async () => {
  const p = await Person.new("Known"), a = await signIn(p.email, "not the password"), b = await signIn("nobody@example.com", "not the password");
  assert.deepEqual([a.status, a.body], [b.status, b.body]);
});

test("two-step sign-in asks for the code, takes each once, and can't be skipped", async () => {
  const p = await Person.new("Careful");
  const { secret } = (await p.do("POST", "/api/auth/two-step/begin", { password: PASSWORD })).body;
  assert.ok((await p.do("POST", "/api/auth/two-step/enable", { code: "000000" })).status >= 400);
  const code = totpCode(secret, totpStep());
  const { codes } = (await p.do("POST", "/api/auth/two-step/enable", { code })).body;
  assert.equal(codes.length, 10);

  const first = (await signIn(p.email, PASSWORD)).body;
  assert.ok(first.second_step);
  assert.ok(!first.token);
  assert.equal((await call("GET", "/api/auth/me", undefined, { authorization: `Bearer ${first.second_step}` })).status, 401);
  assert.equal((await call("POST", "/api/auth/signin/second", { ticket: first.second_step, code })).status, 401, "the code used to turn it on is spent");
  const second = await call("POST", "/api/auth/signin/second", { ticket: first.second_step, code: codes[0] });
  assert.ok(second.body.token);
  const again = (await signIn(p.email, PASSWORD)).body;
  assert.equal((await call("POST", "/api/auth/signin/second", { ticket: again.second_step, code: codes[0] })).status, 401, "a recovery code works once");
});

test("a new password ends every other sign-in, and signing out ends this one", async () => {
  const p = await Person.new("Changed"), elsewhere = (await signIn(p.email, PASSWORD)).body.token;
  const now = await p.do("POST", "/api/auth/password", { old: PASSWORD, new: "another long password" });
  assert.equal(now.status, 200);
  assert.equal((await call("GET", "/api/auth/me", undefined, { authorization: `Bearer ${elsewhere}` })).status, 401);
  p.token = now.body.token;
  assert.equal((await p.do("GET", "/api/auth/me")).status, 200);
  await p.do("POST", "/api/auth/signout");
  assert.equal((await p.do("GET", "/api/auth/me")).status, 401);
  assert.equal((await signIn(p.email, PASSWORD)).status, 401);
});

test("asking for a reset never says mail went out, and a link from an owner works once", async () => {
  const owner = await Person.new("Boss"), member = await Person.new("Forgetful"), id = await owner.company(plant(), [[member, "planner"]]);
  assert.equal((await call("POST", "/api/auth/reset/request", { email: member.email })).body.mail, false);
  assert.equal((await call("POST", "/api/auth/reset", { token: "anything", password: "a brand new password" })).status, 404);
  const { link } = (await owner.do("POST", `/api/companies/${id}/members/${member.email}/reset`)).body, token = link.split("/").pop();
  assert.equal((await call("POST", "/api/auth/reset", { token, password: "a brand new password" })).status, 200);
  assert.equal((await call("POST", "/api/auth/reset", { token, password: "one more password" })).status, 404);
  assert.equal((await member.do("GET", "/api/auth/me")).status, 401, "the old sign-in ended");
  assert.equal((await signIn(member.email, "a brand new password")).status, 200);
});

test("an invitation is for the person invited, shows to owners only, and works once", async () => {
  const owner = await Person.new("Host"), viewer = await Person.new("Looker"), guest = await Person.new("Guest"), thief = await Person.new("Thief");
  const id = await owner.company(plant(), [[viewer, "viewer"]]);
  const link = ((await owner.do("POST", `/api/companies/${id}/members`, { email: guest.email, role: "owner" })).body as Json[]).find((m) => m.email === guest.email)!.invite_link as string;
  assert.ok(!JSON.stringify((await viewer.do("GET", `/api/companies/${id}/members`)).body).includes("invite/"), "a viewer sees no link");
  const token = link.split("/").pop();
  assert.ok((await thief.do("POST", "/api/auth/invites/accept", { token })).status >= 400);
  assert.equal((await thief.do("GET", `/api/companies/${id}`)).status, 404);
  assert.equal((await guest.do("POST", "/api/auth/invites/accept", { token })).status, 200);
  assert.ok((await guest.do("POST", "/api/auth/invites/accept", { token })).status >= 400);
});

test("a person can take their data, then delete the account and be gone", async () => {
  const p = await Person.new("Leaver"), id = await p.company(plant());
  const out = (await p.do("POST", "/api/auth/account/export", { password: PASSWORD })).body;
  assert.equal(out.companies[0].dataset.products.length, 3);
  assert.ok((await p.do("POST", "/api/auth/account/delete", { password: "wrong password!!", choices: { [id]: "delete" } })).status >= 400);
  assert.equal((await p.do("POST", "/api/auth/account/delete", { password: PASSWORD, choices: { [id]: "delete" } })).status, 200);
  assert.equal((await p.do("GET", "/api/auth/me")).status, 401);
  assert.equal((await signIn(p.email, PASSWORD)).status, 401);
});

test("another site can't act with this browser's sign-in", async () => {
  const p = await Person.new("Browser"), r = await fetch(`${origin}/api/auth/signin`, { method: "POST", headers: { "content-type": "application/json", "x-scp-session": "cookie" }, body: JSON.stringify({ email: p.email, password: PASSWORD }) });
  const set = r.headers.getSetCookie(), cookie = set.map((c) => c.split(";")[0]).join("; "), csrf = /scp_csrf=([^;]+)/.exec(cookie)![1];
  assert.match(set.find((c) => c.startsWith("scp_session"))!, /HttpOnly/);
  assert.equal(((await r.json()) as Json).token ?? "", "", "the page's scripts never see the session");
  const make = (headers: Record<string, string>) => call("POST", "/api/companies", { dataset: plant(), note: "" }, { cookie, ...headers });
  assert.equal((await make({ "x-csrf-token": csrf })).status, 200);
  assert.equal((await make({})).status, 403);
  assert.equal((await make({ "x-csrf-token": csrf, origin: "https://evil.example" })).status, 403);
  assert.equal((await make({ "x-csrf-token": csrf, origin })).status, 200);
});

test("another site can't show the app in a frame, and odd cookies don't break it", async () => {
  const r = await call("GET", "/api/health", undefined, { cookie: "scp_session=%E0%A4%A; x" });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'/);
  assert.ok(!JSON.stringify(r.body).includes("by_room"), "the health page doesn't list who is working where");
});

test("what the server can't read is refused without saying how it is built", async () => {
  const bad = await fetch(`${origin}/api/plan`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  assert.equal(bad.status, 400);
  for (const body of [[], 7, "x", { dataset: 5 }]) {
    const r = await call("POST", "/api/plan", body);
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(body)}: ${r.status}`);
    assert.ok(!/\.ts|at \w+ \(/.test(JSON.stringify(r.body)));
  }
});

test("a link for somebody else to open carries the app's address when the server knows it", async () => {
  const owner = await Person.new("Linka"), guest = await Person.new("Linkb"), id = await owner.company(plant(), [[guest, "planner"]]);
  const links = async () => [
    ((await owner.do("POST", `/api/companies/${id}/members`, { email: "new@example.com", role: "viewer" })).body as Json[]).find((m) => m.email === "new@example.com")!.invite_link as string,
    (await owner.do("POST", `/api/companies/${id}/members/${guest.email}/reset`, {})).body.link as string];
  for (const l of await links()) assert.match(l, /^#\/account\/(invite|reset)\/[\w-]+$/);   // the page that asked puts its own address before it
  process.env.SCP_PUBLIC_URL = "https://plan.example.com/";
  try { for (const l of await links()) assert.match(l, /^https:\/\/plan\.example\.com\/#\/account\/(invite|reset)\/[\w-]+$/); } finally { delete process.env.SCP_PUBLIC_URL; }
});
