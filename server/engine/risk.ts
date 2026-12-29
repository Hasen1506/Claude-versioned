/**
 * How well the plan holds when things go wrong. Every run changes the company's data by chance (demand, late
 * suppliers, late transport, machines losing hours), plans it again with the planner every screen uses, and measures
 * what then reaches customers on time. A run knows its changes from the first day, so it shows what replanning can
 * still save. The chances are the user's assumptions, not measurements.
 */
import { sellingPriceOf, validateDataset } from "./core.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { Data } from "./plan/model.ts";
import { planData } from "./plan/mrp.ts";
import type { Day } from "./plan/time.ts";
import { tupleKey } from "./reversals.ts";
import { currencyOf, no } from "./say.ts";
import type { Dataset } from "../types.ts";
import type { RiskCause, RiskConfig, RiskProduct, RiskResult, RiskSpread } from "./riskTypes.ts";

const TIME_LIMIT_MS = 10_000;
const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);

/** The same seed always gives the same runs (mulberry32). */
function randoms(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const normal = (rng: () => number) => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());

/** Linear between the two nearest runs. */
export function quantile(values: number[], q: number): number {
  const s = [...values].sort((a, b) => a - b), at = q * (s.length - 1), lo = Math.floor(at);
  return s.length ? s[lo] + ((s[Math.ceil(at)] ?? s[lo]) - s[lo]) * (at - lo) : 0;
}
const spread = (v: number[], digits: number): RiskSpread => ({
  mean: round(mean(v), digits), p5: round(quantile(v, 0.05), digits), p10: round(quantile(v, 0.1), digits),
  p50: round(quantile(v, 0.5), digits), p90: round(quantile(v, 0.9), digits), p95: round(quantile(v, 0.95), digits),
});

function configOf(raw: Partial<RiskConfig> = {}): RiskConfig {
  const within = (key: keyof RiskConfig, standard: number, lo: number, hi: number) => {
    const v = Number(raw[key] ?? standard);
    return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : standard));
  };
  return {
    trials: Math.round(within("trials", 100, 1, 1000)), seed: Math.round(within("seed", 1, 0, 2 ** 31)),
    demand_cv: within("demand_cv", 0.15, 0, 1), demand_correlation: within("demand_correlation", 0.5, 0, 1),
    supplier_late_prob: within("supplier_late_prob", 0.1, 0, 1), supplier_late_days: Math.round(within("supplier_late_days", 7, 0, 90)),
    lane_late_prob: within("lane_late_prob", 0.1, 0, 1), lane_late_days: Math.round(within("lane_late_days", 4, 0, 60)),
    machine_loss_prob: within("machine_loss_prob", 0.1, 0, 1), machine_loss: within("machine_loss", 0.2, 0, 0.95),
  };
}

/** What happens in one run: a factor per product's forecast, and who is late or loses hours. */
interface Shock { demand: Map<string, number>; suppliers: Set<string>; lanes: Set<string>; machines: Set<string> }
const calm = (): Shock => ({ demand: new Map(), suppliers: new Set(), lanes: new Set(), machines: new Set() });

function draw(d: Data, c: RiskConfig, rng: () => number): Shock {
  const s = calm(), sigma = Math.sqrt(Math.log(1 + c.demand_cv ** 2)), market = normal(rng);
  for (const p of d.products) {
    const z = Math.sqrt(c.demand_correlation) * market + Math.sqrt(1 - c.demand_correlation) * normal(rng);
    // lognormal: never below nothing, and right on average
    if (sigma > 0) s.demand.set(p.id, Math.exp(sigma * z - sigma ** 2 / 2));
  }
  const hit = (prob: number, size: number) => rng() < prob && size > 0;
  for (const id of new Set(d.purchasing_sources.map((x) => x.supplier))) if (hit(c.supplier_late_prob, c.supplier_late_days)) s.suppliers.add(id);
  for (const l of d.lanes) if (hit(c.lane_late_prob, c.lane_late_days)) s.lanes.add(l.id);
  for (const r of d.resources) if (hit(c.machine_loss_prob, c.machine_loss)) s.machines.add(r.id);
  return s;
}

