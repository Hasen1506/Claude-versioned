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

/** Held sales-order batch stock keyed by `${location}\u0001${product}\u0001${sales_order}`, soonest to expire first. Kept separate from free-stock `expiringLots`. */
export function heldExpiringLots(ds: Data, quality = ds.quality_in_planning): Map<string, Lot[]> {
  const out = new Map<string, Lot[]>();
  if (!ds.batches.length) return out;
  const batches = new Map(ds.batches.map((b) => [nodeKey(b.product, b.id), b]));
  const have = new Map<string, Map<string, { batch: string; type: string; qty: number }>>();
  for (const m of ds.movements) {
    if (m.sales_order === null || !m.batch) continue;
    const heldKey = `${nodeKey(m.location, m.product)}\u0001${m.sales_order}`;
    const by = have.get(heldKey) ?? have.set(heldKey, new Map()).get(heldKey)!;
    const key = nodeKey(m.batch, m.stock_type);
    const lot = by.get(key) ?? by.set(key, { batch: m.batch, type: m.stock_type, qty: 0 }).get(key)!;
    lot.qty += (SIGN[m.type] ?? 0) * m.qty;
  }
  for (const [heldKey, by] of have) {
    const prod = heldKey.slice(heldKey.indexOf("\u0001") + 1, heldKey.lastIndexOf("\u0001"));
    for (const { batch, type, qty } of by.values()) {
      if (qty <= 1e-6) continue;
      if (type === "blocked" || (type === "quality" && !quality)) continue;
      const exp = batches.get(nodeKey(prod, batch))?.expires_on ?? Infinity;
      const list = out.get(heldKey) ?? out.set(heldKey, []).get(heldKey)!;
      list.push([exp, qty, batch]);
    }
  }
  for (const v of out.values()) v.sort((a, b) => (a[0] === b[0] ? 0 : a[0] - b[0]) || a[1] - b[1] || cmp(a[2], b[2]));
  return out;
}

/** Goods that leave: the day, how much, and the last day they still have to be good on. For goods sent on that is the day
 *  they are used where they go, not the day they leave. `gone`: the day from which nobody else can have them. */
export interface Use { day: Day; gone?: Day; qty: number; until: Day }
interface Held { last: Day; qty: number; what: string }

/** Stock with a last day of use, used first expiring first out. What is wanted has to be good until it is used, so a lot can
 *  be there and still not serve. */
export class Shelf {
  lots: Held[] = [];
  /** Was there a lot that would not keep long enough for who asked? Then it matters which lot goes to whom. */
  passed = false;
  private owed: { qty: number; until: Day; took: (last: Day, qty: number, what: string) => void }[] = [];

  /** What is not covered yet is owed by the next lot. */
  add(last: Day, qty: number, what: string): void {
    for (const o of this.owed) {
      if (qty <= 1e-9) break;
      if (last < o.until) {
        this.passed = true;
        continue;
      }
      const pay = Math.min(qty, o.qty);
      o.took(last, pay, what);
      o.qty -= pay;
      qty -= pay;
    }
    this.owed = this.owed.filter((o) => o.qty > 1e-9);
    if (qty <= 1e-9) return;
    this.lots.push({ last, qty, what });
    this.lots.sort((a, b) => a.last - b.last || a.qty - b.qty || cmp(a.what, b.what));
  }

  /** Take `qty` that has to be good until `until`. */
  use(qty: number, until: Day, took: (last: Day, qty: number, what: string) => void = () => {}): void {
    for (const lot of this.lots) {
      if (qty <= 1e-9) break;
      if (lot.last < until) {
        this.passed = true;
        continue;
      }
      const take = Math.min(qty, lot.qty);
      lot.qty -= take;
      qty -= take;
      took(lot.last, take, lot.what);
    }
    this.lots = this.lots.filter((x) => x.qty > 1e-9);
    if (qty > 1e-9) this.owed.push({ qty, until, took });
  }

  /** A day's uses. Returns how much is there and yet no help to one of them that is still short: counted as stock, it would
   *  hide that something has to come. */
  day(uses: Use[], took: (use: Use, last: Day, qty: number, what: string) => void = () => {}): number {
    const before = this.owed.length;
    for (const u of [...uses].sort((a, b) => b.until - a.until)) this.use(u.qty, u.until, (...x) => took(u, ...x)); // the longest first: it has the least to choose from
    const until = Math.max(-Infinity, ...this.owed.slice(before).map((o) => o.until));
    return this.lots.reduce((s, x) => s + (x.last < until && x.what !== COMING ? x.qty : 0), 0);
  }

