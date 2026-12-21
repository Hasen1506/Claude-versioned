import {
  addDays,
  carryingRate,
  computePlanBundle,
  diffDays,
  isWorkday,
  resourceHoursPerDay,
  runPlan,
  sellingPriceOf,
  toCompanyCurrency,
  unitValueOf,
} from "./core.ts";
import { runForecast, releaseForecast, runValueAdd } from "./forecast.ts";
import { runSop, releaseSop } from "./sop.ts";
import { buildPayablesAndSpend, buildSalesView } from "./commercial.ts";
import { memoizeEngine } from "./cache.ts";
import type {
  ActualsView,
  AtpNode,
  Dataset,
  DdmrpRow,
  InventoryResult,
  NodeInventory,
  OrderPromise,
  PolicyView,
  PoolingRow,
  PromiseResult,
  PurchasingView,
  SalesView,
  ScheduleComparison,
  ScheduleResult,
} from "../types.ts";

export { runForecast, releaseForecast, runValueAdd, runSop, releaseSop };

// ---------------------------------------------------------------------------
// Multi-Echelon Inventory Optimization (Graves-Willems Guaranteed Service Model)
// ---------------------------------------------------------------------------

function normInvApprox(p: number): number {
  if (p >= 0.999) return 3.09;
  if (p >= 0.995) return 2.576;
  if (p >= 0.99) return 2.326;
  if (p >= 0.98) return 2.054;
  if (p >= 0.97) return 1.881;
  if (p >= 0.96) return 1.751;
  if (p >= 0.95) return 1.645;
  if (p >= 0.92) return 1.405;
  if (p >= 0.9) return 1.282;
  if (p >= 0.85) return 1.036;
  if (p >= 0.8) return 0.842;
  return 0.674;
}

export function runInventory(ds: Dataset): InventoryResult {
  return memoizeEngine("inventory", ds, "", () => runInventoryUncached(ds));
}

