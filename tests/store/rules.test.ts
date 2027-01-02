/** `firestore.rules`, asked by Google's own emulator (`npm run test:store`); without it there is nothing to ask. */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { CONFIG, emulated, loadRules, PASSWORD } from "./fake.ts";

const skip = emulated ? false : "needs the Firestore emulator";
const root = `projects/${CONFIG.projectId}/databases/${CONFIG.firestoreDatabaseId}/documents`;
const post = async (url: string, body: unknown, token?: string) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { ok: r.ok, status: r.status, body: await r.json() as any };
};
const auth = (what: string, body: unknown, token?: string) => post(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:${what}?key=k`, body, token);
const store = (what: string, body: unknown, token?: string) => post(`http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/${root}:${what}`, body, token);

interface Who { uid: string; token: string }
const run = Date.now().toString(36);
async function person(name: string, verified = true): Promise<Who> {
  const email = `${name}.${run}@example.com`, { localId } = (await auth("signUp", { email, password: PASSWORD })).body;
  if (verified) await auth("update", { localId, emailVerified: true }, "owner");
  return { uid: localId, token: (await auth("signInWithPassword", { email, password: PASSWORD, returnSecureToken: true })).body.idToken };
}
const s = (x: string) => ({ stringValue: x }), i = (x: number) => ({ integerValue: String(x) });
const NOW = ["createdAt", "updatedAt"].map((fieldPath) => ({ fieldPath, setToServerValue: "REQUEST_TIME" }));
/** Write as this person: allowed or not. `at`: fields the client dates itself. */
async function write(who: Who | null, path: string, fields: object, o: { now?: typeof NOW; mask?: string[] } = {}) {
  const r = await store("commit", { writes: [{ update: { name: `${root}/${path}`, fields }, updateTransforms: o.now ?? NOW, ...(o.mask ? { updateMask: { fieldPaths: o.mask } } : {}) }] }, who?.token);
  if (!r.ok) assert.equal(r.body.error.status, "PERMISSION_DENIED", JSON.stringify(r.body));
  return r.ok;
}
async function read(who: Who | null, path: string) {
  const r = await store("batchGet", { documents: [`${root}/${path}`] }, who?.token);
  return r.ok;
}
async function list(who: Who | null, parent: string, collectionId: string) {
  const r = await post(`http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/${root}${parent}:runQuery`, { structuredQuery: { from: [{ collectionId }], limit: 100 } }, who?.token);
  return r.ok;
}
const profile = (uid: string, more = {}) => ({ uid: s(uid), email: s(`alice.${run}@example.com`), displayName: s("A"), theme: s("light"), font: s("inter"), ...more });
const company = (owner: string, id: string, more = {}) => ({
  id: s(id), ownerId: s(owner), name: s("Plant"), currency: s("INR"), locationsCount: i(1), productsCount: i(1),
  dataset: { mapValue: { fields: { locations: { arrayValue: { values: [{ mapValue: { fields: {} } }] } }, products: { arrayValue: { values: [{ mapValue: { fields: {} } }] } } } } },
  ...more,
});

let server: Who, alice: Who, bob: Who, unproven: Who;
before(async () => {
  if (skip) return;
  await loadRules();
  const email = `server@${CONFIG.projectId}.firebaseapp.com`;
  await auth("signUp", { email, password: PASSWORD });    // as the console makes it: never proven, there is no mailbox
  server = { uid: "", token: (await auth("signInWithPassword", { email, password: PASSWORD, returnSecureToken: true })).body.idToken };
  [alice, bob, unproven] = [await person("alice"), await person("bob"), await person("unproven", false)];
});

test("what the server keeps is open to the server's own user and to nobody else", { skip }, async () => {
  assert.equal(await write(server, "server/x", { f: s("start") }, { now: [] }), true);
  assert.equal(await read(server, "server/x"), true);
  for (const who of [alice, unproven, null]) {
    assert.deepEqual([await read(who, "server/x"), await list(who, "", "server"), await write(who, "server/x", { f: s("mine") }, { now: [] })], [false, false, false]);
  }
  assert.equal(await read(server, `users/${alice.uid}`), false, "nor may it look at people's private copies");
  // the address is taken, so nobody can sign up as the server and reach what it keeps
  const twice = await auth("signUp", { email: `server@${CONFIG.projectId}.firebaseapp.com`, password: "somebody else's password" });
  assert.deepEqual([twice.ok, twice.body.error?.message], [false, "EMAIL_EXISTS"]);
});

test("a person's profile and cloud companies are theirs alone, and only a proven address may write", { skip }, async () => {
  const mine = `users/${alice.uid}`;
  assert.equal(await write(alice, `${mine}/companies/early`, company(alice.uid, "early")), false, "a company needs a profile first");
  assert.equal(await write(alice, mine, profile(alice.uid)), true);
  assert.equal(await write(alice, `${mine}/companies/co_1`, company(alice.uid, "co_1")), true);
  assert.deepEqual([await read(alice, mine), await read(alice, `${mine}/companies/co_1`)], [true, true]);
  for (const who of [bob, null]) assert.deepEqual([await read(who, mine), await read(who, `${mine}/companies/co_1`), await list(who, `/${mine}`, "companies")], [false, false, false]);
  assert.equal(await list(alice, "", "users"), false, "nobody can list people");
  assert.equal(await write(unproven, `users/${unproven.uid}`, profile(unproven.uid)), false);
  assert.equal(await write(bob, `${mine}/companies/co_2`, company(bob.uid, "co_2")), false);
});

test("a write with somebody else's name, extra fields, its own dates or a strange id is refused", { skip }, async () => {
  const mine = `users/${alice.uid}`, then = [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }];
  assert.equal(await write(alice, mine, profile(alice.uid)), false, "the day it was made stays");
  assert.equal(await write(alice, mine, { theme: s("noir") }, { now: then, mask: ["theme"] }), true);
  assert.equal(await write(alice, mine, { theme: s("hacked") }, { now: then, mask: ["theme"] }), false);
  assert.equal(await write(bob, `users/${bob.uid}`, profile(alice.uid)), false);
  assert.equal(await write(bob, `users/${bob.uid}`, profile(bob.uid, { isAdmin: { booleanValue: true } })), false);
  const old = { timestampValue: "2020-01-01T00:00:00Z" };
  assert.equal(await write(alice, `${mine}/companies/co_3`, company(alice.uid, "co_3", { createdAt: old, updatedAt: old }), { now: [] }), false);
  assert.equal(await write(alice, `${mine}/companies/bad$id!!`, company(alice.uid, "bad$id!!")), false);
  assert.equal(await write(alice, `${mine}/companies/co_1`, { ownerId: s(bob.uid) }, { now: then, mask: ["ownerId"] }), false);
  assert.equal(await write(alice, `${mine}/companies/co_1`, { role: s("superadmin") }, { now: then, mask: ["role"] }), false);
  assert.equal(await write(alice, `${mine}/companies/co_1`, { name: s("New name") }, { now: then, mask: ["name"] }), true);
});

test("a list of one's companies asks for 501 at most, counts match dataset lists, unknown dataset keys and missing deletes are refused", { skip }, async () => {
  // The page asks for up to 500 and one more, to know whether there are others.
  const mine = `users/${alice.uid}`, own = { fieldFilter: { field: { fieldPath: "ownerId" }, op: "EQUAL", value: s(alice.uid) } };
  const asked = async (limit?: number, who = alice) => (await post(`http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/${root}/${mine}:runQuery`, { structuredQuery: { from: [{ collectionId: "companies" }], where: own, limit } }, who.token)).ok;
  assert.deepEqual([await asked(101), await asked(501), await asked(502), await asked(0), await asked()], [true, true, false, false, false]);
  assert.equal(await asked(101, bob), false);
  for (const more of [{ name: s("  ") }, { currency: s(" ") }]) assert.equal(await write(alice, `${mine}/companies/co_5`, company(alice.uid, "co_5", more)), false);
  assert.equal(await write(alice, `${mine}/companies/co_5`, company(alice.uid, "co_5", { locationsCount: i(5) })), false, "locationsCount must match dataset.locations");
  assert.equal(await write(alice, `${mine}/companies/co_5`, company(alice.uid, "co_5", { dataset: { mapValue: { fields: { bogus: s("nope") } } }, locationsCount: i(0), productsCount: i(0) })), false, "unknown top-level dataset keys are refused");
  assert.equal(await write(alice, `${mine}/companies/co_5`, company(alice.uid, "co_5", { dataset: { mapValue: { fields: {} } }, locationsCount: i(0), productsCount: i(0) })), true, "empty dataset with zero counts is allowed");
  assert.equal(await write(alice, `${mine}/companies/co_6`, company(alice.uid, "co_6", { name: s(" Plant 2 ") })), true);
  assert.equal(await write(alice, mine, { displayName: s(" ") }, { now: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }], mask: ["displayName"] }), false);
  const delMissing = await store("commit", { writes: [{ delete: `${root}/${mine}/companies/does_not_exist` }] }, alice.token);
  assert.equal(delMissing.ok, false, "deleting a nonexistent company fails closed");
});
