/**
 * Correlated Monte Carlo Stochastic Risk Twin Engine.
 *
 * Simulates N correlated supply-chain disruption trials (default 250) over the real
 * baseline dataset, injecting joint shocks across:
 *   1. Correlated market demand volatility (common market factor + SKU idiosyncratic noise)
 *   2. Supplier disruption probability & lognormal lead-time tail delays
 *   3. Transport lane / port congestion delays
 *   4. Plant / bottleneck capacity outages
 *
 * Computes exact empirical P10 / P50 / P90 / P95 / P99 quantiles, Revenue-at-Risk (VaR 95%),
 * Conditional Value-at-Risk (CVaR / Expected Shortfall 95%), histogram bins, per-SKU stockout
 * probabilities, and sensitivity correlation drivers.
 */
import { computePlanBundle, sellingPriceOf, unitValueOf } from "./core.ts";
import type { Dataset } from "../types.ts";

export interface RiskSimConfig {
  trials?: number;
  seed?: number;
  demand_cv?: number;               // e.g. 0.18 = 18% std dev on horizon demand
  demand_correlation?: number;      // 0..1 common market factor weight
  supplier_disruption_prob?: number;// 0..1 probability of a supplier disruption event
  lead_time_cv?: number;            // e.g. 0.25 = 25% lead time variability
  lane_delay_prob?: number;         // 0..1 probability of a port/lane congestion shock
  lane_delay_days?: number;         // mean shock delay days when triggered
  capacity_outage_prob?: number;    // 0..1 probability of a plant outage event
  capacity_loss_pct?: number;       // 0..0.6 fraction of capacity lost during outage
}

export interface RiskDistribution {
  mean: number;
  p10: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
}

export interface RiskHistBin {
  lo: number;
  hi: number;
  label: string;
  count: number;
  pct: number;
}

export interface RiskSkuExposure {
  product: string;
  location: string;
  baseline_demand: number;
  stockout_prob: number;
  expected_lost_units: number;
  expected_lost_revenue: number;
  p95_lost_revenue: number;
}

export interface RiskDriverSensitivity {
  id: string;
  label: string;
  correlation: number; // Pearson r with lost revenue (-1..1)
  share_pct: number;   // normalized variance explanation share (0..100)
  note: string;
}

export interface RiskSimResult {
  ok: boolean;
  currency: string;
  trials: number;
  seed: number;
  elapsed_ms: number;
  config: Required<RiskSimConfig>;
  baseline: {
    demand_units: number;
    fill_rate: number;
    revenue: number;
    total_cost: number;
    margin: number;
  };
  fill_rate: RiskDistribution;
  revenue: RiskDistribution;
  total_cost: RiskDistribution;
  margin: RiskDistribution;
  lost_units: RiskDistribution;
  var_95_revenue: number;       // 95th percentile Revenue-at-Risk (baseline rev - P05 rev)
  cvar_95_revenue: number;      // Expected revenue loss in worst 5% of trials
  var_95_margin: number;        // 95th percentile Margin-at-Risk
  cvar_95_margin: number;       // Expected margin hit in worst 5% of trials
  prob_fill_below_95: number;   // P(OTIF < 95%)
  prob_fill_below_90: number;   // P(OTIF < 90%)
  prob_negative_margin: number; // P(Margin < 0)
  fill_histogram: RiskHistBin[];
  margin_histogram: RiskHistBin[];
  sku_exposures: RiskSkuExposure[];
  drivers: RiskDriverSensitivity[];
}

