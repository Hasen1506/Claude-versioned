import assert from "node:assert/strict";
import { test } from "node:test";
import { changed } from "../../scp/web/src/api/client.ts";
import type { Dataset } from "../../scp/web/src/api/types.ts";

const company = { settings: { company_name: "Kept" }, products: [{ id: "A" }] } as unknown as Dataset;

test("An action the server refuses never replaces the company on screen: the reason is given instead", () => {
  assert.throws(() => changed(company, { dataset: null, patch: null, report: { ok: false, message: "INV-1 has a payment on it." } } as never), /Nothing was changed\. INV-1 has a payment on it\./);
  assert.throws(() => changed(company, { dataset: null, report: { applied: [], skipped: { schedule: "No machine is free." } } } as never), /No machine is free/);
  assert.throws(() => changed(company, { dataset: null } as never), /did not say why/);
});

test("An action that worked brings the changed company", () => {
  const next = { ...company, products: [{ id: "A" }, { id: "B" }] } as unknown as Dataset;
  assert.equal(changed(company, { dataset: next } as never).dataset, next);
  const patched = changed(company, { patch: { v: 1, set: { products: next.products }, lists: {}, sizes: {} } } as never).dataset;
  assert.equal(patched.products!.length, 2);
  assert.equal(patched.settings.company_name, "Kept");
});
