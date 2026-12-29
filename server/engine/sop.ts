/**
 * Sales & Operations Planning (S&OP) Constrained Supply Optimizer over HiGHS WASM LP.
 *
 * Solves a true multi-period, multi-echelon network-flow Linear Program over the full
 * planning master data (BOMs, routings, finite resource hours + overtime, supplier & lane
 * weekly capacities, warehouse storage m³, safety-stock targets, cost vs. profit objective),
 * extracting exact Simplex dual shadow prices, demand marginal costs, and RHS validity ranges.
 */
import crypto from "node:crypto";
import {
  buildBuckets,
  carryingRate,
  computePlanBundle,
  diffDays,
  sellingPriceOf,
  validateDataset,
} from "./core.ts";
import { LinearProgram } from "./lp.ts";
import { memoizeEngine } from "./cache.ts";
import { nameOf } from "./say.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { nodeKey, nodeLoc, nodeProd } from "./plan/model.ts";
import { buildGraph } from "./plan/network.ts";
import { conversionUnitCost, freightPerUnit, landedUnitCost, overtimeExtra, setupCost, handling } from "./plan/costing.ts";
import { nominalLeadTimeDays, planningMode, resourceCalendar } from "./plan/leadtime.ts";
import { entering, needs } from "./plan/structure.ts";
import { hoursBetween, overtimeBetween, toDay } from "./plan/time.ts";
import type { Dataset, SopResult } from "../types.ts";
import { unitValues } from "./unitvalue.ts";

function bucketOffset(leadDays: number, meanBucketDays: number): number {
  if (meanBucketDays <= 0 || leadDays <= 0) return 0;
  return Math.max(0, Math.round(leadDays / meanBucketDays));
}

function prioFactor(p: number): number {
  return Math.max(0.2, (10 - p) / 5);
}

function isDateWindowValid(
  validFrom: string | null | undefined,
  validTo: string | null | undefined,
  bStart: string,
  bEnd: string,
): boolean {
  if (validFrom && validFrom > bEnd) return false;
  if (validTo && validTo < bStart) return false;
  return true;
}

function cleanZero(v: number): number {
  return Math.abs(v) < 1e-6 ? 0 : Math.round(v * 1000) / 1000;
}

/** `calendar` cuts the horizon at the first of each month instead of every 30 days, for figures kept beside a monthly budget. */
export function runSop(ds: Dataset, calendar = false): SopResult {
  return memoizeEngine("sop", ds, calendar ? "calendar" : "", () => runSopUncached(ds, calendar));
}