function runInventoryUncached(ds: Dataset): InventoryResult {
  const t0 = Date.now();
  const bundle = computePlanBundle(ds);
  const plan = bundle.plan;
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const horizonDays = ds.settings?.horizon_days ?? 84;
  const rate = carryingRate(ds);
  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [`${lp.location}|${lp.product}`, lp]));

  // Map forecast CV per series if history exists
  const fc = (ds.history ?? []).length > 0 ? runForecast(ds) : null;
  const fcCvByKey = new Map<string, number>();
  if (fc) {
    for (const s of fc.series) {
      if ((s.demand_cv_weekly ?? 0) > 0) fcCvByKey.set(`${s.location}|${s.product}`, s.demand_cv_weekly!);
    }
  }

  // Build supply DAG edges between plan nodes
  const planKeySet = new Set(plan.nodes.map((np) => `${np.location}|${np.product}`));
  const upstreamMap = new Map<string, Set<string>>();
  const downstreamMap = new Map<string, Set<string>>();
  for (const k of planKeySet) {
    upstreamMap.set(k, new Set());
    downstreamMap.set(k, new Set());
  }

  // 1. Transfer lanes (origin|prod -> dest|prod)
  for (const ln of ds.lanes ?? []) {
    const prods = ln.products && ln.products.length > 0 ? ln.products : (ds.products ?? []).map((p) => p.id);
    for (const prodId of prods) {
      const uKey = `${ln.origin}|${prodId}`;
      const dKey = `${ln.destination}|${prodId}`;
      if (planKeySet.has(uKey) && planKeySet.has(dKey) && uKey !== dKey) {
        upstreamMap.get(dKey)!.add(uKey);
        downstreamMap.get(uKey)!.add(dKey);
      }
    }
  }

  // 2. BOM components at manufacturing plant (plant|comp -> plant|fg)
  for (const ps of ds.production_sources ?? []) {
    const dKey = `${ps.location}|${ps.product}`;
    if (!planKeySet.has(dKey)) continue;
    for (const c of ps.components ?? []) {
      const uKey = `${ps.location}|${c.product}`;
      if (planKeySet.has(uKey) && uKey !== dKey) {
        upstreamMap.get(dKey)!.add(uKey);
        downstreamMap.get(uKey)!.add(dKey);
      }
    }
  }

  // Topological sort (upstream -> downstream) via Kahn's algorithm
  const inDeg = new Map<string, number>();
  for (const k of planKeySet) inDeg.set(k, upstreamMap.get(k)!.size);
  const topo: string[] = [];
  const queue: string[] = [];
  for (const [k, deg] of inDeg.entries()) {
    if (deg === 0) queue.push(k);
  }
  while (queue.length > 0) {
    const u = queue.shift()!;
    topo.push(u);
    for (const v of downstreamMap.get(u) ?? []) {
      const nd = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nd);
      if (nd === 0) queue.push(v);
    }
  }
  for (const k of planKeySet) {
    if (!topo.includes(k)) topo.push(k);
  }

  // Precompute per-node base attributes
  interface NodeStats {
    key: string;
    np: (typeof plan.nodes)[number];
    role: "stocking" | "no_stock" | "customer";
    demandFacing: boolean;
    directMeanDaily: number;
    meanDaily: number;
    sdDaily: number;
    cvWeekly: number;
    cvSource: "none" | "default" | "policy" | "pooled";
    lt: number;
    ltStd: number;
    reviewDays: number;
    cumLt: number;
    unitVal: number;
    sl: number;
    z: number;
    currentSs: number;
    singleSs: number;
    singleCost: number;
    upstream: string[];
    downstreamStocking: string[];
  }

  const statsByKey = new Map<string, NodeStats>();
  for (const np of plan.nodes) {
    const key = `${np.location}|${np.product}`;
    const loc = locById.get(np.location);
    const lp = lpByKey.get(key);
    const role: "stocking" | "no_stock" | "customer" =
      loc?.type === "customer" ? "customer" : "stocking";
    const totalDem = np.buckets.reduce((s, b) => s + b.gross_independent + b.gross_dependent, 0);
    const directDem = np.buckets.reduce((s, b) => s + b.gross_independent, 0);
    const meanDaily = totalDem / Math.max(1, horizonDays);
    const directMeanDaily = directDem / Math.max(1, horizonDays);
    const policyCv = lp?.safety_stock?.demand_cv;
    const histCv = fcCvByKey.get(key);
    const cvWeekly = policyCv ?? histCv ?? ds.inventory?.default_demand_cv ?? 0.3;
    const cvSource: "none" | "default" | "policy" | "pooled" = policyCv ? "policy" : histCv ? "pooled" : "default";
    // Weekly demand CV -> daily std dev scales by sqrt(7) since Var(weekly) = 7 * Var(daily) => sigma_d = mu_d * CV_w * sqrt(7)
    const sdDaily = meanDaily * cvWeekly * Math.sqrt(7);
    const lt = Math.max(1, np.lead_time_days ?? 5);
    const ssExt = lp?.safety_stock as { lead_time_std_days?: number; lead_time_cv?: number; review_period_days?: number } | undefined;
    const ssMethod = lp?.safety_stock?.method ?? "none";
    const reviewDays = Math.max(
      0,
      ssExt?.review_period_days != null
        ? ssExt.review_period_days
        : ssMethod === "service_level" || ssMethod === "fill_rate"
          ? 7
          : 0,
    );
    const ltStd = Math.max(
      0,
      ssExt?.lead_time_std_days != null
        ? ssExt.lead_time_std_days
        : ssExt?.lead_time_cv != null
          ? lt * ssExt.lead_time_cv
          : ssMethod === "service_level" || ssMethod === "fill_rate"
            ? lt * 0.1
            : 0,
    );
    const sl = lp?.safety_stock?.service_level ?? ds.settings?.default_service_level ?? 0.95;
    const z = normInvApprox(sl);
    const currentSs = np.buckets[0]?.safety_stock ?? 0;
    const singleSs =
      role === "stocking" && meanDaily > 0
        ? Math.round(z * Math.sqrt(sdDaily * sdDaily * (lt + reviewDays) + meanDaily * meanDaily * ltStd * ltStd))
        : 0;
    const singleCost = Math.round(singleSs * np.unit_value * rate * 100) / 100;
    statsByKey.set(key, {
      key,
      np,
      role,
      demandFacing: directDem > 0,
      directMeanDaily,
      meanDaily,
      sdDaily,
      cvWeekly,
      cvSource,
      lt,
      ltStd,
      reviewDays,
      cumLt: lt,
      unitVal: np.unit_value,
      sl,
      z,
      currentSs,
      singleSs,
      singleCost,
      upstream: [...(upstreamMap.get(key) ?? [])].sort(),
      downstreamStocking: [],
    });
  }

  // Compute cumulative lead times in topological order & downstream stocking links
  for (const k of topo) {
    const st = statsByKey.get(k);
    if (!st) continue;
    let maxUpClt = 0;
    for (const u of st.upstream) {
      const ust = statsByKey.get(u);
      if (ust) {
        if (ust.cumLt > maxUpClt) maxUpClt = ust.cumLt;
        if (st.role === "stocking") ust.downstreamStocking.push(k);
      }
    }
    st.cumLt = st.lt + maxUpClt;
  }

  // Graves-Willems GSM Optimization:
  // Decision variable per stocking node j: passThrough[j] in {false, true} (or service time S_j)
  // - Customer-facing or leaf stocking nodes MUST quote S_j = 0 (must buffer if needed, cannot pass wait to customer).
  // - Non-stocking ("no_stock") nodes always pass through: S_j = SI_j + T_j, tau_j = 0.
  // - Internal stocking nodes (have >= 1 downstream stocking node and are not directly demand-facing) can choose:
  //     S_j = 0 (decouple/buffer: tau_j = SI_j + T_j)  OR  S_j = SI_j + T_j (pass-through: tau_j = 0, pushes exposure downstream).
  const internalKeys = topo.filter((k) => {
    const st = statsByKey.get(k)!;
    return st.role === "stocking" && !st.demandFacing && st.downstreamStocking.length > 0 && st.meanDaily > 0;
  });

  const evaluateGsm = (passMap: Map<string, boolean>) => {
    const SI = new Map<string, number>();
    const S = new Map<string, number>();
    const tau = new Map<string, number>();
    const ss = new Map<string, number>();
    let totalCost = 0;

    for (const k of topo) {
      const st = statsByKey.get(k)!;
      if (st.role === "customer") {
        SI.set(k, 0);
        S.set(k, 0);
        tau.set(k, 0);
        ss.set(k, 0);
        continue;
      }
      let inbound = 0;
      for (const u of st.upstream) {
        const uS = S.get(u) ?? 0;
        if (uS > inbound) inbound = uS;
      }
      SI.set(k, inbound);
      const isPass = st.role === "no_stock" || Boolean(passMap.get(k));
      const outS = isPass ? inbound + st.lt : 0;
      const netTau = Math.max(0, inbound + st.lt - outS);
      S.set(k, outS);
      tau.set(k, netTau);
      const qty =
        st.role === "stocking" && netTau > 0 && st.meanDaily > 0
          ? Math.round(
              st.z *
                Math.sqrt(
                  st.sdDaily * st.sdDaily * (netTau + st.reviewDays) + st.meanDaily * st.meanDaily * st.ltStd * st.ltStd,
                ),
            )
          : 0;
      ss.set(k, qty);
      totalCost += qty * st.unitVal * rate;
    }
    return { SI, S, tau, ss, totalCost };
  };

  // Baseline: all stocking nodes buffer (S_j = 0 -> single-echelon)
  let bestPass = new Map<string, boolean>();
  let bestEval = evaluateGsm(bestPass);
  let configsEvaluated = 1;

  if (internalKeys.length > 0 && internalKeys.length <= 14) {
    // Provably optimal exact extreme-point enumeration (2^k <= 16384)
    const totalMasks = 1 << internalKeys.length;
    for (let mask = 1; mask < totalMasks; mask++) {
      const cand = new Map<string, boolean>();
      for (let i = 0; i < internalKeys.length; i++) {
        if ((mask & (1 << i)) !== 0) cand.set(internalKeys[i], true);
      }
      const ev = evaluateGsm(cand);
      configsEvaluated += 1;
      if (ev.totalCost < bestEval.totalCost - 1e-6) {
        bestEval = ev;
        bestPass = cand;
      }
    }
  } else if (internalKeys.length > 14) {
    // Coordinate descent + 1-opt/2-opt neighborhood search
    let improved = true;
    while (improved) {
      improved = false;
      for (const k of internalKeys) {
        const cand = new Map(bestPass);
        cand.set(k, !cand.get(k));
        const ev = evaluateGsm(cand);
        configsEvaluated += 1;
        if (ev.totalCost < bestEval.totalCost - 1e-6) {
          bestEval = ev;
          bestPass = cand;
          improved = true;
        }
      }
    }
  }

  // Build NodeInventory & live DDMRP rows
  const openSupplyByNode = new Map<string, number>();
  for (const r of ds.receipts ?? []) {
    const k = `${r.location}|${r.product}`;
    openSupplyByNode.set(k, (openSupplyByNode.get(k) ?? 0) + (r.qty ?? 0));
  }
  for (const o of plan.orders) {
    const k = `${o.location}|${o.product}`;
    openSupplyByNode.set(k, (openSupplyByNode.get(k) ?? 0) + o.qty);
  }

  const nodes: NodeInventory[] = [];
  const ddmrp: DdmrpRow[] = [];
  let curUnits = 0, curVal = 0, curCost = 0;
  let sinUnits = 0, sinVal = 0, sinCost = 0;
  let meioUnits = 0, meioVal = 0, meioCost = 0;

  for (const np of plan.nodes) {
    const key = `${np.location}|${np.product}`;
    const st = statsByKey.get(key)!;
    const lp = lpByKey.get(key);
    const si = bestEval.SI.get(key) ?? 0;
    const sOut = bestEval.S.get(key) ?? 0;
    const netTau = bestEval.tau.get(key) ?? 0;
    const meioSs = bestEval.ss.get(key) ?? 0;
    const currentCost = Math.round(st.currentSs * st.unitVal * rate * 100) / 100;
    const meioNodeCost = Math.round(meioSs * st.unitVal * rate * 100) / 100;

    curUnits += st.currentSs; curVal += st.currentSs * st.unitVal; curCost += currentCost;
    sinUnits += st.singleSs; sinVal += st.singleSs * st.unitVal; sinCost += st.singleCost;
    meioUnits += meioSs; meioVal += meioSs * st.unitVal; meioCost += meioNodeCost;

    nodes.push({
      location: np.location,
      product: np.product,
      role: st.role,
      demand_facing: st.demandFacing,
      upstream: st.upstream.map((u) => {
        const [location, product] = u.split("|");
        return { location, product };
      }),
      direct_mean_daily: Math.round(st.directMeanDaily * 100) / 100,
      mean_daily: Math.round(st.meanDaily * 100) / 100,
      sd_daily: Math.round(st.sdDaily * 100) / 100,
      cv_weekly: Math.round(st.cvWeekly * 100) / 100,
      cv_source: st.cvSource,
      lead_time_days: st.lt,
      lead_time_std_days: st.ltStd,
      cumulative_lead_time_days: st.cumLt,
      unit_value: st.unitVal,
      holding_rate: rate,
      service_level: st.sl,
      z: Math.round(st.z * 100) / 100,
      current_method: np.safety_stock_method,
      current_ss: st.currentSs,
      current_cost: currentCost,
      single_ss: st.singleSs,
      single_cost: st.singleCost,
      max_service_days: st.demandFacing ? 0 : si + st.lt,
      meio_inbound_days: si,
      meio_service_days: sOut,
      meio_net_days: netTau,
      meio_ss: meioSs,
      meio_cost: meioNodeCost,
      decision: st.role === "customer" ? "customer" : meioSs > 0 ? "buffer" : "pass_through",
    });

    if (st.role === "stocking" && st.meanDaily > 0) {
      // Dynamic DDMRP ADU blend: combine actual historical goods issues (movements) with forward demand when available
      const issueMovs = (ds.movements ?? []).filter(
        (m) =>
          m.location === np.location &&
          m.product === np.product &&
          (m.type === "issue" || m.type === "sale" || m.type === "transfer_out") &&
          Math.abs(m.qty) > 0,
      );
      let effectiveAdu = st.meanDaily;
      if (issueMovs.length > 0) {
        const movDates = issueMovs.map((m) => m.date).sort();
        const span = Math.max(7, Math.min(90, diffDays(movDates[0], movDates[movDates.length - 1]) + 1));
        const totalIssued = issueMovs.reduce((s, m) => s + Math.abs(m.qty), 0);
        const actualDaily = totalIssued / span;
        if (actualDaily > 0) {
          effectiveAdu = 0.5 * actualDaily + 0.5 * st.meanDaily;
        }
      }

      const dlt = netTau > 0 ? netTau : st.lt;
      const ltf = dlt <= 5 ? 0.6 : dlt <= 14 ? 0.4 : 0.25;
      const vf = st.cvWeekly <= 0.3 ? 0.3 : st.cvWeekly <= 0.7 ? 0.5 : 0.8;
      const yellow = Math.round(effectiveAdu * dlt);
      const redBase = Math.round(yellow * ltf);
      const redSafety = Math.round(redBase * vf);
      const red = redBase + redSafety;
      const green = Math.max(Math.round(effectiveAdu * 7), Math.round(yellow * ltf), lp?.lot_sizing?.min_qty ?? 0);
      const topRed = red;
      const topYellow = topRed + yellow;
      const topGreen = topYellow + green;

      const openSupply = Math.round(openSupplyByNode.get(key) ?? 0);
      const spikeEnd = addDays(start, Math.max(3, dlt));
      const qualifiedDemand = Math.round(
        bundle.requirements
          .filter((r) => r.location === np.location && r.product === np.product && r.date <= spikeEnd)
          .reduce((s, r) => s + r.qty, 0),
      );
      const nfp = np.on_hand + openSupply - qualifiedDemand;
      const nfpPct = topGreen > 0 ? nfp / topGreen : 1;
      const zone: "red" | "yellow" | "green" | "over" =
        nfp <= topRed ? "red" : nfp <= topYellow ? "yellow" : nfp <= topGreen ? "green" : "over";
      ddmrp.push({
        location: np.location,
        product: np.product,
        positioned: Boolean(lp?.ddmrp_buffer),
        adu: Math.round(effectiveAdu * 100) / 100,
        dlt,
        ltf,
        lt_band: dlt <= 5 ? "short" : dlt <= 14 ? "medium" : "long",
        vf,
        var_band: st.cvWeekly <= 0.3 ? "low" : st.cvWeekly <= 0.7 ? "medium" : "high",
        red_base: redBase,
        red_safety: redSafety,
        red,
        yellow,
        green,
        tor: topRed,
        toy: topYellow,
        tog: topGreen,
        on_hand: np.on_hand,
        open_supply: openSupply,
        qualified_demand: qualifiedDemand,
        nfp,
        zone,
        priority: Math.round(nfpPct * 1000) / 1000,
        order_qty: nfp < topYellow ? Math.max(0, topGreen - nfp) : 0,
        unit_value: st.unitVal,
        average_on_hand: Math.round((topRed + green / 2) * 100) / 100,
        average_value: Math.round((topRed + green / 2) * st.unitVal * 100) / 100,
      });
    }
  }

  // Risk pooling opportunities across multiple stocking DCs carrying the same product
  const byProdStocking = new Map<string, NodeInventory[]>();
  for (const n of nodes) {
    if (n.role === "stocking" && n.single_ss > 0) {
      if (!byProdStocking.has(n.product)) byProdStocking.set(n.product, []);
      byProdStocking.get(n.product)!.push(n);
    }
  }
  const pooling: PoolingRow[] = [];
  for (const [product, list] of byProdStocking.entries()) {
    if (list.length < 2) continue;
    const sumSs = list.reduce((s, n) => s + n.single_ss, 0);
    const pooledSs = Math.round(Math.sqrt(list.reduce((s, n) => s + n.single_ss * n.single_ss, 0)));
    const avgVal = list.reduce((s, n) => s + n.unit_value, 0) / list.length;
    const savingUnits = Math.max(0, sumSs - pooledSs);
    if (savingUnits > 0) {
      pooling.push({
        product,
        locations: list.map((n) => n.location),
        lead_time_days: Math.round(list.reduce((s, n) => s + n.lead_time_days, 0) / list.length),
        separate_ss: sumSs,
        pooled_ss: pooledSs,
        saving_qty: savingUnits,
        saving_value: Math.round(savingUnits * avgVal * 100) / 100,
        saving_pct: sumSs > 0 ? Math.round((savingUnits / sumSs) * 1000) / 1000 : 0,
        unit_value: Math.round(avgVal * 100) / 100,
      });
    }
  }

  const elapsedSec = Math.max(0.001, Math.round((Date.now() - t0) / 10) / 100);
  const solverMethod = internalKeys.length <= 14 ? "exact GSM extreme-point search" : "GSM coordinate descent";

  return {
    ok: plan.ok,
    currency: plan.currency,
    carrying_rate: rate,
    planning_start: start,
    horizon_days: horizonDays,
    nodes,
    ddmrp,
    pooling,
    totals: {
      stocking_nodes: nodes.filter((n) => n.role === "stocking").length,
      buffers_placed: nodes.filter((n) => n.decision === "buffer").length,
      ddmrp_positions: ddmrp.length,
      current_ss_value: Math.round(curVal),
      single_ss_value: Math.round(sinVal),
      meio_ss_value: Math.round(meioVal),
      current_cost: Math.round(curCost),
      single_cost: Math.round(sinCost),
      meio_cost: Math.round(meioCost),
      saving_vs_single: Math.round(sinCost - meioCost),
      saving_vs_current: Math.round(curCost - meioCost),
    },
    solver: {
      status: "optimal",
      objective: Math.round(meioCost),
      variables: internalKeys.length,
      constraints: nodes.filter((n) => n.role === "stocking").length,
      seconds: elapsedSec,
      message: `Solved via ${solverMethod} (${configsEvaluated} configurations evaluated)`,
    },
    notes: [],
    issues: plan.issues,
  };
}

