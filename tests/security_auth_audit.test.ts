import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as accounts from "../server/accounts.ts";
import { refusal } from "../server/company/controls.ts";
import { guestIsFull, guestKey, guestKept, household, pruneGuestDirs } from "../server/company/guests.ts";
import * as companies from "../server/company/records.ts";
import { changedRecords, outOfScope, type Doc } from "../server/company/rights.ts";
import { isSealed, seal, sealAll, unseal, unsealAll } from "../server/sealed.ts";
import { totpCode, totpMatch, totpStep } from "../server/totp.ts";
import { applyPatch, type Patch } from "../scp/web/src/lib/patch.ts";
import { plant } from "./access/plant.ts";

const PW = "correct horse battery staple";
const repoRoot = path.resolve(import.meta.dirname, "..");

function runIsolated(code: string, extraEnv: Record<string, string> = {}): string {
  return execFileSync(
    process.execPath,
    ["--import", "tsx", "-e", code],
    {
      cwd: repoRoot,
      env: { ...process.env, SCP_DISABLE_PERSIST: "1", ...extraEnv },
      encoding: "utf8",
    },
  );
}

async function enableTwoStep(user: ReturnType<typeof accounts.sessionOf> extends infer T ? NonNullable<T> extends { user: infer U } ? U : never : never, ip: string) {
  const { secret } = await accounts.twoStepBegin(user, ip, PW);
  const code = totpCode(secret, totpStep() - 1); // spend previous step so current step remains usable later if needed
  const { codes } = accounts.twoStepEnable(user, code);
  return { secret, codes };
}

test("BS-8: concurrent signups on empty DB with SCP_SIGNUP=closed admit only the first account", () => {
  const out = runIsolated(`
    import * as accounts from "./server/accounts.ts";
    process.env.SCP_SIGNUP = "closed";
    const res = await Promise.allSettled([
      accounts.signUp({ email: "first@example.com", name: "First", password: ${JSON.stringify(PW)} }, "198.51.100.1"),
      accounts.signUp({ email: "second@example.com", name: "Second", password: ${JSON.stringify(PW)} }, "198.51.100.2"),
    ]);
    console.log(JSON.stringify(res.map((r) => r.status === "fulfilled" ? "ok" : r.reason?.status)));
  `);
  const statuses = JSON.parse(out.trim()) as (string | number)[];
  assert.deepEqual(statuses.sort(), [403, "ok"]);
});

test("BS-25: totpMatch rejects trailing characters, spaces, short codes, and non-digits", async () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const now = 1_234_567_890_000;
  const valid = totpCode(secret, totpStep(now));
  assert.equal(totpMatch(secret, valid, -1, now), totpStep(now));
  for (const bad of [`${valid}9`, `${valid} `, ` ${valid}`, valid.slice(0, 5), "12345a", ""]) {
    assert.equal(totpMatch(secret, bad, -1, now), null, `should reject ${JSON.stringify(bad)}`);
  }

  const s = await accounts.signUp({ email: "totp-strict@example.com", name: "Totp", password: PW }, "198.51.100.10");
  const { secret: sec } = await accounts.twoStepBegin(s.session.user, "198.51.100.10", PW);
  const code = totpCode(sec, totpStep());
  assert.throws(() => accounts.twoStepEnable(s.session.user, `${code}9`), /not right/);
});