function runSopUncached(ds: Dataset, calendar: boolean): SopResult {
  const val = validateDataset(ds);
  const cfg = ds.sop ?? {
    mode: "cost" as const,
    bucket: "month" as const,
    backlog_rate_per_day: 0.005,
    lost_sale_rate: 2,
    ss_shortfall_rate_per_day: 0.002,
    allow_overtime: true,
    demand_factor: 1,
    capacity_factor: 1,
    capacity_add_hours_per_week: {},
  };
  const cfgAny = cfg as Record<string, unknown>;
  const milpEnabled = Boolean(cfgAny.milp);
  const enforceSetup = cfgAny.enforce_setup !== false;
  const enforceMoq = cfgAny.enforce_moq !== false;
  const enforceFtl = cfgAny.enforce_ftl !== false;
  const co2CapKg =
    typeof cfgAny.co2_cap_kg === "number" && Number.isFinite(cfgAny.co2_cap_kg) && cfgAny.co2_cap_kg > 0
      ? cfgAny.co2_cap_kg
      : null;

  const mode = cfg.mode ?? "cost";
  const profit = mode === "profit";
  const bucketKind = calendar ? "calendar" : cfg.bucket ?? "month";
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const horizonDays = ds.settings?.horizon_days ?? 182;
  const currency = ds.settings?.currency ?? "USD";
  const baseCarryRate = carryingRate(ds);

  const bucketsRaw = buildBuckets(start, horizonDays, bucketKind);
  const buckets = bucketsRaw.map((b) => ({
    index: b.index,
    start: b.start,
    end: b.end,
    label: b.label,
    days: Math.max(1, diffDays(b.start, b.end) + 1),
  }));
  const T = buckets.length;
  const meanBd = horizonDays / Math.max(1, T);

  if (val.blocking || T === 0) {
    return {
      ok: false,
      mode,
      currency,
      carrying_rate: baseCarryRate,
      buckets,
      demand: [],
      supply: [],
      flows: [],
      resources: [],
      binding: [],
      economics: null,
      money: [],
      kpis: null,
      solver: null,
      notes: val.blocking ? ["Dataset has blocking validation issues."] : ["No horizon buckets."],
      issues: val.issues,
    };
  }

  const bucketIdxFor = (iso: string): number => {
    if (iso <= buckets[0].start) return 0;
    for (let t = 0; t < T; t++) {
      if (iso >= buckets[t].start && iso <= buckets[t].end) return t;
    }
    return T - 1;
  };

  const bundle = computePlanBundle(ds);
  // the same recipe, lead time, cost and calendar rules the supply plan uses
  const data = canonicalPlanInput(ds);
  const graph = buildGraph(data);
  const leadOf = (kind: string, sourceId: string, nk: string): number => {
    const opt = (graph.options.get(nk) ?? []).find((o) => o.kind === kind && o.source_id === sourceId);
    return (opt && nominalLeadTimeDays(data, opt)) ?? 0;
  };
  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [nodeKey(lp.location, lp.product), lp]));
  const planNodeByKey = new Map(bundle.plan.nodes.map((n) => [nodeKey(n.location, n.product), n]));

  // Collect complete set of network nodes (location|product)
  const nodeKeySet = new Set<string>();
  const addNodeKey = (loc: string, prod: string) => {
    if (loc && prod) nodeKeySet.add(nodeKey(loc, prod));
  };
  for (const np of bundle.plan.nodes) addNodeKey(np.location, np.product);
  for (const lpItem of ds.location_products ?? []) addNodeKey(lpItem.location, lpItem.product);
  for (const ps of ds.production_sources ?? []) {
    addNodeKey(ps.location, ps.product);
    for (const c of ps.components ?? []) addNodeKey(ps.location, c.product);
  }
  for (const pu of ds.purchasing_sources ?? []) {
    if (!pu.blocked) addNodeKey(pu.location, pu.product);
  }
  const allProdIds = (ds.products ?? []).map((p) => p.id);
  for (const ln of ds.lanes ?? []) {
    const prods = ln.products && ln.products.length > 0 ? ln.products : allProdIds;
    for (const prodId of prods) {
      if (nodeKeySet.has(nodeKey(ln.origin, prodId)) || nodeKeySet.has(nodeKey(ln.destination, prodId))) {
        addNodeKey(ln.origin, prodId);
        addNodeKey(ln.destination, prodId);
      }
    }
  }
  const nodeKeys = [...nodeKeySet].sort();

  const isCust = new Map<string, boolean>();
  const unitVal = new Map<string, number>();
  const holdRate = new Map<string, number>();
  const onHand = new Map<string, number>();
  const ssTarget = new Map<string, number>();

  const worth = unitValues(ds);
  for (const nk of nodeKeys) {
    const [locId, prodId] = [nodeLoc(nk), nodeProd(nk)];
    const loc = locById.get(locId);
    const lpRec = lpByKey.get(nk);
    const planNode = planNodeByKey.get(nk);
    const cust = loc?.type === "customer";
    isCust.set(nk, cust);
    unitVal.set(nk, planNode?.unit_value ?? worth(locId, prodId).value);
    holdRate.set(nk, lpRec?.holding_rate ?? baseCarryRate);
    onHand.set(nk, cust ? 0 : (planNode?.on_hand ?? lpRec?.on_hand ?? 0));
    ssTarget.set(nk, cust ? 0 : (planNode?.buckets[0]?.safety_stock ?? 0));
  }

  // ---- Independent demand per node & bucket (post forecast consumption from bundle) ----
  const demFactor = Math.max(0, cfg.demand_factor ?? 1);
  const demMap = new Map<string, number[]>();
  const prioWeightMap = new Map<string, number[]>();
  const demRawQtyMap = new Map<string, number[]>();

  for (const r of bundle.requirements) {
    if ((r.kind !== "sales_order" && r.kind !== "forecast") || r.qty <= 0) continue;
    const nk = nodeKey(r.location, r.product);
    if (!nodeKeySet.has(nk)) continue;
    const t = bucketIdxFor(r.date);
    if (!demMap.has(nk)) {
      demMap.set(nk, new Array(T).fill(0));
      prioWeightMap.set(nk, new Array(T).fill(0));
      demRawQtyMap.set(nk, new Array(T).fill(0));
    }
    const q = r.qty * demFactor;
    demMap.get(nk)![t] += q;
    prioWeightMap.get(nk)![t] += r.qty * (r.priority ?? 5);
    demRawQtyMap.get(nk)![t] += r.qty;
  }

  const demandNodes = nodeKeys.filter((nk) => {
    const arr = demMap.get(nk);
    return arr && arr.some((q) => q > 1e-6);
  });

  const pricedSet = new Set<string>();
  const unpricedProds = new Set<string>();
  const priceOfNode = new Map<string, number>();
  for (const nk of demandNodes) {
    const [locId, prodId] = [nodeLoc(nk), nodeProd(nk)];
    const p = sellingPriceOf(ds, locId, prodId);
    if (p !== null) {
      pricedSet.add(nk);
      priceOfNode.set(nk, p);
    } else {
      unpricedProds.add(prodId);
      priceOfNode.set(nk, unitVal.get(nk) ?? 0);
    }
  }

  // ---- Build Sparse Linear Program ----
  const lp = new LinearProgram();
  const backlogRate = cfg.backlog_rate_per_day ?? 0.005;
  const lostRate = cfg.lost_sale_rate ?? 2.0;
  const ssRate = cfg.ss_shortfall_rate_per_day ?? 0.002;

  const invCols = new Map<string, number[]>();
  const gapCols = new Map<string, number[]>();
  for (const nk of nodeKeys) {
    const cust = isCust.get(nk)!;
    const uv = unitVal.get(nk) ?? 0;
    const hr = holdRate.get(nk) ?? baseCarryRate;
    const cols: number[] = [];
    for (let t = 0; t < T; t++) {
      const holdCost = (uv * hr * buckets[t].days) / 365;
      cols.push(lp.var(`inv|${nk}|${t}`, holdCost, 0, cust ? 0 : Infinity));
    }
    invCols.set(nk, cols);

    const sst = ssTarget.get(nk) ?? 0;
    if (!cust && sst > 1e-6) {
      const gCols: number[] = [];
      for (let t = 0; t < T; t++) {
        gCols.push(lp.var(`gap|${nk}|${t}`, Math.max(0.001, uv) * ssRate * buckets[t].days, 0, Infinity));
      }
      gapCols.set(nk, gCols);
    }
  }

  const salesCols = new Map<string, number[]>();
  const backCols = new Map<string, number[]>();
  const lostCols = new Map<string, number[]>();

  for (const nk of demandNodes) {
    const ref = priceOfNode.get(nk) ?? 0;
    const pWeights = prioWeightMap.get(nk)!;
    const rawQ = demRawQtyMap.get(nk)!;
    const sArr: number[] = [];
    const bArr: number[] = [];
    const lArr: number[] = [];
    for (let t = 0; t < T; t++) {
      const avgPrio = rawQ[t] > 0 ? pWeights[t] / rawQ[t] : 5;
      const sCost = profit ? -ref : 0;
      const endPenalty = !profit && t === T - 1 ? ref * lostRate : 0;
      const bCost = ref * backlogRate * buckets[t].days * prioFactor(avgPrio) + endPenalty;
      const lCost = profit ? 0 : ref * lostRate;
      sArr.push(lp.var(`sales|${nk}|${t}`, sCost, 0, Infinity));
      bArr.push(lp.var(`back|${nk}|${t}`, bCost, 0, Infinity));
      lArr.push(lp.var(`lost|${nk}|${t}`, lCost, 0, Infinity));
    }
    salesCols.set(nk, sArr);
    backCols.set(nk, bArr);
    lostCols.set(nk, lArr);
  }

  // Arrivals & departures per node & bucket: nk -> t -> Map<colIdx, coef>
  const arrivals = new Map<string, Map<number, number>[]>();
  const departs = new Map<string, Map<number, number>[]>();
  const addFlowCoef = (
    store: Map<string, Map<number, number>[]>,
    nk: string,
    t: number,
    col: number,
    coef: number,
  ) => {
    if (Math.abs(coef) < 1e-12 || t < 0 || t >= T) return;
    let arr = store.get(nk);
    if (!arr) {
      arr = Array.from({ length: T }, () => new Map());
      store.set(nk, arr);
    }
    arr[t].set(col, (arr[t].get(col) ?? 0) + coef);
  };

  const resLoad = new Map<string, Map<number, number>[]>();
  const supLoad = new Map<string, Map<number, number>[]>();
  const laneLoad = new Map<string, Map<number, number>[]>();
  const addCapCoef = (
    store: Map<string, Map<number, number>[]>,
    id: string,
    t: number,
    col: number,
    coef: number,
  ) => {
    if (Math.abs(coef) < 1e-12 || t < 0 || t >= T) return;
    let arr = store.get(id);
    if (!arr) {
      arr = Array.from({ length: T }, () => new Map());
      store.set(id, arr);
    }
    arr[t].set(col, (arr[t].get(col) ?? 0) + coef);
  };

  const costMeta = new Map<number, { bucket: number; kind: "purchase" | "production" | "transport" | "overtime"; unitCost: number }>();
  const flowDefs: { flow: SopResult["flows"][number]; cols: (number | null)[] }[] = [];
  const co2Coefs = new Map<number, number>(); // col -> kg CO2 per unit
  const setupBinCols: number[] = [];
  const moqBinCols: number[] = [];
  const ftlTruckCols: number[] = [];
  // the most of a product a fixed-size order could bring: twice what the plan needs of it anywhere
  const needOf = new Map<string, number>();
  for (const r of bundle.requirements) needOf.set(r.product, (needOf.get(r.product) ?? 0) + r.qty);
  const mostNeeded = Math.max(1, ...needOf.values());
  const limitFor = (product: string, lot: number) => 2 * Math.max(1, demFactor) * (needOf.get(product) || mostNeeded) + lot;
  // 1. Production sources (make)
  for (const ps of ds.production_sources ?? []) {
    const nk = nodeKey(ps.location, ps.product);
    const src = data.productionSourceById.get(ps.id);
    if (!nodeKeySet.has(nk) || !src) continue;
    const off = bucketOffset(leadOf("make", ps.id, nk), meanBd);
    const uc = conversionUnitCost(data, ps.id);
    const minLot = src.min_lot;
    const setupFixedCost = setupCost(data, ps.id);
    const enter = entering(src);
    // hours per good unit: more units enter a step than leave it good
    const loads = src.operations.filter((op) => !op.subcontract).flatMap((op) => {
      const f = enter.get(op.seq)!;
      const out: [string, number][] = [];
      if (op.resource) out.push([op.resource, f * (op.run_hours_per_unit + (op.batch_qty ? op.batch_hours / op.batch_qty : 0))]);
      if (op.labor_resource) out.push([op.labor_resource, f * op.labor_hours_per_unit]);
      return out;
    });
    const cols: (number | null)[] = [];
    for (let t = 0; t < T; t++) {
      const t0 = t - off;
      if (t0 < 0 || !isDateWindowValid(ps.valid_from, ps.valid_to, buckets[t].start, buckets[t].end)) {
        cols.push(null);
        continue;
      }
      const j = lp.var(`make|${ps.id}|${t}`, uc, 0, Infinity);
      costMeta.set(j, { bucket: t, kind: "production", unitCost: uc });
      cols.push(j);
      addFlowCoef(arrivals, nk, t, j, 1.0);
      for (const co of src.co_products) addFlowCoef(arrivals, nodeKey(ps.location, co.product), t, j, co.qty / src.output_qty);
      for (const n of needs(data, src, toDay(buckets[t0].end))) addFlowCoef(departs, nodeKey(n.location || ps.location, n.product), t0, j, n.per_unit);
      for (const [rid, h] of loads) if (h > 0) addCapCoef(resLoad, rid, t0, j, h);
      if (milpEnabled && enforceSetup) {
        const y = lp.binary(`ymake|${ps.id}|${t}`, setupFixedCost);
        setupBinCols.push(y);
        costMeta.set(y, { bucket: t, kind: "production", unitCost: setupFixedCost });
        // make <= bigM * y  =>  make - bigM * y <= 0
        lp.row(`ymake_hi|${ps.id}|${t}`, { [j]: 1, [y]: -limitFor(ps.product, minLot) }, -Infinity, 0);
        if (minLot > 0) {
          // make >= minLot * y  =>  make - minLot * y >= 0
          lp.row(`ymake_lo|${ps.id}|${t}`, { [j]: 1, [y]: -minLot }, 0, Infinity);
        }
      }
    }
    flowDefs.push({
      flow: {
        kind: "make",
        source_id: ps.id,
        location: ps.location,
        product: ps.product,
        origin: null,
        qty: new Array(T).fill(0),
        unit_cost: Math.round(uc * 100) / 100,
        lead_buckets: off,
      },
      cols,
    });
  }

  // 2. Purchasing sources (buy)
  for (const pu of ds.purchasing_sources ?? []) {
    if (pu.blocked) continue;
    const nk = nodeKey(pu.location, pu.product);
    const src = data.purchasingSourceById.get(pu.id);
    if (!nodeKeySet.has(nk) || !src) continue;
    const off = bucketOffset(leadOf("buy", pu.id, nk), meanBd);
    const uc = landedUnitCost(data, pu.id);
    const moq = src.moq;
    const poFixedCost = src.ordering_cost;
    const cols: (number | null)[] = [];
    for (let t = 0; t < T; t++) {
      const t0 = t - off;
      if (t0 < 0 || !isDateWindowValid(pu.valid_from, pu.valid_to, buckets[t].start, buckets[t].end)) {
        cols.push(null);
        continue;
      }
      const j = lp.var(`buy|${pu.id}|${t}`, uc, 0, Infinity);
      costMeta.set(j, { bucket: t, kind: "purchase", unitCost: uc });
      cols.push(j);
      addFlowCoef(arrivals, nk, t, j, 1.0);
      if (pu.capacity_per_week && pu.capacity_per_week > 0) {
        addCapCoef(supLoad, pu.id, t0, j, 1.0);
      }
      if (milpEnabled && enforceMoq && moq > 0) {
        const y = lp.binary(`ybuy|${pu.id}|${t}`, poFixedCost);
        moqBinCols.push(y);
        costMeta.set(y, { bucket: t, kind: "purchase", unitCost: poFixedCost });
        lp.row(`ybuy_hi|${pu.id}|${t}`, { [j]: 1, [y]: -limitFor(pu.product, moq) }, -Infinity, 0);
        lp.row(`ybuy_lo|${pu.id}|${t}`, { [j]: 1, [y]: -moq }, 0, Infinity);
      }
    }
    flowDefs.push({
      flow: {
        kind: "buy",
        source_id: pu.id,
        location: pu.location,
        product: pu.product,
        origin: pu.supplier,
        qty: new Array(T).fill(0),
        unit_cost: Math.round(uc * 100) / 100,
        lead_buckets: off,
      },
      cols,
    });
  }

  // 3. Transfer lanes (ship)
  const laneShipCols = new Map<string, Map<number, number>[]>();
  for (const ln of ds.lanes ?? []) {
    const src = data.laneById.get(ln.id);
    const modeObj = src?.modes.length ? planningMode(src) : null;
    if (!modeObj) continue;
    const prods = ln.products && ln.products.length > 0 ? ln.products : allProdIds;
    const laneCo2 = modeObj.co2_kg_per_unit ?? 0; // only what the company entered: no footprint is guessed

    for (const prodId of prods) {
      const destNk = nodeKey(ln.destination, prodId);
      const origNk = nodeKey(ln.origin, prodId);
      if (!nodeKeySet.has(destNk) || !nodeKeySet.has(origNk)) continue;
      const off = bucketOffset(leadOf("transfer", ln.id, destNk), meanBd);
      const p = data.productById.get(prodId);
      // the share of a vehicle one unit takes; whole vehicles are counted only when they are switched on
      const share = Math.max(modeObj.vehicle_capacity_kg ? (p?.weight_kg ?? 0) / modeObj.vehicle_capacity_kg : 0,
        modeObj.vehicle_capacity_m3 ? (p?.volume_m3 ?? 0) / modeObj.vehicle_capacity_m3 : 0);
      const whole = milpEnabled && enforceFtl && share > 0;
      const uc = freightPerUnit(data, modeObj, prodId) + (whole ? 0 : share * modeObj.cost_per_shipment)
        + (isCust.get(destNk) ? 0 : handling(data, ln.destination));
      const cols: (number | null)[] = [];
      for (let t = 0; t < T; t++) {
        const t0 = t - off;
        if (t0 < 0) {
          cols.push(null);
          continue;
        }
        const j = lp.var(`ship|${ln.id}|${prodId}|${t}`, uc, 0, Infinity);
        costMeta.set(j, { bucket: t, kind: "transport", unitCost: uc });
        if (laneCo2 > 0) co2Coefs.set(j, laneCo2);
        cols.push(j);
        addFlowCoef(arrivals, destNk, t, j, 1.0);
        addFlowCoef(departs, origNk, t0, j, 1.0);
        if (whole) addCapCoef(laneShipCols, ln.id, t0, j, share);
        if (modeObj.capacity_units_per_week && modeObj.capacity_units_per_week > 0) {
          addCapCoef(laneLoad, ln.id, t0, j, 1.0);
        }
      }
      flowDefs.push({
        flow: {
          kind: "transfer",
          source_id: ln.id,
          location: ln.destination,
          product: prodId,
          origin: ln.origin,
          qty: new Array(T).fill(0),
          unit_cost: Math.round(uc * 100) / 100,
          lead_buckets: off,
        },
        cols,
      });
    }
  }

  // Integer Full-Truckload (FTL) trip dispatches per lane & bucket when MILP FTL is enabled
  if (milpEnabled && enforceFtl) {
    for (const [lid, perT] of laneShipCols.entries()) {
      const fixedTripCost = planningMode(data.laneById.get(lid)!).cost_per_shipment;
      for (let t = 0; t < T; t++) {
        if (perT[t].size === 0) continue;
        const trCol = lp.integer(`trucks|${lid}|${t}`, fixedTripCost, 0, 10000);
        ftlTruckCols.push(trCol);
        costMeta.set(trCol, { bucket: t, kind: "transport", unitCost: fixedTripCost });
        const coef = new Map(perT[t]);
        coef.set(trCol, -1);
        lp.row(`ftl|${lid}|${t}`, coef, -Infinity, 0);
      }
    }
  }

  // Firm receipts (past-due land in bucket 0)
  const firmMap = new Map<string, number[]>();
  for (const r of ds.receipts ?? []) {
    const nk = nodeKey(r.location, r.product);
    if (!nodeKeySet.has(nk) || (r.qty ?? 0) <= 0) continue;
    const when = r.confirmed_date || r.due_date;
    if (when > buckets[T - 1].end) continue;
    const t = bucketIdxFor(when);
    if (!firmMap.has(nk)) firmMap.set(nk, new Array(T).fill(0));
    firmMap.get(nk)![t] += r.qty;
  }
  // parts and goods that firm orders still draw from stock are not free for anything else
  for (const r of bundle.requirements) {
    const nk = nodeKey(r.location, r.product);
    if (!r.id.startsWith("RV:") || !nodeKeySet.has(nk)) continue;
    if (!firmMap.has(nk)) firmMap.set(nk, new Array(T).fill(0));
    firmMap.get(nk)![bucketIdxFor(r.date)] -= r.qty;
  }

  // ---- Constraints ----
  // 1. Stock balance & safety stock soft constraints per node & bucket
  for (const nk of nodeKeys) {
    const inv = invCols.get(nk)!;
    const sCols = salesCols.get(nk);
    const arrArr = arrivals.get(nk);
    const depArr = departs.get(nk);
    const firmArr = firmMap.get(nk);
    const oh0 = onHand.get(nk) ?? 0;

    for (let t = 0; t < T; t++) {
      const coef = new Map<number, number>();
      if (arrArr) {
        for (const [j, v] of arrArr[t]) coef.set(j, (coef.get(j) ?? 0) + v);
      }
      if (depArr) {
        for (const [j, v] of depArr[t]) coef.set(j, (coef.get(j) ?? 0) - v);
      }
      if (sCols) coef.set(sCols[t], (coef.get(sCols[t]) ?? 0) - 1);
      coef.set(inv[t], (coef.get(inv[t]) ?? 0) - 1);
      if (t > 0) coef.set(inv[t - 1], (coef.get(inv[t - 1]) ?? 0) + 1);

      const rhs = -(firmArr?.[t] ?? 0) - (t === 0 ? oh0 : 0);
      lp.row(`bal|${nk}|${t}`, coef, rhs, rhs);
    }

    const gCols = gapCols.get(nk);
    const sst = ssTarget.get(nk) ?? 0;
    if (gCols && sst > 1e-6) {
      for (let t = 0; t < T; t++) {
        lp.row(`ss|${nk}|${t}`, { [inv[t]]: 1, [gCols[t]]: 1 }, sst, Infinity);
      }
    }
  }

  // 2. Demand balance per demand node & bucket
  const demRows = new Map<string, number[]>();
  for (const nk of demandNodes) {
    const dem = demMap.get(nk)!;
    const sCols = salesCols.get(nk)!;
    const bCols = backCols.get(nk)!;
    const lCols = lostCols.get(nk)!;
    const rows: number[] = [];
    for (let t = 0; t < T; t++) {
      const coef = new Map<number, number>();
      coef.set(sCols[t], 1);
      coef.set(bCols[t], 1);
      coef.set(lCols[t], 1);
      if (t > 0) coef.set(bCols[t - 1], -1);
      rows.push(lp.row(`dem|${nk}|${t}`, coef, dem[t], dem[t]));
    }
    demRows.set(nk, rows);
  }

  // 3. Finite resource capacity + overtime constraints
  const capFactor = Math.max(0.01, cfg.capacity_factor ?? 1);
  const allowOt = cfg.allow_overtime ?? true;
  const addHrsMap = cfg.capacity_add_hours_per_week ?? {};

  const bindingMeta: {
    row: number;
    kind: "resource" | "supplier" | "lane" | "storage" | "shelf_life";
    id: string;
    bucket: number;
    label: string;
    unit: string;
  }[] = [];

  const resRegularCap = new Map<string, number[]>();
  const resOtLimit = new Map<string, number[]>();
  const resOtCols = new Map<string, (number | null)[]>();
  const resCapRows = new Map<string, (number | null)[]>();

  for (const r of ds.resources ?? []) {
    const res = data.resourceById.get(r.id)!;
    const cal = resourceCalendar(data, r.id);
    const extraPerWeek = addHrsMap[r.id] ?? 0;
    const otRate = overtimeExtra(r);

    const regArr: number[] = [];
    const otLimArr: number[] = [];
    const otColArr: (number | null)[] = [];
    const capRowArr: (number | null)[] = [];

    for (let t = 0; t < T; t++) {
      const [from, until] = [toDay(buckets[t].start), toDay(buckets[t].end) + 1];
      const regCap = Math.max(0, hoursBetween(res, cal, from, until) * capFactor + extraPerWeek * (buckets[t].days / 7));
      const otLim = allowOt ? overtimeBetween(res, cal, from, until) * capFactor : 0;
      regArr.push(Math.round(regCap * 100) / 100);
      otLimArr.push(Math.round(otLim * 100) / 100);

      const loads = resLoad.get(r.id)?.[t];
      if (r.finite === false || !loads || loads.size === 0) {
        otColArr.push(null);
        capRowArr.push(null);
        continue;
      }

      const coef = new Map(loads);
      if (otLim > 1e-6) {
        const otJ = lp.var(`ot|${r.id}|${t}`, otRate, 0, otLim);
        costMeta.set(otJ, { bucket: t, kind: "overtime", unitCost: otRate });
        coef.set(otJ, -1);
        otColArr.push(otJ);
      } else {
        otColArr.push(null);
      }

      const rowIdx = lp.row(`cap|${r.id}|${t}`, coef, -Infinity, regCap);
      capRowArr.push(rowIdx);
      bindingMeta.push({
        row: rowIdx,
        kind: "resource",
        id: r.id,
        bucket: t,
        label: `${r.name || r.id}, hours, ${buckets[t].label}`,
        unit: "hour",
      });
    }

    resRegularCap.set(r.id, regArr);
    resOtLimit.set(r.id, otLimArr);
    resOtCols.set(r.id, otColArr);
    resCapRows.set(r.id, capRowArr);
  }

  // 4. Supplier weekly capacity constraints
  const puById = new Map((ds.purchasing_sources ?? []).map((p) => [p.id, p]));
  for (const [pid, perT] of supLoad.entries()) {
    const pu = puById.get(pid);
    if (!pu || !pu.capacity_per_week) continue;
    for (let t = 0; t < T; t++) {
      if (perT[t].size === 0) continue;
      const cap = (pu.capacity_per_week * buckets[t].days) / 7;
      const rowIdx = lp.row(`sup|${pid}|${t}`, perT[t], -Infinity, cap);
      bindingMeta.push({
        row: rowIdx,
        kind: "supplier",
        id: pid,
        bucket: t,
        label: `${nameOf(ds, pu.supplier)}, ${nameOf(ds, pu.product)}, ${buckets[t].label}`,
        unit: "unit",
      });
    }
  }

  // 5. Lane weekly capacity constraints
  const laneById = new Map((ds.lanes ?? []).map((l) => [l.id, l]));
  for (const [lid, perT] of laneLoad.entries()) {
    const ln = laneById.get(lid);
    const modeObj = ln?.modes?.find((m) => m.default) ?? ln?.modes?.[0];
    if (!ln || !modeObj?.capacity_units_per_week) continue;
    for (let t = 0; t < T; t++) {
      if (perT[t].size === 0) continue;
      const cap = (modeObj.capacity_units_per_week * buckets[t].days) / 7;
      const rowIdx = lp.row(`lane|${lid}|${t}`, perT[t], -Infinity, cap);
      bindingMeta.push({
        row: rowIdx,
        kind: "lane",
        id: lid,
        bucket: t,
        label: `${nameOf(ds, ln.origin)} to ${nameOf(ds, ln.destination)}, ${buckets[t].label}`,
        unit: "unit",
      });
    }
  }

  // 6. Warehouse storage m³ constraints
  for (const loc of ds.locations ?? []) {
    if (loc.storage_capacity_m3 == null || loc.storage_capacity_m3 <= 0) continue;
    const hereNodes = nodeKeys.filter((nk) => nodeLoc(nk) === loc.id && !isCust.get(nk));
    const vols = hereNodes
      .map((nk) => ({ nk, v: prodById.get(nodeProd(nk))?.volume_m3 ?? 0 }))
      .filter((x) => x.v > 0);
    if (vols.length === 0) continue;
    for (let t = 0; t < T; t++) {
      const coef = new Map<number, number>();
      for (const { nk, v } of vols) coef.set(invCols.get(nk)![t], v);
      const rowIdx = lp.row(`store|${loc.id}|${t}`, coef, -Infinity, loc.storage_capacity_m3);
      bindingMeta.push({
        row: rowIdx,
        kind: "storage",
        id: loc.id,
        bucket: t,
        label: `${loc.name || loc.id}, storage, ${buckets[t].label}`,
        unit: "m³",
      });
    }
  }

  // 7. A limit on the CO2 of transport, where routes carry a factor
  let co2RowIdx: number | null = null;
  if (co2CapKg !== null && co2Coefs.size > 0) {
    co2RowIdx = lp.row("carbon|scope3_cap", co2Coefs, -Infinity, co2CapKg);
    bindingMeta.push({
      row: co2RowIdx,
      kind: "storage" as const,
      id: "CARBON-CAP",
      bucket: 0,
      label: `Transport CO₂ limit (${Math.round(co2CapKg).toLocaleString()} kg)`,
      unit: "kg CO₂",
    });
  }

  // ---- Solve with HiGHS WASM LP / MILP ----
  const sol = lp.solve({ rangingRowIndices: bindingMeta.map((b) => b.row) });
  const hasFeasibleMip = lp.isMip && sol.status === "time limit reached" && sol.x.some((v) => Math.abs(v) > 1e-9);
  const solvedOk = sol.status === "optimal" || hasFeasibleMip;
  const lpRelaxObj = lp.isMip && solvedOk ? lp.solveRelaxation().objective : sol.objective;
  const solverStats: SopResult["solver"] = {
    status: solvedOk ? (hasFeasibleMip ? "optimal (incumbent)" : sol.status) : sol.status,
    rows: lp.numRows,
    columns: lp.numCols,
    iterations: sol.iterations,
    seconds: sol.seconds,
  };

  if (!solvedOk) {
    return {
      ok: false,
      mode,
      currency,
      carrying_rate: baseCarryRate,
      buckets,
      demand: [],
      supply: [],
      flows: [],
      resources: [],
      binding: [],
      economics: null,
      money: [],
      kpis: null,
      solver: solverStats,
      notes: [`HiGHS LP solver did not reach optimality: ${sol.status}.`],
      issues: val.issues,
    };
  }

  const xv = (j: number | null | undefined) => (j != null ? sol.x[j] ?? 0 : 0);

  // ---- Assemble Demand Lines with exact marginal costs (LP duals!) ----
  const demandLines: SopResult["demand"] = demandNodes.map((nk) => {
    const [location, product] = [nodeLoc(nk), nodeProd(nk)];
    const dem = demMap.get(nk)!;
    const sCols = salesCols.get(nk)!;
    const bCols = backCols.get(nk)!;
    const lCols = lostCols.get(nk)!;
    const dRows = demRows.get(nk)!;
    const price = priceOfNode.get(nk) ?? 0;

    return {
      location,
      product,
      price: Math.round(price * 100) / 100,
      demand: dem.map((q) => cleanZero(q)),
      sales: sCols.map((j) => cleanZero(xv(j))),
      backlog: bCols.map((j) => cleanZero(xv(j))),
      lost: lCols.map((j) => cleanZero(xv(j))),
      marginal_cost: dRows.map((ri) => {
        const mc = sol.dual[ri] + (profit ? price : 0);
        return Math.round(Math.max(0, mc) * 100) / 100;
      }),
    };
  });

  // ---- Assemble Flows & Supply Lines ----
  const makeByNode = new Map<string, number[]>();
  const buyByNode = new Map<string, number[]>();
  const trInByNode = new Map<string, number[]>();
  const trOutByNode = new Map<string, number[]>();
  const ensureZeroArr = (m: Map<string, number[]>, k: string) => {
    let a = m.get(k);
    if (!a) {
      a = new Array(T).fill(0);
      m.set(k, a);
    }
    return a;
  };

  const flowsOut: SopResult["flows"] = flowDefs.map(({ flow, cols }) => {
    const qtyArr = cols.map((j) => cleanZero(xv(j)));
    const destNk = nodeKey(flow.location, flow.product);
    for (let t = 0; t < T; t++) {
      const q = qtyArr[t];
      if (q <= 1e-6) continue;
      if (flow.kind === "make") ensureZeroArr(makeByNode, destNk)[t] += q;
      else if (flow.kind === "buy") ensureZeroArr(buyByNode, destNk)[t] += q;
      else if (flow.kind === "transfer") {
        ensureZeroArr(trInByNode, destNk)[t] += q;
        if (flow.origin && t - flow.lead_buckets >= 0) {
          ensureZeroArr(trOutByNode, nodeKey(flow.origin, flow.product))[t - flow.lead_buckets] += q;
        }
      }
    }
    return { ...flow, qty: qtyArr };
  });

  const supplyLines: SopResult["supply"] = nodeKeys.map((nk) => {
    const [location, product] = [nodeLoc(nk), nodeProd(nk)];
    const inv = invCols.get(nk)!.map((j) => cleanZero(xv(j)));
    const gCols = gapCols.get(nk);
    const trOut = trOutByNode.get(nk) ?? new Array(T).fill(0);
    const depArr = departs.get(nk);
    const consumed = new Array<number>(T).fill(0);
    for (let t = 0; t < T; t++) {
      let totDep = 0;
      if (depArr) {
        for (const [j, v] of depArr[t]) totDep += v * xv(j);
      }
      consumed[t] = cleanZero(Math.max(0, totDep - trOut[t]));
    }
    return {
      location,
      product,
      role: isCust.get(nk) ? "customer" : "stocking",
      make: (makeByNode.get(nk) ?? new Array(T).fill(0)).map(cleanZero),
      buy: (buyByNode.get(nk) ?? new Array(T).fill(0)).map(cleanZero),
      transfer_in: (trInByNode.get(nk) ?? new Array(T).fill(0)).map(cleanZero),
      transfer_out: trOut.map(cleanZero),
      consumed,
      inventory: inv,
      ss_target: cleanZero(ssTarget.get(nk) ?? 0),
      ss_shortfall: gCols ? gCols.map((j) => cleanZero(xv(j))) : new Array(T).fill(0),
      unit_value: Math.round((unitVal.get(nk) ?? 0) * 100) / 100,
    };
  });

  // ---- Assemble Resources & Exact Simplex Dual Shadow Prices ----
  const bindingOut: SopResult["binding"] = [];
  const resourcesOut: SopResult["resources"] = (ds.resources ?? []).map((r) => {
    const cap = resRegularCap.get(r.id) ?? new Array(T).fill(0);
    const otLim = resOtLimit.get(r.id) ?? new Array(T).fill(0);
    const otCols = resOtCols.get(r.id) ?? new Array(T).fill(null);
    const capRows = resCapRows.get(r.id) ?? new Array(T).fill(null);
    const loadArr = resLoad.get(r.id);

    const load = new Array<number>(T).fill(0);
    const otUsed = new Array<number>(T).fill(0);
    const util = new Array<number>(T).fill(0);
    const shadow = new Array<number>(T).fill(0);
    const validUp: (number | null)[] = new Array(T).fill(null);
    const validDown: (number | null)[] = new Array(T).fill(null);

    for (let t = 0; t < T; t++) {
      let ld = 0;
      if (loadArr) {
        for (const [j, v] of loadArr[t]) ld += v * xv(j);
      }
      load[t] = cleanZero(ld);
      otUsed[t] = cleanZero(xv(otCols[t]));
      util[t] = cap[t] > 0 ? Math.round((ld / cap[t]) * 1000) / 1000 : ld > 1e-6 ? 9.99 : 0;

      const ri = capRows[t];
      if (ri != null) {
        const sp = -sol.dual[ri];
        shadow[t] = sp > 1e-5 ? Math.round(sp * 100) / 100 : 0;
        validUp[t] = shadow[t] > 0 ? sol.rhsUp[ri] : null;
        validDown[t] = shadow[t] > 0 ? sol.rhsDown[ri] : null;
      }

      // Report binding overtime ceiling when overtime is maxed out and regular shadow price exceeds OT rate
      const otJ = otCols[t];
      if (otJ != null && ri != null && otLim[t] > 1e-6 && otUsed[t] >= otLim[t] - 1e-4) {
        const netOtVal = -sol.dual[ri] - overtimeExtra(r);
        if (netOtVal > 1e-4) {
          bindingOut.push({
            kind: "overtime",
            id: r.id,
            bucket: t,
            label: `${r.name || r.id}, overtime, ${buckets[t].label}`,
            limit: Math.round(otLim[t] * 10) / 10,
            used: Math.round(otUsed[t] * 10) / 10,
            shadow_price: Math.round(netOtVal * 100) / 100,
            unit: "hour",
            valid_up: null,
            valid_down: null,
          });
        }
      }
    }

    return {
      resource: r.id,
      location: r.location,
      finite: r.finite !== false,
      capacity: cap,
      load,
      overtime: otUsed,
      overtime_limit: otLim,
      utilization: util,
      shadow_price: shadow,
      valid_up: validUp,
      valid_down: validDown,
    };
  });

  for (const bm of bindingMeta) {
    const sp = -sol.dual[bm.row];
    if (sp <= 1e-5) continue;
    bindingOut.push({
      kind: bm.kind,
      id: bm.id,
      bucket: bm.bucket,
      label: bm.label,
      limit: Math.round(lp.rows[bm.row].hi * 10) / 10,
      used: Math.round(sol.activity[bm.row] * 10) / 10,
      shadow_price: Math.round(sp * 100) / 100,
      unit: bm.unit,
      valid_up: sol.rhsUp[bm.row],
      valid_down: sol.rhsDown[bm.row],
    });
  }
  bindingOut.sort((a, b) => Math.abs(b.shadow_price) - Math.abs(a.shadow_price));

  // ---- Economics & Bucket Money ----
  let purchaseCost = 0;
  let productionCost = 0;
  let transportCost = 0;
  let overtimeCost = 0;
  let holdingCost = 0;
  let backlogPenalty = 0;
  let lostPenalty = 0;
  let ssPenalty = 0;
  let revenue = 0;
  let valuedAtCost = 0;

  const bucketRev = new Array(T).fill(0);
  const bucketCost = new Array(T).fill(0);
  const bucketStockVal = new Array(T).fill(0);

  for (const [j, meta] of costMeta.entries()) {
    const c = meta.unitCost * xv(j);
    if (meta.kind === "purchase") purchaseCost += c;
    else if (meta.kind === "production") productionCost += c;
    else if (meta.kind === "transport") transportCost += c;
    else if (meta.kind === "overtime") overtimeCost += c;
    bucketCost[meta.bucket] += c;
  }

  for (const nk of nodeKeys) {
    const inv = invCols.get(nk)!;
    const uv = unitVal.get(nk) ?? 0;
    for (let t = 0; t < T; t++) {
      const q = xv(inv[t]);
      const hc = lp.cost[inv[t]] * q;
      holdingCost += hc;
      bucketCost[t] += hc;
      bucketStockVal[t] += q * uv;
    }
    const gCols = gapCols.get(nk);
    if (gCols) {
      for (let t = 0; t < T; t++) {
        ssPenalty += lp.cost[gCols[t]] * xv(gCols[t]);
      }
    }
  }

  for (const nk of demandNodes) {
    const p = priceOfNode.get(nk) ?? 0;
    const isPriced = pricedSet.has(nk);
    const sCols = salesCols.get(nk)!;
    const bCols = backCols.get(nk)!;
    const lCols = lostCols.get(nk)!;
    for (let t = 0; t < T; t++) {
      const sq = xv(sCols[t]);
      if (isPriced) {
        revenue += sq * p;
        bucketRev[t] += sq * p;
      } else {
        valuedAtCost += sq * p;
      }
      backlogPenalty += lp.cost[bCols[t]] * xv(bCols[t]);
      lostPenalty += lp.cost[lCols[t]] * xv(lCols[t]);
    }
  }

  const totalCost =
    purchaseCost + productionCost + transportCost + holdingCost + overtimeCost + backlogPenalty + lostPenalty + ssPenalty;

  const totalDem = demandLines.reduce((s, d) => s + d.demand.reduce((a, b) => a + b, 0), 0);
  const totalSales = demandLines.reduce((s, d) => s + d.sales.reduce((a, b) => a + b, 0), 0);
  const totalLost = demandLines.reduce((s, d) => s + d.lost.reduce((a, b) => a + b, 0), 0);
  const backlogEnd = demandLines.reduce((s, d) => s + (d.backlog[T - 1] ?? 0), 0);
  let onTimeQty = 0;
  for (const dl of demandLines) {
    for (let t = 0; t < T; t++) {
      const prevBack = t > 0 ? dl.backlog[t - 1] : 0;
      onTimeQty += Math.min(dl.demand[t], Math.max(0, dl.sales[t] - prevBack));
    }
  }
  const finiteUtils = resourcesOut
    .filter((r) => r.finite)
    .flatMap((r) => r.utilization)
    .filter((u) => Number.isFinite(u));
  const maxUtil = finiteUtils.length > 0 ? Math.max(...finiteUtils) : 0;

  const unpricedList = [...unpricedProds].sort();

  let totalCo2Kg = 0;
  for (const [j, coef] of co2Coefs.entries()) {
    totalCo2Kg += coef * xv(j);
  }
  const setupActivations = setupBinCols.reduce((s, j) => s + (xv(j) > 0.5 ? 1 : 0), 0);
  const moqOrders = moqBinCols.reduce((s, j) => s + (xv(j) > 0.5 ? 1 : 0), 0);
  const integerTrucks = ftlTruckCols.reduce((s, j) => s + Math.round(xv(j)), 0);
  const co2ShadowPrice = co2RowIdx !== null ? Math.round(Math.abs(sol.dual[co2RowIdx] ?? 0) * 1000) / 1000 : 0;
  const milpSummary = {
    enabled: lp.isMip,
    binary_vars: lp.numBinary,
    integer_vars: lp.numInteger,
    setup_activations: setupActivations,
    moq_orders: moqOrders,
    integer_trucks: integerTrucks,
    total_co2_kg: co2Coefs.size ? Math.round(totalCo2Kg * 10) / 10 : null,
    co2_cap_kg: co2CapKg,
    co2_utilization: co2CapKg && co2CapKg > 0 ? Math.round((totalCo2Kg / co2CapKg) * 1000) / 1000 : null,
    co2_shadow_price: co2ShadowPrice,
    lp_relaxation_objective: Math.round(lpRelaxObj * 100) / 100,
    mip_integrality_premium: lp.isMip ? Math.round((sol.objective - lpRelaxObj) * 100) / 100 : 0,
  };

  return {
    ok: true,
    mode,
    currency,
    carrying_rate: baseCarryRate,
    buckets,
    demand: demandLines,
    supply: supplyLines,
    flows: flowsOut,
    resources: resourcesOut,
    binding: bindingOut,
    economics: {
      revenue: Math.round(revenue * 100) / 100,
      purchase: Math.round(purchaseCost * 100) / 100,
      production: Math.round(productionCost * 100) / 100,
      transport: Math.round(transportCost * 100) / 100,
      holding: Math.round(holdingCost * 100) / 100,
      overtime: Math.round(overtimeCost * 100) / 100,
      backlog_penalty: Math.round(backlogPenalty * 100) / 100,
      lost_penalty: Math.round(lostPenalty * 100) / 100,
      ss_penalty: Math.round(ssPenalty * 100) / 100,
      total_cost: Math.round(totalCost * 100) / 100,
      profit: Math.round((revenue + valuedAtCost - totalCost) * 100) / 100,
      valued_at_cost: Math.round(valuedAtCost * 100) / 100,
      unpriced: unpricedList,
    },
    money: buckets.map((b, t) => ({
      bucket: b.index,
      revenue: Math.round(bucketRev[t] * 100) / 100,
      cost: Math.round(bucketCost[t] * 100) / 100,
      margin: Math.round((bucketRev[t] - bucketCost[t]) * 100) / 100,
      stock_value: Math.round(bucketStockVal[t] * 100) / 100,
    })),
    kpis: {
      demand: cleanZero(totalDem),
      sales: cleanZero(totalSales),
      lost: cleanZero(totalLost),
      backlog_end: cleanZero(backlogEnd),
      fill_rate: totalDem > 0 ? Math.min(1, Math.round((totalSales / totalDem) * 10000) / 10000) : 1,
      on_time_rate: totalDem > 0 ? Math.min(1, Math.round((onTimeQty / totalDem) * 10000) / 10000) : 1,
      max_utilization: Math.round(maxUtil * 1000) / 1000,
    },
    solver: solverStats,
    milp: milpSummary,
    notes: [
      lp.isMip
        ? `Solved via HiGHS WASM MILP (${lp.numRows} constraints, ${lp.numCols} vars incl. ${lp.numBinary} binaries & ${lp.numInteger} integers, ${sol.seconds.toFixed(3)} s).`
        : `Solved to optimality via HiGHS WASM LP (${lp.numRows} constraints, ${lp.numCols} variables, ${sol.seconds.toFixed(3)} s).`,
      `${T} periods of ${calendar ? "a calendar month" : bucketKind === "month" ? "30 days" : `a ${bucketKind}`}, the last one shorter where the horizon ends.`,
      co2Coefs.size ? `Transport emits ${Math.round(totalCo2Kg).toLocaleString()} kg CO₂ by the factors on the routes${co2CapKg ? `, against a limit of ${Math.round(co2CapKg).toLocaleString()} kg` : ""}.`
        : `CO₂ is not worked out: no route has a "CO2 kg/unit".${co2CapKg ? " The CO₂ limit had no effect." : ""}`,
      lp.isMip
        ? `MILP enforced ${setupActivations} production setups, ${moqOrders} MOQ purchase activations, and ${integerTrucks} integer FTL truck dispatches.`
        : "What one more unit of a limit is worth comes from the solved model itself, not from a second estimate.",
    ],
    issues: val.issues,
  } as SopResult & { milp: typeof milpSummary };
}