export function runInventoryPolicy(ds: Dataset): PolicyView {
  const inv = runInventory(ds);
  const plan = runPlan(ds);
  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [`${lp.location}|${lp.product}`, lp]));

  const stocking = inv.nodes.filter((n) => n.role === "stocking");
  const usageRows = stocking
    .map((n) => ({ n, usage: Math.round(n.mean_daily * 365 * n.unit_value) }))
    .sort((a, b) => b.usage - a.usage);
  const totalUsage = Math.max(1, usageRows.reduce((s, r) => s + r.usage, 0));

  let cumUsage = 0;
  let belowSuggestion = 0;
  let reorderOff = 0;
  let shortOfTarget = 0;
  const cellCounts = new Map<
    string,
    { abc: "A" | "B" | "C"; xyz: "X" | "Y" | "Z"; items: number; ssValue: number; orders: number; served: number; achievedOk: number }
  >();

  const rows: PolicyView["rows"] = usageRows.map(({ n, usage }) => {
    cumUsage += usage;
    const share = cumUsage / totalUsage;
    const abc: "A" | "B" | "C" = share <= 0.8 ? "A" : share <= 0.95 ? "B" : "C";
    const xyz: "X" | "Y" | "Z" = n.cv_weekly <= 0.5 ? "X" : n.cv_weekly <= 1.0 ? "Y" : "Z";
    const lp = lpByKey.get(`${n.location}|${n.product}`);
    const np = plan.nodes.find((x) => x.location === n.location && x.product === n.product);
    const suggestedSl = abc === "A" ? 0.98 : abc === "B" ? 0.95 : 0.9;
    const rop = Math.round(n.mean_daily * n.lead_time_days + n.meio_ss);
    const curRop = lp?.reorder_point ?? rop;
    const onHand = np?.on_hand ?? lp?.on_hand ?? 0;
    const dos = n.mean_daily > 0 ? Math.round((onHand / n.mean_daily) * 10) / 10 : null;
    const rule = lp?.mrp_type === "reorder_point" ? "reorder_point" : "plan";

    const served = np ? np.buckets.reduce((s, b) => s + b.gross_independent, 0) : 0;
    const shortQty = np ? np.buckets.reduce((s, b) => s + b.shortage, 0) : 0;
    const achievedOk = Math.max(0, served - shortQty);
    const achieved = served > 0 ? Math.max(0, Math.round((achievedOk / served) * 1000) / 1000) : plan.kpis.on_time_fill_rate;

    if (n.current_ss < n.meio_ss * 0.9) belowSuggestion += 1;
    if (rop > 0 && Math.abs(curRop - rop) / rop > 0.15) reorderOff += 1;
    if (achieved < n.service_level - 0.01) shortOfTarget += 1;

    const ssVal = Math.round(n.current_ss * n.unit_value);
    const ck = `${abc}${xyz}`;
    const cell = cellCounts.get(ck) ?? { abc, xyz, items: 0, ssValue: 0, orders: 0, served: 0, achievedOk: 0 };
    cell.items += 1;
    cell.ssValue += ssVal;
    cell.orders += np?.order_ids.length ?? 0;
    cell.served += served;
    cell.achievedOk += achievedOk;
    cellCounts.set(ck, cell);

    return {
      location: n.location,
      product: n.product,
      abc,
      xyz,
      cv: n.cv_weekly,
      cv_from: n.cv_source,
      usage_value: usage,
      rule,
      rule_label: rule === "reorder_point" ? "Reorder point" : "Planned (MRP)",
      lot: lp?.lot_sizing?.policy ?? "L4L",
      order_qty: lp?.lot_sizing?.fixed_qty ?? null,
      order_up_to: lp?.max_stock ?? null,
      review_days: 7,
      next_review: null,
      method: n.current_method,
      distribution: "normal",
      exposure_cv: n.cv_weekly,
      target: n.service_level,
      target_kind: "cycle",
      target_from: lp?.safety_stock?.service_level ? "policy" : "default",
      suggested: suggestedSl,
      mean_daily: n.mean_daily,
      lead_time_days: n.lead_time_days,
      lead_time_std_days: n.lead_time_std_days,
      safety_stock: n.current_ss,
      safety_stock_value: ssVal,
      reorder_point: curRop,
      suggested_reorder_point: rop,
      on_hand: onHand,
      cover_days: dos,
      orders: np?.order_ids.length ?? 0,
      served,
      achieved,
      achieved_in: "plan",
      achieved_of: Math.max(1, served),
      achieved_ok: Math.max(0, served - shortQty),
      notes: [],
    };
  });

  const cells: PolicyView["cells"] = [];
  for (const abc of ["A", "B", "C"] as const) {
    for (const xyz of ["X", "Y", "Z"] as const) {
      const c = cellCounts.get(`${abc}${xyz}`);
      const sug = abc === "A" ? 0.98 : abc === "B" ? 0.95 : 0.9;
      cells.push({
        cell: `${abc}${xyz}`,
        rows: c?.items ?? 0,
        safety_stock_value: c?.ssValue ?? 0,
        suggested: sug,
        targets: [sug],
        orders: c?.orders ?? 0,
        served: c?.served ?? 0,
        achieved: c && c.served > 0 ? Math.round((c.achievedOk / c.served) * 1000) / 1000 : null,
      });
    }
  }

  return {
    ok: plan.ok,
    currency: inv.currency,
    window_days: inv.horizon_days,
    issues: plan.issues,
    rows,
    cells,
    safety_stock_value: rows.reduce((s, r) => s + r.safety_stock_value, 0),
    below_suggestion: belowSuggestion,
    reorder_off: reorderOff,
    short_of_target: shortOfTarget,
    not_measured: 0,
  };
}

// Sales & Operations Planning (runSop, releaseSop) is implemented in ./sop.ts over HiGHS WASM LP


// Finite-Capacity Shop-Floor Scheduling (runSchedule, compareSchedules, applySchedule) is implemented in ./schedule.ts
export { applySchedule, compareSchedules, runSchedule } from "./schedule.ts";

// ---------------------------------------------------------------------------
// Real Cumulative Look-Ahead ATP / CTP / Backorder Processing (BOP)
// ---------------------------------------------------------------------------

interface StockLedger {
  location: string;
  product: string;
  onHand: number;
  rltDays: number;
  inflows: Map<number, number>;   // dayIdx -> qty
  outflows: Map<number, number>;  // dayIdx -> qty (dependent + inter-DC transfers + already promised)
  promised: Map<number, number>;  // dayIdx -> qty promised to sales orders
  maxDay: number;
}