test("BS-2: failed 2FA attempts on resetPassword and signInSecond are rate-limited across same and rotated IPs", async () => {
  // 1) resetPassword same IP: 60 wrong codes must hit 429
  const owner = await accounts.signUp({ email: "bs2-owner@example.com", name: "Owner", password: PW }, "198.51.100.20");
  const member1 = await accounts.signUp({ email: "bs2-m1@example.com", name: "M1", password: PW }, "198.51.100.21");
  await enableTwoStep(member1.session.user, "198.51.100.21");
  const c1 = companies.createCompany(owner.session.user, plant(), "bs2");
  const actor1 = companies.companyFor(c1.id, owner.session.user, "owner").actor;
  companies.setMember(c1, actor1, { email: member1.session.user.email, role: "planner" });
  // Attach directly so reset doesn't require invite flow
  c1.members.push({ user_id: member1.session.user.id, email: member1.session.user.email, name: "M1", role: "planner", since: new Date().toISOString(), places: [], families: [] });
  const tok1 = accounts.memberReset(c1, actor1, member1.session.user.email).link.split("/").pop()!;

  let r401 = 0, r429 = 0;
  for (let i = 0; i < 60; i++) {
    try {
      await accounts.resetPassword(tok1, "a brand new valid password!", "000000", "203.0.113.10");
    } catch (e: unknown) {
      const status = (e as { status?: number }).status;
      if (status === 401) r401++;
      else if (status === 429) r429++;
    }
  }
  assert.equal(r401, 10, "same IP should stop after 10 wrong reset 2FA codes");
  assert.equal(r429, 50);

  // 2) resetPassword rotated IPs: 55 different IPs must hit 429 after 50
  const member2 = await accounts.signUp({ email: "bs2-m2@example.com", name: "M2", password: PW }, "198.51.100.22");
  await enableTwoStep(member2.session.user, "198.51.100.22");
  c1.members.push({ user_id: member2.session.user.id, email: member2.session.user.email, name: "M2", role: "planner", since: new Date().toISOString(), places: [], families: [] });
  const tok2 = accounts.memberReset(c1, actor1, member2.session.user.email).link.split("/").pop()!;
  let d401 = 0, d429 = 0;
  for (let i = 0; i < 55; i++) {
    try {
      await accounts.resetPassword(tok2, "a brand new valid password!", "000000", `203.0.113.${100 + i}`);
    } catch (e: unknown) {
      const status = (e as { status?: number }).status;
      if (status === 401) d401++;
      else if (status === 429) d429++;
    }
  }
  assert.equal(d401, 50, "rotated IPs should stop after 50 wrong reset 2FA codes");
  assert.equal(d429, 5);

  // 3) signInSecond rotated IPs (fresh ticket per IP): 55 different IPs must hit 429 after 50
  const member3 = await accounts.signUp({ email: "bs2-m3@example.com", name: "M3", password: PW }, "198.51.100.23");
  await enableTwoStep(member3.session.user, "198.51.100.23");
  let s401 = 0, s429 = 0;
  for (let i = 0; i < 55; i++) {
    const ip = `192.0.2.${10 + i}`;
    try {
      const first = await accounts.signIn(member3.session.user.email, PW, ip);
      await accounts.signInSecond(first.session.second_step, "000000", ip);
    } catch (e: unknown) {
      const status = (e as { status?: number }).status;
      if (status === 401) s401++;
      else if (status === 429) s429++;
    }
  }
  assert.equal(s401, 50, "signInSecond across 55 IPs must stop at 50");
  assert.equal(s429, 5);

  // 4) Password-only signIn returning 2FA ticket must not reset signInSecond pair counter
  const member4 = await accounts.signUp({ email: "bs2-m4@example.com", name: "M4", password: PW }, "198.51.100.24");
  await enableTwoStep(member4.session.user, "198.51.100.24");
  let hit429 = false;
  for (let i = 0; i < 12; i++) {
    try {
      const first = await accounts.signIn(member4.session.user.email, PW, "198.51.100.240");
      await accounts.signInSecond(first.session.second_step, "000000", "198.51.100.240");
    } catch (e: unknown) {
      if ((e as { status?: number }).status === 429) hit429 = true;
    }
  }
  assert.equal(hit429, true, "re-issuing 2FA ticket must not clear failed pair count");
});

