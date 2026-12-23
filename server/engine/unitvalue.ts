/** What one unit of a product at a place is worth, from what the company entered: the place's own cost, the product's
 *  standard cost, or the cost of its first source (supplier price with duty and freight, or parts and machine time).
 *  The plan values stock the same way. Nothing is guessed: without any of these the value is 0 and the basis "none". */
import type { Dataset } from "../types.ts";
import { memoizeEngine } from "./cache.ts";
import { rollUp } from "./plan/costing.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { nodeKey, nodeProd } from "./plan/model.ts";
import { buildGraph } from "./plan/network.ts";

export interface UnitValue { value: number; basis: string }
const NONE: UnitValue = { value: 0, basis: "none" };
const cents = (n: number) => Math.round(n * 100) / 100;

function table(raw: Dataset): Map<string, UnitValue> {
  const ds = canonicalPlanInput(raw), g = buildGraph(ds), { unitValue, basis } = rollUp(ds, g), out = new Map<string, UnitValue>();
  for (const node of g.order) {
    const why = basis.get(node)!;
    if (why.startsWith("no source")) continue;
    const v = { value: cents(unitValue.get(node)!), basis: why };
    if (v.value <= 0) continue;
    out.set(node, v);
    // a place that only receives the product now and then (a returns desk) has no source of its own
    if (!out.has(nodeProd(node))) out.set(nodeProd(node), v);
  }
  for (const p of ds.products) if (!out.has(p.id) && p.standard_cost) out.set(p.id, { value: cents(p.standard_cost), basis: "product standard_cost" });
  return out;
}

/** The lookup for many products at once. */
export function unitValues(ds: Dataset): (location: string, product: string) => UnitValue {
  const t = memoizeEngine("unit-values", ds, "", () => table(ds), true);
  return (location, product) => t.get(nodeKey(location, product)) ?? t.get(product) ?? NONE;
}

export const unitValueOf = (ds: Dataset, location: string, product: string): UnitValue => unitValues(ds)(location, product);