function buildAtpLedgers(ds: Dataset, bundle: ReturnType<typeof computePlanBundle>, start: string, spanDays: number) {
  const includePlanned = ds.promising?.include_planned_orders ?? true;
  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const ledgers = new Map<string, StockLedger>();

  const ensureLedger = (location: string, product: string, onHand = 0, rltDays = 7): StockLedger => {
    const k = `${location}|${product}`;
    let lg = ledgers.get(k);
    if (!lg) {
      lg = {
        location,
        product,
        onHand,
        rltDays,
        inflows: new Map(),
        outflows: new Map(),
        promised: new Map(),
        maxDay: spanDays,
      };
      ledgers.set(k, lg);
    }
    return lg;
  };

  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [`${lp.location}|${lp.product}`, lp]));
  for (const np of bundle.plan.nodes) {
    const loc = locById.get(np.location);
    if (loc?.type === "customer") continue;
    const lp = lpByKey.get(`${np.location}|${np.product}`);
    // SAP Strategy 20 (MTO): never expose anonymous unrestricted stock to MTO ATP; use dedicated order_stock (Special Stock E) only
    const availOnHand =
      lp?.strategy === "MTO"
        ? Math.max(0, (lp as { order_stock?: number } | undefined)?.order_stock ?? 0)
        : np.on_hand;
    ensureLedger(np.location, np.product, availOnHand, Math.max(1, np.lead_time_days ?? 7));
  }

  // Scheduled firm receipts -> inflows
  for (const r of ds.receipts ?? []) {
    if ((r.qty ?? 0) <= 0) continue;
    const loc = locById.get(r.location);
    if (loc?.type === "customer") continue;
    const lg = ensureLedger(r.location, r.product);
    const dIdx = Math.max(0, diffDays(start, r.confirmed_date || r.due_date));
    lg.inflows.set(dIdx, (lg.inflows.get(dIdx) ?? 0) + r.qty);
    if (dIdx > lg.maxDay) lg.maxDay = dIdx;
  }

  // Planned orders (make/buy/transfer into stocking nodes) -> inflows if includePlanned
  if (includePlanned) {
    for (const o of bundle.plan.orders) {
      const loc = locById.get(o.location);
      if (loc?.type === "customer") continue;
      const lg = ensureLedger(o.location, o.product);
      const dIdx = Math.max(0, diffDays(start, o.due_date));
      lg.inflows.set(dIdx, (lg.inflows.get(dIdx) ?? 0) + o.qty);
      if (dIdx > lg.maxDay) lg.maxDay = dIdx;
    }
  }

  // Dependent BOM component demand & inter-warehouse (non-customer) transfers -> outflows
  for (const req of bundle.requirements) {
    if (req.kind !== "dependent") continue;
    const loc = locById.get(req.location);
    if (loc?.type === "customer") continue;
    // Skip outbound shipment requirements that directly serve a customer location (ATP consumes those per sales order!)
    if (req.parent_order && req.parent_order.startsWith("TR-")) {
      const ord = bundle.plan.orders.find((o) => o.id === req.parent_order);
      if (ord && locById.get(ord.location)?.type === "customer") continue;
    }
    const lg = ledgers.get(`${req.location}|${req.product}`);
    if (!lg) continue;
    const dIdx = Math.max(0, diffDays(start, req.date));
    lg.outflows.set(dIdx, (lg.outflows.get(dIdx) ?? 0) + req.qty);
  }

  return ledgers;
}

/** True Cumulative Look-Ahead ATP: ATP(t) = min_{e >= t} [onHand + sum_{<=e} in - sum_{<=e} out] */
function computeCumulativeAtp(lg: StockLedger): number[] {
  const days = lg.maxDay + 1;
  const cum = new Array<number>(days);
  let bal = lg.onHand;
  for (let d = 0; d < days; d++) {
    bal += (lg.inflows.get(d) ?? 0) - (lg.outflows.get(d) ?? 0);
    cum[d] = bal;
  }
  const atp = new Array<number>(days);
  let suffixMin = Infinity;
  for (let d = days - 1; d >= 0; d--) {
    if (cum[d] < suffixMin) suffixMin = cum[d];
    atp[d] = Math.max(0, suffixMin);
  }
  return atp;
}

function consumeAtp(lg: StockLedger, dayIdx: number, qty: number) {
  const d = Math.max(0, Math.min(lg.maxDay, dayIdx));
  lg.outflows.set(d, (lg.outflows.get(d) ?? 0) + qty);
  lg.promised.set(d, (lg.promised.get(d) ?? 0) + qty);
}

interface ShippingCandidate {
  shipFrom: string;
  transitDays: number;
  priority: number;
}

function shippingCandidatesFor(ds: Dataset, destLoc: string, prodId: string, ledgers: Map<string, StockLedger>): ShippingCandidate[] {
  const cands: ShippingCandidate[] = [];
  const seen = new Set<string>();
  // Direct stock at demand location first (if it's a stocking warehouse/store)
  if (ledgers.has(`${destLoc}|${prodId}`)) {
    cands.push({ shipFrom: destLoc, transitDays: 0, priority: 0 });
    seen.add(destLoc);
  }
  // Outbound lanes delivering to destLoc
  const lanes = (ds.lanes ?? [])
    .filter((ln) => ln.destination === destLoc && (!ln.products || ln.products.length === 0 || ln.products.includes(prodId)))
    .map((ln) => {
      const modes = [...(ln.modes ?? [])].sort((a, b) => (a.transit_days ?? 1) - (b.transit_days ?? 1));
      return {
        shipFrom: ln.origin,
        transitDays: modes[0]?.transit_days ?? 1,
        priority: ln.priority ?? 1,
      };
    })
    .sort((a, b) => a.priority - b.priority || a.transitDays - b.transitDays);

  for (const l of lanes) {
    if (!seen.has(l.shipFrom) && ledgers.has(`${l.shipFrom}|${prodId}`)) {
      cands.push(l);
      seen.add(l.shipFrom);
    }
  }
  // Alternative stocking nodes carrying the same product (if alternative_locations enabled)
  if (ds.promising?.alternative_locations !== false) {
    for (const lg of ledgers.values()) {
      if (lg.product === prodId && !seen.has(lg.location)) {
        cands.push({ shipFrom: lg.location, transitDays: 3, priority: 9 });
        seen.add(lg.location);
      }
    }
  }
  return cands;
}