test("BS-16: tickets revoked on disable/changePassword/changeEmail/5 failures, sessions ended, memberReset re-checked", async () => {
  // 1) Ticket revoked after twoStepDisable
  const u1 = await accounts.signUp({ email: "bs16-disable@example.com", name: "U1", password: PW }, "198.51.100.30");
  const { codes: c1 } = await enableTwoStep(u1.session.user, "198.51.100.30");
  const userWith2fa = accounts.sessionOf(u1.token)!.user;
  const ticket1 = (await accounts.signIn(userWith2fa.email, PW, "198.51.100.30")).session.second_step;
  const extraSess = (await accounts.signInSecond((await accounts.signIn(userWith2fa.email, PW, "198.51.100.31")).session.second_step, c1[0], "198.51.100.31")).token!;
  assert.ok(accounts.sessionOf(extraSess));
  await accounts.twoStepDisable(userWith2fa, "198.51.100.30", PW, c1[1], u1.token);
  assert.equal(accounts.sessionOf(extraSess), null, "other session revoked on twoStepDisable");
  assert.ok(accounts.sessionOf(u1.token), "caller keepToken stays alive");
  await assert.rejects(() => accounts.signInSecond(ticket1, "000000", "198.51.100.30"), (e: unknown) => (e as { status?: number }).status === 401);

  // 2) Ticket revoked after changePassword
  const u2 = await accounts.signUp({ email: "bs16-pw@example.com", name: "U2", password: PW }, "198.51.100.32");
  const { codes: c2 } = await enableTwoStep(u2.session.user, "198.51.100.32");
  const u2User = accounts.sessionOf(u2.token)!.user;
  const ticket2 = (await accounts.signIn(u2User.email, PW, "198.51.100.32")).session.second_step;
  await accounts.changePassword(u2User, "198.51.100.32", PW, "a totally new password!!", c2[0]);
  await assert.rejects(() => accounts.signInSecond(ticket2, c2[1], "198.51.100.32"), /took too long/);

  // 3) Ticket revoked after 5 wrong tries
  const u3 = await accounts.signUp({ email: "bs16-tries@example.com", name: "U3", password: PW }, "198.51.100.33");
  const { codes: c3 } = await enableTwoStep(u3.session.user, "198.51.100.33");
  const u3User = accounts.sessionOf(u3.token)!.user;
  const ticket3 = (await accounts.signIn(u3User.email, PW, "198.51.100.33")).session.second_step;
  for (let i = 0; i < 5; i++) {
    await assert.rejects(() => accounts.signInSecond(ticket3, "000000", "198.51.100.33"), /not right/);
  }
  await assert.rejects(() => accounts.signInSecond(ticket3, c3[0], "198.51.100.33"), /took too long/);

  // 4) Sessions ended on changeEmail (all if no keepToken)
  const u4 = await accounts.signUp({ email: "bs16-email@example.com", name: "U4", password: PW }, "198.51.100.34");
  const u4Other = (await accounts.signIn(u4.session.user.email, PW, "198.51.100.35")).token!;
  await accounts.changeEmail(u4.session.user, "198.51.100.34", PW, "bs16-email-new@example.com", "");
  assert.equal(accounts.sessionOf(u4.token), null);
  assert.equal(accounts.sessionOf(u4Other), null);

  // 5) memberReset eligibility re-checked on consume (member joins another company -> 403 and token deleted)
  const ownerA = await accounts.signUp({ email: "bs16-ownera@example.com", name: "OwnerA", password: PW }, "198.51.100.36");
  const ownerB = await accounts.signUp({ email: "bs16-ownerb@example.com", name: "OwnerB", password: PW }, "198.51.100.37");
  const mem = await accounts.signUp({ email: "bs16-mem@example.com", name: "Mem", password: PW }, "198.51.100.38");
  const compA = companies.createCompany(ownerA.session.user, plant(), "A");
  const compB = companies.createCompany(ownerB.session.user, plant(), "B");
  compA.members.push({ user_id: mem.session.user.id, email: mem.session.user.email, name: "Mem", role: "planner", since: new Date().toISOString(), places: [], families: [] });
  const resetTok = accounts.memberReset(compA, companies.companyFor(compA.id, ownerA.session.user, "owner").actor, mem.session.user.email).link.split("/").pop()!;
  // Now member also joins compB before consuming reset link
  compB.members.push({ user_id: mem.session.user.id, email: mem.session.user.email, name: "Mem", role: "planner", since: new Date().toISOString(), places: [], families: [] });
  await assert.rejects(() => accounts.resetPassword(resetTok, "reset password long enough", "", "198.51.100.38"), (e: unknown) => (e as { status?: number }).status === 403);
  await assert.rejects(() => accounts.resetPassword(resetTok, "reset password long enough", "", "198.51.100.38"), (e: unknown) => (e as { status?: number }).status === 404);
});

test("BS-24: unauthenticated signin lockout does not block logged-in confirm()", async () => {
  const u = await accounts.signUp({ email: "bs24-user@example.com", name: "U24", password: PW }, "198.51.100.40");
  for (let i = 0; i < 12; i++) {
    await assert.rejects(() => accounts.signIn(u.session.user.email, "wrong password here", "198.51.100.40"));
  }
  await assert.rejects(() => accounts.signIn(u.session.user.email, PW, "198.51.100.40"), (e: unknown) => (e as { status?: number }).status === 429);
  // Logged-in confirm must still succeed!
  await accounts.confirm(u.session.user, "198.51.100.40", PW, "");
});

