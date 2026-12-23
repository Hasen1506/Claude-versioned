/** What a firm production or transfer order carries over from the plan: a free number, and the parts or goods it still
 *  has to draw. The plan keeps covering those until they are issued, so firming an order never makes its parts vanish. */
import type { Dataset, Requirement } from "../types.ts";
import { bomFor, needs, type Need } from "./plan/structure.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { toDay, toIso } from "./plan/time.ts";

type Receipt = NonNullable<Dataset["receipts"]>[number];
export type Reservation = NonNullable<Receipt["reservations"]>[number];

/** The next free number of a series, e.g. WO-0007; the number of a closed order, or of one goods were posted on, is
 *  never used again. */
export function freeNumber(ds: Dataset, prefix: string): string {
  const series = new RegExp(`^${prefix}-(\\d+)$`);
  const used = [...(ds.receipts ?? []).map((r) => r.id), ...(ds.closed_orders ?? []).map((c) => c.id), ...(ds.movements ?? []).map((m) => m.reference ?? "")].map((id) => Number(series.exec(id)?.[1] ?? 0));
  return `${prefix}-${String(used.reduce((a, b) => Math.max(a, b), 0) + 1).padStart(4, "0")}`;
}

/** The plan's own requirements of one planned order as reservations; `day` says when each is drawn. */
export function reservationsOf(requirements: Requirement[], order: string, day: (r: Requirement) => string, first: string): Reservation[] {
  return requirements.filter((r) => r.parent_order === order).map((r) => {
    const date = day(r);
    return { location: r.location, product: r.product, date: date < first ? first : date, qty: r.qty };
  });
}

/** What making `product` at `location` takes by the parts list of `source` (its own when it names none), or null when no
 *  list says. `qty` picks between alternative lists, `on` between dated lines. */
export function partsList(ds: Dataset, order: { source?: string | null; location: string; product: string; qty: number; start_date?: string | null }): Need[] | null {
  const data = canonicalPlanInput(ds);
  const ps = data.productionSourceById.get(order.source ?? "") ?? data.production_sources.find((p) => p.location === order.location && p.product === order.product);
  if (!ps || !bomFor(ps, order.qty).length) return ps ? [] : null;
  return needs(data, ps, order.start_date ? toDay(order.start_date) : data.settings.planning_start, [], order.qty);
}

/** Before an order draws anything on its own: write down what it has to draw, as the plan counts it. */
export function stateDraws(ds: Dataset, rec: Receipt): Reservation[] {
  return (rec.reservations ??= (canonicalPlanInput(ds).receipts.find((r) => r.id === rec.id)?.reservations ?? []).map((v) => ({ ...v, date: toIso(v.date) })));
}
