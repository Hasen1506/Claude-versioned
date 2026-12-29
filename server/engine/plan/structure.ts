// What making a product takes after the BOM and routing rules (port of scp/plan/structure.py): engineering changes,
// fixed-quantity parts, phantom assemblies, step and assembly scrap, co-products.
import { cmp, nodeKey, type BomItem, type Data, type ProductionSource } from "./model.ts";
import type { Day } from "./time.ts";

/** A part one order of the parent draws: per_unit × good units made + per_order. */
export interface Need {
  product: string;
  per_unit: number;
  per_order: number;
  operation: number | null;
  via: string[];
  location: string;
}

export const needQty = (n: Need, good: number): number => n.per_unit * good + (good > 0 ? n.per_order : 0);

/** Units started per good unit: step scrap and the whole-order scrap. */
export function startedFactor(ps: ProductionSource): number {
  let kept = 1;
  for (const op of ps.operations) kept *= 1 - op.scrap;
  return 1 / (1 - ps.assembly_scrap) / kept;
}

/** Units entering each step per good unit of output (operations are kept in seq order). */
export function entering(ps: ProductionSource): Map<number, number> {
  let q = startedFactor(ps);
  const out = new Map<number, number>();
  for (const op of ps.operations) {
    out.set(op.seq, q);
    q *= 1 - op.scrap;
  }
  return out;
}

export const typicalLot = (ps: ProductionSource): number => Math.max(ps.min_lot, ps.output_qty, 1);

export function phantomSource(ds: Data, location: string, product: string, on: Day | null): ProductionSource | null {
  const lp = ds.locationProductByKey.get(nodeKey(location, product));
  if (!lp?.phantom) return null;
  const cands = (ds.makesAt.get(nodeKey(location, product)) ?? []).filter((ps) => on === null ||
    ((ps.valid_from === null || ps.valid_from <= on) && (ps.valid_to === null || on <= ps.valid_to)));
  cands.sort((a, b) => a.priority - b.priority || cmp(a.id, b.id));
  return cands[0] ?? null;
}

/** Where production at plant takes a part from: the plant, or the place it is withdrawn from. */
export function partLocation(ds: Data, plant: string, part: string): string {
  return ds.locationProductByKey.get(nodeKey(plant, part))?.withdraw_from || plant;
}

/** The bill of materials an order of qty good units uses; null: every line of every alternative. */
export function bomFor(ps: ProductionSource, qty: number | null): BomItem[] {
  if (qty === null) return ps.bom_alternatives.length ? [...ps.components, ...ps.bom_alternatives.flatMap((a) => a.components)] : ps.components;
  for (const a of ps.bom_alternatives) if (qty + 1e-9 >= a.from_qty && (a.to_qty === null || qty <= a.to_qty + 1e-9)) return a.components;
  return ps.components;
}

/** The parts one order of ps draws, phantoms passed through. on: the order's start (null: every line). */
export function needs(ds: Data, ps: ProductionSource, on: Day | null = null, seen: string[] = [], qty: number | null = null): Need[] {
  const ops = ps.operations;
  const first = ops.length ? ops[0].seq : null;
  const enter = entering(ps);
  const rank = new Map(ops.map((op, i) => [op.seq, i]));
  const out = new Map<string, Need>();
  const add = (n: Need): void => {
    const old = out.get(n.product);
    if (!old) {
      out.set(n.product, n);
      return;
    }
    let seq: number | null = null;
    for (const s of [old.operation, n.operation]) if (s !== null && (seq === null || (rank.get(s) ?? 0) < (rank.get(seq) ?? 0))) seq = s;
    out.set(n.product, { product: n.product, per_unit: old.per_unit + n.per_unit, per_order: old.per_order + n.per_order,
      operation: seq, via: old.via.length ? old.via : n.via, location: old.location || n.location });
  };
  const lines = qty !== null ? bomFor(ps, qty) : on !== null ? ps.components : bomFor(ps, null);
  for (const c of lines) {
    if (on !== null && !((c.valid_from === null || c.valid_from <= on) && (c.valid_to === null || on <= c.valid_to))) continue;
    const seq = c.operation || first;
    const f = seq !== null ? (enter.get(seq) ?? startedFactor(ps)) : startedFactor(ps);
    const loss = 1 - c.scrap;
    const pu = c.fixed_qty ? 0 : (f * c.qty) / ps.output_qty / loss;
    const po = c.fixed_qty ? c.qty / loss : 0;
    const sub = seen.includes(c.product) ? null : phantomSource(ds, ps.location, c.product, on);
    if (!sub) {
      add({ product: c.product, per_unit: pu, per_order: po, operation: seq, via: [], location: partLocation(ds, ps.location, c.product) });
      continue;
    }
    const subQty = qty === null ? null : Math.max(0, pu * qty + po);
    for (const n of needs(ds, sub, on, [...seen, c.product], subQty)) {
      add({ product: n.product, per_unit: pu * n.per_unit, per_order: po * n.per_unit + n.per_order, operation: seq,
        via: [c.product, ...n.via], location: n.location });
    }
  }
  return [...out.values()];
}

/** Issued quantity of product per good unit, fixed-quantity parts spread over a typical lot. */
export function unitNeed(ds: Data, ps: ProductionSource, product: string, on: Day | null = null): number {
  const lot = typicalLot(ps);
  return needs(ds, ps, on).reduce((s, n) => (n.product === product ? s + n.per_unit + n.per_order / lot : s), 0);
}

export const coOutput = (ps: ProductionSource, good: number): [string, number][] =>
  ps.co_products.map((c) => [c.product, (good * c.qty) / ps.output_qty]);

export const mainShare = (ps: ProductionSource): number =>
  Math.max(0, 1 - ps.co_products.reduce((s, c) => s + c.cost_share, 0));
