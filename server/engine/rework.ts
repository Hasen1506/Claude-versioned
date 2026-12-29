// Goods sent to rework from an inspection: they stay in the stock count, blocked, while a rework order (RWK-…) says when they are
// good again. What the order is for has to be there.
import type { Dataset } from "../types.ts";
import { batchBalances, lotsAt } from "./stocklots.ts";

type Receipt = NonNullable<Dataset["receipts"]>[number];
const r3 = (n: number) => Math.round(n * 1000) / 1000;
export const isRework = (r: { id?: string | null }): boolean => /^RWK-/.test(r.id ?? "");

/** The batches the goods of a rework order are, each with how much. An order saved before it named its batch: what was blocked for it,
 *  else the batch that was inspected, else the only one blocked there. Null: nothing says which. */
export function reworkBatches(ds: Dataset, r: Receipt): { batch: string; qty: number }[] | null {
  if (r.batch) return [{ batch: r.batch, qty: r.qty }];
  const last = new Map((ds.batches ?? []).filter((b) => b.product === r.product).map((b) => [b.id, b.expires_on ?? "9999"]));
  const sent = new Map<string, number>();
  for (const m of ds.movements ?? []) if (m.type === "status" && m.batch && m.product === r.product && m.stock_type === "blocked" && m.qty > 0 && (m.note ?? "").includes(`(${r.id})`)) sent.set(m.batch, r3((sent.get(m.batch) ?? 0) + m.qty));
  if (sent.size) {   // the first to expire is taken back first, so what is left are the ones that keep longest
    let left = r.qty;
    const out = [...sent].sort((a, b) => (last.get(b[0]) ?? "9999").localeCompare(last.get(a[0]) ?? "9999")).map(([batch, q]) => { const qty = Math.min(q, left); left = r3(left - qty); return { batch, qty }; }).filter((x) => x.qty > 1e-6);
    if (out.length) { out[0].qty = r3(out[0].qty + Math.max(0, left)); return out; }
  }
  const lot = ((ds as { quality_lots?: { id: string; batch?: string | null; product: string }[] }).quality_lots ?? []).find((l) => l.product === r.product && ((r as { note?: string }).note ?? "").split(/[^\w-]+/).includes(l.id));
  if (lot?.batch && last.has(lot.batch)) return [{ batch: lot.batch, qty: r.qty }];
  const there = lotsAt(ds, r.location, r.product).filter((l) => l.stock_type === "blocked" && l.qty > 1e-6);
  return there.length === 1 && there[0].batch ? [{ batch: there[0].batch, qty: r.qty }] : null;
}

/** After stock was taken away (scrapped, counted, taken back, returned or released): a rework order whose goods are gone gets smaller by
 *  them, or closes. Says which orders changed. */
export function settleRework(before: Dataset, next: Dataset, on?: string): string[] {
  const open = (next.receipts ?? []).filter(isRework), said: string[] = [];
  if (!open.length) return said;
  const was = batchBalances(before), now = batchBalances(next);
  for (const place of new Set(open.map((r) => JSON.stringify([r.location, r.product])))) {
    const [location, product] = JSON.parse(place) as [string, string], mine = open.filter((r) => r.location === location && r.product === product);
    const blocked = (ds: Dataset, b: typeof was) => { const by = new Map<string | null, number>([[null, 0]]); for (const l of lotsAt(ds, location, product, undefined, b)) if (l.stock_type === "blocked") { by.set(null, by.get(null)! + l.qty); if (l.batch) by.set(l.batch, (by.get(l.batch) ?? 0) + l.qty); } return by; };
    const had = blocked(before, was), has = blocked(next, now), cut = (batch: string | null, orders: Receipt[]) => {
      const left = has.get(batch) ?? 0, gone = r3((had.get(batch) ?? 0) - left);
      let less = Math.min(gone, r3(orders.reduce((t, r) => t + r.qty, 0) - left));
      for (const r of [...orders].reverse()) {
        const q = Math.min(r.qty, less);
        if (q <= 1e-6) continue;
        less = r3(less - q);
        if (r.ordered_qty != null) r.ordered_qty = r3(r.ordered_qty - q);
        r.qty = r3(r.qty - q);
        said.push(r.qty > 1e-6 ? `${r.id} is now for ${r.qty}: ${q} of its goods are gone.` : `${r.id} is closed: its goods are gone.`);
      }
    };
    for (const batch of new Set(mine.map((r) => r.batch).filter((b): b is string => !!b))) cut(batch, mine.filter((r) => r.batch === batch));
    cut(null, mine.filter((r) => !r.batch));
  }
  const closedOn = on || next.settings.planning_start;
  for (const r of open) if (r.qty <= 1e-6) {
    next.receipts!.splice(next.receipts!.indexOf(r), 1);
    if ((r.ordered_qty ?? 0) > 1e-6) (next.closed_orders ??= []).push({ kind: r.kind, id: r.id, location: r.location, product: r.product, counterparty: r.source ?? null, ordered_qty: r.ordered_qty, delivered_qty: r.ordered_qty,
      due_date: r.due_date, last_delivery: closedOn, closed_on: closedOn } as NonNullable<Dataset["closed_orders"]>[number]);
  }
  return said;
}