/** The company's data as this run finds it. */
export function shocked(d: Data, s: Shock, c: RiskConfig): Data {
  // the look-up tables inside Data are built again from the changed lists
  const plain = Object.fromEntries(Object.entries(d).filter(([, v]) => !(v instanceof Map))) as unknown as Data;
  const lateOD = new Set(d.lanes.filter((l) => s.lanes.has(l.id)).map((l) => tupleKey(l.origin, l.destination)));
  const isLaneLate = (r: Data["receipts"][number]) =>
    r.source && d.laneById.has(r.source) ? s.lanes.has(r.source) : lateOD.has(tupleKey(r.source ?? "", r.location));
  const supplierOf = (r: Data["receipts"][number]) => d.purchasingSourceById.get(r.source ?? "")?.supplier ?? d.purchaseOrderById.get(r.po ?? "")?.supplier ?? r.source ?? "";
  const lateBy = (r: Data["receipts"][number]) =>
    r.kind === "purchase" && s.suppliers.has(supplierOf(r)) ? c.supplier_late_days
      : r.kind === "transfer" && isLaneLate(r) ? c.lane_late_days : 0;
  const plus = (day: Day | null, days: number) => (day === null ? null : day + days);
  return new Data({
    ...plain,
    demand: d.demand.map((x) => (x.kind === "forecast" && s.demand.has(x.product) ? { ...x, qty: x.qty * s.demand.get(x.product)! } : x)),
    purchasing_sources: d.purchasing_sources.map((x) => (s.suppliers.has(x.supplier) ? { ...x, lead_time_days: x.lead_time_days + c.supplier_late_days } : x)),
    lanes: d.lanes.map((x) => (s.lanes.has(x.id) ? { ...x, modes: x.modes.map((m) => ({ ...m, transit_days: m.transit_days + c.lane_late_days })) } : x)),
    resources: d.resources.map((x) => (s.machines.has(x.id) ? {
      ...x, efficiency: x.efficiency * (1 - c.machine_loss),
      capacity_changes: x.capacity_changes.map((k) => (k.efficiency == null ? k : { ...k, efficiency: k.efficiency * (1 - c.machine_loss) })),
    } : x)),
    receipts: d.receipts.map((r) => {
      const days = lateBy(r);
      return days ? {
        ...r, due_date: r.due_date + days, confirmed_date: plus(r.confirmed_date, days),
        confirmations: r.confirmations.map((k) => ({ ...k, date: k.date + days })),
      } : r;
    }),
  });
}

interface Line { location: string; product: string; demand: number; late: number; value: number }
interface Outcome { demand: number; late: number; value: number; cost: number; lines: Map<string, Line> }

function measure(d: Data, price: (id: string, location: string, product: string) => number | null): Outcome {
  const { plan, coverage } = planData(d), cover = coverage();
  const out: Outcome = { demand: 0, late: 0, value: 0, cost: plan.kpis.total_cost, lines: new Map() };
  for (const r of plan.requirements) {
    if ((r.kind !== "sales_order" && r.kind !== "forecast") || r.qty <= 0) continue;
    const late = cover.get(r.id)?.lateQty ?? 0, value = late * (price(r.id, r.location, r.product) ?? 0), key = tupleKey(r.location, r.product);
    const line = out.lines.get(key) ?? { location: r.location, product: r.product, demand: 0, late: 0, value: 0 };
    line.demand += r.qty; line.late += late; line.value += value;
    out.lines.set(key, line);
    out.demand += r.qty; out.late += late; out.value += value;
  }
  return out;
}

