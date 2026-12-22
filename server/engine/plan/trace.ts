// Part of a plan's pegging: an order's chain both ways, or the requirements of one product at one place
// (port of scp/plan/trace.py).
import type { Peg, PlanTrace, Requirement } from "../../types.ts";
import { group } from "./model.ts";

const DEPTH = 6;

export function trace(requirements: Requirement[], pegs: Peg[], what: { order?: string; location?: string; product?: string }): PlanTrace {
  const byId = new Map(requirements.map((r) => [r.id, r]));
  const bySupply = group(pegs, (p) => p.supply_id);
  const byRequirement = group(pegs, (p) => p.requirement_id);
  const byParent = group(requirements, (r) => r.parent_order ?? "");
  const reqs = new Map<string, Requirement>();
  const out = new Set<Peg>();

  const serves = (supply: string, depth: number, seen: Set<string>) => {
    for (const p of bySupply.get(supply) ?? []) {
      out.add(p);
      const r = byId.get(p.requirement_id);
      if (!r) continue;
      reqs.set(r.id, r);
      if (r.parent_order && depth < DEPTH && !seen.has(r.parent_order)) serves(r.parent_order, depth + 1, new Set([...seen, r.parent_order]));
    }
  };
  const needs = (order: string, depth: number, seen: Set<string>) => {
    for (const r of byParent.get(order) ?? []) {
      reqs.set(r.id, r);
      for (const p of byRequirement.get(r.id) ?? []) {
        out.add(p);
        if (p.supply_kind === "order" && depth < DEPTH && !seen.has(p.supply_id)) needs(p.supply_id, depth + 1, new Set([...seen, p.supply_id]));
      }
    }
  };

  if (what.order) {
    serves(what.order, 0, new Set([what.order]));
    needs(what.order, 0, new Set([what.order]));
  } else if (what.location && what.product) {
    for (const r of requirements) {
      if (r.location !== what.location || r.product !== what.product) continue;
      reqs.set(r.id, r);
      for (const p of byRequirement.get(r.id) ?? []) out.add(p);
    }
  }
  return { requirements: [...reqs.values()], pegs: [...out] };
}
