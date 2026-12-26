import type { Dataset } from "../api/types";

export interface StockCounts { dataset: Dataset; counts: { location: string; product: string; qty: number }[]; date: string }

/** A stock file read into a company whose goods have moved already: what it says is a count of that day, and the books take
 *  the difference then. Written over the stock on hand, it would change what the books opened with, in months long closed.
 *  Goods the books never had are left as they are: that is their opening stock. */
export function countsIn(was: Dataset, next: Dataset): StockCounts {
  const moves = was.movements ?? [], date = moves.reduce((d, m) => (m.date > d ? m.date : d), next.settings.planning_start);
  if (!moves.length) return { dataset: next, counts: [], date };
  const key = (x: { location: string; product: string }) => `${x.location}\u0001${x.product}`;
  const had = new Map((was.location_products ?? []).map((x) => [key(x), x.on_hand ?? 0])), moved = new Set(moves.map(key)), counts: StockCounts["counts"] = [];
  const location_products = (next.location_products ?? []).map((x) => {
    const before = had.get(key(x)), now = x.on_hand ?? 0;
    if (before === undefined || Math.abs(now - before) < 1e-6 || (!(before > 0) && !moved.has(key(x)))) return x;
    counts.push({ location: x.location, product: x.product, qty: now });
    return { ...x, on_hand: before };
  });
  return counts.length ? { dataset: { ...next, location_products }, counts, date } : { dataset: next, counts, date };
}
