/** Regression tests for Wave 1 company records, merge, imports, supplier portal, and XML scanner fixes. */
import assert from "node:assert/strict";
import http from "node:http";
import { describe, test } from "node:test";
import { files } from "../server/files.ts";
import {
  commitCompanyDataset,
  createCompany,
  datasetAt,
  decide,
  deleteCompany,
  forget,
  history,
  mergeInto,
  sameHash,
  setMember,
  thinned,
  hashSecret,
  type Actor,
  type Company,
} from "../server/company/records.ts";
import { makeLink, listLinks, supplierAct, supplierView } from "../server/company/supplier.ts";
import { byKey, fetchText, listKeys, makeKey, receive, saveImport } from "../server/company/messages.ts";
import { run as runQuick } from "../server/company/commands.ts";
import { takePostings } from "../server/company/incoming.ts";
import { parseTallyXmlImport, rowsFor } from "../server/company/reading.ts";
import { Refused } from "../server/refused.ts";
import type { Dataset, User } from "../server/types.ts";
/** These postings are worked out on the spot: none may ask for a thread. */
const runCommand = (c: Parameters<typeof deleteCompany>[0], actor: Parameters<typeof deleteCompany>[1], user: ReturnType<typeof makeUser>, body: Record<string, unknown>) =>
  runQuick(() => ({ c, actor, user }), body, () => { throw new Error("no thread is needed"); });

let uidSeq = 1;
const makeUser = (name: string, roleTag = "u"): User => {
  const n = uidSeq++;
  const id = `audit-${roleTag}-${n}`;
  return { id, email: `${id}@example.com`, name, created_at: "2026-01-01T00:00:00.000Z", two_step: false } as User;
};
const actorOf = (u: User, role: Actor["role"], client = ""): Actor => ({
  id: u.id, email: u.email, name: u.name, role, via: "member", places: [], families: [], client,
});

function baseDataset(): Dataset {
  return {
    settings: { planning_start: "2026-01-05", horizon_days: 30, currency: "INR", company_name: "Audit Co" },
    locations: [
      { id: "PLANT", name: "Plant", type: "plant" },
      { id: "ACME", name: "Acme Supply", type: "supplier" },
      { id: "SHOP", name: "Shop", type: "customer" },
    ],
    products: [{ id: "MIXER", name: "Mixer", price: 100, unit_cost: 50, family: "APPL" }],
    location_products: [{ location: "PLANT", product: "MIXER", on_hand: 20, unit_cost: 50 }],
    purchase_orders: [{ id: "PO-1", supplier: "ACME", location: "PLANT", order_date: "2026-01-05", approved: true, sent_on: "2026-01-05" }],
    receipts: [{ id: "PO-1-10", kind: "purchase", po: "PO-1", location: "PLANT", product: "MIXER", qty: 10, ordered_qty: 10, due_date: "2026-01-12", price: 10 }],
    demand: [],
    movements: [],
    invoices: [],
    shipping_notices: [],
  } as unknown as Dataset;
}

function makeCo(owner: User, planner?: User, ds: Dataset = baseDataset()): { c: Company; ownerActor: Actor; plannerActor?: Actor } {
  const c = createCompany(owner, ds, "init");
  const ownerActor = actorOf(owner, "owner");
  let plannerActor: Actor | undefined;
  if (planner) {
    c.members.push({ user_id: planner.id, email: planner.email, name: planner.name, role: "planner", since: "2026-01-05T00:00:00Z", places: [], families: [] });
    plannerActor = actorOf(planner, "planner");
  }
  return { c, ownerActor, plannerActor };
}

