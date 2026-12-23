import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples";
import { clearEngineCache, getEngineCacheStats, memoizeEngine } from "../server/engine/cache";
import { runPlan } from "../server/engine/core";
import { runForecast } from "../server/engine/forecast";
import { generateScaleDataset } from "./scale";

test("the engine cache answers again for the same content and recalculates after any edit", () => {
  clearEngineCache();
  const base = getExample("pharma_cold_chain")!;
  let calls = 0;
  const run = (ds: typeof base) => memoizeEngine("probe", ds, "", () => ({ n: ++calls }));
  assert.equal(run(base).n, 1);
  assert.equal(run(structuredClone(base)).n, 1); // same content, another object
  run(base).n = 99; // a caller's edit of an answer stays with the caller
  assert.equal(run(base).n, 1);
  base.demand![0].qty += 1; // edited in place
  assert.equal(run(base).n, 2);
  (base as { promising?: object }).promising = { ctp: false }; // a field no list of dependencies would name
  assert.equal(run(base).n, 3);
  assert.equal(getEngineCacheStats().hits, 3);
  assert.equal(runForecast(base).ok, true);
  assert.equal(runPlan(base).ok, true);
});

test("a company with 1,000 products is planned whole, within a few seconds", () => {
  const big = generateScaleDataset(1000), t0 = performance.now(), plan = runPlan(big, false), ms = performance.now() - t0;
  assert.equal(big.products.length, 1010); // 1000 finished + 10 raw
  assert.equal(plan.ok, true);
  assert.ok((plan.orders ?? []).length >= 1000, `${(plan.orders ?? []).length} planned orders`);
  assert.ok(ms < 10_000, `${ms.toFixed(0)} ms`);
});