/**
 * Release the solved HiGHS S&OP constrained plan into MRP:
 *  1. Replaces forecast demand records inside the S&OP horizon with LP-constrained deliveries.
 *  2. Writes build-ahead stock targets (`source: "sop"`) at stocking nodes so MRP builds ahead
 *     instead of recreating resource overloads.
 */
export function releaseSop(ds: Dataset) {
  const res = runSop(ds);
  if (!res.ok || res.buckets.length === 0) {
    return {
      dataset: ds,
      patch: null,
      release: {
        nodes: 0,
        records: 0,
        replaced: 0,
        constrained_qty: 0,
        unconstrained_qty: 0,
        target_nodes: 0,
      },
    };
  }

  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  const start = res.buckets[0].start;
  const end = res.buckets[res.buckets.length - 1].end;
  const lineByKey = new Map(res.demand.map((d) => [nodeKey(d.location, d.product), d]));

  const kept: NonNullable<Dataset["demand"]> = [];
  let replaced = 0;
  for (const d of next.demand ?? []) {
    const key = nodeKey(d.location, d.product);
    if (d.kind === "forecast" && lineByKey.has(key) && d.date >= start && d.date <= end) {
      replaced += 1;
      continue;
    }
    kept.push(d);
  }

  const bucketIdxFor = (iso: string): number => {
    if (iso <= start) return 0;
    for (let t = 0; t < res.buckets.length; t++) {
      if (iso >= res.buckets[t].start && iso <= res.buckets[t].end) return t;
    }
    return res.buckets.length - 1;
  };
  const retainedSo = new Map<string, number[]>();
  for (const d of kept) {
    if (d.kind !== "sales_order" || d.qty <= 0 || d.date > end) continue;
    const key = nodeKey(d.location, d.product);
    if (!lineByKey.has(key)) continue;
    let arr = retainedSo.get(key);
    if (!arr) {
      arr = new Array(res.buckets.length).fill(0);
      retainedSo.set(key, arr);
    }
    arr[bucketIdxFor(d.date)] += d.qty;
  }

  const added: NonNullable<Dataset["demand"]> = [];
  for (const line of res.demand) {
    const soArr = retainedSo.get(nodeKey(line.location, line.product));
    let carry = 0;
    for (let t = 0; t < res.buckets.length; t++) {
      const soHere = (soArr?.[t] ?? 0) + carry;
      const q = Math.round(Math.max(0, line.sales[t] - soHere) * 1000) / 1000;
      // Carry retained sales-order excess only up to the LP backlog carried into the next bucket.
      carry = Math.min(Math.max(0, soHere - line.sales[t]), line.backlog[t] ?? 0);
      if (q <= 1e-6) continue;
      const b = res.buckets[t];
      const rawId = `SOP-${line.location}-${line.product}-${String(b.index).padStart(3, "0")}`;
      const id = rawId.length <= 64
        ? rawId
        : `SOP-${crypto.createHash("sha256").update(rawId).digest("hex").slice(0, 12)}-${String(b.index).padStart(3, "0")}`;
      added.push({
        id,
        kind: "forecast",
        location: line.location,
        product: line.product,
        date: b.start,
        qty: q,
        priority: 5,
        complete_delivery: false,
        customer_ref: "",
        discount: 0,
        released: true,
        made_on: next.settings.planning_start,
        period_days: b.days,
      } as NonNullable<Dataset["demand"]>[number]);
    }
  }
  next.demand = [...kept, ...added];

  // Replace earlier S&OP stock targets with LP build-ahead inventory targets
  const keptTargets = (next.stock_targets ?? []).filter((t) => t.source !== "sop");
  const newTargets: NonNullable<Dataset["stock_targets"]> = [];
  let targetNodes = 0;
  for (const sl of res.supply) {
    if (sl.role !== "stocking") continue;
    const peak = Math.max(0, ...sl.inventory);
    if (peak <= 1e-6) continue;
    targetNodes += 1;
    newTargets.push({
      location: sl.location,
      product: sl.product,
      date: start,
      qty: 0,
      source: "sop",
    });
    for (let t = 0; t < res.buckets.length; t++) {
      newTargets.push({
        location: sl.location,
        product: sl.product,
        date: res.buckets[t].end,
        qty: Math.round(Math.max(0, sl.inventory[t]) * 1000) / 1000,
        source: "sop",
      });
    }
  }
  next.stock_targets = [...keptTargets, ...newTargets];

  return {
    dataset: next,
    patch: null,
    release: {
      nodes: res.demand.length,
      records: added.length,
      replaced,
      constrained_qty: Math.round(res.demand.reduce((s, d) => s + d.sales.reduce((a, b) => a + b, 0), 0)),
      unconstrained_qty: Math.round(res.demand.reduce((s, d) => s + d.demand.reduce((a, b) => a + b, 0), 0)),
      target_nodes: targetNodes,
    },
  };
}