test("BS-26: SCP_SIGNUP=invite returns uniform 403 for uninvited and already-registered invited emails", async () => {
  const owner = await accounts.signUp({ email: "bs26-owner@example.com", name: "Owner26", password: PW }, "198.51.100.50");
  const existing = await accounts.signUp({ email: "bs26-invited@example.com", name: "Existing", password: PW }, "198.51.100.51");
  const co = companies.createCompany(owner.session.user, plant(), "InviteCo");
  co.invites.push({
    email: existing.session.user.email,
    role: "planner",
    places: [],
    families: [],
    at: new Date().toISOString(),
    by: "Owner26",
    token_hash: companies.hashSecret("tok"),
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const prev = process.env.SCP_SIGNUP;
  process.env.SCP_SIGNUP = "invite";
  try {
    let e1: { status?: number; message?: string } = {};
    let e2: { status?: number; message?: string } = {};
    try { await accounts.signUp({ email: "bs26-nobody@example.com", name: "No", password: PW }, "198.51.100.52"); } catch (e) { e1 = e as typeof e1; }
    try { await accounts.signUp({ email: existing.session.user.email, name: "Dup", password: PW }, "198.51.100.52"); } catch (e) { e2 = e as typeof e2; }
    assert.equal(e1.status, 403);
    assert.equal(e2.status, 403);
    assert.equal(e1.message, e2.message);
  } finally {
    if (prev === undefined) delete process.env.SCP_SIGNUP;
    else process.env.SCP_SIGNUP = prev;
  }
});

test("BS-9 / RT-14: sealed:2 random salt, SCP_SECRET_KEY priority, legacy sealed:1 read, explicit !key error, AAD, one-time file-mode warning", () => {
  const prevSecret = process.env.SCP_SECRET_KEY;
  const prevPass = process.env.SCP_STORE_PASSWORD;
  try {
    delete process.env.SCP_SECRET_KEY;
    process.env.SCP_STORE_PASSWORD = "legacy-store-password-over-20";
    // Build a genuine legacy sealed:1 payload
    const legacyKey = crypto.scryptSync(process.env.SCP_STORE_PASSWORD, "sapinaxis imports", 32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", legacyKey, iv);
    const body = Buffer.concat([cipher.update("Bearer legacy-token", "utf8"), cipher.final()]);
    const legacySealed = "sealed:1:" + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    assert.equal(unseal(legacySealed), "Bearer legacy-token");

    // New seal uses sealed:2 with random salt
    const a = seal("Bearer secret123");
    const b = seal("Bearer secret123");
    assert.ok(a.startsWith("sealed:2:") && b.startsWith("sealed:2:"));
    assert.notEqual(a, b, "random salt must yield distinct ciphertexts");
    assert.equal(unseal(a), "Bearer secret123");
    assert.equal(isSealed(a), true);

    // SCP_SECRET_KEY takes priority over SCP_STORE_PASSWORD
    process.env.SCP_SECRET_KEY = "dedicated-secret-key-over-20";
    const c = seal("Bearer dedicated");
    assert.equal(unseal(c), "Bearer dedicated");
    assert.throws(() => unseal(legacySealed), /Enter the header again/);

    // Missing or too-short key gives explicit error (NOT "password was changed")
    process.env.SCP_SECRET_KEY = "too-short";
    assert.throws(() => unseal(c), /missing or shorter than 20/);
    delete process.env.SCP_SECRET_KEY;
    delete process.env.SCP_STORE_PASSWORD;
    assert.throws(() => unseal(c), /missing or shorter than 20/);

    // AAD binding blocks swapping header values across header names/scopes
    process.env.SCP_SECRET_KEY = "dedicated-secret-key-over-20";
    const map = sealAll({ Authorization: "Bearer tok1", "X-Other": "val2" }, "job-1");
    assert.deepEqual(unsealAll(map, "job-1"), { Authorization: "Bearer tok1", "X-Other": "val2" });
    assert.throws(() => unsealAll(map, "job-2"), /Enter the header again/);
    assert.throws(() => unsealAll({ Authorization: map["X-Other"] }, "job-1"), /Enter the header again/);
  } finally {
    if (prevSecret === undefined) delete process.env.SCP_SECRET_KEY; else process.env.SCP_SECRET_KEY = prevSecret;
    if (prevPass === undefined) delete process.env.SCP_STORE_PASSWORD; else process.env.SCP_STORE_PASSWORD = prevPass;
  }

  // One-time warning in file mode when key is missing
  const warnOut = runIsolated(`
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(" "));
    delete process.env.SCP_SECRET_KEY;
    delete process.env.SCP_STORE_PASSWORD;
    const { seal } = await import("./server/sealed.ts");
    const x1 = seal("Bearer plain1");
    const x2 = seal("Bearer plain2");
    console.log(JSON.stringify({ x1, x2, count: warnings.length, msg: warnings[0] ?? "" }));
  `, { SCP_DISABLE_PERSIST: "0", SCP_STORE: "file" });
  const parsed = JSON.parse(warnOut.trim()) as { x1: string; x2: string; count: number; msg: string };
  assert.equal(parsed.x1, "Bearer plain1");
  assert.equal(parsed.x2, "Bearer plain2");
  assert.equal(parsed.count, 1);
  assert.match(parsed.msg, /SCP_SECRET_KEY/);
});

test("BS-5 & BS-20(a,b): controls derive authoritative cost, check edited/deleted movements, sheets, and API keys", () => {
  const base: Doc = {
    settings: { planning_start: "2026-01-05", currency: "INR" },
    products: [{ id: "MIXER", standard_cost: 100 }],
    location_products: [{ location: "PLANT", product: "MIXER", on_hand: 50, unit_value: 100 }],
    finance: {
      separate_payments: true,
      inventory_count_limits: { item_minor: 10_000, document_minor: 20_000, reviewers: ["boss@example.com"] },
      control_roles: { sales: ["alice@example.com"], inventory_adjustment: ["boss@example.com"] },
    },
    movements: [],
    inventory_docs: [],
    invoices: [],
  };

  // BS-5: omitted / zero / NaN standard_price cannot bypass authoritative cost (5 * 100 = 500 > 100)
  for (const sp of [undefined, 0, 0.01, "abc", -5]) {
    const after = structuredClone(base);
    (after.movements as Doc[]).push({ id: "M1", type: "adjustment", date: "2026-01-05", location: "PLANT", product: "MIXER", qty: 5, ...(sp === undefined ? {} : { standard_price: sp }) });
    const why = refusal(base, changedRecords(base, after), "boss@example.com", false, "boss");
    assert.ok(why, `expected refusal for standard_price=${String(sp)}`);
  }

  // BS-5: invalid qty rejected
  const badQty = structuredClone(base);
  (badQty.movements as Doc[]).push({ id: "M1", type: "adjustment", date: "2026-01-05", location: "PLANT", product: "MIXER", qty: "abc" });
  assert.match(refusal(base, changedRecords(base, badQty), "boss@example.com", false, "boss") ?? "", /invalid quantity/i);

  // BS-5: uncosted product rejected when inventory_count_limits is set
  const uncostedBase = structuredClone(base);
  (uncostedBase.products as Doc[]).push({ id: "MYSTERY" });
  const uncostedAfter = structuredClone(uncostedBase);
  (uncostedAfter.movements as Doc[]).push({ id: "M2", type: "adjustment", date: "2026-01-05", location: "PLANT", product: "MYSTERY", qty: 1 });
  assert.match(refusal(uncostedBase, changedRecords(uncostedBase, uncostedAfter), "boss@example.com", false, "boss") ?? "", /no valid cost/i);

  // BS-20(b): editing an existing receipt movement into a big adjustment is caught
  const withSmall = structuredClone(base);
  (withSmall.movements as Doc[]).push({ id: "M1", type: "receipt", date: "2026-01-05", location: "PLANT", product: "MIXER", qty: 10 });
  const edited = structuredClone(withSmall);
  (edited.movements as Doc[])[0].type = "adjustment";
  assert.match(refusal(withSmall, changedRecords(withSmall, edited), "boss@example.com", false, "boss") ?? "", /count sheet/i);

  // BS-20(b): deleting/altering a posted count sheet is blocked
  const withSheet = structuredClone(base);
  (withSheet.inventory_docs as Doc[]).push({ id: "PI-1", status: "posted", note: "Reviewed: ok", items: [{ location: "PLANT", product: "MIXER", counted_by: "clerk" }] });
  const tamperedSheet = structuredClone(withSheet);
  (tamperedSheet.inventory_docs as Doc[])[0].note = "";
  assert.match(refusal(withSheet, changedRecords(withSheet, tamperedSheet), "boss@example.com", false, "boss") ?? "", /cannot be altered/i);

  // BS-20(b): erasing counted_by from an open sheet when posting does not bypass self-count
  const withOpen = structuredClone(base);
  (withOpen.inventory_docs as Doc[]).push({ id: "PI-2", status: "open", note: "", items: [{ location: "PLANT", product: "MIXER", counted_by: "boss" }] });
  const postedSelf = structuredClone(withOpen);
  (postedSelf.inventory_docs as Doc[])[0] = { id: "PI-2", status: "posted", note: "Reviewed: forged", items: [{ location: "PLANT", product: "MIXER", counted_by: "someone-else" }] };
  (postedSelf.movements as Doc[]).push({ id: "M3", type: "adjustment", date: "2026-01-05", location: "PLANT", product: "MIXER", qty: 5 });
  assert.match(refusal(withOpen, changedRecords(withOpen, postedSelf), "boss@example.com", false, "boss") ?? "", /counted it yourself/i);

  // BS-20(a): API key cannot bypass control_roles unless explicitly granted
  const soAfter = structuredClone(base);
  soAfter.sales_orders = [{ id: "SO-1", customer: "SHOP" }];
  assert.match(refusal(base, changedRecords(base, soAfter), "", true, "key:k1") ?? "", /API key has not been given/i);
  const keyAllowed = structuredClone(base);
  ((keyAllowed.finance as Doc).control_roles as Record<string, string[]>).sales.push("key:k1");
  assert.equal(refusal(keyAllowed, changedRecords(keyAllowed, soAfter), "", true, "key:k1"), null);

  // BS-20(a): API key blocked from paying while separate_payments is on
  const invBase = structuredClone(base);
  invBase.invoices = [{ id: "INV-1", entered_by: "alice@example.com", date: "2026-01-05", payments: [] }];
  const invPaid = structuredClone(invBase);
  (invPaid.invoices as Doc[])[0].payments = [{ date: "2026-01-06", amount: 100 }];
  assert.match(refusal(invBase, changedRecords(invBase, invPaid), "", true, "key:k1") ?? "", /not an API key/i);
});

test("BS-6: outOfScope requires every place and checks ship_to, customer, withdraw_from, substitute, and follow_up", () => {
  const before: Doc = {
    locations: [
      { id: "A", type: "plant" },
      { id: "B", type: "plant" },
      { id: "CUST_A", type: "customer" },
      { id: "CUST_B", type: "customer" },
    ],
    products: [
      { id: "PA", family: "FA" },
      { id: "PB", family: "FB" },
    ],
    lanes: [{ id: "L-CUST", origin: "A", destination: "CUST_A" }],
    substitutions: [],
    deliveries: [],
    location_products: [{ location: "A", product: "PA" }],
  };

  // Lane A -> B must be blocked for places:["A"]
  const laneAfter = structuredClone(before);
  (laneAfter.lanes as Doc[]).push({ id: "L-AB", origin: "A", destination: "B" });
  assert.equal(outOfScope(before, laneAfter, changedRecords(before, laneAfter), ["A"], []).length, 1);

  // Delivery from A to unconnected CUST_B must be blocked; to connected CUST_A allowed
  const delBad = structuredClone(before);
  (delBad.deliveries as Doc[]).push({ id: "D1", ship_from: "A", customer: "CUST_B" });
  assert.equal(outOfScope(before, delBad, changedRecords(before, delBad), ["A"], []).length, 1);
  const delOk = structuredClone(before);
  (delOk.deliveries as Doc[]).push({ id: "D2", ship_from: "A", customer: "CUST_A" });
  assert.equal(outOfScope(before, delOk, changedRecords(before, delOk), ["A"], []).length, 0);

  // Intercompany/transport ship_to outside scope blocked
  const shipBad = structuredClone(before);
  shipBad.freight_orders = [{ id: "F1", ship_from: "A", ship_to: "B" }];
  assert.equal(outOfScope(before, shipBad, changedRecords(before, shipBad), ["A"], []).length, 1);

  // withdraw_from outside scope blocked
  const wdBad = structuredClone(before);
  (wdBad.location_products as Doc[])[0].withdraw_from = "B";
  assert.equal(outOfScope(before, wdBad, changedRecords(before, wdBad), ["A"], []).length, 1);

  // Substitution PA -> PB blocked for families:["FA"]
  const subBad = structuredClone(before);
  (subBad.substitutions as Doc[]).push({ product: "PA", substitute: "PB" });
  assert.equal(outOfScope(before, subBad, changedRecords(before, subBad), [], ["FA"]).length, 1);

  // follow_up referencing PB blocked on products and location_products for families:["FA"]
  const fpBad = structuredClone(before);
  (fpBad.products as Doc[])[0].follow_up = "PB";
  assert.equal(outOfScope(before, fpBad, changedRecords(before, fpBad), [], ["FA"]).length, 1);
  const lpFollowBad = structuredClone(before);
  (lpFollowBad.location_products as Doc[])[0].follow_up = "PB";
  assert.equal(outOfScope(before, lpFollowBad, changedRecords(before, lpFollowBad), [], ["FA"]).length, 1);
});

test("BS-12 / UX-27: applyPatch rejects __proto__, constructor, and prototype keys everywhere", () => {
  const doc = { settings: { planning_start: "2026-01-05" }, products: [{ id: "P1" }] };
  const maliciousSet = JSON.parse('{"v":1,"set":{"__proto__":{"finance":{"separate_payments":false}}},"sizes":{}}') as Patch;
  assert.throws(() => applyPatch(doc, maliciousSet), /unsafe key/);
  assert.equal(({} as Record<string, unknown>).finance, undefined);

  const maliciousNested = JSON.parse('{"v":1,"set":{"settings":{"__proto__":{"evil":true}}},"sizes":{}}') as Patch;
  assert.throws(() => applyPatch(doc, maliciousNested), /unsafe key/);

  const maliciousDrop: Patch = { v: 1, drop: ["constructor"], sizes: {} };
  assert.throws(() => applyPatch(doc, maliciousDrop), /unsafe key/);

  const maliciousList: Patch = { v: 1, lists: { prototype: { upsert: [] } }, sizes: {} };
  assert.throws(() => applyPatch(doc, maliciousList), /unsafe key/);

  const maliciousUpsert = JSON.parse('{"v":1,"lists":{"products":{"upsert":[{"id":"P2","constructor":{"x":1}}]}},"sizes":{}}') as Patch;
  assert.throws(() => applyPatch(doc, maliciousUpsert), /unsafe key/);
});

test("BS-13: household normalizes hex IPv4-mapped IPv6, maps are bounded, and pruneGuestDirs removes expired folders", () => {
  assert.equal(household("::ffff:7f00:1"), "127.0.0.1");
  assert.equal(household("::ffff:0808:0808"), "8.8.8.8");
  assert.equal(household("0:0:0:0:0:ffff:c000:0201"), "192.0.2.1");
  assert.equal(household("0:0::ffff:127.0.0.1"), "127.0.0.1");
  assert.notEqual(household("::ffff:7f00:1"), household("::ffff:0808:0808"));
  assert.equal(household("::ffff:203.0.113.9"), "203.0.113.9");

  guestKept("::ffff:c633:6401", 200 * 1024 * 1024);
  assert.equal(guestIsFull("198.51.100.1"), true);
  assert.equal(guestIsFull("198.51.100.2"), false);

  // Exercise LRU eviction bound without OOM
  for (let i = 0; i < 10_050; i++) {
    guestKey(`10.${(i >> 8) & 255}.${i & 255}.1`, "browser-key-1");
  }

  // TTL pruning removes stale 64-hex guest dirs only
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scp-guest-ttl-"));
  try {
    const oldDir = path.join(tmp, "browsers", "a".repeat(64));
    const freshDir = path.join(tmp, "browsers", "b".repeat(64));
    const ignoreDir = path.join(tmp, "browsers", "not-a-hash");
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(freshDir, { recursive: true });
    fs.mkdirSync(ignoreDir, { recursive: true });
    const oldFile = path.join(oldDir, "v.json");
    fs.writeFileSync(oldFile, "{}");
    const past = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(oldFile, past, past);
    fs.utimesSync(oldDir, past, past);

    const removed = pruneGuestDirs(tmp, 30 * 86_400_000);
    assert.equal(removed, 1);
    assert.equal(fs.existsSync(oldDir), false);
    assert.equal(fs.existsSync(freshDir), true);
    assert.equal(fs.existsSync(ignoreDir), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
