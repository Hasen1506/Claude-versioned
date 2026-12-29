/** What a request asks for is done or refused: never answered with something else, and never dropped without a word. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Person, start, stop } from "./app.ts";
import { plant } from "./plant.ts";

let owner: Person, id: string;
before(async () => { await start(); owner = await Person.new("Asker"); id = await owner.company(plant()); });
after(stop);
const at = () => ({ "x-company": id });

test("an export that doesn't exist is refused with the ones that do; it is not the journal under another name", async () => {
  for (const format of ["gstr1_csv", "einvoice_json", "pdf", "toString"]) {
    const r = await owner.do("POST", `/api/accounting/export?format=${format}`, plant());
    assert.equal(r.status, 422, format);
    assert.match(r.body.detail, new RegExp(`no export "${format}".*csv, csv_bank_detail, tally, tally_bank_detail, gstr1 or einvoice`));
    assert.equal(r.body.text, undefined);
  }
});

test("every export named there is made, and none named is the journal", async () => {
  const get = async (q: string) => (await owner.do("POST", `/api/accounting/export${q}`, plant())).body;
  const names: Record<string, string> = {};
  for (const format of ["csv", "csv_bank_detail", "tally", "tally_bank_detail", "gstr1"]) {
    const out = await get(`?format=${format}`);
    assert.ok(out.name && typeof out.text === "string", `${format}: ${JSON.stringify(out).slice(0, 200)}`);
    names[format] = out.name;
  }
  assert.equal(new Set(Object.values(names)).size, 5, JSON.stringify(names));
  assert.deepEqual([(await get("")).name, (await get("?format=")).name, (await get("?format=CSV")).name], [names.csv, names.csv, names.csv]);
});

test("what stands beside a company named by $ref is refused with the way to send it, not dropped", async () => {
  const { meta } = await owner.open(id), $ref = { revision: meta.revision }, order = { location: "SHOP", product: "MIXER", qty: 5, date: "2026-01-30" };
  for (const path of ["/api/plan", "/api/promise/check", "/api/versions"]) {
    const r = await owner.do("POST", path, { $ref, order, name: "x" }, at());
    assert.equal(r.status, 422, path);
    assert.match(r.body.detail, /^order, name can't stand beside \$ref\. Send \{"dataset"/);
  }
  assert.equal((await owner.do("POST", "/api/plan", { $ref }, at())).status, 200);
  // the way it says works, and what stands next to the company is used
  const taken = await owner.do("POST", "/api/orders/sales", { dataset: { $ref }, action: "accept", order }, at());
  assert.equal(taken.status, 200);
  assert.match(JSON.stringify(taken.body.patch ?? taken.body.dataset), /"qty":5,"date":"2026-01-30"|"date":"2026-01-30","qty":5|"qty":5.*2026-01-30/);
});
