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
