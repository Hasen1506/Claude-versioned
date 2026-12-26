// Batch stock that expires (port of scp/actuals/lots.py expiring and spoilage).
import { nodeKey, type Data, type Node } from "./model.ts";
import { cmp } from "./model.ts";
import type { Day } from "./time.ts";

const SIGN: Record<string, number> = { opening: 1, receipt: 1, issue: -1, sale: -1, transfer_out: -1, scrap: -1,
  adjustment: 1, status: 1, return: -1 };

export type Lot = [Day, number, string]; // [last day of use, quantity, batch]

/** Usable batch stock there now, per place, soonest to expire first; a batch without a date comes last and never expires.
 *  What has expired already is not in the stock the plan starts from, so it is not listed. */
export function expiringLots(ds: Data, quality = ds.quality_in_planning): Map<Node, Lot[]> {
  const out = new Map<Node, Lot[]>();
  if (!ds.batches.length || !ds.products.some((p) => ds.batchManaged(p.id))) return out;
  const start = ds.settings.planning_start;
  const batches = new Map(ds.batches.map((b) => [nodeKey(b.product, b.id), b]));
  const have = new Map<Node, Map<string, { batch: string; type: string; qty: number }>>();
  for (const m of ds.movements) {
    if (m.sales_order !== null || !m.batch) continue;
    const node = nodeKey(m.location, m.product);
    if (!have.has(node)) have.set(node, new Map());
    const key = nodeKey(m.batch, m.stock_type);
    const lot = have.get(node)!.get(key) ?? { batch: m.batch, type: m.stock_type, qty: 0 };
    lot.qty += (SIGN[m.type] ?? 0) * m.qty;
    have.get(node)!.set(key, lot);
  }
  for (const [node, by] of have) {
    for (const { batch, type, qty } of by.values()) {
      const rec = batches.get(nodeKey(node.slice(node.indexOf("\u0001") + 1), batch));
      const exp = rec?.expires_on ?? Infinity;
      if (qty <= 1e-6 || exp < start) continue;
      if (type === "blocked" || (type === "quality" && !quality)) continue;
      if (!out.has(node)) out.set(node, []);
      out.get(node)!.push([exp, qty, batch]);
    }
  }
  for (const v of out.values()) v.sort((a, b) => (a[0] === b[0] ? 0 : a[0] - b[0]) || a[1] - b[1] || cmp(a[2], b[2]));
  return out;
}

/** What of each batch is left unused on its last day: [day gone, quantity, batch]. Stock without a batch is used first (it
 *  was there before batches were kept), then the first to expire: the order goods leave in.
 *  usedBy: requirement quantity per day. */
export function spoilage(lots: Lot[], onHand: number, usedBy: Map<Day, number>): [Day, number, string][] {
  const days = [...usedBy.keys()].sort((a, b) => a - b);
  let held = Math.max(0, onHand - lots.reduce((s, l) => s + l[1], 0));
  let wasted = 0;
  const out: [Day, number, string][] = [];
  for (const [exp, q, b] of lots) {
    if (exp === Infinity) break;
    held = Math.min(held + q, onHand);
    const used = days.reduce((s, d) => (d <= exp ? s + usedBy.get(d)! : s), 0);
    const left = held - wasted - used;
    if (left > 1e-6) {
      const gone = Math.min(q, left);
      out.push([exp + 1, gone, b]);
      wasted += gone;
    }
  }
  return out;
}
