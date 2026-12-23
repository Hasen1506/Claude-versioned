/** What the server keeps in Firestore: there again after a restart, never reported as saved when it is not, one owner at a time. */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import { openFirestore, type Store } from "../../server/firestore.ts";
import { Refused } from "../../server/refused.ts";
import { CONFIG, Google, PASSWORD } from "./fake.ts";

let google: Google;
before(async () => { google = await new Google().start(); Object.assign(process.env, { FIRESTORE_EMULATOR_HOST: google.host, FIREBASE_AUTH_EMULATOR_HOST: google.host }); });
after(() => google.stop());
let n = 0;
const company = () => `companies/co-${++n}`;
const open = (broke?: (why: string) => void) => openFirestore(CONFIG, PASSWORD, broke);
const text = (s: Store, key: string) => s.read(key)?.toString("utf8") ?? null;
const refused = (status: number, words: RegExp) => (e: unknown) => e instanceof Refused && e.status === status && words.test(e.message);

test("what was saved is there for the next server: whole files, logs, large files, removals", async () => {
  const a = await open(), dir = company(), noise = crypto.randomBytes(2_500_000), long = JSON.stringify({ rows: Array.from({ length: 60_000 }, () => crypto.randomUUID()) });
  a.write(`${dir}/company.json`, "{\"v\":1}"); a.write(`${dir}.json`, "{}"); a.write(`${dir}/rev/1.json.gz`, noise);
  a.append(`${dir}/history.ndjson`, "one\n"); a.append(`${dir}/history.ndjson`, "two\n");
  a.write(`${dir}/workspace.json`, long); a.write(`${dir}/versions/x.json.gz`, "gone soon");
  await a.saved();
  a.append(`${dir}/history.ndjson`, "three\n"); a.write(`${dir}/company.json`, "{\"v\":2}"); a.remove(`${dir}/versions/x.json.gz`);
  await a.saved();
  const b = await open();
  assert.deepEqual([text(b, `${dir}/company.json`), b.list("companies/").includes(`${dir}.json`)], ["{\"v\":2}", true]);
  await b.open(dir);
  assert.equal(text(b, `${dir}/history.ndjson`), "one\ntwo\nthree\n");
  assert.ok(b.read(`${dir}/rev/1.json.gz`)!.equals(noise));
  assert.equal(text(b, `${dir}/workspace.json`), long);
  assert.equal(b.read(`${dir}/versions/x.json.gz`), null);
  // shorter than before: nothing of the longer one is left over
  b.write(`${dir}/workspace.json`, "short"); b.append(`${dir}/history.ndjson`, "four\n");
  await b.saved();
  const c = await open();
  await c.open(dir);
  assert.deepEqual([text(c, `${dir}/workspace.json`), text(c, `${dir}/history.ndjson`)], ["short", "one\ntwo\nthree\nfour\n"]);
});

test("a log written before anybody opened its company loses no line, however long", async () => {
  const dir = company(), a = await open();
  a.append(`${dir}/changes.ndjson`, "first\n");
  await a.saved();
  const b = await open(), rows = Array.from({ length: 40_000 }, (_, i) => `${i} ${crypto.randomUUID()}\n`);
  b.append(`${dir}/changes.ndjson`, "second\n"); b.append(`${dir}/changes.ndjson`, rows.join("")); b.append(`${dir}/changes.ndjson`, "last\n");
  b.write(`${dir}/rev/2.json.gz`, "x"); b.remove(`${dir}/rev/2.json.gz`);
  await b.saved();
  await b.open(dir);
  const all = `first\nsecond\n${rows.join("")}last\n`;
  assert.ok(text(b, `${dir}/changes.ndjson`) === all);
  assert.equal(b.read(`${dir}/rev/2.json.gz`), null);
  const c = await open();
  await c.open(dir);
  assert.ok(text(c, `${dir}/changes.ndjson`) === all);
});

test("something in a company that nobody opened is not taken for missing", async () => {
  const s = await open();
  assert.throws(() => s.read(`${company()}/history.ndjson`), /before it was opened/);
});

test("a short interruption is ridden out, also when the save arrived and only the answer was lost", async () => {
  const s = await open();
  google.fail("down", 2);
  s.write("accounts.json", "third time lucky");
  await s.saved();
  assert.equal(s.trouble(), null);
  assert.equal(text(await open(), "accounts.json"), "third time lucky");
  const t = await open();
  google.fail("deaf", 1);
  t.write("accounts.json", "arrived"); t.append("deleted/log", "once\n");
  await t.saved();
  t.write("accounts.json", "and the next"); await t.saved();
  assert.equal(text(await open(), "accounts.json"), "and the next");
});

test("a save the database refuses is refused here, with the reason, and the server starts again from what is kept", async () => {
  for (const [fault, words] of [["quota", /used up.*midnight Pacific.*Nothing was saved/], ["denied", /firestore\.rules.*Nothing was saved/]] as const) {
    let why = "";
    const s = await open((w) => { why = w; });
    s.write("accounts.json", "kept"); await s.saved();
    google.fail(fault);
    s.write("accounts.json", "lost");
    await assert.rejects(s.saved(), refused(503, words));
    google.fail(null);
    assert.ok(why && s.trouble());
    assert.throws(() => s.write("accounts.json", "later"), refused(503, words));
    assert.throws(() => s.read("accounts.json"), refused(503, words));
    assert.equal(text(await open(), "accounts.json"), "kept");
  }
});

test("a server that was replaced can't overwrite its successor", async () => {
  const old = await open();
  old.write("accounts.json", "old"); await old.saved();
  const now = await open();
  now.write("accounts.json", "new"); await now.saved();
  old.write("accounts.json", "late");
  await assert.rejects(old.saved(), refused(503, /taken over/));
  assert.equal(text(await open(), "accounts.json"), "new");
});

test("a database that can't be used leaves a server that says why and keeps nothing", async () => {
  const wrong = await openFirestore(CONFIG, "not the password at all");
  assert.match(wrong.trouble()!, /server@demo-scp\.firebaseapp\.com.*SCP_STORE_PASSWORD/);
  google.fail("denied");
  const denied = await open();
  assert.match(denied.trouble()!, /firestore\.rules/);
  assert.equal(await denied.reachable(), false);
  google.fail(null);
  assert.equal(await denied.reachable(), true);
  for (const s of [wrong, denied]) {
    assert.throws(() => s.write("accounts.json", "x"), refused(503, /Nothing was saved/));
    assert.equal(s.read("accounts.json"), null);
  }
});

test("what is too large for one request is refused before anything changes", async () => {
  const s = await open();
  s.write("accounts.json", "before");
  assert.throws(() => s.write("accounts.json", crypto.randomBytes(12_000_000).toString("hex")), refused(413, /more than/));
  await s.saved();
  assert.equal(text(s, "accounts.json"), "before");
});

test("saves made at the same moment travel together, and cost one document each", async () => {
  const s = await open(), { commits, writes } = google;
  for (let i = 0; i < 20; i++) s.write("accounts.json", String(i));
  await Promise.all(Array.from({ length: 5 }, () => s.saved()));
  assert.deepEqual([google.commits - commits, google.writes - writes], [1, 2]);   // the file and the owner's record
});
