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

/** Raise to the largest minimum, round up to each rounding value, then split by the smallest maximum. Every lot of a
 *  split stays within the maximum; a minimum above the maximum loses. */
export function applyModifiers(qty: number, m: { mins: number[]; roundings: (number | null)[]; maxes: (number | null)[] }): number[] {
  const { mins, roundings, maxes } = m;
  let q = Math.max(qty, ...mins);
  for (const r of roundings) if (r) q = Math.ceil(q / r - 1e-9) * r;
  const caps = maxes.filter((x): x is number => !!x);
  const cap = caps.length ? Math.min(...caps) : null;
  if (cap === null || q <= cap + 1e-9) return [q];
  let full = cap;
  for (const r of roundings) if (r) full = Math.floor(full / r + 1e-9) * r;
  if (full <= 1e-9) full = (roundings.filter((r): r is number => !!r).sort((a, b) => b - a)[0]) ?? cap;
  const nFull = Math.floor(q / full + 1e-9);
  let rest = q - nFull * full;
  const lots: number[] = Array(nFull).fill(full);
  if (rest > 1e-9) {
    const least = mins.length ? Math.max(...mins) : 0;
    if (least <= full + 1e-9) rest = Math.max(rest, least);
    for (const r of roundings) if (r) rest = Math.ceil(rest / r - 1e-9) * r;
    lots.push(Math.min(rest, full));
  }
  return lots;
}
