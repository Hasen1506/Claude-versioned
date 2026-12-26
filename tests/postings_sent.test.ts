/** What the page says about a posting reaches the server, whichever fields it filled in. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { api, type PostExtra } from "../scp/web/src/api/client.ts";
import type { Dataset } from "../scp/web/src/api/types";

test("84: everything typed for a posting is sent, in any combination", async () => {
  const all: PostExtra = { order: "PO-1-10", qty: 28, date: "2026-12-21", final: true, over_reason: "Bala agreed", usage: [{ product: "NUT", qty: 1 }], counts: [{ location: "P", product: "NUT", qty: 3 }], note: "n", ship_from: "W",
    batch: "B1", expires_on: "2027-01-01", supplier_batch: "S1", serials: ["1"], stock_type: "quality", to_type: "blocked", location: "P", product: "NUT", movement: "GM-1", doc: "PI-1", nodes: [{ location: "P", product: "NUT" }],
    block: false, book_basis: "at_count", uncounted_zero: true, classes: ["A"], review_reason: "seen" };
  const real = globalThis.fetch;
  let seed = 5, sent: Record<string, unknown> = {};
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  globalThis.fetch = (async (_url: string, init: { body: string }) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ patch: null, dataset: sent.dataset, report: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } }); }) as never;
  try {
    for (let n = 0; n < 60; n++) {
      const extra = Object.fromEntries(Object.entries(all).filter(() => n === 0 || rnd() < 0.5));
      await api.postActual({ settings: {}, movements: [] } as unknown as Dataset, "receive", extra);
      for (const [k, v] of Object.entries(extra)) assert.deepEqual(sent[k], v, k);
      assert.equal(sent.action, "receive");
    }
  } finally { globalThis.fetch = real; }
});
