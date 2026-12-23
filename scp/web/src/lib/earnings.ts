// Revenue and margin only where a selling price exists (Q10): demand without a price is listed, never valued.
import type { Dataset, ServeRow } from "../api/types";

export interface Earnings { revenue: number; margin: number; unpriced: string[] }

export function earnings(rows: ServeRow[]): Earnings {
  let revenue = 0, margin = 0;
  const unpriced = new Set<string>();
  for (const r of rows) {
    if (r.margin === null || r.margin === undefined) {
      if (r.demand > 0) unpriced.add(r.product);
      continue;
    }
    revenue += r.revenue;
    margin += r.margin;
  }
  return { revenue, margin, unpriced: [...unpriced].sort() };
}

/** Products nobody has given a cost: no value of their own, no purchase price, and not made from parts. Every money
 *  figure that includes them would be too low, so a page says "not known" instead of showing it. */
export function uncosted(ds: Dataset): string[] {
  const known = new Set((ds.products ?? []).filter((p) => (p.standard_cost ?? 0) > 0).map((p) => p.id));
  for (const lp of ds.location_products ?? []) if ((lp.unit_cost ?? 0) > 0) known.add(lp.product);
  for (const s of ds.purchasing_sources ?? []) if ((s.price ?? 0) > 0) known.add(s.product);
  for (const s of ds.production_sources ?? []) known.add(s.product);
  return (ds.products ?? []).map((p) => p.id).filter((id) => !known.has(id));
}

/** "A, B and 3 more" from product names. */
export function listNames(ids: string[], name: (id: string) => string, max = 3): string {
  const n = ids.map(name);
  if (n.length <= max) return n.length > 1 ? `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}` : n.join("");
  return `${n.slice(0, max).join(", ")} and ${n.length - max} more`;
}