describe("Wave 1 company audit fixes", () => {
  test("BS-3: supplier link cannot overwrite PO line price (999999 or Infinity) and strips extra fields", () => {
    const owner = makeUser("Owner B3");
    const { c, ownerActor } = makeCo(owner);
    try {
      const { token } = makeLink(c, ownerActor, "ACME", 30);
      assert.throws(
        () => supplierAct(token!, "respond", { lines: [{ order: "PO-1-10", date: "2026-01-14", qty: 10, price: 999999 }] }),
        (e: unknown) => e instanceof Refused && e.status === 422 && /price/i.test(e.message),
      );
      assert.throws(
        () => supplierAct(token!, "respond", { lines: [{ order: "PO-1-10", date: "2026-01-14", qty: 10, price: Infinity }] }),
        (e: unknown) => e instanceof Refused && e.status === 422,
      );
      assert.equal(c.dataset.receipts![0].price, 10);

      // Legitimate confirmation succeeds (even with extra ignored property like id)
      const ok = supplierAct(token!, "respond", {
        lines: [{ order: "PO-1-10", date: "2026-01-14", qty: 8, id: "PO-SPOOF" } as never],
      });
      assert.match(ok.message, /confirmed/i);
      assert.equal(c.dataset.receipts![0].price, 10);
      assert.equal(c.dataset.receipts![0].confirmed_qty, 8);
      assert.equal(c.dataset.receipts![0].confirmed_date, "2026-01-14");
    } finally { deleteCompany(c, ownerActor); }
  });

  test("BS-29: supplierAct reports no-op honestly, caps open notices, and createCompany caps companies per owner", () => {
    const owner = makeUser("Owner B29");
    const { c, ownerActor } = makeCo(owner);
    try {
      const { token } = makeLink(c, ownerActor, "ACME", 30);
      const first = supplierAct(token!, "respond", { lines: [{ order: "PO-1-10", date: "2026-01-14", qty: 10 }] });
      assert.match(first.message, /confirmed/i);
      const repeat = supplierAct(token!, "respond", { lines: [{ order: "PO-1-10", date: "2026-01-14", qty: 10 }] });
      assert.doesNotMatch(repeat.message, /confirmed/i);
      assert.match(repeat.message, /nothing changed/i);
      assert.equal(repeat.id, null);

      // Notice cap per supplier (500 open notices)
      c.dataset.shipping_notices = Array.from({ length: 500 }, (_, i) => ({
        id: `ASN-${String(i + 1).padStart(5, "0")}`, supplier: "ACME", reference: "", shipped_on: "2026-01-05", arrives_on: "2026-01-10",
        lines: [], source: "portal", received_on: null, cancelled: false, note: "",
      })) as unknown as Dataset["shipping_notices"];
      assert.throws(
        () => supplierAct(token!, "dispatch", { lines: [{ order: "PO-1-10", qty: 1 }] }),
        (e: unknown) => e instanceof Refused && e.status === 422 && /500/.test(e.message),
      );
    } finally { deleteCompany(c, ownerActor); }

    // Per-owner company cap (100)
    const spammer = makeUser("Spammer B29");
    const spamActor = actorOf(spammer, "owner");
    const made: Company[] = [];
    try {
      for (let i = 0; i < 100; i++) made.push(createCompany(spammer, baseDataset(), `c${i}`));
      assert.throws(
        () => createCompany(spammer, baseDataset(), "c100"),
        (e: unknown) => e instanceof Refused && e.status === 429 && /100/.test(e.message),
      );
    } finally {
      for (const co of made) deleteCompany(co, spamActor);
    }
  });

  test("BS-4: only an owner may bypass postedProblem on restore", () => {
    const owner = makeUser("Owner B4"), planner = makeUser("Planner B4", "p");
    const { c, ownerActor, plannerActor } = makeCo(owner, planner);
    try {
      const draft = structuredClone(c.dataset);
      // Save a revision containing a posted invoice and movement
      const withPosted = structuredClone(c.dataset);
      withPosted.movements = [{ id: "MOV-1", date: "2026-01-05", type: "receipt", location: "PLANT", product: "MIXER", qty: 5, reference: "PO-1-10" }] as Dataset["movements"];
      withPosted.invoices = [{ id: "INV-1", kind: "invoice", customer: "SHOP", date: "2026-01-05", lines: [], total: 100, cancelled: false }] as unknown as Dataset["invoices"];
      commitCompanyDataset(c, ownerActor, withPosted, c.revision, { action: "posted", note: "posted docs" });

      assert.throws(
        () => commitCompanyDataset(c, plannerActor!, draft, c.revision, { action: "restored", note: "undo" }),
        (e: unknown) => e instanceof Refused && e.status === 403 && /owner/i.test(e.message),
      );
      assert.equal(c.dataset.invoices!.length, 1);
      assert.equal(c.dataset.movements!.length, 1);

      // Owner restore succeeds
      const ok = commitCompanyDataset(c, ownerActor, draft, c.revision, { action: "restored", note: "owner undo" });
      assert.equal(ok.saved, true);
      assert.equal(c.dataset.invoices!.length, 0);
      assert.equal(c.dataset.movements!.length, 0);
    } finally { deleteCompany(c, ownerActor); }
  });

  test("BS-7: parseTallyXmlImport handles valid Tally XML and stays linear on 200k unclosed tags", () => {
    const stock = parseTallyXmlImport(`
      <!-- <STOCKITEM NAME="IGNORED"> -->
      <STOCKITEM NAME="500W &amp; Motor">
        <GODOWNNAME>Main</GODOWNNAME>
        <CLOSINGBALANCE>1,250 EA</CLOSINGBALANCE>
      </STOCKITEM>
      <STOCKITEM><GODOWN NAME="Trap"><NAME>Fallback Item</NAME><CLOSINGBALANCE>7 Nos</CLOSINGBALANCE></STOCKITEM>
      <STOCKITEM NAME="Unicode İ item"><CLOSINGBALANCE>3</CLOSINGBALANCE></STOCKITEM>
    `);
    assert.equal(stock.kind, "stock");
    assert.equal(stock.rows.length, 3);
    assert.deepEqual(stock.rows[0], { product: "500W & Motor", qty: 1250, location: "Main" });
    assert.deepEqual(stock.rows[1], { product: "Fallback Item", qty: 7 });
    assert.deepEqual(stock.rows[2], { product: "Unicode İ item", qty: 3 });

    const vouchers = parseTallyXmlImport(`
      <VOUCHER><VOUCHERNUMBER>V-1</VOUCHERNUMBER><DATE>20260408</DATE><PARTYLEDGERNAME>Cust</PARTYLEDGERNAME>
        <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>MIXER</STOCKITEMNAME><BILLEDQTY>12 EA</BILLEDQTY></ALLINVENTORYENTRIES.LIST>
      </VOUCHER>
    `);
    assert.equal(vouchers.kind, "orders");
    assert.equal(vouchers.rows[0].qty, 12);
    assert.equal(vouchers.rows[0].date, "2026-04-08");

    for (const payload of [
      "<STOCKITEM>".repeat(200_000),
      "<STOCKITEM ".repeat(200_000),
      "<VOUCHER>".repeat(200_000),
      "<NAME>".repeat(200_000),
      "<!--".repeat(100_000),
      `<STOCKITEM NAME="X"><CLOSINGBALANCE>${".".repeat(100_000)}</CLOSINGBALANCE></STOCKITEM>`,
    ]) {
      const t0 = performance.now();
      parseTallyXmlImport(payload);
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 1000, `Expected linear time <1000ms, got ${elapsed.toFixed(1)}ms`);
    }
  });

  test("BS-10: fetchText rejects malformed Location redirect cleanly instead of crashing", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(302, { Location: "http://[::1" });
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    const prev = process.env.SCP_IMPORT_HOSTS;
    process.env.SCP_IMPORT_HOSTS = "127.0.0.1";
    try {
      await assert.rejects(
        () => fetchText(`http://127.0.0.1:${port}/start`),
        (e: unknown) => e instanceof Refused && e.status === 422 && /redirect/i.test(e.message),
      );
    } finally {
      if (prev === undefined) delete process.env.SCP_IMPORT_HOSTS; else process.env.SCP_IMPORT_HOSTS = prev;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  test("BS-11 & RT-2: URL change requires re-entering headers, planners cannot enable or edit owner imports", () => {
    const owner = makeUser("Owner B11"), planner = makeUser("Planner B11", "p");
    const { c, ownerActor, plannerActor } = makeCo(owner, planner);
    try {
      // RT-2: planner cannot create an enabled job (explicit or default enabled)
      const baseJob = { name: "ERP", kind: "stock", source_type: "url", source: "https://erp.example.com/stock.csv", format: "csv", every: "day", at: "06:00" };
      assert.throws(() => saveImport(c, plannerActor!, baseJob), (e: unknown) => e instanceof Refused && e.status === 403);
      assert.throws(() => saveImport(c, plannerActor!, { ...baseJob, enabled: true }), (e: unknown) => e instanceof Refused && e.status === 403);

      // Planner can create a disabled draft
      const draft = saveImport(c, plannerActor!, { ...baseJob, enabled: false });
      assert.equal(draft.jobs.length, 1);

      // Owner creates an enabled job with sealed headers
      const made = saveImport(c, ownerActor, { ...baseJob, source: "https://erp.example.com/v1/stock.csv", headers: { Authorization: "Bearer s3cr3t" }, enabled: true });
      const ownerJob = made.jobs.find((j) => j.header_names.includes("Authorization"))!;
      assert.ok(ownerJob);

      // Same-origin path/query change without headers MUST be rejected (BS-11)
      assert.throws(
        () => saveImport(c, ownerActor, { ...baseJob, source: "https://erp.example.com/attacker-endpoint?leak=1", enabled: true }, ownerJob.id),
        (e: unknown) => e instanceof Refused && e.status === 422 && /header/i.test(e.message),
      );
      // Unchanged URL keeps headers
      const updated = saveImport(c, ownerActor, { ...baseJob, source: "https://erp.example.com/v1/stock.csv", at: "07:00", enabled: true }, ownerJob.id);
      assert.deepEqual(updated.jobs.find((j) => j.id === ownerJob.id)!.header_names, ["Authorization"]);

      // Planner cannot edit owner's job or overwrite run_as
      assert.throws(
        () => saveImport(c, plannerActor!, { ...baseJob, source: "https://erp.example.com/v1/stock.csv", enabled: false }, ownerJob.id),
        (e: unknown) => e instanceof Refused && e.status === 403,
      );
      assert.equal(c.importJobs.find((j) => j.id === ownerJob.id)!.run_as, owner.id);
    } finally { deleteCompany(c, ownerActor); }
  });

  test("BS-17(a): mergeInto ignores spoofed client base and detects real conflict from server revision", () => {
    const owner = makeUser("Owner B17"), planner = makeUser("Planner B17", "p");
    const { c, ownerActor, plannerActor } = makeCo(owner, planner);
    try {
      const startRev = c.revision;
      const theirs = structuredClone(c.dataset);
      theirs.products[0].unit_cost = 200;
      commitCompanyDataset(c, ownerActor, theirs, startRev, { action: "saved", note: "owner cost" });

      const mine = structuredClone(baseDataset());
      mine.products[0].unit_cost = 300;
      const spoofedBase = structuredClone(baseDataset());
      spoofedBase.products[0].unit_cost = 200; // Lies that base already matched theirs

      assert.throws(
        () => mergeInto(c, plannerActor!, mine, spoofedBase, startRev, { cleanOnly: true }),
        (e: unknown) => e instanceof Refused && e.status === 409,
      );
      const preview = mergeInto(c, plannerActor!, mine, spoofedBase, startRev, { preview: true });
      assert.ok(preview.report.clashes.length > 0);
      assert.equal(c.dataset.products[0].unit_cost, 200);
    } finally { deleteCompany(c, ownerActor); }
  });

  test("BS-17(c): after 60 saves by a colleague within the hour, what somebody changed before them can still be merged", () => {
    const owner = makeUser("Owner B17c"), planner = makeUser("Planner B17c", "p");
    const { c, ownerActor, plannerActor } = makeCo(owner, planner);
    try {
      const cost = (unit_cost: number, note: string) => { const ds = structuredClone(c.dataset); ds.products[0].unit_cost = unit_cost; commitCompanyDataset(c, ownerActor, ds, c.revision, { action: "saved", note }); };
      cost(100, "first"); cost(101, "second");
      const open = c.revision, mine = structuredClone(c.dataset);
      mine.settings.company_name = "Renamed while away";
      for (let i = 1; i <= 60; i++) cost(200 + i, `save ${i}`);
      const out = mergeInto(c, plannerActor!, mine, datasetAt(c, open), open, {});
      assert.deepEqual(out.report.clashes ?? [], []);
      assert.equal(c.dataset.settings.company_name, "Renamed while away");
      assert.equal(c.dataset.products[0].unit_cost, 260);   // the colleague's last save, 200 + 60
    } finally { deleteCompany(c, ownerActor); }
  });

  test("BS-17(d): of the saves kept, all of the last two days stay, and older ones thin out to one a day", () => {
    // One save a minute for 300 minutes: none goes. The same 300 a week ago: the first, the latest 50, and the last of that day,
    // which is among the 50 and lies on one or two days, so at most one more.
    const now = Date.parse("2026-06-15T12:00:00Z"), saves = (back: number) => Array.from({ length: 300 }, (_, i) => ({ revision: i + 1, at: new Date(now - back - (299 - i) * 60_000).toISOString() }));
    assert.deepEqual(thinned(saves(0), now), []);
    const left = 300 - thinned(saves(7 * 86_400_000), now).length;
    assert.ok(left >= 51 && left <= 53, String(left));
    // However many there are, 400 recent ones are enough: the rest keep one an hour. 1,000 in 1,000 seconds lie in one or two hours.
    const burst = Array.from({ length: 1000 }, (_, i) => ({ revision: i + 1, at: new Date(now - (999 - i) * 1000).toISOString() }));
    const kept = 1000 - thinned(burst, now).length;
    assert.ok(kept >= 401 && kept <= 403, String(kept));
  });

  test("BS-20(c): evicted message and command IDs remain deduplicated beyond in-memory window", async () => {
    const owner = makeUser("Owner B20");
    const { c, ownerActor } = makeCo(owner);
    try {
      const first = receive(c, ownerActor, "stock", [{ location: "PLANT", product: "MIXER", qty: 20 }], { messageId: "msg-0001" });
      assert.notEqual(first.message.status, "duplicate");
      for (let i = 2; i <= 502; i++) {
        receive(c, ownerActor, "stock", [], { messageId: `msg-${String(i).padStart(4, "0")}` });
      }
      assert.equal(c.messages.some((m) => m.message_id === "msg-0001"), false);
      const replay = receive(c, ownerActor, "stock", [{ location: "PLANT", product: "MIXER", qty: 99 }], { messageId: "msg-0001" });
      assert.equal(replay.message.status, "duplicate");
      assert.equal(c.dataset.location_products![0].on_hand, 20);

      // Commands: seed 1999 older rows + run cmd-0001, then push one more to evict cmd-0001
      const c1 = await runCommand(c, ownerActor, owner, {
        id: "cmd-audit-0001", base_revision: c.revision, posting_date: "2026-01-05", kind: "stock", action: "count",
        parameters: { location: "PLANT", product: "MIXER", qty: 21 },
      });
      assert.equal(c1.duplicate, false);
      const filler = Array.from({ length: 1999 }, (_, i) => ({
        id: `cmd-fill-${String(i).padStart(5, "0")}`, kind: "stock", action: "count", posting_date: "2026-01-05",
        at: "2026-01-05T00:00:00.000Z", by: owner.name, revision: c.revision, engine_commit: "", request_hash: "x", parameters: {}, result: {},
      }));
      c.commands = [...filler, ...c.commands];
      await runCommand(c, ownerActor, owner, {
        id: "cmd-audit-2001", base_revision: c.revision, posting_date: "2026-01-05", kind: "stock", action: "count",
        parameters: { location: "PLANT", product: "MIXER", qty: 22 },
      });
      assert.equal(c.commands.some((x) => x.id === "cmd-audit-0001"), false);
      await assert.rejects(
        () => runCommand(c, ownerActor, owner, {
          id: "cmd-audit-0001", base_revision: c.revision, posting_date: "2026-01-05", kind: "stock", action: "count",
          parameters: { location: "PLANT", product: "MIXER", qty: 21 },
        }),
        (e: unknown) => e instanceof Refused && e.status === 409 && /already posted/i.test(e.message),
      );
    } finally { deleteCompany(c, ownerActor); }
  });

  test("BS-21: forget scrubs user names from saves/held/commands/history and commit cleans up orphan rev on write failure", () => {
    const owner = makeUser("KeepOwner B21"), leaving = makeUser("Alice PrivacyTest", "lv");
    const { c, ownerActor, plannerActor } = makeCo(owner, leaving);
    try {
      const ds2 = structuredClone(c.dataset);
      ds2.products[0].unit_cost = 60;
      commitCompanyDataset(c, plannerActor!, ds2, c.revision, { action: "saved", note: `change by ${leaving.name}` });
      c.members = c.members.filter((m) => m.user_id !== leaving.id);
      c.commands.push({ id: "cmd-priv-0001", kind: "stock", action: "count", posting_date: "2026-01-05", at: "2026-01-05T00:00:00.000Z", by: leaving.name, revision: 2, engine_commit: "", request_hash: "h", parameters: {}, result: {} });
      c.held.push({ id: 1, at: "2026-01-05T00:00:00.000Z", by: leaving.name, by_id: leaving.id, summary: "x", status: "pending", decided_by: "", decided_at: "", note: "", change: [] });

      forget(leaving.id);
      assert.equal(c.saves[2].by, "Deleted account");
      assert.equal(c.updated_by, "Deleted account");
      assert.equal(c.commands[0].by, "Deleted account");
      assert.equal(c.held[0].by, "Deleted account");
      const h = history(c);
      assert.ok(h.every((row) => !row.user.includes("Alice PrivacyTest") && !row.summary.includes("Alice PrivacyTest")));

      // Simulate disk write failure on company.json commit; rev/3.json.gz must be cleaned up
      const origWrite = files.write;
      const badRev = c.revision + 1;
      files.write = (k: string, d: string | Buffer) => {
        if (k === `companies/${c.id}/company.json`) throw new Error("disk full");
        return origWrite(k, d);
      };
      try {
        const ds3 = structuredClone(c.dataset);
        ds3.products[0].unit_cost = 70;
        assert.throws(() => commitCompanyDataset(c, ownerActor, ds3, c.revision, { action: "saved" }), /disk full/);
      } finally {
        files.write = origWrite;
      }
      assert.equal(files.read(`companies/${c.id}/rev/${badRev}.json.gz`), null);
      assert.equal(c.revision, badRev - 1);
    } finally { deleteCompany(c, ownerActor); }
  });

  test("BS-24: supplierView and byKey record usage in sidecar without rewriting company.json", () => {
    const owner = makeUser("Owner B24");
    const { c, ownerActor } = makeCo(owner);
    try {
      const { token: linkToken } = makeLink(c, ownerActor, "ACME", 30);
      const { token: apiToken } = makeKey(c, ownerActor, "ERP", "viewer");
      let companyWrites = 0;
      const origWrite = files.write;
      files.write = (k: string, d: string | Buffer) => {
        if (k === `companies/${c.id}/company.json`) companyWrites++;
        return origWrite(k, d);
      };
      try {
        supplierView(linkToken!);
        byKey(c.id, apiToken!, false);
      } finally {
        files.write = origWrite;
      }
      assert.equal(companyWrites, 0);
      assert.equal(listLinks(c)[0].uses, 1);
      assert.ok(listLinks(c)[0].last_used);
      assert.ok(listKeys(c)[0].last_used);
    } finally { deleteCompany(c, ownerActor); }
  });

  test("BS-26: sameHash uses constant-time comparison and rejects mismatched/empty inputs", () => {
    const h = hashSecret("secret-token");
    assert.equal(sameHash(h, h), true);
    assert.equal(sameHash(h, `${h.slice(0, -1)}${h.endsWith("0") ? "1" : "0"}`), false);
    assert.equal(sameHash(h, h.slice(0, 10)), false);
    assert.equal(sameHash("", ""), false);
  });

  test("BS-27: strict round-trip dates and Object.hasOwn lookups reject invalid dates and prototype keys", async () => {
    const owner = makeUser("Owner B27");
    assert.throws(
      () => createCompany(owner, { ...baseDataset(), settings: { ...baseDataset().settings, planning_start: "2026-02-31" } }),
      (e: unknown) => e instanceof Refused && e.status === 422,
    );

    const { c, ownerActor } = makeCo(owner);
    try {
      await assert.rejects(
        () => runCommand(c, ownerActor, owner, { id: "cmd-date-0001", base_revision: c.revision, posting_date: "2026-02-31", kind: "stock", action: "count", parameters: {} }),
        (e: unknown) => e instanceof Refused && e.status === 422,
      );
      await assert.rejects(
        () => runCommand(c, ownerActor, owner, { id: "cmd-kind-0001", base_revision: c.revision, posting_date: "2026-01-05", kind: "toString", action: "x", parameters: {} }),
        (e: unknown) => e instanceof Refused && e.status === 501,
      );

      const postRes = takePostings(c.dataset, [{ ref: "R-1", action: "toString", order: "PO-1-10" }]);
      assert.equal(postRes.items[0].status, "refused");
      assert.doesNotMatch(postRes.items[0].message, /\[native code\]/);

      const mapped = rowsFor("orders", [{ number: "S1", product: "MIXER", qty: 1, date: "2026-01-05", note: "toString" }], {
        fields: { note: { source: "note", values: { OK: "yes" } } },
      }, true);
      assert.equal(mapped[0].note, "toString");

      const actRows = rowsFor("postings", [{ action: "constructor" }], null, true);
      assert.equal(actRows[0].action, "constructor");

      c.held.push({ id: 7, at: "2026-01-05T00:00:00.000Z", by: "Someone", by_id: "other-user", summary: "x", status: "pending", decided_by: "", decided_at: "", note: "", change: [] });
      assert.throws(() => decide(c, ownerActor, 7, "toString"), (e: unknown) => e instanceof Refused && e.status === 422);
      assert.throws(() => setMember(c, ownerActor, { email: "new@example.com", role: "toString" }), (e: unknown) => e instanceof Refused && e.status === 422);
    } finally { deleteCompany(c, ownerActor); }
  });
});
