import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { getExample } from "../server/examples";
import { clearEngineCache, getEngineCacheStats, memoizeEngine } from "../server/engine/cache";
import { runPlan } from "../server/engine/core";
import { runForecast } from "../server/engine/forecast";
import { generateScaleDataset, solverPool } from "../server/engine/scalePool";
import { createHttpServer } from "../server";

test("Phase 8.1: Incremental Dependency-DAG cache keeps forecast & plan hot when unrelated domains change", () => {
  clearEngineCache();
  const base = getExample("pharma_cold_chain")!;

  const fc1 = runForecast(base);
  assert.equal(fc1.ok, true);
  const plan1 = runPlan(base);
  assert.equal(plan1.ok, true);
  const before = getEngineCacheStats();

  // Mutate ONLY warehouse bins & carriers (unrelated to forecast and plan DAG dependencies)
  const mutated = structuredClone(base);
  mutated.bins = [...(mutated.bins ?? []), { id: "NEW-BIN-99", location: "DC-NJ-COLD", storage_type: "COLD-2-8", walk: 99, max_qty: 200 } as never];
  mutated.carriers = [...(mutated.carriers ?? []), { id: "CAR-NEW", name: "Express Cold", rates: [] } as never];

  // Re-run forecast & plan on mutated clone — both must HIT the DAG slice cache!
  const fc2 = runForecast(mutated);
  const plan2 = runPlan(mutated);
  assert.equal(fc2.ok, true);
  assert.equal(plan2.ok, true);

  const after = getEngineCacheStats();
  assert.ok(after.hits > before.hits, `Expected DAG cache hit increase (before=${before.hits}, after=${after.hits})`);
  assert.ok(after.dag_bypasses >= 2, `Expected >=2 DAG bypasses, got ${after.dag_bypasses}`);
  // Verify warehouse namespace DOES miss when bins changed
  let whCalls = 0;
  memoizeEngine("warehouse", base, "DC-NJ-COLD", () => ++whCalls);
  memoizeEngine("warehouse", mutated, "DC-NJ-COLD", () => ++whCalls);
  assert.equal(whCalls, 2, "Warehouse cache must invalidate when bins change");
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

test("Phase 8.2: Real-Time WebSocket server syncs live planner presence & idempotent edit broadcasts across 2 rooms", async () => {
  const server = createHttpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `ws://127.0.0.1:${port}/ws/collab`;

  const openWs = () =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });

  const nextMsg = (ws: WebSocket, predicate: (m: Record<string, unknown>) => boolean) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket message timeout")), 4000);
      const onMsg = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve(msg);
        }
      };
      ws.on("message", onMsg);
    });

  const wsA = await openWs();
  const wsB = await openWs();
  try {
    const waitTwoPeers = nextMsg(wsA, (m) => m.type === "presence:state" && Array.isArray(m.peers) && m.peers.length === 2);
    wsA.send(JSON.stringify({ type: "join", room: "co:test-room", clientId: "alice", name: "Alice", page: "demand" }));
    wsB.send(JSON.stringify({ type: "join", room: "co:test-room", clientId: "bob", name: "Bob", page: "plan" }));
    const presence = await waitTwoPeers;
    assert.equal((presence.peers as unknown[]).length, 2);

    // Broadcast dataset edit from Alice -> Bob receives it once even if duplicated
    const waitEdit = nextMsg(wsB, (m) => m.type === "dataset:updated" && m.eventId === "evt-1");
    wsA.send(JSON.stringify({ type: "dataset:updated", eventId: "evt-1", byName: "Alice", summary: "Updated Q4 promo lift" }));
    wsA.send(JSON.stringify({ type: "dataset:updated", eventId: "evt-1", byName: "Alice", summary: "Duplicate ignored" }));
    const edit = await waitEdit;
    assert.equal(edit.byName, "Alice");
    assert.equal(edit.summary, "Updated Q4 promo lift");
  } finally {
    wsA.close();
    wsB.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