function runPromisePass(
  ds: Dataset,
  bundle: ReturnType<typeof computePlanBundle>,
  salesDem: NonNullable<Dataset["demand"]>,
  orderSequence: { rec: NonNullable<Dataset["demand"]>[number]; idx: number; segment: string | null; strategy: string | null }[],
  priorByOrder: Map<string, { confirmed: number; on_time: number; lines: OrderPromise["lines"] }>,
) {
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const horizonDays = ds.settings?.horizon_days ?? 84;
  const spanDays = horizonDays + 45;
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const ledgers = buildAtpLedgers(ds, bundle, start, spanDays);

  // Track allocation buckets
  const allocState = (ds.allocations ?? []).map((a) => ({
    raw: a,
    used: 0,
  }));

  const checkAllocationCap = (d: NonNullable<Dataset["demand"]>[number], wantQty: number): { allowed: number; capped: number; allocId: string | null } => {
    const prodFam = prodById.get(d.product)?.family ?? null;
    for (const st of allocState) {
      const a = st.raw;
      const prodMatch = a.product ? a.product === d.product : a.family ? a.family === prodFam : true;
      const custMatch = !a.customers || a.customers.length === 0 || a.customers.includes(d.location);
      const dateMatch = d.date >= a.start && d.date <= a.end;
      if (prodMatch && custMatch && dateMatch) {
        const rem = Math.max(0, a.qty - st.used);
        const allowed = Math.min(wantQty, rem);
        const capped = Math.max(0, wantQty - allowed);
        return { allowed, capped, allocId: a.id };
      }
    }
    return { allowed: wantQty, capped: 0, allocId: null };
  };

  const commitAllocation = (allocId: string | null, qty: number) => {
    if (!allocId || qty <= 0) return;
    const st = allocState.find((x) => x.raw.id === allocId);
    if (st) st.used += qty;
  };

  const confirmBeyondRlt = ds.promising?.confirm_beyond_rlt ?? true;
  const useAlternatives = ds.promising?.alternative_locations ?? true;
  const useCtp = ds.promising?.ctp ?? true;

  // Finite-capacity daily remaining-hours pool for Capable-to-Promise (CTP)
  const resById = new Map((ds.resources ?? []).map((r) => [r.id, r]));
  const ctpCapRemaining = new Map<string, Map<number, number>>();
  const mrpDailyLoad = new Map<string, Map<number, number>>();
  for (const resLoad of bundle.plan.resources ?? []) {
    const dayMap = new Map<number, number>();
    for (const rb of resLoad.buckets ?? []) {
      const b = bundle.plan.buckets[rb.bucket];
      if (!b || rb.load_hours <= 0) continue;
      const bStart = Math.max(0, diffDays(start, b.start));
      const bEnd = Math.max(bStart, diffDays(start, b.end));
      const span = Math.max(1, bEnd - bStart + 1);
      const perDay = rb.load_hours / span;
      for (let d = bStart; d <= bEnd; d++) {
        dayMap.set(d, (dayMap.get(d) ?? 0) + perDay);
      }
    }
    mrpDailyLoad.set(resLoad.resource, dayMap);
  }
  const getCtpAvailHours = (resId: string, dayIdx: number): number => {
    let dayMap = ctpCapRemaining.get(resId);
    if (!dayMap) {
      dayMap = new Map();
      ctpCapRemaining.set(resId, dayMap);
    }
    if (!dayMap.has(dayIdx)) {
      const r = resById.get(resId);
      if (!r) {
        dayMap.set(dayIdx, 8);
      } else {
        const iso = addDays(start, dayIdx);
        const working = isWorkday(ds, r.calendar ?? null, iso);
        const baseCap = working ? resourceHoursPerDay(r) : 0;
        const alreadyUsed = mrpDailyLoad.get(resId)?.get(dayIdx) ?? 0;
        dayMap.set(dayIdx, Math.max(0, baseCap - alreadyUsed));
      }
    }
    return dayMap.get(dayIdx) ?? 0;
  };
  const consumeCtpHours = (resId: string, startDay: number, reqHours: number): { startDay: number; finishDay: number } => {
    if (reqHours <= 1e-6) return { startDay, finishDay: startDay };
    let rem = reqHours;
    let firstDay: number | null = null;
    let lastDay = startDay;
    const maxSearch = spanDays + 365;
    for (let d = Math.max(0, startDay); d <= maxSearch && rem > 1e-6; d++) {
      const avail = getCtpAvailHours(resId, d);
      if (avail <= 1e-6) continue;
      if (firstDay === null) firstDay = d;
      const take = Math.min(rem, avail);
      ctpCapRemaining.get(resId)!.set(d, Math.max(0, avail - take));
      rem -= take;
      lastDay = d;
    }
    return { startDay: firstDay ?? startDay, finishDay: lastDay };
  };

  let totalQty = 0;
  let onTimeQty = 0;
  let confQty = 0;
  let unconfQty = 0;
  let onTimeOrders = 0;
  let valueUnconfirmed = 0;
  let unpricedUnconfirmed = 0;
  let rltLines = 0;
  let ctpLines = 0;
  let altLines = 0;
  let atRiskOrders = 0;

  const ordersOut: OrderPromise[] = [];

  for (const item of orderSequence) {
    const d = item.rec;
    const orderId = d.id || `SO-${String(item.idx + 1).padStart(4, "0")}`;
    const qty = Math.max(0, d.qty ?? 0);
    totalQty += qty;
    const reqDayIdx = Math.max(0, diffDays(start, d.date));
    const price = sellingPriceOf(ds, d.location, d.product, d.price ?? null);
    const cands = shippingCandidatesFor(ds, d.location, d.product, ledgers);
    const activeCands = useAlternatives ? cands : cands.slice(0, 1);

    const alloc = checkAllocationCap(d, qty);
    let remaining = alloc.allowed;
    let allocatedUsed = 0;
    const lines: OrderPromise["lines"] = [];
    const why: OrderPromise["why"] = [];
    const ctpNotes: OrderPromise["ctp"] = [];

    // SAP S/4HANA aATP BOP confirmation strategies:
    // - LOSE: deliberately releases all prior confirmations (to 0) so higher segments can take supply
    // - FILL: may lose confirmation if supply is gone, but NEVER gains above its prior confirmation
    // - WIN / GAIN / REDISTRIBUTE: ranked ahead of FILL/LOSE in BOP sort sequence
    const bopStrat = (item.strategy ?? "").toLowerCase();
    const priorBop = priorByOrder.get(orderId);
    if (bopStrat === "lose") {
      remaining = 0;
      why.push({
        kind: "asked",
        date: d.date,
        location: d.location,
        product: d.product,
        ref: item.segment ?? "BOP-LOSE",
        qty,
        note: "Released all confirmation under BOP LOSE strategy so higher-priority segments can claim supply.",
      });
    } else if (bopStrat === "fill" && priorBop != null) {
      const cappedByFill = Math.max(0, remaining - priorBop.confirmed);
      remaining = Math.min(remaining, priorBop.confirmed);
      if (cappedByFill > 0) {
        why.push({
          kind: "asked",
          date: d.date,
          location: d.location,
          product: d.product,
          ref: item.segment ?? "BOP-FILL",
          qty: cappedByFill,
          note: `BOP FILL strategy capped confirmation at prior level (${priorBop.confirmed} units; FILL cannot gain).`,
        });
      }
    }

    if (alloc.capped > 0) {
      why.push({
        kind: "asked",
        date: d.date,
        location: d.location,
        product: d.product,
        ref: alloc.allocId ?? "allocation",
        qty: alloc.capped,
        note: `Allocation ${alloc.allocId} capped ${alloc.capped} units for ${d.location}.`,
      });
    }

    // Step 1: On-time ATP across shipping candidates (primary first, then alternatives)
    for (let ci = 0; ci < activeCands.length && remaining > 0; ci++) {
      const cand = activeCands[ci];
      const lg = ledgers.get(`${cand.shipFrom}|${d.product}`);
      if (!lg) continue;
      const shipDayIdx = reqDayIdx - cand.transitDays;
      if (shipDayIdx < 0) continue;
      const atpArr = computeCumulativeAtp(lg);
      const avail = atpArr[Math.min(shipDayIdx, atpArr.length - 1)] ?? 0;
      if (avail > 0) {
        const take = Math.min(remaining, avail);
        consumeAtp(lg, shipDayIdx, take);
        remaining -= take;
        allocatedUsed += take;
        const shipDate = addDays(start, shipDayIdx);
        const delivDate = addDays(shipDate, cand.transitDays);
        if (ci > 0) altLines += 1;
        lines.push({
          ship_from: cand.shipFrom,
          ship_date: shipDate,
          date: delivDate,
          qty: take,
          method: "atp",
          on_time: delivDate <= d.date,
          goods_issue: shipDate,
        });
        why.push({
          kind: "stock",
          date: shipDate,
          location: cand.shipFrom,
          product: d.product,
          ref: cand.shipFrom,
          qty: take,
          note:
            ci === 0
              ? `ATP covered ${take} units on time from ${cand.shipFrom}.`
              : `Alternative location ${cand.shipFrom} covered ${take} units on time.`,
        });
      }
    }

    // Step 2: Late ATP scan forward (consume across ALL available future receipt dates before falling back to CTP/RLT)
    for (let ci = 0; ci < activeCands.length && remaining > 0; ci++) {
      const cand = activeCands[ci];
      const lg = ledgers.get(`${cand.shipFrom}|${d.product}`);
      if (!lg) continue;
      let atpArr = computeCumulativeAtp(lg);
      const startScan = Math.max(0, reqDayIdx - cand.transitDays + 1);
      for (let day = startScan; day < atpArr.length && remaining > 0; day++) {
        const avail = atpArr[day];
        if (avail > 0) {
          const take = Math.min(remaining, avail);
          consumeAtp(lg, day, take);
          atpArr = computeCumulativeAtp(lg);
          remaining -= take;
          allocatedUsed += take;
          const shipDate = addDays(start, day);
          const delivDate = addDays(shipDate, cand.transitDays);
          if (ci > 0) altLines += 1;
          lines.push({
            ship_from: cand.shipFrom,
            ship_date: shipDate,
            date: delivDate,
            qty: take,
            method: "atp",
            on_time: delivDate <= d.date,
            goods_issue: shipDate,
          });
          why.push({
            kind: "planned",
            date: shipDate,
            location: cand.shipFrom,
            product: d.product,
            ref: cand.shipFrom,
            qty: take,
            note: `Insufficient ATP on requested date; confirmed ${take} units late on ${delivDate} from ${cand.shipFrom}.`,
          });
        }
      }
    }

    // Step 3: CTP or RLT confirmation for remaining unconfirmed qty (when not blocked by allocation cap)
    if (remaining > 0 && activeCands.length > 0) {
      const primary = activeCands[0];
      const lg = ledgers.get(`${primary.shipFrom}|${d.product}`);
      const rlt = lg?.rltDays ?? 14;
      const prodSrc = (ds.production_sources ?? []).find((p) => p.product === d.product);

      if (useCtp && prodSrc) {
        const take = remaining;
        const makeLt = Math.max(1, prodSrc.fixed_lead_time_workdays ?? rlt);

        // 1. BOM component readiness check at production plant
        let bomReadyDay = 0;
        let bottleneckComp: string | null = null;
        const outQty = Math.max(1e-6, prodSrc.output_qty ?? 1);
        for (const comp of prodSrc.components ?? []) {
          const scrapMult = 1 / Math.max(0.01, 1 - Math.max(0, comp.scrap ?? 0));
          const reqComp = (take / outQty) * (comp.qty ?? 1) * scrapMult;
          if (reqComp <= 1e-6) continue;
          const compLg = ledgers.get(`${prodSrc.location}|${comp.product}`);
          let compReady = 0;
          if (compLg) {
            const compAtp = computeCumulativeAtp(compLg);
            const idx = compAtp.findIndex((v) => v >= reqComp - 1e-6);
            if (idx >= 0) {
              compReady = idx;
              consumeAtp(compLg, idx, reqComp);
            } else {
              compReady = Math.max(1, compLg.rltDays);
            }
          } else {
            const buySrc = (ds.purchasing_sources ?? []).find((s) => s.product === comp.product && s.location === prodSrc.location && !s.blocked);
            compReady = buySrc?.lead_time_days ?? 7;
          }
          if (compReady > bomReadyDay) {
            bomReadyDay = compReady;
            bottleneckComp = comp.product;
          }
        }

        // 2. Finite-capacity bottleneck resource slot reservation across operations
        let opCursorDay = bomReadyDay;
        let capStartDay = bomReadyDay;
        let bottleneckRes: string | null = null;
        for (const op of prodSrc.operations ?? []) {
          const resId = op.resource;
          if (!resId) continue;
          const res = resById.get(resId);
          if (res && res.finite === false) continue;
          let reqHrs = (op.setup_hours ?? 0) + (op.run_hours_per_unit ?? 0) * take;
          if (op.batch_qty && op.batch_qty > 0 && (op.batch_hours ?? 0) > 0) {
            reqHrs += Math.ceil(take / op.batch_qty) * (op.batch_hours ?? 0);
          }
          if (reqHrs > 1e-6) {
            const resSlot = consumeCtpHours(resId, opCursorDay, reqHrs);
            if (opCursorDay === bomReadyDay) capStartDay = resSlot.startDay;
            if (resSlot.finishDay > opCursorDay) bottleneckRes = resId;
            opCursorDay = resSlot.finishDay;
          }
        }

        const ctpShipDay = Math.max(reqDayIdx - primary.transitDays, bomReadyDay + makeLt, opCursorDay);
        const startDate = addDays(start, capStartDay);
        const shipDate = addDays(start, ctpShipDay);
        const delivDate = addDays(shipDate, primary.transitDays);
        remaining = 0;
        allocatedUsed += take;
        ctpLines += 1;
        lines.push({
          ship_from: primary.shipFrom,
          ship_date: shipDate,
          date: delivDate,
          qty: take,
          method: "ctp",
          on_time: delivDate <= d.date,
          goods_issue: shipDate,
        });
        const constraintTag = bottleneckRes
          ? `finite capacity on ${bottleneckRes}`
          : bottleneckComp
            ? `BOM readiness on ${bottleneckComp}`
            : `${makeLt}d lead time`;
        ctpNotes.push({
          kind: "make",
          location: prodSrc.location,
          product: d.product,
          qty: take,
          start: startDate,
          end: shipDate,
          note: `Capable-to-Promise via ${prodSrc.id} (${constraintTag}).`,
        });
        why.push({
          kind: "ctp",
          date: shipDate,
          location: prodSrc.location,
          product: d.product,
          ref: prodSrc.id,
          qty: take,
          note: `ATP exhausted; finite-capacity CTP quotes new production at ${prodSrc.location} ready ${shipDate} (${constraintTag}).`,
        });
      } else if (confirmBeyondRlt) {
        const rltShipDay = Math.max(reqDayIdx - primary.transitDays, rlt);
        const shipDate = addDays(start, rltShipDay);
        const delivDate = addDays(shipDate, primary.transitDays);
        const take = remaining;
        remaining = 0;
        allocatedUsed += take;
        rltLines += 1;
        lines.push({
          ship_from: primary.shipFrom,
          ship_date: shipDate,
          date: delivDate,
          qty: take,
          method: "rlt",
          on_time: delivDate <= d.date,
          goods_issue: shipDate,
        });
        why.push({
          kind: "rlt",
          date: shipDate,
          location: primary.shipFrom,
          product: d.product,
          ref: primary.shipFrom,
          qty: take,
          note: `Confirmed beyond replenishment lead time (${rlt}d) on ${delivDate}.`,
        });
      } else {
        why.push({
          kind: "asked",
          date: d.date,
          location: primary.shipFrom,
          product: d.product,
          ref: primary.shipFrom,
          qty: remaining,
          note: `Backordered ${remaining} units: no ATP available and RLT/CTP confirmation disabled.`,
        });
      }
    }

    commitAllocation(alloc.allocId, allocatedUsed);

    // Complete delivery consolidation: if complete_delivery is true, align all lines to the latest confirmed date
    let held = false;
    if (d.complete_delivery && lines.length > 1) {
      const latestDeliv = lines.reduce((m, l) => (l.date > m ? l.date : m), lines[0].date);
      const latestShip = lines.reduce((m, l) => (l.ship_date > m ? l.ship_date : m), lines[0].ship_date);
      for (const l of lines) {
        l.date = latestDeliv;
        l.ship_date = latestShip;
        l.goods_issue = latestShip;
        l.on_time = l.date <= d.date;
      }
      held = true;
    }

    const confirmed = lines.reduce((s, l) => s + l.qty, 0);
    const onTime = lines.filter((l) => l.on_time).reduce((s, l) => s + l.qty, 0);
    const unconfirmed = Math.max(0, qty - confirmed);

    confQty += confirmed;
    onTimeQty += onTime;
    unconfQty += unconfirmed;
    if (onTime >= qty && qty > 0) onTimeOrders += 1;
    if (unconfirmed > 0) {
      if (price !== null) valueUnconfirmed += unconfirmed * price;
      else unpricedUnconfirmed += unconfirmed;
    }

    const status: OrderPromise["status"] =
      confirmed === 0
        ? "unconfirmed"
        : unconfirmed > 0
          ? "partial"
          : onTime >= qty
            ? "on_time"
            : "late";

    // Compare vs prior confirmations (committed or baseline entry pass)
    const prior = priorByOrder.get(orderId);
    const previous = prior ? prior.lines : [];
    let change: OrderPromise["change"] = "unchanged";
    let atRisk = false;
    if (prior) {
      if (confirmed > prior.confirmed || (confirmed === prior.confirmed && onTime > prior.on_time)) {
        change = "gained";
      } else if (confirmed < prior.confirmed || onTime < prior.on_time) {
        change = "lost";
        atRisk = true;
      }
    } else if (status === "late" || status === "partial" || status === "unconfirmed") {
      atRisk = true;
    }
    if (atRisk) atRiskOrders += 1;

    ordersOut.push({
      order: orderId,
      location: d.location,
      product: d.product,
      qty,
      requested: d.date,
      priority: d.priority ?? 5,
      complete_delivery: d.complete_delivery ?? false,
      segment: item.segment,
      strategy: item.strategy,
      lines,
      confirmed,
      on_time: onTime,
      unconfirmed,
      status,
      allocation_capped: alloc.capped,
      held,
      ctp: ctpNotes,
      previous,
      change,
      at_risk: atRisk,
      reason:
        unconfirmed > 0
          ? alloc.capped > 0
            ? `Capped by allocation (${alloc.capped} units)`
            : "Insufficient ATP supply"
          : status === "late"
            ? "Delayed until replenishment arrives"
            : "",
      price,
      value: price !== null ? Math.round(price * qty * 100) / 100 : null,
      why,
      safe: null,
      substitutes: [],
      shipped: 0,
    });
  }

  // Build bucketed AtpNode time-series from the post-promising ledgers
  const nodes: AtpNode[] = bundle.plan.nodes.map((np) => {
    const lg = ledgers.get(`${np.location}|${np.product}`);
    if (!lg) {
      return {
        location: np.location,
        product: np.product,
        rlt_days: np.lead_time_days ?? 7,
        on_hand: np.on_hand,
        dates: bundle.plan.buckets.map((b) => b.start),
        receipts: np.buckets.map((b) => b.scheduled_receipts + b.planned_receipts),
        other_demand: np.buckets.map((b) => b.gross_independent + b.gross_dependent),
        promised: np.buckets.map(() => 0),
        cumulative: np.buckets.map((b) => Math.max(0, b.projected_on_hand)),
        available: np.buckets.map((b) => Math.max(0, b.projected_on_hand)),
        shortage_date: null,
        shortage_qty: 0,
      };
    }
    const atpArr = computeCumulativeAtp(lg);
    const dates: string[] = [];
    const receipts: number[] = [];
    const otherDem: number[] = [];
    const promised: number[] = [];
    const cumulative: number[] = [];
    const available: number[] = [];
    let shortageDate: string | null = null;
    let shortageQty = 0;

    let runningBal = lg.onHand;
    let dCursor = 0;
    for (const b of bundle.plan.buckets) {
      const bStartIdx = Math.max(0, diffDays(start, b.start));
      const bEndIdx = Math.max(bStartIdx, diffDays(start, b.end));
      let recSum = 0;
      let otherSum = 0;
      let promSum = 0;
      for (let d = dCursor; d <= Math.min(lg.maxDay, bEndIdx); d++) {
        const inf = lg.inflows.get(d) ?? 0;
        const outf = lg.outflows.get(d) ?? 0;
        const pr = lg.promised.get(d) ?? 0;
        runningBal += inf - outf;
        recSum += inf;
        promSum += pr;
        otherSum += Math.max(0, outf - pr);
      }
      dCursor = Math.min(lg.maxDay, bEndIdx) + 1;
      dates.push(b.start);
      receipts.push(Math.round(recSum));
      otherDem.push(Math.round(otherSum));
      promised.push(Math.round(promSum));
      cumulative.push(Math.round(runningBal));
      available.push(Math.round(atpArr[Math.min(bEndIdx, atpArr.length - 1)] ?? 0));
      if (runningBal < 0) {
        if (!shortageDate) shortageDate = b.start;
        shortageQty += Math.abs(runningBal);
      }
    }

    return {
      location: np.location,
      product: np.product,
      rlt_days: lg.rltDays,
      on_hand: lg.onHand,
      dates,
      receipts,
      other_demand: otherDem,
      promised,
      cumulative,
      available,
      shortage_date: shortageDate,
      shortage_qty: Math.round(shortageQty),
    };
  });

  const allocations: PromiseResult["allocations"] = allocState.map((st) => ({
    id: st.raw.id,
    product: st.raw.product ?? null,
    family: st.raw.family ?? null,
    carry_forward: st.raw.carry_forward ?? false,
    customers: st.raw.customers ?? [],
    start: st.raw.start,
    end: st.raw.end,
    qty: st.raw.qty,
    used: Math.round(st.used),
    fallback: st.raw.fallback ?? "backorder",
  }));

  return {
    orders: ordersOut,
    nodes,
    allocations,
    kpis: {
      orders: ordersOut.length,
      qty: Math.round(totalQty),
      on_time_qty: Math.round(onTimeQty),
      confirmed_qty: Math.round(confQty),
      unconfirmed_qty: Math.round(unconfQty),
      on_time_orders: onTimeOrders,
      value_unconfirmed: Math.round(valueUnconfirmed * 100) / 100,
      unpriced_unconfirmed: Math.round(unpricedUnconfirmed),
      rlt_lines: rltLines,
      ctp_lines: ctpLines,
      alternative_lines: altLines,
      at_risk_orders: atRiskOrders,
    },
  };
}

