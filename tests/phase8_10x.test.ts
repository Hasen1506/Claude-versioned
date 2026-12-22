import test from "node:test";
import assert from "node:assert/strict";
import { getExample } from "../server/examples";
import { clearEngineCache, getEngineCacheStats, memoizeEngine } from "../server/engine/cache";
import { runPlan } from "../server/engine/core";
import { runForecast } from "../server/engine/forecast";
import { generateScaleDataset, solverPool } from "../server/engine/scalePool";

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

test("Phase 8.1: Enterprise 1,000-SKU scale benchmark solves cleanly via AsyncSolverPool", async () => {
  const big = generateScaleDataset(1000);
  assert.equal(big.products.length, 1010); // 1000 finished + 10 raw

  const t0 = performance.now();
  const [resA, resB] = await Promise.all([
    solverPool.enqueue("scale-plan-1", () => runPlan(big, false)),
    solverPool.enqueue("scale-plan-2", () => runPlan(big, false)),
  ]);
  const elapsedMs = performance.now() - t0;

  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.ok((resA.orders ?? []).length >= 1000, `Expected >=1000 planned orders, got ${(resA.orders ?? []).length}`);
  assert.ok(elapsedMs < 10000, `1,000-SKU dual solve took too long: ${elapsedMs.toFixed(0)}ms`);
  assert.ok(solverPool.stats().completed >= 2);
});