  /** How long something that comes on `day` has to be good to be of use to one of those still waiting. */
  owedUntil(day: Day): Day {
    return Math.max(day, Math.min(Infinity, ...this.owed.map((o) => o.until)) === Infinity ? day : Math.min(...this.owed.map((o) => o.until)));
  }
  /** What is there and would not keep long enough for somebody still waiting. */
  useless(): number {
    const until = Math.max(-Infinity, ...this.owed.map((o) => o.until));
    return this.lots.reduce((s, x) => s + (x.last < until ? x.qty : 0), 0);
  }

  /** The lots whose last day is before `on`: gone, with what they still held. */
  expire(on: Day): Held[] {
    const gone = this.lots.filter((x) => x.last < on);
    if (gone.length) this.lots = this.lots.filter((x) => x.last >= on);
    return gone;
  }
}

/** The stock that is there now, on its shelf: the batches, the first to expire first, and then what has no batch: nothing says when that goes
 *  off, so using it first would let a batch go off beside it. More in batches than there is: the first to expire are the ones gone. */
export function onShelf(lots: Lot[], onHand: number): Shelf {
  const out = new Shelf();
  let left = onHand;
  for (const [exp, q, b] of [...lots].reverse()) {
    const there = Math.min(q, left);
    left -= Math.max(0, there);
    if (there > 1e-9) out.add(exp, there, b);
  }
  if (left > 1e-9) out.lots.push({ last: Infinity, qty: left, what: "" });
  return out;
}

const COMING = "\u0001coming"; // on the shelf from an order, not from the stock there now
/** The stock there now against what will be taken: what of each batch is left unused on its last day (`gone`: day after, quantity,
 *  batch), how much of it is no help on a day when something is short (`barred`, as changes), how much of each use it covers, and
 *  whether some of it would not keep long enough for who asked (`passed`). What firm orders bring by then (`coming`: day, last
 *  day, quantity) is used with it, the first to expire first, so that stock which keeps longer is left for who needs it. */
export function spoilage(lots: Lot[], onHand: number, uses: Use[], coming: [Day, Day, number][] = []): { gone: [Day, number, string][]; barred: [Day, number][]; served: Map<Use, number>; passed: boolean } {
  const shelf = onShelf(lots, onHand), gone: [Day, number, string][] = [], barred: [Day, number][] = [], served = new Map<Use, number>();
  const expire = (on: Day) => {
    for (const x of shelf.expire(on)) if (x.qty > 1e-6 && x.what !== COMING) gone.push([x.last + 1, x.qty, x.what]);
  };
  const rest = [...coming].sort((a, b) => a[0] - b[0]);
  for (const day of [...new Set(uses.map((u) => u.day))].sort((a, b) => a - b)) {
    while (rest.length && rest[0][0] <= day) {
      const [on, last, q] = rest.shift()!;
      expire(on);
      shelf.add(last, q, COMING);
    }
    expire(day);
    const no = shelf.day(uses.filter((u) => u.day === day), (u, _, q, what) => { if (what !== COMING) served.set(u, (served.get(u) ?? 0) + q); });
    if (no > 1e-9) barred.push([day, no], [day + 1, -no]);
  }
  expire(Infinity);
  return { gone, barred, served, passed: shelf.passed };
}

/** What an open order brings that has a last day of use already: the batches sent on a transfer, and goods that come back
 *  from rework, which makes nothing younger. */
export function underWay(ds: Data): Map<string, [Day, number][]> {
  const out = new Map<string, [Day, number][]>(), open = new Set(ds.receipts.filter((r) => r.kind === "transfer").map((r) => r.id));
  if (!ds.batches.length) return out;
  const batches = new Map(ds.batches.map((b) => [nodeKey(b.product, b.id), b.expires_on])), left = new Map<string, Map<string, number>>();
  for (const r of ds.receipts) if (r.batches.length) out.set(r.id, r.batches.map(([b, q]): [Day, number] => [batches.get(nodeKey(r.product, b)) ?? Infinity, q]).sort((x, y) => x[0] - y[0]));
  for (const m of ds.movements) {
    if (!m.reference || !m.batch || !open.has(m.reference) || (m.type !== "transfer_out" && m.type !== "receipt")) continue;
    const by = left.get(m.reference) ?? new Map<string, number>(), key = nodeKey(m.product, m.batch);
    left.set(m.reference, by.set(key, (by.get(key) ?? 0) + (m.type === "receipt" ? -m.qty : m.qty)));
  }
  for (const [id, by] of left) {
    const parts = [...by].filter(([, q]) => q > 1e-6).map(([key, q]): [Day, number] => [batches.get(key) ?? Infinity, q]).sort((a, b) => a[0] - b[0]);
    if (parts.length) out.set(id, parts);
  }
  return out;
}
