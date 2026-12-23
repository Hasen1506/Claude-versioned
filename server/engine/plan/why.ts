// Why a planned order is there: what was in stock and on order, what its quantity is made of, and which customer
// demand runs short without it. Read from the plan's own pegs, so it says what the engine did and nothing else.
import type { Dataset, Peg, PlannedOrder, PurchasingView, Requirement } from "../../types.ts";
import { group } from "./model.ts";

type OrderWhy = NonNullable<PurchasingView["requisitions"][number]["why"]>;

export function whyOrders(ds: Dataset, orders: PlannedOrder[], requirements: Requirement[], pegs: Peg[], shown = 4): Map<string, OrderWhy> {
  const reqById = new Map(requirements.map((r) => [r.id, r])), bySupply = group(pegs, (p) => p.supply_id);
  const key = (l: string, p: string) => `${l}\u0001${p}`;
  const lps = new Map((ds.location_products ?? []).map((lp) => [key(lp.location, lp.product), lp]));
  const onOrder = new Map<string, number>();
  for (const r of ds.receipts ?? []) onOrder.set(key(r.location, r.product), (onOrder.get(key(r.location, r.product)) ?? 0) + r.qty);
  const sources = new Map((ds.purchasing_sources ?? []).map((s) => [s.id, s]));

  const ends = (order: string): Requirement[] => {
    const found = new Map<string, Requirement>(), seen = new Set([order]), todo = [order];
    while (todo.length) for (const p of bySupply.get(todo.pop()!) ?? []) {
      const r = reqById.get(p.requirement_id);
      if (!r) continue;
      if (r.kind === "sales_order" || r.kind === "forecast") found.set(r.id, r);
      else if (r.parent_order && !seen.has(r.parent_order)) { seen.add(r.parent_order); todo.push(r.parent_order); }
    }
    return [...found.values()].sort((a, b) => a.date.localeCompare(b.date) || (a.kind === b.kind ? 0 : a.kind === "sales_order" ? -1 : 1) || a.id.localeCompare(b.id));
  };
  // The rule that rounded the quantity up, named only when the quantity shows it.
  const lotRule = (o: PlannedOrder): OrderWhy["lot_rule"] => {
    if (o.for_lot_size <= 1e-6) return null;
    const src = sources.get(o.source_id), ls = lps.get(key(o.location, o.product))?.lot_sizing;
    const is = (n?: number | null) => !!n && Math.abs(o.qty - n) < 1e-6;
    if (is(ls?.fixed_qty)) return { kind: "fixed", qty: ls!.fixed_qty! };
    if (is(src?.moq)) return { kind: "moq", qty: src!.moq };
    if (is(ls?.min_qty)) return { kind: "min", qty: ls!.min_qty };
    const step = Math.max(src?.rounding_qty ?? 0, ls?.rounding_qty ?? 0);
    if (step && o.for_lot_size < step) return { kind: "rounding", qty: step };
    const policy = ls?.policy ?? ds.settings.default_lot_policy ?? "POQ";
    return policy === "POQ" ? { kind: "period", qty: ls?.periods || 1 } : { kind: "other", qty: null };
  };
  return new Map(orders.map((o) => {
    const all = ends(o.id), at = key(o.location, o.product);
    return [o.id, {
      stock: lps.get(at)?.on_hand ?? 0, on_order: onOrder.get(at) ?? 0,
      for_need: Math.max(0, o.qty - o.for_buffer - o.for_lot_size), for_buffer: o.for_buffer, for_lot_size: o.for_lot_size,
      lot_rule: lotRule(o), serves_count: all.length,
      serves: all.slice(0, shown).map((r) => ({ kind: r.kind as "sales_order" | "forecast", id: r.id.replace(/^D:/, "").split("~")[0], product: r.product, location: r.location, date: r.date, qty: r.qty })),
    }];
  }));
}
