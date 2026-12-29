// Lot sizing (port of scp/plan/lotsize.py): base procedure, then minimum, rounding and maximum split.
import type { LotPolicy, LotSizing } from "./model.ts";

/** Economic order quantity √(2DS/H); null when undefined. */
export function eoq(annualDemand: number, orderingCost: number, unitValue: number, carryingRate: number): number | null {
  const h = unitValue * carryingRate;
  if (annualDemand <= 0 || orderingCost <= 0 || h <= 0) return null;
  return Math.sqrt((2 * annualDemand * orderingCost) / h);
}

/** How many coming periods one lot covers under PPB, LUC or Groff. needs: [quantity, days after the first]. */
export function dynamicPeriods(policy: LotPolicy, needs: [number, number][], orderCost: number, holdPerDay: number,
  bucketDays: number): number {
  let n = 1;
  if (orderCost <= 0 || holdPerDay <= 0) return n;
  let held = 0;
  let qty = needs[0][0];
  for (let k = 1; k < needs.length; k++) {
    const [q, days] = needs[k];
    const add = q * days * holdPerDay;
    if (policy === "PPB") {
      if (held + add > orderCost + 1e-9) break;
    } else if (policy === "LUC") {
      if (qty > 1e-9 && q > 1e-9 && (orderCost + held + add) / (qty + q) > (orderCost + held) / qty + 1e-12) break;
    } else if (policy === "GROFF") {
      if (q * k * (k + 1) > (2 * orderCost) / (holdPerDay * bucketDays) + 1e-9) break;
    }
    held += add;
    qty += q;
    n = k + 1;
  }
  return n;
}

export function baseLot(ls: LotSizing, shortage: number,
  o: { windowRequirements?: number; maxStockGap?: number | null; eoqQty?: number | null } = {}): number {
  switch (ls.policy) {
    case "L4L":
      return shortage;
    case "FIXED":
      if (!ls.fixed_qty) throw new Error("a fixed lot size needs its fixed quantity");
      return Math.ceil(shortage / ls.fixed_qty - 1e-9) * ls.fixed_qty;
    case "EOQ":
      return o.eoqQty ? Math.max(shortage, o.eoqQty) : shortage;
    case "MIN_MAX":
      return Math.max(shortage, o.maxStockGap || 0);
    default: // POQ and the optimising rules: the periods they join
      return shortage + (o.windowRequirements ?? 0);
  }
}

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/** Least common multiple of active positive rounding multiples (handles decimals up to 6 places). */
export function roundingStep(roundings: (number | null | undefined)[]): number | null {
  const vals = [...new Set(roundings.filter((r): r is number => typeof r === "number" && Number.isFinite(r) && r > 1e-12))];
  if (vals.length === 0) return null;
  if (vals.length === 1) return vals[0];
  let scale = 1;
  for (let d = 0; d <= 6; d++, scale *= 10) {
    if (vals.every((v) => Math.abs(v * scale - Math.round(v * scale)) <= 1e-7 * Math.max(1, v * scale))) {
      let lcm = BigInt(Math.round(vals[0] * scale));
      const maxScaled = BigInt(1e15) * BigInt(scale);
      for (let i = 1; i < vals.length; i++) {
        const bi = BigInt(Math.round(vals[i] * scale));
        lcm = (lcm / gcdBig(lcm, bi)) * bi;
        if (lcm > maxScaled) {
          throw new RangeError(`Rounding multiples overflow LCM: ${vals.join(", ")}`);
        }
      }
      const res = Number(lcm) / scale;
      if (!Number.isFinite(res) || res <= 0) {
        throw new RangeError(`Invalid rounding LCM for multiples: ${vals.join(", ")}`);
      }
      return res;
    }
  }
  throw new RangeError(`Incompatible non-integer rounding multiples: ${vals.join(", ")}`);
}

/** Raise to the largest minimum, round up to the LCM of all active rounding values, then split by the smallest maximum.
 *  Every lot of a split stays within the maximum; a minimum above the maximum loses. */
export function applyModifiers(qty: number, m: { mins: number[]; roundings: (number | null)[]; maxes: (number | null)[] }): number[] {
  const { mins, roundings, maxes } = m;
  const step = roundingStep(roundings);
  let q = Math.max(qty, ...mins);
  if (step) q = Math.ceil(q / step - 1e-9) * step;
  const caps = maxes.filter((x): x is number => !!x);
  const cap = caps.length ? Math.min(...caps) : null;
  if (cap === null || q <= cap + 1e-9) return [q];
  let full = step ? Math.floor(cap / step + 1e-9) * step : cap;
  if (full <= 1e-9) full = step ?? cap;
  const nFull = Math.floor(q / full + 1e-9);
  let rest = q - nFull * full;
  const lots: number[] = Array(nFull).fill(full);
  if (rest > 1e-9) {
    const least = mins.length ? Math.max(...mins) : 0;
    if (least <= full + 1e-9) rest = Math.max(rest, least);
    if (step) rest = Math.ceil(rest / step - 1e-9) * step;
    lots.push(Math.min(rest, full));
  }
  return lots;
}