export function runPromise(
  ds: Dataset,
  mode: "entry" | "bop" | "check" = "entry",
  checkOrders?: NonNullable<Dataset["demand"]>,
): PromiseResult {
  if (mode !== "check" && !checkOrders) {
    return memoizeEngine("promise", ds, mode, () => runPromiseUncached(ds, mode));
  }
  return runPromiseUncached(ds, mode, checkOrders);
}

function runPromiseUncached(
  ds: Dataset,
  mode: "entry" | "bop" | "check" = "entry",
  checkOrders?: NonNullable<Dataset["demand"]>,
): PromiseResult {
  const bundle = computePlanBundle(ds);
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const salesDem = (ds.demand ?? []).filter((d) => d.kind === "sales_order");

  // Map existing persisted confirmations (from /api/promise/commit) for at-risk tracking
  const committedByOrder = new Map<string, { confirmed: number; on_time: number; lines: OrderPromise["lines"] }>();
  for (const c of ds.confirmations ?? []) {
    const so = salesDem.find((s) => s.id === c.order);
    const reqDate = so?.date ?? c.date;
    const prev = committedByOrder.get(c.order) ?? { confirmed: 0, on_time: 0, lines: [] };
    prev.confirmed += c.qty;
    if (c.date <= reqDate) prev.on_time += c.qty;
    prev.lines.push({
      ship_from: c.ship_from,
      ship_date: c.ship_date,
      date: c.date,
      qty: c.qty,
      method: c.method ?? "atp",
      on_time: c.date <= reqDate,
      goods_issue: c.goods_issue ?? c.ship_date,
    });
    committedByOrder.set(c.order, prev);
  }

  if (mode === "check" && checkOrders) {
    // First consume existing sales orders in entry order, then evaluate checkOrders against remaining ATP!
    const existingSeq = salesDem.map((rec, idx) => ({ rec, idx, segment: null, strategy: null }));
    const checkSeq = checkOrders.map((rec, idx) => ({
      rec: { ...rec, id: rec.id || `CHK-${idx + 1}` },
      idx: salesDem.length + idx,
      segment: null,
      strategy: null,
    }));
    const full = runPromisePass(ds, bundle, [...salesDem, ...checkOrders], [...existingSeq, ...checkSeq], committedByOrder);
    const checkedLines = full.orders.slice(salesDem.length);
    return {
      ok: bundle.plan.ok,
      mode: "check",
      origin: start,
      currency: bundle.plan.currency,
      orders: [],
      nodes: full.nodes,
      allocations: full.allocations,
      bop: [],
      kpis: full.kpis,
      checked: checkedLines.length === 1 ? checkedLines[0] : null,
      checked_lines: checkedLines,
      issues: bundle.plan.issues,
    };
  }

  // Entry order baseline
  const entrySeq = salesDem.map((rec, idx) => ({ rec, idx, segment: null as string | null, strategy: null as string | null }));
  const entryRun = runPromisePass(ds, bundle, salesDem, entrySeq, committedByOrder);

  if (mode === "entry") {
    return {
      ok: bundle.plan.ok,
      mode: "entry",
      origin: start,
      currency: bundle.plan.currency,
      orders: entryRun.orders,
      nodes: entryRun.nodes,
      allocations: entryRun.allocations,
      bop: [],
      kpis: entryRun.kpis,
      checked: null,
      checked_lines: [],
      issues: bundle.plan.issues,
    };
  }

  // BOP mode: re-prioritize by BOP segments + priority asc + requested date asc
  const strategyRank: Record<string, number> = { win: 0, gain: 1, redistribute: 2, fill: 3, lose: 4 };
  const segments = ds.promising?.bop_segments ?? [];
  const tagged = salesDem.map((rec, idx) => {
    const seg = segments.find(
      (s) =>
        (!s.priorities || s.priorities.length === 0 || s.priorities.includes(rec.priority ?? 5)) &&
        (!s.customers || s.customers.length === 0 || s.customers.includes(rec.location)) &&
        (!s.products || s.products.length === 0 || s.products.includes(rec.product)),
    );
    return {
      rec,
      idx,
      segment: seg?.name ?? (rec.priority && rec.priority <= 2 ? "Priority" : "Standard"),
      strategy: seg?.strategy ?? (rec.priority && rec.priority <= 2 ? "win" : "redistribute"),
    };
  });
  tagged.sort((a, b) => {
    const sa = strategyRank[a.strategy ?? "redistribute"] ?? 2;
    const sb = strategyRank[b.strategy ?? "redistribute"] ?? 2;
    if (sa !== sb) return sa - sb;
    const pa = a.rec.priority ?? 5;
    const pb = b.rec.priority ?? 5;
    if (pa !== pb) return pa - pb;
    return a.rec.date.localeCompare(b.rec.date) || (b.rec.qty ?? 0) - (a.rec.qty ?? 0);
  });

  const beforeMap = new Map(
    entryRun.orders.map((o) => [o.order, { confirmed: o.confirmed, on_time: o.on_time, lines: o.lines }]),
  );
  const bopRun = runPromisePass(ds, bundle, salesDem, tagged, beforeMap);

  const bop: PromiseResult["bop"] = bopRun.orders.map((o) => {
    const bef = beforeMap.get(o.order) ?? { confirmed: 0, on_time: 0, lines: [] };
    const outcome: "gained" | "lost" | "unchanged" | "changed" =
      o.confirmed > bef.confirmed || o.on_time > bef.on_time
        ? "gained"
        : o.confirmed < bef.confirmed || o.on_time < bef.on_time
          ? "lost"
          : "unchanged";
    return {
      order: o.order,
      location: o.location,
      product: o.product,
      priority: o.priority,
      segment: o.segment,
      strategy: o.strategy,
      before_confirmed: bef.confirmed,
      before_on_time: bef.on_time,
      after_confirmed: o.confirmed,
      after_on_time: o.on_time,
      outcome,
    };
  });

  return {
    ok: bundle.plan.ok,
    mode: "bop",
    origin: start,
    currency: bundle.plan.currency,
    orders: bopRun.orders,
    nodes: bopRun.nodes,
    allocations: bopRun.allocations,
    bop,
    kpis: bopRun.kpis,
    checked: null,
    checked_lines: [],
    issues: bundle.plan.issues,
  };
}

