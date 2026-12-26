/**
 * What two people did at the same moment, where taking both records is not enough: goods they both posted, orders they
 * both made from the same suggestion, a document they both billed. Quantities that postings move are added up, a
 * suggestion ordered twice is ordered once, and what can't be settled is refused with the reason.
 */
import type { Dataset } from "../types.ts";
import { signedQty } from "../engine/stockbooks.ts";
import { batchBalances } from "../engine/stocklots.ts";
import { same, type Doc } from "./rights.ts";

type Rec = Record<string, unknown>;
const EPS = 1e-6;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const rows = (doc: Doc, name: string) => (Array.isArray(doc[name]) ? doc[name] : []) as Rec[];
const added = (base: Doc, side: Doc, name: string) => { const had = new Set(rows(base, name).map((r) => r.id)); return rows(side, name).filter((r) => !had.has(r.id)); };
const texts = (x: unknown) => (Array.isArray(x) ? x.map(String) : []);
const place = (r: Rec) => `${String(r.location)}\u0001${String(r.product)}`;

/** `mine` without the orders `theirs` already holds for the same suggestions, and which suggestions those were. */
export function orderedOnce(base: Doc, mine: Doc, theirs: Doc): { mine: Doc; left: string[] } {
  const taken = new Map<string, Rec[]>(), gone = new Set<Rec>(), left: string[] = [];
  for (const r of added(base, theirs, "receipts")) if (r.planned_as) taken.set(String(r.planned_as), [...(taken.get(String(r.planned_as)) ?? []), r]);
  for (const r of added(base, mine, "receipts")) {
    const first = r.planned_as ? taken.get(String(r.planned_as))?.shift() : undefined;
    if (!first) continue;
    gone.add(r);
    left.push(`${String(r.product)}, on ${String(first.po ?? first.id)}`);
  }
  if (!gone.size) return { mine, left };
  const receipts = rows(mine, "receipts").filter((r) => !gone.has(r)), orders = new Set([...gone].map((r) => r.po).filter(Boolean)), kept = new Set(receipts.map((r) => r.po)), before = new Set(rows(base, "purchase_orders").map((p) => p.id));
  return { left, mine: { ...mine, receipts, ...(mine.purchase_orders ? { purchase_orders: rows(mine, "purchase_orders").filter((p) => before.has(p.id) || !orders.has(p.id) || kept.has(p.id)) } : {}) } };
}

/** What each new record acts on that only one of two people can act on at a time, and how that reads. */
function actsOn(base: Doc, side: Doc): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of added(base, side, "movements")) {
    if (m.reference) out.set(`goods ${String(m.reference)}`, `posted goods on ${String(m.reference)}`);
    const back = /^Reversal of (.+)$/.exec(String(m.note ?? ""))?.[1];
    if (back) out.set(`back ${back}`, `reversed ${back}`);
    for (const s of texts(m.serials)) out.set(`serial ${String(m.product)} ${s}`, `posted ${String(m.product)} with serial number ${s}`);
  }
  for (const d of added(base, side, "deliveries")) for (const l of rows(d, "lines")) out.set(`pick ${String(l.order)}`, `made a delivery for ${String(l.order)}`);
  for (const i of added(base, side, "invoices")) for (const l of rows(i, "lines")) for (const m of texts(l.movements)) out.set(`bill ${String(i.kind)} ${m}`, `invoiced ${String(l.order ?? m)}`);
  for (const i of added(base, side, "supplier_invoices")) {
    if (i.reference) out.set(`their bill ${String(i.supplier)} ${String(i.reference)}`, `entered ${String(i.supplier)}'s invoice ${String(i.reference)}`);
    for (const l of rows(i, "lines")) out.set(`their bill ${String(i.kind)} ${String(l.order)}`, `entered an invoice for ${String(l.order)}`);
  }
  for (const o of added(base, side, "sales_orders")) if (o.quotation) out.set(`quotation ${String(o.quotation)}`, `made an order of quotation ${String(o.quotation)}`);
  const lots = new Map(rows(base, "quality_lots").map((l) => [l.id, l]));
  for (const l of rows(side, "quality_lots")) if (lots.has(l.id) && !same(lots.get(l.id), l)) out.set(`lot ${String(l.id)}`, `decided on inspection lot ${String(l.id)}`);
  return out;
}

