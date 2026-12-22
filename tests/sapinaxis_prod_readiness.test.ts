import assert from "node:assert/strict";
import test from "node:test";
import { listExamples, getExample } from "../server/examples.ts";
import { fetchText } from "../server/company/messages.ts";
import { postActual } from "../server/engine/execution.ts";
import { createQmLot, recordQmDecision } from "../server/engine/quality.ts";
import { runPlan } from "../server/engine/core.ts";
import { runSchedule } from "../server/engine/schedule.ts";
import { runSop } from "../server/engine/sop.ts";
import { buildVerticalsHub } from "../server/engine/verticals.ts";
import { runValuation } from "../server/engine/analytics.ts";
import { buildAccountingView } from "../server/engine/commercial.ts";
import { runPromise, runInventory } from "../server/engine/planning.ts";
import type { Dataset } from "../server/types.ts";

function findNonFinite(val: unknown, path = "$"): string[] {
  const out: string[] = [];
  if (typeof val === "number" && !Number.isFinite(val)) {
    out.push(`${path}=${String(val)}`);
    return out;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      out.push(...findNonFinite(val[i], `${path}[${i}]`));
      if (out.length >= 5) break;
    }
  } else if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out.push(...findNonFinite(v, `${path}.${k}`));
      if (out.length >= 5) break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Adversarial Dataset Fuzzer — 0 crashes & 0 NaN/Infinity across engines
