// Safety stock from service targets (port of scp/plan/safety.py).
//   sigma over lead time + review = sqrt((L + R) sd² + d² sL²), sd = weekly CV × d × sqrt(7)
import type { SafetyStockPolicy } from "./model.ts";
import { gammaPpf, gammaSf, normalCdf, normalInv, normalPdf, poissonPmf, poissonPpf } from "./stats.ts";

/** Standard normal loss function E[(Z − k)+]. */
export const loss = (k: number): number => normalPdf(k) - k * (1 - normalCdf(k));

export function kForFillRate(targetLoss: number): number {
  let lo = -6;
  let hi = 8;
  if (targetLoss >= loss(lo)) return lo;
  if (targetLoss <= loss(hi)) return hi;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (loss(mid) > targetLoss) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export interface SSInputs {
  mean_daily: number;
  lead_time_days: number;
  lead_time_std_days: number;
  service_level: number;
  order_qty: number; // typical lot, for fill_rate
}
export interface SSResult { qty: number; explanation: string }

export function sigmaLt(policy: SafetyStockPolicy, x: SSInputs): number {
  const sd = (policy.demand_cv ?? 0) * x.mean_daily * Math.sqrt(7);
  const exposure = Math.max(0, x.lead_time_days + policy.review_period_days);
  return Math.sqrt(exposure * sd ** 2 + (x.mean_daily * x.lead_time_std_days) ** 2);
}

export function safetyFactor(fillRate: boolean, target: number, sigma: number, orderQty: number): number {
  if (!Number.isFinite(target) || target <= 0 || target >= 1) {
    throw new RangeError(`service_level must be strictly between 0 and 1, got ${target}`);
  }
  if (!fillRate) return normalInv(target);
  if (sigma <= 0) return 0;
  return kForFillRate(((1 - target) * Math.max(orderQty, 1e-9)) / sigma);
}

export const buffer = (fillRate: boolean, target: number, sigma: number, orderQty: number): number =>
  Math.max(0, safetyFactor(fillRate, target, sigma, orderQty) * sigma);

// lumpy demand: a gamma with mean mu and standard deviation sigma over the exposure
function gammaSs(fill: boolean, target: number, mu: number, sigma: number, orderQty: number): number {
  const k = (mu / sigma) ** 2;
  const theta = sigma ** 2 / mu;
  if (!fill) return gammaPpf(target, k, theta) - mu;
  const short = (r: number) => mu * gammaSf(r, k + 1, theta) - r * gammaSf(r, k, theta);
  const want = (1 - target) * Math.max(orderQty, 1e-9);
  let lo = 0;
  let hi = mu + 50 * sigma;
  if (short(lo) <= want) return -mu;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (short(mid) > want) lo = mid;
    else hi = mid;
  }
  return hi - mu;
}

// slow movers: demand over the exposure is Poisson with mean mu
function poissonSs(fill: boolean, target: number, mu: number, orderQty: number): number {
  if (!fill) return poissonPpf(target, mu) - mu;
  const want = (1 - target) * Math.max(orderQty, 1e-9);
  let r = 0;
  let below = 0;
  let mass = 0;
  for (;;) {
    mass += poissonPmf(r, mu);
    if (mu - r + below <= want + 1e-12 || r > mu + 50 * Math.sqrt(mu) + 50) return r - mu;
    r++;
    below += mass;
  }
}

const n0 = (x: number) => Math.round(x).toLocaleString("en-US");
const n1 = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 1 });

export function statisticalSs(policy: SafetyStockPolicy, x: SSInputs): SSResult {
  const s = sigmaLt(policy, x);
  const days = Math.max(0, x.lead_time_days + policy.review_period_days);
  const mu = x.mean_daily * days;
  const fill = policy.method === "fill_rate";
  const steady = { qty: 0, explanation: "Neither demand nor supply time varies, so nothing is kept in reserve" };
  const target = `${n1(x.service_level * 100)}% of ${fill ? "units from stock" : "order cycles without running out"}`;
  const over = `${n1(days)} days (supply time plus the days between two looks), at ${n1(x.mean_daily)} a day`;
  if (policy.distribution !== "normal" && mu > 0 && (policy.method === "service_level" || fill)) {
    if (policy.distribution === "poisson") {
      const ss = Math.max(0, poissonSs(fill, x.service_level, mu, x.order_qty));
      return { qty: ss, explanation: `${target}, for slow sellers: ${n1(mu)} units usually needed over ${over}, ${n1(mu + ss)} kept for it` };
    }
    if (s > 0) {
      const ss = Math.max(0, gammaSs(fill, x.service_level, mu, s, x.order_qty));
      return { qty: ss, explanation: `${target}, for uneven demand: ${n1(mu)} units usually needed, give or take ${n0(s)}, over ${over}; ${n1(mu + ss)} kept for it` };
    }
    return steady;
  }
  if (s <= 0) return steady;
  const q = Math.max(x.order_qty, 1e-9);
  const z = safetyFactor(fill, x.service_level, s, q);
  const late = x.lead_time_std_days > 0 ? `; supply time varies by ${n1(x.lead_time_std_days)} day${x.lead_time_std_days === 1 ? "" : "s"}` : "";
  return { qty: Math.max(0, z * s), explanation: `${target}${fill ? `, ordering about ${n0(q)} at a time` : ""}: ` +
    `${z.toFixed(2)} × ${n0(s)} units, the usual swing over ${over}${late}` };
}