/** Orders on which one side posted goods while the other changed how much is ordered, or closed or cancelled it. */
function orderMoved(base: Doc, one: Doc, other: Doc): string | undefined {
  const used = new Set(added(base, one, "movements").map((m) => m.reference).filter(Boolean));
  for (const name of ["receipts", "demand"]) {
    const now = new Map(rows(other, name).map((r) => [r.id, r]));
    for (const r of rows(base, name)) {
      if (!used.has(r.id)) continue;
      const n = now.get(r.id);
      if (!n || !same(n.qty, r.qty) || !same(n.ordered_qty ?? n.qty, r.ordered_qty ?? r.qty)) return String(r.id);
    }
  }
  return undefined;
}

/** Why the two can't both be kept, or null. `who` saved first. */
export function cantBoth(base: Doc, mine: Doc, theirs: Doc, who: string): string | null {
  const first = actsOn(base, theirs), again = "Open the saved company, see what is still to do, and do that.";
  for (const [what] of actsOn(base, mine)) if (first.has(what)) return `${who} ${first.get(what)} at the same time, and doing it twice would be wrong. ${again}`;
  const mineOn = orderMoved(base, mine, theirs), theirsOn = mineOn ? undefined : orderMoved(base, theirs, mine);
  if (mineOn) return `${who} changed or closed ${mineOn} while you posted goods on it. ${again}`;
  return theirsOn ? `${who} posted goods on ${theirsOn} while you changed or closed it. ${again}` : null;
}

/** What a side's new postings did to each stock, by place and product. */
function moved(base: Doc, side: Doc): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of added(base, side, "movements")) out.set(place(m), r3((out.get(place(m)) ?? 0) + signedQty(m as never)));
  return out;
}

/** Stock both people posted: what each of them moved is added up. A figure either of them typed over is left alone. */
export function addPostings(base: Doc, mine: Doc, theirs: Doc) {
  const [m, t] = [moved(base, mine), moved(base, theirs)], both = new Set([...m.keys()].filter((k) => t.has(k)));
  const change = (r: Rec, b: Rec | undefined, f: string) => r3(Number(r[f] ?? 0) - Number(b?.[f] ?? 0));
  return {
    /** The two versions of a stock record, both with the quantities they come to together. */
    together(b: Rec | undefined, mm: Rec, tt: Rec): [Rec, Rec] {
      const k = place(mm);
      if (!both.has(k) || Math.abs(change(mm, b, "on_hand") - m.get(k)!) > EPS || Math.abs(change(tt, b, "on_hand") - t.get(k)!) > EPS) return [mm, tt];
      const sum = Object.fromEntries(["on_hand", "blocked_qty"].filter((f) => mm[f] != null || tt[f] != null).map((f) => [f, r3(Number(tt[f] ?? 0) + change(mm, b, f))]));
      return [{ ...mm, ...sum }, { ...tt, ...sum }];
    },
    /** Why there is not enough for both, or null. */
    short(merged: Doc, who: string): string | null {
      const ds = merged as unknown as Dataset, batches = both.size ? batchBalances(ds) : new Map();
      for (const r of rows(merged, "location_products")) {
        if (!both.has(place(r))) continue;
        const held = Number(r.blocked_qty ?? 0) + rows(merged, "quality_lots").filter((l) => l.status !== "closed" && place(l) === place(r)).reduce((s, l) => s + Number(l.remaining_qty ?? 0), 0);
        const under = [...(batches.get(place(r))?.values() ?? [])].find((p: { qty: number }) => p.qty < -EPS) as { batch: string } | undefined;
        if (Number(r.on_hand ?? 0) - held < -EPS || under) return `${who} took ${String(r.product)}${under ? ` of batch ${under.batch}` : ""} at ${String(r.location)} at the same time, and there is not enough left for yours. Open the saved company and post what there is.`;
      }
      return null;
    },
  };
}

/** Sales history written by deliveries: each delivery is a row of its own, so both people's are kept. */
export function deliveredHistory(base: Doc, mine: Doc, theirs: Doc): Rec[] {
  const key = (r: Rec) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b))), own = (d: Doc) => rows(d, "history").filter((r) => r.from_journal);
  const count = (list: Rec[]) => list.reduce((n, r) => n.set(key(r), (n.get(key(r)) ?? 0) + 1), new Map<string, number>());
  const had = count(own(base)), drop = count(own(base));
  const fresh = own(mine).filter((r) => { const k = key(r), n = had.get(k) ?? 0; if (n) { had.set(k, n - 1); drop.set(k, drop.get(k)! - 1); } return !n; });
  return [...own(theirs).filter((r) => { const n = drop.get(key(r)) ?? 0; if (n > 0) drop.set(key(r), n - 1); return n <= 0; }), ...fresh];
}