// ---------------------------------------------------------------------------
test("Prod Readiness 1: Adversarial pathological datasets never crash or emit NaN/Infinity", () => {
  const pathological: Record<string, Dataset> = {
    empty: {
      settings: { planning_start: "2026-06-01", horizon_days: 30, currency: "USD" },
    } as Dataset,
    zero_everything: {
      settings: { planning_start: "2026-06-01", horizon_days: 0, currency: "INR" },
      locations: [{ id: "L1", name: "Loc 1", type: "plant" }],
      products: [{ id: "P1", name: "Prod 1", type: "FG", price: 0, standard_cost: 0 }],
      location_products: [{ location: "L1", product: "P1", on_hand: 0 }],
      demand: [{ id: "D1", kind: "sales_order", location: "L1", product: "P1", date: "2026-06-02", qty: 0 }],
    } as Dataset,
    circular_bom: {
      settings: { planning_start: "2026-06-01", horizon_days: 30, currency: "USD" },
      locations: [{ id: "P1", name: "Plant", type: "plant" }],
      products: [
        { id: "A", name: "Part A", type: "FG", price: 100, standard_cost: 50 },
        { id: "B", name: "Part B", type: "SFG", price: 60, standard_cost: 30 },
      ],
      location_products: [
        { location: "P1", product: "A", on_hand: 0 },
        { location: "P1", product: "B", on_hand: 0 },
      ],
      production_sources: [
        { id: "PS-A", location: "P1", product: "A", lead_time_days: 2, components: [{ product: "B", qty: 1 }] },
        { id: "PS-B", location: "P1", product: "B", lead_time_days: 2, components: [{ product: "A", qty: 1 }] },
      ],
      demand: [{ id: "SO-1", kind: "sales_order", location: "P1", product: "A", date: "2026-06-10", qty: 20 }],
    } as unknown as Dataset,
    negative_and_weird: {
      settings: { planning_start: "2026-06-01", horizon_days: 30, currency: "USD" },
      locations: [{ id: "P1", name: "Plant", type: "plant" }],
      products: [{ id: "X1", name: "Item", type: "FG" }],
      location_products: [{ location: "P1", product: "X1", on_hand: -50 }],
      demand: [{ id: "D1", kind: "sales_order", location: "P1", product: "X1", date: "2026-06-05", qty: -10 }],
      lanes: [{ origin: "P1", destination: "P1", modes: [{}] }],
      batches: [{}],
    } as unknown as Dataset,
    overloaded_zero_cap: {
      settings: { planning_start: "2026-06-01", horizon_days: 30, currency: "USD" },
      locations: [{ id: "P1", name: "Plant", type: "plant" }],
      products: [{ id: "X1", name: "Item", type: "FG", price: 100, standard_cost: 60 }],
      location_products: [{ location: "P1", product: "X1", on_hand: 0 }],
      resources: [{ id: "R1", location: "P1", capacity_per_day: 0 }],
      production_sources: [{ id: "PS1", location: "P1", product: "X1", resource: "R1", rate_per_hour: 1 }],
      demand: [{ id: "D1", kind: "sales_order", location: "P1", product: "X1", date: "2026-06-05", qty: 500 }],
    } as unknown as Dataset,
  };

  for (const [name, ds] of Object.entries(pathological)) {
    const outputs = [
      ["plan", runPlan(ds)],
      ["sop", runSop(ds)],
      ["schedule", runSchedule(ds)],
      ["promise", runPromise(ds, "entry")],
      ["inventory", runInventory(ds)],
      ["valuation", runValuation(ds)],
      ["accounting", buildAccountingView(ds)],
      ["verticals", buildVerticalsHub(ds)],
    ] as const;

    for (const [eng, res] of outputs) {
      assert.ok(res && typeof res === "object", `${name}/${eng} must return an object`);
      const bad = findNonFinite(res);
      assert.deepEqual(bad, [], `${name}/${eng} emitted non-finite values: ${bad.join(", ")}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Execution (postActual) & QM (recordQmDecision) Conservation & Boundaries
// ---------------------------------------------------------------------------
test("Prod Readiness 2: postActual rejects non-positive qty, over-delivery, short stock, and double reversal", () => {
  const ds = JSON.parse(JSON.stringify(getExample("chennai_port_pumps")!)) as Dataset;
  // Add a clean test sales order and known stock at P1
  const fg = ds.products!.find((p) => p.type === "FG")!;
  const plant = ds.locations!.find((l) => l.type === "plant")!;
  const cust = ds.locations!.find((l) => l.type === "customer") ?? plant;

  let lp = ds.location_products!.find((x) => x.location === plant.id && x.product === fg.id);
  if (!lp) {
    lp = { location: plant.id, product: fg.id, on_hand: 10 } as NonNullable<Dataset["location_products"]>[number];
    ds.location_products!.push(lp);
  } else {
    lp.on_hand = 10;
  }

  ds.demand!.push({
    id: "SO-BOUND-1",
    kind: "sales_order",
    location: cust.id,
    product: fg.id,
    date: ds.settings!.planning_start,
    qty: 20,
    price: fg.price ?? 100,
  } as NonNullable<Dataset["demand"]>[number]);

  // 1. Zero and negative quantities rejected
  assert.equal(postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: 0, ship_from: plant.id }).report.ok, false);
  assert.equal(postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: -5, ship_from: plant.id }).report.ok, false);
  assert.equal(postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: Number.NaN, ship_from: plant.id }).report.ok, false);
  assert.equal(postActual(ds, { action: "scrap", location: plant.id, product: fg.id, qty: -3 }).report.ok, false);

  // 2. Over-order delivery rejected (> 20 open)
  assert.equal(postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: 25, ship_from: plant.id }).report.ok, false);

  // 3. Short-stock delivery rejected (avail=10, requested=15)
  const shortRes = postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: 15, ship_from: plant.id });
  assert.equal(shortRes.report.ok, false);
  assert.ok(shortRes.report.short_orders.some((s) => s.order === "SO-BOUND-1"));

  // 4. Valid partial delivery succeeds (8 <= 10 avail and <= 20 open)
  const okDel = postActual(ds, { action: "deliver", order: "SO-BOUND-1", qty: 8, ship_from: plant.id });
  assert.equal(okDel.report.ok, true);
  const ds2 = okDel.dataset!;
  const afterStock = ds2.location_products!.find((x) => x.location === plant.id && x.product === fg.id)!.on_hand;
  assert.equal(afterStock, 2);

  // 5. Reversing once succeeds and restores stock; reversing the same movement twice is rejected
  const movId = okDel.report.movements[0];
  const rev1 = postActual(ds2, { action: "reverse", movement: movId });
  assert.equal(rev1.report.ok, true);
  const ds3 = rev1.dataset!;
  assert.equal(ds3.location_products!.find((x) => x.location === plant.id && x.product === fg.id)!.on_hand, 10);

  const rev2 = postActual(ds3, { action: "reverse", movement: movId });
  assert.equal(rev2.report.ok, false, "Double reversal of the same movement must be rejected");
});

test("Prod Readiness 3: QM lot creation and usage decisions enforce finite non-negative conservation and closed-lot guard", () => {
  const ds = JSON.parse(JSON.stringify(getExample("chennai_port_pumps")!)) as Dataset;
  const fg = ds.products!.find((p) => p.type === "FG")!;
  const plant = ds.locations!.find((l) => l.type === "plant")!;

  assert.equal(createQmLot(ds, { location: plant.id, product: fg.id, qty: Number.POSITIVE_INFINITY }).ok, false);
  const created = createQmLot(ds, { location: plant.id, product: fg.id, qty: 10, add_stock: true });
  assert.equal(created.ok, true);
  const lotId = created.lot!.id;

  // Negative split rejected
  assert.equal(recordQmDecision(created.dataset, { lot_id: lotId, pass_qty: -2, scrap_qty: 5 }).ok, false);
  // Exceeding remaining rejected
  assert.equal(recordQmDecision(created.dataset, { lot_id: lotId, pass_qty: 8, scrap_qty: 5 }).ok, false);
  // Exact split closes lot
  const closed = recordQmDecision(created.dataset, { lot_id: lotId, pass_qty: 7, scrap_qty: 3 });
  assert.equal(closed.ok, true);
  assert.equal(closed.lot!.status, "closed");
  // Second decision on closed lot rejected
  const second = recordQmDecision(closed.dataset, { lot_id: lotId, pass_qty: 1 });
  assert.equal(second.ok, false);
});

// ---------------------------------------------------------------------------
// 3. Outbound URL Safety Guard (Private/Loopback/Metadata Blocking)
// ---------------------------------------------------------------------------
test("Prod Readiness 4: Scheduled import URL validation blocks loopback, private, and metadata targets", async () => {
  const blocked = [
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://127.0.0.1:3000/api/health",
    "http://localhost:3000/api/health",
    "http://10.0.0.1/internal",
    "http://172.16.0.5/erp",
    "http://192.168.1.10/feed.json",
    "http://[::1]:3000/",
    "file:///etc/passwd",
    "http://user:pass@example.com/data.json",
  ];
  for (const url of blocked) {
    await assert.rejects(async () => fetchText(url), `Expected URL to be blocked: ${url}`);
  }
});

// ---------------------------------------------------------------------------
// 4. All 12 Built-in Twins — S&OP Conservation & PP/DS Schedule Integrity
// ---------------------------------------------------------------------------
test("Prod Readiness 5: All 12 built-in twins preserve S&OP demand balance and PP/DS non-overlapping resource schedules", () => {
  const examples = listExamples();
  assert.ok(examples.length >= 12);
  for (const ex of examples) {
    const ds = getExample(ex.name)!;
    const sop = runSop(ds);
    assert.equal(sop.ok, true, `S&OP failed for ${ex.name}`);
    const k = sop.kpis;
    assert.ok(Math.abs(k.demand - (k.sales + k.lost + k.backlog_end)) <= Math.max(2, k.demand * 0.02),
      `S&OP demand conservation mismatch on ${ex.name}: ${JSON.stringify(k)}`);

    const sch = runSchedule(ds);
    assert.equal(sch.ok, true, `PP/DS schedule failed for ${ex.name}`);
    // Verify no two ops on the same resource unit overlap in time
    const byRes = new Map<string, { start: number; end: number; order: string }[]>();
    for (const op of sch.ops ?? []) {
      const rKey = `${op.resource}#${op.unit ?? 0}`;
      const list = byRes.get(rKey) ?? [];
      list.push({ start: op.setup_start, end: op.end, order: op.order });
      byRes.set(rKey, list);
    }
    for (const [rKey, list] of byRes.entries()) {
      list.sort((a, b) => a.start - b.start);
      for (let i = 1; i < list.length; i++) {
        assert.ok(
          list[i].start >= list[i - 1].end - 1e-4,
          `PP/DS overlap on ${ex.name} resource ${rKey}: ${list[i - 1].order} (${list[i - 1].end}) > ${list[i].order} (${list[i].start})`,
        );
      }
    }
  }
});

