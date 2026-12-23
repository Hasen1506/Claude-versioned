/** What people without an account may keep here. One address, one budget for the day. */
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
process.env.SCP_GUEST_MB = "0.2";   // read at every save: seven of the smallest writes (32 KB each) fill it
import { guestKept, guestIsFull, guestKey, household } from "../../server/company/guests.ts";
import { call, Person, start, stop } from "./app.ts";
import { plant } from "./plant.ts";

before(start);
after(stop);

test("one address can't fill the storage without an account, whatever browser it says it is", async () => {
  const save = (i: number) => call("POST", "/api/versions", { dataset: plant(), name: `V${i}` }, { "x-browser-key": `made up key number ${i}` });
  const got = [];
  for (let i = 0; i < 8; i++) got.push((await save(i)).status);
  // a save is two files, the data and the list: after four saves 8 × 32 KB = 256 KB are used, more than 204.8 KB
  assert.deepEqual(got, [200, 200, 200, 200, 429, 429, 429, 429]);
  const refused = await save(9);
  assert.match(refused.body.detail, /Sign in/);
  assert.deepEqual((await call("GET", "/api/versions", undefined, { "x-browser-key": "made up key number 9" })).body, [], "nothing half saved");
  assert.equal((await call("GET", "/api/versions", undefined, { "x-browser-key": "made up key number 0" })).body.length, 1, "what was saved stays");
  const tower = await call("POST", "/api/tower", { dataset: plant() }, { "x-browser-key": "made up key number 9" });
  assert.equal(tower.status, 200, "calculating still works");

  const p = await Person.new("Asha"), cid = await p.company(plant());
  assert.equal((await p.do("POST", "/api/versions", { dataset: plant(), name: "Ours" }, { "x-company": cid })).status, 200, "a company is not held to it");
});

test("a block of IPv6 addresses counts as one, and other addresses keep their own budget", () => {
  assert.equal(household("2001:db8:0:7::1"), household("2001:db8:0:7:aaaa:bbbb:cccc:dddd"));
  assert.notEqual(household("2001:db8:0:7::1"), household("2001:db8:0:8::1"));
  assert.equal(household("::ffff:203.0.113.9"), "203.0.113.9");
  guestKept("2001:db8:0:7::1", 1024 * 1024);
  assert.equal(guestIsFull("2001:db8:0:7::2"), true);
  assert.equal(guestIsFull("203.0.113.9"), false);
});

test("one address can't make the server look up new browser keys all day", () => {
  for (let i = 0; i < 300; i++) guestKey("203.0.113.10", `k${i}`);
  assert.throws(() => guestKey("203.0.113.10", "one more"), /Too many browsers/);
  guestKey("203.0.113.10", "k5");
  guestKey("203.0.113.11", "one more");
});