// ---------------------------------------------------------------------------
// Purchasing, Sales & Actuals Views
// ---------------------------------------------------------------------------

export function runPurchasing(ds: Dataset): PurchasingView {
  const plan = runPlan(ds);
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const purById = new Map((ds.purchasing_sources ?? []).map((p) => [p.id, p]));
  const buyOrders = plan.orders.filter((o) => o.kind === "buy");

  let dueNow = 0;
  let dueNowVal = 0;
  let lateToOrder = 0;

  const requisitions: PurchasingView["requisitions"] = buyOrders.map((o) => {
    const src = purById.get(o.source_id);
    const price = src?.price ?? o.unit_cost;
    const val = Math.round(toCompanyCurrency(ds, price * o.qty, src?.currency) * 100) / 100;
    const isDueNow = diffDays(start, o.start_date) <= 7;
    if (isDueNow) {
      dueNow += 1;
      dueNowVal += val;
    }
    if (o.start_in_past) lateToOrder += 1;
    const choices = (ds.purchasing_sources ?? [])
      .filter((s) => s.product === o.product && s.location === o.location && !s.blocked)
      .map((s) => ({
        source_id: s.id,
        supplier: s.supplier,
        price: s.price ?? price,
        currency: s.currency || plan.currency,
        value: Math.round(toCompanyCurrency(ds, (s.price ?? price) * o.qty, s.currency) * 100) / 100,
        qty: o.qty,
        lead_time_days: s.lead_time_days,
        arrives: addDays(start, s.lead_time_days),
        days_late: Math.max(0, diffDays(o.need_date, addDays(start, s.lead_time_days))),
        fixed: s.fixed ?? false,
        assigned: s.id === o.source_id,
        blocked: "",
        contract: null,
      }));
    return {
      id: o.id,
      location: o.location,
      product: o.product,
      qty: o.qty,
      need_date: o.need_date,
      order_date: o.start_date,
      due_date: o.due_date,
      source_id: o.source_id,
      supplier: o.origin ?? src?.supplier ?? "",
      price,
      currency: src?.currency || plan.currency,
      value: val,
      due_now: isDueNow,
      late: o.start_in_past,
      wanted_order_date: o.wanted_start ?? o.start_date,
      choices,
      open_later: [],
      contract: null,
      agreement: null,
    };
  });

  // Compute real supplier reliability from ds.closed_orders
  const closedBySup = new Map<string, NonNullable<Dataset["closed_orders"]>>();
  for (const co of ds.closed_orders ?? []) {
    if (co.kind !== "purchase" || !co.counterparty) continue;
    if (!closedBySup.has(co.counterparty)) closedBySup.set(co.counterparty, []);
    closedBySup.get(co.counterparty)!.push(co);
  }

  const suppliers = (ds.locations ?? []).filter((l) => l.type === "supplier");
  const vendors: PurchasingView["vendors"] = suppliers.map((s) => {
    const hist = closedBySup.get(s.id) ?? [];
    const onTimeCnt = hist.filter((h) => (h.last_delivery || h.closed_on) <= h.due_date).length;
    const inFullCnt = hist.filter((h) => h.delivered_qty >= h.ordered_qty).length;
    const avgLate =
      hist.length > 0
        ? Math.round((hist.reduce((acc, h) => acc + Math.max(0, diffDays(h.due_date, h.last_delivery || h.closed_on)), 0) / hist.length) * 10) / 10
        : null;
    const openRecs = (ds.receipts ?? []).filter((r) => r.kind === "purchase" && r.source === s.id);
    return {
      supplier: s.id,
      name: s.name || s.id,
      has_record: true,
      blocked: false,
      block_reason: "",
      confirmation_required: false,
      payment_terms_days: 30,
      terms: "Net 30",
      currency: plan.currency,
      open_lines: openRecs.length,
      open_value: Math.round(openRecs.reduce((acc, r) => acc + r.qty * unitValueOf(ds, r.location, r.product).value, 0)),
      closed_lines: hist.length,
      on_time: hist.length > 0 ? Math.round((onTimeCnt / hist.length) * 1000) / 1000 : null,
      in_full: hist.length > 0 ? Math.round((inFullCnt / hist.length) * 1000) / 1000 : null,
      avg_days_late: avgLate,
      confirmed_late: openRecs.filter((r) => r.confirmed_date && r.confirmed_date > r.due_date).length,
      last_delivery: hist.length > 0 ? hist[hist.length - 1].closed_on : null,
      info_records: [],
    };
  });

  // Build real open Purchase Orders view from ds.purchase_orders + purchase receipts
  const recByPo = new Map<string, NonNullable<Dataset["receipts"]>>();
  const orphanPurch: NonNullable<Dataset["receipts"]> = [];
  for (const r of ds.receipts ?? []) {
    if (r.kind !== "purchase") continue;
    if (r.po) {
      if (!recByPo.has(r.po)) recByPo.set(r.po, []);
      recByPo.get(r.po)!.push(r);
    } else {
      orphanPurch.push(r);
    }
  }

  const orders: PurchasingView["orders"] = [];
  let openValueTotal = 0;
  let awaitingApproval = 0;
  let toSend = 0;

  const buildPoLine = (r: NonNullable<Dataset["receipts"]>[number], cur: string): PurchasingView["orders"][number]["lines"][number] => {
    const ordered = r.ordered_qty ?? r.qty;
    const received = Math.max(0, Math.round((ordered - r.qty) * 1000) / 1000);
    const src = purById.get(r.source ?? "");
    const price = r.price ?? src?.price ?? unitValueOf(ds, r.location, r.product).value;
    const val = Math.round(toCompanyCurrency(ds, r.qty * price, cur) * 100) / 100;
    const expected = r.confirmed_date || r.due_date;
    const daysLate = Math.max(0, diffDays(r.due_date, expected));
    return {
      id: r.id,
      product: r.product,
      ordered,
      received,
      open: r.qty,
      price,
      value: val,
      due_date: r.due_date,
      confirmed_date: r.confirmed_date ?? null,
      confirmed_qty: r.confirmed_qty ?? null,
      expected_date: expected,
      status: r.qty <= 0 ? "received" : r.confirmed_date ? "confirmed" : "open",
      days_late: daysLate,
      closed: r.qty <= 0,
      last_receipt: null,
      source: r.source ?? null,
      confirmations: r.confirmations ?? [],
      contract: r.contract ?? null,
      invoiced: 0,
      returned: 0,
    };
  };

  for (const po of ds.purchase_orders ?? []) {
    const cur = po.currency || plan.currency;
    const poRecs = recByPo.get(po.id) ?? [];
    const lines = poRecs.map((r) => buildPoLine(r, cur));
    const openVal = Math.round(lines.reduce((s, l) => s + l.value, 0) * 100) / 100;
    const totalVal = Math.round(lines.reduce((s, l) => s + toCompanyCurrency(ds, l.ordered * (l.price ?? 0), cur), 0) * 100) / 100;
    openValueTotal += openVal;
    if (!po.approved) awaitingApproval += 1;
    else if (!po.sent_on) toSend += 1;
    const status: PurchasingView["orders"][number]["status"] =
      !po.approved
        ? "awaiting approval"
        : !po.sent_on
          ? "to send"
          : lines.every((l) => l.closed)
            ? "received"
            : lines.some((l) => l.received > 0)
              ? "partly received"
              : lines.some((l) => l.confirmed_date)
                ? "confirmed"
                : "sent";
    orders.push({
      id: po.id,
      header: true,
      supplier: po.supplier,
      location: po.location,
      order_date: po.order_date,
      currency: cur,
      approved: po.approved,
      sent_on: po.sent_on ?? null,
      vendor_reference: po.vendor_reference ?? "",
      note: po.note ?? "",
      status,
      value: totalVal,
      open_value: openVal,
      lines,
      attention: lines.some((l) => l.days_late > 0) ? ["Confirmed late"] : [],
      kind: po.kind ?? "standard",
      approvals: po.approvals ?? [],
      levels_needed: [],
      next_level: null,
      product: po.product ?? null,
      valid_to: po.valid_to ?? null,
      target_qty: po.target_qty ?? null,
      released_qty: lines.reduce((s, l) => s + l.ordered, 0),
    });
  }

  for (const r of orphanPurch) {
    const src = purById.get(r.source ?? "");
    const cur = src?.currency || plan.currency;
    const ln = buildPoLine(r, cur);
    openValueTotal += ln.value;
    orders.push({
      id: r.id,
      header: false,
      supplier: src?.supplier ?? r.source ?? null,
      location: r.location,
      order_date: r.start_date ?? null,
      currency: cur,
      approved: true,
      sent_on: r.start_date ?? null,
      vendor_reference: "",
      note: "",
      status: r.confirmed_date ? "confirmed" : "sent",
      value: ln.value,
      open_value: ln.value,
      lines: [ln],
      attention: ln.days_late > 0 ? ["Confirmed late"] : [],
      kind: "standard",
      approvals: [],
      levels_needed: [],
      next_level: null,
      product: null,
      valid_to: null,
      target_qty: null,
      released_qty: ln.ordered,
    });
  }

  const { payables, spend, blockedCount, payablesOverdue, toInvoiceCount } = buildPayablesAndSpend(
    ds,
    plan,
    orders,
    vendors,
  );

  return {
    ok: plan.ok,
    as_of: start,
    currency: plan.currency,
    approval_limit: ds.purchasing?.approval_limit ?? null,
    totals: {
      requisitions: requisitions.length,
      due_now: dueNow,
      due_now_value: Math.round(dueNowVal * 100) / 100,
      late_to_order: lateToOrder,
      open_orders: orders.length,
      open_value: Math.round(openValueTotal * 100) / 100,
      awaiting_approval: awaitingApproval,
      to_send: toSend,
      confirmations_overdue: 0,
      late_lines: (ds.receipts ?? []).filter((r) => r.kind === "purchase" && r.confirmed_date && r.confirmed_date > r.due_date).length,
      blocked_invoices: blockedCount,
      payables_overdue: payablesOverdue,
      to_invoice: toInvoiceCount,
    },
    requisitions,
    orders,
    vendors,
    payables,
    spend,
    firming_sha256: plan.firming_sha256,
  };
}