export async function runRisk(ds: Dataset, raw?: Partial<RiskConfig>): Promise<RiskResult> {
  if (validateDataset(ds).blocking) no("The data has errors, so there is no plan to test. Fix them under Issues first.");
  const started = performance.now(), config = configOf(raw), data = canonicalPlanInput(ds), rng = randoms(config.seed);
  // Mirror core.ts:requirementPrice handling for split (~N) and unnamed (#idx) demand rows while caching list prices (ED-37).
  const own = new Map((ds.demand ?? []).map((x, i) => [x.id || `#${i}`, x.price ?? null]));
  const listed = new Map<string, number | null>();
  const price = (id: string, location: string, product: string) => {
    const bare = id.replace(/^D:/, "");
    const direct = own.get(bare) ?? own.get(bare.replace(/~\d+$/, "")) ?? null;
    if (direct !== null) return direct;
    const key = tupleKey(location, product);
    if (!listed.has(key)) listed.set(key, sellingPriceOf(ds, location, product));
    return listed.get(key)!;
  };
  const base = measure(data, price);
  if (base.demand <= 0) no("There is no demand to test. Enter orders or a forecast first.");
  const share = (o: Outcome) => (o.demand > 0 ? 1 - o.late / o.demand : 1);

  const runs: Outcome[] = [], alone = { demand: [], supplier: [], lane: [], machine: [] } as Record<RiskCause["id"], Outcome[]>;
  // each risk on its own takes the first runs' draws; a run it does not touch is the plan as it stands
  const apart = Math.min(config.trials, 60);
  for (let i = 0; i < config.trials; i++) {
    if (i > 0 && performance.now() - started > TIME_LIMIT_MS) break;
    const s = draw(data, config, rng);
    runs.push(measure(shocked(data, s, config), price));
    if (i < apart) {
      const only = (id: RiskCause["id"], part: Partial<Shock>, touched: number) =>
        alone[id].push(touched ? measure(shocked(data, { ...calm(), ...part }, config), price) : base);
      only("demand", { demand: s.demand }, s.demand.size);
      only("supplier", { suppliers: s.suppliers }, s.suppliers.size);
      only("lane", { lanes: s.lanes }, s.lanes.size);
      only("machine", { machines: s.machines }, s.machines.size);
    }
    // let the server answer other people between two runs
    await new Promise((done) => setImmediate(done));
  }

  const shares = runs.map(share), values = runs.map((r) => r.value), worst = [...values].sort((a, b) => b - a).slice(0, Math.max(1, Math.round(values.length * 0.05)));
  const lo = Math.min(...shares), hi = Math.max(...shares), bins = hi - lo < 1e-6 ? 1 : 12, step = (hi - lo) / bins;
  const histogram = Array.from({ length: bins }, (_, i) => ({ lo: round(lo + i * step, 4), hi: round(lo + (i + 1) * step, 4), count: 0 }));
  for (const v of shares) histogram[bins === 1 ? 0 : Math.min(bins - 1, Math.floor((v - lo) / step))].count++;

  const unpriced = new Set<string>();
  const products = [...base.lines].map(([key, b]): RiskProduct => {
    const late = runs.map((r) => r.lines.get(key)?.late ?? 0), value = runs.map((r) => r.lines.get(key)?.value ?? 0);
    const priced = price("", b.location, b.product) !== null;
    if (!priced) unpriced.add(b.product);
    return {
      location: b.location, product: b.product, demand: round(b.demand, 2), late_now: round(b.late, 2),
      worse_prob: round(late.filter((v) => v > b.late + 0.01 * b.demand).length / runs.length, 3), late_units: round(mean(late), 1),
      late_value: priced ? round(mean(value), 2) : null, late_value_p95: priced ? round(quantile(value, 0.95), 2) : null,
    };
  }).sort((a, b) => (b.late_value ?? 0) - (a.late_value ?? 0) || b.late_units - a.late_units);

  const percent = (v: number) => `${Math.round(v * 100)}%`;
  const cause = (id: RiskCause["id"], label: string, note: string): RiskCause => ({
    id, label, note, runs: alone[id].length,
    on_time_loss: round(share(base) - mean(alone[id].map(share)), 4), late_value: round(mean(alone[id].map((o) => o.value)) - base.value, 2),
  });
  return {
    ok: true, currency: currencyOf(ds), config, trials: runs.length, elapsed_ms: Math.round(performance.now() - started),
    has_forecast: data.demand.some((x) => x.kind === "forecast"),
    baseline: { demand_units: round(base.demand, 2), on_time: round(share(base), 4), late_value: round(base.value, 2), plan_cost: round(base.cost, 2) },
    on_time: spread(shares, 4), late_value: spread(values, 2), plan_cost: spread(runs.map((r) => r.cost), 2),
    late_value_worst: round(mean(worst), 2),
    below_95: round(shares.filter((v) => v < 0.95).length / runs.length, 3), below_90: round(shares.filter((v) => v < 0.9).length / runs.length, 3),
    histogram, products, unpriced: [...unpriced],
    causes: [
      cause("demand", "Forecast is off", `typically by ${percent(config.demand_cv)}`),
      cause("supplier", "Suppliers deliver late", `each has a ${percent(config.supplier_late_prob)} chance of being ${config.supplier_late_days} days late`),
      cause("lane", "Transport is late", `each route has a ${percent(config.lane_late_prob)} chance of taking ${config.lane_late_days} days longer`),
      cause("machine", "Machines lose hours", `each has a ${percent(config.machine_loss_prob)} chance of losing ${percent(config.machine_loss)} of its hours`),
    ].sort((a, b) => b.on_time_loss - a.on_time_loss),
  };
}
