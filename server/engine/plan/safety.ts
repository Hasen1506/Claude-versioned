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

export function statisticalSs(policy: SafetyStockPolicy, x: SSInputs): SSResult {
  const s = sigmaLt(policy, x);
  const mu = x.mean_daily * Math.max(0, x.lead_time_days + policy.review_period_days);
  const fill = policy.method === "fill_rate";
  if (policy.distribution !== "normal" && mu > 0 && (policy.method === "service_level" || fill)) {
    const what = `${fill ? "β" : "α"}=${x.service_level.toFixed(3)}`;
    if (policy.distribution === "poisson") {
      const ss = Math.max(0, poissonSs(fill, x.service_level, mu, x.order_qty));
      return { qty: ss, explanation: `${what}; demand over L+R Poisson with mean ${mu.toFixed(2)} → s=${(mu + ss).toFixed(0)}` };
    }
    if (s > 0) {
      const ss = Math.max(0, gammaSs(fill, x.service_level, mu, s, x.order_qty));
      return { qty: ss, explanation: `${what}; demand over L+R gamma with mean ${mu.toFixed(2)}, σ ${s.toFixed(2)} ` +
        `(CV ${(s / mu).toFixed(2)}) → s=${(mu + ss).toFixed(2)}` };
    }
    return { qty: 0, explanation: "σ_LT = 0: no uncertainty, no safety stock" };
  }
  if (policy.method === "service_level") {
    const z = safetyFactor(false, x.service_level, s, x.order_qty);
    return { qty: Math.max(0, z * s), explanation: `α=${x.service_level.toFixed(3)} → z=${z.toFixed(3)}; σ_LT=${s.toFixed(2)} ` +
      `(d̄=${x.mean_daily.toFixed(2)}/d, L+R=${(x.lead_time_days + policy.review_period_days).toFixed(1)} d, σ_L=${x.lead_time_std_days.toFixed(1)} d)` };
  }
  if (s <= 0) return { qty: 0, explanation: "σ_LT = 0: no uncertainty, no safety stock" };
  const q = Math.max(x.order_qty, 1e-9);
  const k = safetyFactor(true, x.service_level, s, q);
  return { qty: Math.max(0, k * s), explanation: `β=${x.service_level.toFixed(3)}, Q≈${q.toFixed(1)} → k=${k.toFixed(3)}; σ_LT=${s.toFixed(2)}` };
}