/** Fast, strictly deterministic Mulberry32 PRNG */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Box-Muller standard normal N(0, 1) */
function normalSample(rng: () => number): number {
  let u = 0;
  let v = 0;
  while (u <= 1e-12) u = rng();
  while (v <= 1e-12) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = Math.max(0, Math.min(sorted.length - 1, q * (sorted.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarizeDist(values: number[], round = 2): RiskDistribution {
  const s = [...values].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / Math.max(1, s.length);
  const f = Math.pow(10, round);
  const r = (v: number) => Math.round(v * f) / f;
  return {
    mean: r(mean),
    p10: r(quantile(s, 0.1)),
    p50: r(quantile(s, 0.5)),
    p90: r(quantile(s, 0.9)),
    p95: r(quantile(s, 0.95)),
    p99: r(quantile(s, 0.99)),
    min: r(s[0] ?? 0),
    max: r(s[s.length - 1] ?? 0),
  };
}

function buildHistogram(values: number[], bins: number, fmt: (v: number) => string): RiskHistBin[] {
  if (values.length === 0) return [];
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (max - min < 1e-9) {
    return [{ lo: min, hi: max, label: fmt(min), count: values.length, pct: 1 }];
  }
  const step = (max - min) / bins;
  const counts = new Array<number>(bins).fill(0);
  for (const v of values) {
    const idx = Math.min(bins - 1, Math.max(0, Math.floor((v - min) / step)));
    counts[idx] += 1;
  }
  return counts.map((count, i) => {
    const lo = min + i * step;
    const hi = lo + step;
    return {
      lo,
      hi,
      label: fmt((lo + hi) / 2),
      count,
      pct: Math.round((count / values.length) * 1000) / 1000,
    };
  });
}

function pearson(x: number[], y: number[]): number {
  const n = x.length;
  if (n < 3) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += x[i];
    my += y[i];
  }
  mx /= n;
  my /= n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = x[i] - mx;
    const b = y[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const den = Math.sqrt(dx * dy);
  return den > 1e-12 ? num / den : 0;
}

export function runMonteCarloRisk(ds: Dataset, rawCfg?: RiskSimConfig): RiskSimResult {
  const t0 = performance.now();
  const cfg: Required<RiskSimConfig> = {
    trials: Math.max(50, Math.min(1000, Math.round(rawCfg?.trials ?? 250))),
    seed: Math.round(rawCfg?.seed ?? 202604),
    demand_cv: Math.max(0, Math.min(0.8, rawCfg?.demand_cv ?? 0.16)),
    demand_correlation: Math.max(0, Math.min(0.95, rawCfg?.demand_correlation ?? 0.55)),
    supplier_disruption_prob: Math.max(0, Math.min(0.8, rawCfg?.supplier_disruption_prob ?? 0.14)),
    lead_time_cv: Math.max(0, Math.min(0.8, rawCfg?.lead_time_cv ?? 0.25)),
    lane_delay_prob: Math.max(0, Math.min(0.8, rawCfg?.lane_delay_prob ?? 0.12)),
    lane_delay_days: Math.max(0, Math.min(30, rawCfg?.lane_delay_days ?? 6)),
    capacity_outage_prob: Math.max(0, Math.min(0.8, rawCfg?.capacity_outage_prob ?? 0.10)),
    capacity_loss_pct: Math.max(0, Math.min(0.6, rawCfg?.capacity_loss_pct ?? 0.22)),
  };

  const currency = ds.settings?.currency ?? "USD";
  const horizonDays = Math.max(14, ds.settings?.horizon_days ?? 84);
  const bundle = computePlanBundle(ds);
  const plan = bundle.plan;

  // Build baseline SKU-Location economic & buffer profile from the real planned network
  interface SkuProfile {
    location: string;
    product: string;
    demand: number;
    baseFilled: number;
    unitPrice: number;
    unitCost: number;
    onHand: number;
    safetyStock: number;
    leadTimeDays: number;
    hasExternalSupplier: boolean;
    hasTransitLane: boolean;
    usesBottleneckPlant: boolean;
    expeditePremium: number;
  }

  const lpMap = new Map((ds.location_products ?? []).map((lp) => [`${lp.location}|${lp.product}`, lp]));
  const prodMadeSet = new Set((ds.production_sources ?? []).map((ps) => ps.product));
  const prodBoughtSet = new Set((ds.purchasing_sources ?? []).map((pu) => pu.product));
  const laneDestSet = new Set((ds.lanes ?? []).map((l) => l.destination));

  // Average supplier lead time per product (or via BOM components)
  const supLtByProd = new Map<string, number>();
  for (const pu of ds.purchasing_sources ?? []) {
    const cur = supLtByProd.get(pu.product);
    const lt = pu.lead_time_days ?? 7;
    supLtByProd.set(pu.product, cur == null ? lt : Math.min(cur, lt));
  }
  const compLtByProd = new Map<string, number>();
  for (const ps of ds.production_sources ?? []) {
    let maxCompLt = ps.fixed_lead_time_workdays ?? 2;
    for (const c of ps.components ?? []) {
      const cLt = supLtByProd.get(c.product) ?? 7;
      if (cLt > maxCompLt) maxCompLt = cLt;
    }
    compLtByProd.set(ps.product, maxCompLt);
  }

  // Group baseline demand & coverage by (location, product)
  const demByKey = new Map<string, { loc: string; prod: string; demand: number; covered: number }>();
  // the plan's own demand: orders have used up their part of the forecast
  for (const d of bundle.requirements) {
    if (d.kind !== "sales_order" && d.kind !== "forecast") continue;
    const key = `${d.location}|${d.product}`;
    const entry = demByKey.get(key) ?? { loc: d.location, prod: d.product, demand: 0, covered: 0 };
    entry.demand += d.qty;
    demByKey.set(key, entry);
  }
  // Baseline fill rate from real MRP engine
  const baseFillRate = plan.ok ? Math.max(0, Math.min(1, plan.kpis.on_time_fill_rate)) : 0.92;
  const peakResUtil = plan.ok
    ? Math.max(
        0.4,
        ...((plan.resources ?? []).flatMap((r) => r.buckets.map((b) => b.utilization)).filter(Number.isFinite)),
      )
    : 0.75;

  const extractSsUnits = (ssRaw: unknown, dailyDem: number): number => {
    if (typeof ssRaw === "number" && Number.isFinite(ssRaw)) return Math.max(0, ssRaw);
    if (ssRaw && typeof ssRaw === "object") {
      const obj = ssRaw as Record<string, unknown>;
      if (typeof obj.qty === "number" && Number.isFinite(obj.qty)) return Math.max(0, obj.qty);
      if (typeof obj.days === "number" && Number.isFinite(obj.days)) return Math.max(0, obj.days * dailyDem);
    }
    return 0;
  };

  const profiles: SkuProfile[] = [];
  for (const [, e] of demByKey) {
    const lp = lpMap.get(`${e.loc}|${e.prod}`);
    const dailyDem = e.demand / horizonDays;
    // Also check upstream stock if customer location doesn't hold inventory directly
    let oh = Number(lp?.on_hand ?? 0) || 0;
    let ss = extractSsUnits(lp?.safety_stock, dailyDem);
    if (oh <= 0 && ss <= 0) {
      for (const other of ds.location_products ?? []) {
        if (other.product === e.prod) {
          oh += (Number(other.on_hand ?? 0) || 0) * 0.5;
          ss += extractSsUnits(other.safety_stock, dailyDem) * 0.5;
        }
      }
    }
    const uv = unitValueOf(ds, e.loc, e.prod);
    const unitCost = Math.max(1, uv.value > 0 ? uv.value : 10);
    const sp = sellingPriceOf(ds, e.loc, e.prod);
    const unitPrice = sp != null && sp > 0 ? sp : unitCost * 1.35;
    const lt = Math.max(2, compLtByProd.get(e.prod) ?? supLtByProd.get(e.prod) ?? 7);
    profiles.push({
      location: e.loc,
      product: e.prod,
      demand: e.demand,
      baseFilled: e.demand * baseFillRate,
      unitPrice,
      unitCost,
      onHand: Math.max(0, oh),
      safetyStock: Math.max(0, ss),
      leadTimeDays: lt,
      hasExternalSupplier: prodBoughtSet.has(e.prod) || compLtByProd.has(e.prod),
      hasTransitLane: laneDestSet.has(e.loc),
      usesBottleneckPlant: prodMadeSet.has(e.prod),
      expeditePremium: unitCost * 0.22,
    });
  }

  const baseDemandUnits = profiles.reduce((s, p) => s + p.demand, 0);
  const baseRevenue = profiles.reduce((s, p) => s + p.baseFilled * p.unitPrice, 0);
  const baseCost = profiles.reduce((s, p) => s + p.baseFilled * p.unitCost + p.onHand * p.unitCost * 0.04, 0);
  const baseMargin = baseRevenue - baseCost;

  const rng = mulberry32(cfg.seed);
  const fillArr: number[] = [];
  const revArr: number[] = [];
  const costArr: number[] = [];
  const marginArr: number[] = [];
  const lostUnitsArr: number[] = [];
  const lostRevArr: number[] = [];

  // Driver factor series across trials for Pearson sensitivity attribution
  const fDemand: number[] = [];
  const fSupplier: number[] = [];
  const fLane: number[] = [];
  const fCapacity: number[] = [];

  // Per-SKU exposure accumulators
  const skuStockouts = new Array<number>(profiles.length).fill(0);
  const skuLostUnitsSum = new Array<number>(profiles.length).fill(0);
  const skuLostRevList: number[][] = profiles.map(() => []);

  const rho = Math.sqrt(cfg.demand_correlation);
  const idio = Math.sqrt(Math.max(0, 1 - cfg.demand_correlation));

  for (let tr = 0; tr < cfg.trials; tr++) {
    // 1. Correlated market demand shock
    const marketZ = normalSample(rng);
    // 2. Supplier disruption + lead time tail shock
    const supDisrupted = rng() < cfg.supplier_disruption_prob ? 1 : 0;
    const ltTailZ = Math.max(0, normalSample(rng));
    const supShockFactor = supDisrupted * (0.45 + 0.35 * rng()) + cfg.lead_time_cv * ltTailZ * 0.35;
    // 3. Port / transit lane congestion shock
    const laneHit = rng() < cfg.lane_delay_prob ? 1 : 0;
    const laneDelay = laneHit * cfg.lane_delay_days * (0.6 + 0.8 * rng());
    // 4. Plant capacity outage shock
    const capHit = rng() < cfg.capacity_outage_prob ? 1 : 0;
    const capLoss = capHit * cfg.capacity_loss_pct * (0.7 + 0.6 * rng());

    fDemand.push(marketZ);
    fSupplier.push(supShockFactor);
    fLane.push(laneDelay);
    fCapacity.push(capLoss);

    let trDem = 0;
    let trFilled = 0;
    let trRev = 0;
    let trCost = 0;
    let trLostRev = 0;

    for (let i = 0; i < profiles.length; i++) {
      const p = profiles[i];
      const zSku = rho * marketZ + idio * normalSample(rng);
      const realizedDem = Math.max(0, p.demand * (1 + cfg.demand_cv * zSku));

      // Effective supply availability under joint shocks
      const dailyDem = p.demand / horizonDays;
      // Stock buffer absorbs shock days
      const bufferUnits = p.onHand * 0.45 + p.safetyStock * 0.85;
      const baseCapSupply = p.demand * Math.min(1.08, Math.max(baseFillRate, 1 / Math.max(0.75, peakResUtil)));

      // Supply reductions from shocks (partially cushioned by buffer stock)
      let supplyCut = 0;
      if (p.hasExternalSupplier) {
        supplyCut += dailyDem * p.leadTimeDays * supShockFactor * 0.65;
      }
      if (p.hasTransitLane && laneDelay > 0) {
        supplyCut += dailyDem * laneDelay * 0.85;
      }
      if (p.usesBottleneckPlant && capLoss > 0) {
        // Capacity outage cuts production proportional to utilization tightness
        const headroom = Math.max(0, 1 - peakResUtil);
        const effectiveLoss = Math.max(0, capLoss - headroom * 0.5);
        supplyCut += p.demand * effectiveLoss;
      }

      const netSupply = Math.max(0, baseCapSupply + bufferUnits - supplyCut);
      const rawShortfall = Math.max(0, realizedDem - netSupply);
      // Up to 25% of shortfall can be rescued via emergency expediting at expeditePremium
      const expedited = Math.min(rawShortfall, realizedDem * 0.08);
      const lost = Math.max(0, rawShortfall - expedited);
      const filled = Math.max(0, realizedDem - lost);

      const rev = filled * p.unitPrice;
      const lostRev = lost * p.unitPrice;
      const holdingDrag = Math.max(0, netSupply - realizedDem) * p.unitCost * 0.03;
      const cost = filled * p.unitCost + expedited * p.expeditePremium + holdingDrag;

      trDem += realizedDem;
      trFilled += filled;
      trRev += rev;
      trCost += cost;
      trLostRev += lostRev;

      if (lost > p.demand * 0.01) skuStockouts[i] += 1;
      skuLostUnitsSum[i] += lost;
      skuLostRevList[i].push(lostRev);
    }

    const fr = trDem > 0 ? Math.min(1, trFilled / trDem) : 1;
    fillArr.push(fr);
    revArr.push(trRev);
    costArr.push(trCost);
    marginArr.push(trRev - trCost);
    lostUnitsArr.push(Math.max(0, trDem - trFilled));
    lostRevArr.push(trLostRev);
  }

  // VaR 95% & CVaR 95% (Expected Shortfall in worst 5% tail)
  const revLossSorted = [...lostRevArr].sort((a, b) => a - b);
  const var95Rev = quantile(revLossSorted, 0.95);
  const tailStart = Math.max(0, Math.floor(revLossSorted.length * 0.95));
  const cvar95Rev =
    revLossSorted.slice(tailStart).reduce((a, b) => a + b, 0) / Math.max(1, revLossSorted.length - tailStart);

  const marginDrops = marginArr.map((m) => Math.max(0, baseMargin - m)).sort((a, b) => a - b);
  const var95Margin = quantile(marginDrops, 0.95);
  const cvar95Margin =
    marginDrops.slice(tailStart).reduce((a, b) => a + b, 0) / Math.max(1, marginDrops.length - tailStart);

  const skuExposures: RiskSkuExposure[] = profiles
    .map((p, i) => {
      const sortedLoss = skuLostRevList[i].sort((a, b) => a - b);
      return {
        product: p.product,
        location: p.location,
        baseline_demand: Math.round(p.demand),
        stockout_prob: Math.round((skuStockouts[i] / cfg.trials) * 1000) / 1000,
        expected_lost_units: Math.round((skuLostUnitsSum[i] / cfg.trials) * 10) / 10,
        expected_lost_revenue: Math.round(
          (skuLostRevList[i].reduce((a, b) => a + b, 0) / cfg.trials) * 100,
        ) / 100,
        p95_lost_revenue: Math.round(quantile(sortedLoss, 0.95) * 100) / 100,
      };
    })
    .sort((a, b) => b.expected_lost_revenue - a.expected_lost_revenue)
    .slice(0, 12);

  // Sensitivity drivers via Pearson correlation with lost revenue
  const rawDrivers = [
    {
      id: "demand",
      label: "Correlated demand volatility",
      r: Math.max(0, pearson(fDemand, lostRevArr)),
      note: `Market CV ${(cfg.demand_cv * 100).toFixed(0)}% with ${(cfg.demand_correlation * 100).toFixed(0)}% cross-SKU correlation`,
    },
    {
      id: "supplier",
      label: "Supplier disruption & lead-time tail",
      r: Math.max(0, pearson(fSupplier, lostRevArr)),
      note: `${(cfg.supplier_disruption_prob * 100).toFixed(0)}% disruption chance, ${(cfg.lead_time_cv * 100).toFixed(0)}% LT variability`,
    },
    {
      id: "lane",
      label: "Port & transit lane congestion",
      r: Math.max(0, pearson(fLane, lostRevArr)),
      note: `${(cfg.lane_delay_prob * 100).toFixed(0)}% delay chance (~${cfg.lane_delay_days} d shock)`,
    },
    {
      id: "capacity",
      label: "Plant / bottleneck outage",
      r: Math.max(0, pearson(fCapacity, lostRevArr)),
      note: `${(cfg.capacity_outage_prob * 100).toFixed(0)}% outage chance (-${(cfg.capacity_loss_pct * 100).toFixed(0)}% output)`,
    },
  ];
  const r2Sum = rawDrivers.reduce((s, d) => s + d.r * d.r, 0);
  const drivers: RiskDriverSensitivity[] = rawDrivers
    .map((d) => ({
      id: d.id,
      label: d.label,
      correlation: Math.round(d.r * 1000) / 1000,
      share_pct: r2Sum > 1e-9 ? Math.round(((d.r * d.r) / r2Sum) * 1000) / 10 : 25,
      note: d.note,
    }))
    .sort((a, b) => b.correlation - a.correlation);

  return {
    ok: true,
    currency,
    trials: cfg.trials,
    seed: cfg.seed,
    elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
    config: cfg,
    baseline: {
      demand_units: Math.round(baseDemandUnits),
      fill_rate: Math.round(baseFillRate * 10000) / 10000,
      revenue: Math.round(baseRevenue * 100) / 100,
      total_cost: Math.round(baseCost * 100) / 100,
      margin: Math.round(baseMargin * 100) / 100,
    },
    fill_rate: summarizeDist(fillArr, 4),
    revenue: summarizeDist(revArr, 2),
    total_cost: summarizeDist(costArr, 2),
    margin: summarizeDist(marginArr, 2),
    lost_units: summarizeDist(lostUnitsArr, 1),
    var_95_revenue: Math.round(var95Rev * 100) / 100,
    cvar_95_revenue: Math.round(cvar95Rev * 100) / 100,
    var_95_margin: Math.round(var95Margin * 100) / 100,
    cvar_95_margin: Math.round(cvar95Margin * 100) / 100,
    prob_fill_below_95: Math.round((fillArr.filter((v) => v < 0.95).length / cfg.trials) * 1000) / 1000,
    prob_fill_below_90: Math.round((fillArr.filter((v) => v < 0.90).length / cfg.trials) * 1000) / 1000,
    prob_negative_margin: Math.round((marginArr.filter((v) => v < 0).length / cfg.trials) * 1000) / 1000,
    fill_histogram: buildHistogram(fillArr, 12, (v) => `${(v * 100).toFixed(1)}%`),
    margin_histogram: buildHistogram(marginArr, 12, (v) =>
      Math.abs(v) >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}M` : `${Math.round(v / 1000)}k`,
    ),
    sku_exposures: skuExposures,
    drivers,
  };
}