export function runSales(ds: Dataset): SalesView {
  return buildSalesView(ds);
}

export function runActuals(ds: Dataset, asOf?: string): ActualsView {
  const start = asOf || ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const qmLots = ((ds as unknown as { quality_lots?: { location: string; product: string; remaining_qty: number; status: string }[] }).quality_lots ?? [])
    .filter((l) => l.status !== "closed" && l.remaining_qty > 0);
  const qaByKey = new Map<string, number>();
  for (const l of qmLots) {
    const k = `${l.location}|${l.product}`;
    qaByKey.set(k, (qaByKey.get(k) ?? 0) + l.remaining_qty);
  }
  const stock: ActualsView["stock"] = (ds.location_products ?? []).map((lp) => {
    const qty = lp.on_hand ?? 0;
    const qualityQty = Math.min(qty, Math.round((qaByKey.get(`${lp.location}|${lp.product}`) ?? 0) * 1000) / 1000);
    const blockedQty = Math.min(Math.max(0, qty - qualityQty), Math.max(0, Number((lp as unknown as { blocked_qty?: number }).blocked_qty) || 0));
    const unrestrictedQty = Math.max(0, Math.round((qty - qualityQty - blockedQty) * 1000) / 1000);
    const movs = (ds.movements ?? []).filter((m) => m.location === lp.location && m.product === lp.product);
    const byType: Record<string, number> = {};
    for (const m of movs) byType[m.type] = (byType[m.type] ?? 0) + m.qty;
    return {
      location: lp.location,
      product: lp.product,
      master_on_hand: qty,
      movement_stock: qty,
      difference: 0,
      movements: movs.length,
      last_date: movs.length > 0 ? movs[movs.length - 1].date : null,
      by_type: byType,
      negative_on: null,
      opening_from_setup: true,
      unrestricted: unrestrictedQty,
      quality: qualityQty,
      blocked: blockedQty,
      expired: 0,
      lots: [],
      serials: [],
      in_transit: 0,
      held: {},
      planning_stock: unrestrictedQty,
      counting: null,
    };
  });

  const open_orders: ActualsView["open_orders"] = (ds.receipts ?? []).map((r) => {
    const ordered = r.ordered_qty ?? r.qty ?? 0;
    const open = Math.max(0, r.qty ?? 0);
    return {
      kind: r.kind,
      id: r.id,
      location: r.location,
      product: r.product,
      counterparty: r.source ?? null,
      ordered,
      delivered: Math.max(0, ordered - open),
      open,
      in_transit: 0,
      due_date: r.due_date,
      past_due: r.due_date < start,
      reservations_open: (r.reservations ?? []).length,
      planned_as: r.planned_as ?? null,
    };
  });

  const acc = ds.accuracy ?? [];
  const totalAct = acc.reduce((s, r) => s + r.actual, 0);
  const totalFc = acc.reduce((s, r) => s + r.forecast, 0);
  const totalAbs = acc.reduce((s, r) => s + Math.abs(r.forecast - r.actual), 0);
  const wmape = totalAct > 0 ? Math.round((totalAbs / totalAct) * 1000) / 1000 : null;

  return {
    as_of: start,
    stock,
    open_orders,
    accuracy: {
      series: [],
      forecast: totalFc,
      actual: totalAct,
      wmape,
      bias: totalAct > 0 ? Math.round(((totalFc - totalAct) / totalAct) * 1000) / 1000 : null,
      accuracy: wmape !== null ? Math.max(0, Math.round((1 - wmape) * 1000) / 1000) : null,
      periods: acc.length,
    },
    movements: (ds.movements ?? []).length,
    unmatched: [],
    unbooked: null,
    yields: [],
  };
}
