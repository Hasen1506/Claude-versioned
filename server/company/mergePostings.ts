/**
 * What two people did at the same moment, where taking both records is not enough: goods they both posted, orders they
 * both made from the same suggestion, a document they both billed. Quantities that postings move are added up, a
 * suggestion ordered twice is ordered once, and what can't be settled is refused with the reason.
 */
import type { Dataset } from "../types.ts";
import { signedQty } from "../engine/stockbooks.ts";
import { batchBalances } from "../engine/stocklots.ts";
import { runPlan } from "../engine/core.ts";
import { suggested } from "../engine/suggestions.ts";
import type { LeftOrder } from "./leftOut.ts";
import { same, type Doc } from "./rights.ts";

type Rec = Record<string, unknown>;
const EPS = 1e-6;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const rows = (doc: Doc, name: string) => (Array.isArray(doc[name]) ? doc[name] : []) as Rec[];
const added = (base: Doc, side: Doc, name: string) => { const had = new Set(rows(base, name).map((r) => r.id)); return rows(side, name).filter((r) => !had.has(r.id)); };
const texts = (x: unknown) => (Array.isArray(x) ? x.map(String) : []);
const place = (r: Rec) => `${String(r.location)}\u0001${String(r.product)}`;

/** The orders a side made, also those that were filled since. */
const ordered = (base: Doc, side: Doc) => [...added(base, side, "receipts"), ...added(base, side, "closed_orders").filter((c) => !c.cancelled && c.source_order && !rows(base, "receipts").some((r) => r.id === c.id))
  .map((c): Rec => ({ ...(c.source_order as Rec), id: c.id, ordered_qty: c.ordered_qty }))];
const suggestion = (r: Rec, nth: number) => `${JSON.stringify([r.kind, r.location, r.product, r.planned_due ?? r.due_date])}${nth}`;
/** The orders a side made from suggestions, by which suggestion of the plan each was. The number alone doesn't say: a
 *  colleague's new order shifts it to something else. What is wanted, where and for which day says it, and which one of
 *  several equal ones; one made after an equal one was already ordered is the next of them. */
function bySuggestion(base: Doc, side: Doc): Map<string, Rec> {
  const out = new Map<string, Rec>();
  for (const r of ordered(base, side)) {
    if (!r.planned_as) continue;
    let n = Number(r.planned_nth ?? 1);
    while (out.has(suggestion(r, n))) n++;
    out.set(suggestion(r, n), r);
  }
  return out;
}
const orderedOn = (r: Rec) => Number(r.ordered_qty ?? r.qty ?? 0);

/** The lines of a purchase or sales order, also those closed since, as they were ordered. */
const linesOf = (doc: Doc, name: string, id: string) => [...rows(doc, name === "purchase_orders" ? "receipts" : "demand"), ...rows(doc, "closed_orders")]
  .filter((r) => (name === "purchase_orders" ? r.po === id : String(r.id).startsWith(`${id}/`))).map((r) => JSON.stringify([r.id, place(r), orderedOn(r), r.due_date ?? r.date]));
/** Whether an order both have under one number, with the same head, is two orders: nothing on it is the same. An order
 *  that reads the same throughout is one that was sent twice, unless a purchase is by somebody else (`others`). */
export function twoOrders(mine: Doc, theirs: Doc, name: string, id: string, others: boolean): boolean {
  if (name !== "purchase_orders" && name !== "sales_orders") return false;
  const [m, t] = [linesOf(mine, name, id), new Set(linesOf(theirs, name, id))];
  return m.length > 0 && t.size > 0 && ((others && name === "purchase_orders") || !m.some((l) => t.has(l)));
}

/** What the plan both started from asked for, by suggestion. */
export type AskedFor = (base: Doc) => Map<string, number>;
export function askedFor(base: Doc): Map<string, number> {
  try {
    const orders = runPlan(base as unknown as Dataset).orders, from = suggested(orders), kind: Rec = { buy: "purchase", make: "production", transfer: "transfer" };
    return new Map(orders.map((o) => [suggestion({ ...o, ...from(o), kind: kind[o.kind] }, from(o).planned_nth), o.qty]));
  } catch { return new Map(); }
}

/** `mine` without the orders for goods that `theirs` has on order since the two parted (`left`): what is bought twice is
 *  bought because somebody says so. Both stand where they are not the same goods: each a suggestion of its own in the
 *  plan both started from, and no more than that one asked for, or each for its own sales order. `also`: both stand
 *  because yours went to the supplier, or goods or a bill came on it; the page says so. */
export function orderedOnce(base: Doc, mine: Doc, theirs: Doc, others = false, asked: AskedFor = askedFor): { mine: Doc; left: LeftOrder[]; also: string[] } {
  const own = ordered(base, mine), first = ordered(base, theirs), left: LeftOrder[] = [], also: string[] = [], gone = new Set<Rec>();
  const alike = (r: Rec) => first.filter((x) => x.kind === r.kind && place(x) === place(r) && (others || !same(x, r)));
  if (!own.some((r) => alike(r).length)) return { mine, left, also };
  // an order of yours that went to the supplier, or that goods or a bill came on, can't be left out any more
  const sent = new Set(rows(mine, "purchase_orders").filter((p) => p.sent_on).map((p) => p.id)), acted = new Set([...added(base, mine, "movements").map((m) => m.reference), ...added(base, mine, "supplier_invoices").flatMap((i) => rows(i, "lines").map((l) => l.order))]);
  const key = new Map([...bySuggestion(base, mine), ...bySuggestion(base, theirs)].map(([k, r]) => [r, k]));
  let plan: Map<string, number> | undefined;
  const itsOwn = (r: Rec) => { plan ??= asked(base); return orderedOn(r) <= (plan.get(key.get(r) ?? "") ?? -1) + EPS; };
  const heads = new Map(rows(mine, "purchase_orders").map((p) => [p.id, p]));
  for (const r of own) {
    const twice = alike(r).filter((x) => !(r.sales_order && x.sales_order && r.sales_order !== x.sales_order) && !(key.has(r) && key.has(x) && key.get(r) !== key.get(x) && itsOwn(r) && itsOwn(x)));
    if (!twice.length) continue;
    const there = twice.map((x) => ({ order: String(x.po ?? x.id), qty: r3(orderedOn(x)), due: String(x.due_date) }));
    if (sent.has(r.po) || acted.has(r.id)) also.push(`${String(r.product)}: ${there.map((t) => `${t.qty} due ${t.due} on ${t.order}`).join(", ")}, and yours of ${r3(orderedOn(r))} due ${String(r.due_date)}`);
    else {
      gone.add(r);
      left.push({ kind: String(r.kind), product: String(r.product), location: String(r.location), order: String(r.po ?? r.id), qty: r3(orderedOn(r)), due: String(r.due_date), theirs: there, line: r, head: heads.get(r.po) ?? null });
    }
  }
  if (!gone.size) return { mine, left, also };
  const receipts = rows(mine, "receipts").filter((r) => !gone.has(r)), orders = new Set([...gone].map((r) => r.po).filter(Boolean)), still = new Set(receipts.map((r) => r.po)), before = new Set(rows(base, "purchase_orders").map((p) => p.id));
  return { left, also, mine: { ...mine, receipts, ...(mine.purchase_orders ? { purchase_orders: rows(mine, "purchase_orders").filter((p) => before.has(p.id) || !orders.has(p.id) || still.has(p.id)) } : {}) } };
}
/** What a side counted: the place, the product and the batch, or no batch when all of it was counted together. */
interface Count { at: string; batch: string | null; what: string }
const newlyPosted = (base: Doc, side: Doc) => { const was = new Map(rows(base, "inventory_docs").map((d) => [d.id, d.status])); return rows(side, "inventory_docs").filter((d) => d.status === "posted" && was.get(d.id) !== "posted"); };
function counts(base: Doc, side: Doc): Count[] {
  const sheets = newlyPosted(base, side), on = new Set(sheets.map((d) => d.id));
  return [...sheets.flatMap((d) => rows(d, "items")), ...added(base, side, "movements").filter((m) => m.type === "adjustment" && !m.reversal_of && !on.has(m.doc)).map((m): Rec => ({ ...m, batch: null }))]
    .map((i) => ({ at: place(i), batch: i.batch ? String(i.batch) : null, what: `${String(i.product)} at ${String(i.location)}` }));
}
/** Why two people's counts can't both stand. A count says what is there, so it is never added to another: not to a second
 *  count of the same goods, one that is taken back, goods that came or went meanwhile, or postings on goods held for a count that was opened meanwhile. */
function countedTwice(base: Doc, mine: Doc, theirs: Doc, who: string): string | null {
  const [m, t] = [counts(base, mine), counts(base, theirs)], meets = (a: Count) => (b: Count) => a.at === b.at && (!a.batch || !b.batch || a.batch === b.batch);
  const both = m.find((a) => t.some(meets(a)));
  if (both) return `${who} counted ${both.what} at the same time, so your count can't be added to theirs. Open the saved company, see what it says now, and count again if that is not what is there.`;
  // what else was posted there: whether the count was before or after it, nobody can tell from the records
  const other = (side: Doc): Count[] => added(base, side, "movements").filter((x) => x.type !== "adjustment" && signedQty(x as never)).map((x) => ({ at: place(x), batch: x.batch ? String(x.batch) : null, what: `${String(x.product)} at ${String(x.location)}` }));
  const theirPosting = m.find((a) => other(theirs).some(meets(a))), theirCount = other(mine).find((a) => t.some(meets(a)));
  if (theirPosting) return `${who} posted ${theirPosting.what} while you counted it, so your count can't be set against the new stock. Open the saved company, see what it says now, and count again if that is not what is there.`;
  if (theirCount) return `${who} counted ${theirCount.what} while you posted it. Open the saved company, and post yours again if it was not done yet when the count was made.`;
  const undone = (side: Doc): Count[] => added(base, side, "movements").filter((x) => x.type === "adjustment" && x.reversal_of).map((x) => ({ at: place(x), batch: null, what: `${String(x.product)} at ${String(x.location)}` }));
  const back = m.find((a) => undone(theirs).some(meets(a))) ?? undone(mine).find((a) => t.some(meets(a)));
  if (back) return `One of you counted ${back.what} while the other took an earlier count of it back. Open the saved company, see what it says now, and count again if that is not what is there.`;
  const had = new Map(rows(base, "inventory_docs").map((d) => [d.id, d]));
  for (const [one, other, words] of [[mine, theirs, (id: string) => `${who} changed the count ${id} while you posted it.`], [theirs, mine, (id: string) => `${who} posted the count ${id} while you changed it.`]] as const) {
    const now = new Map(rows(other, "inventory_docs").map((d) => [d.id, d]));
    const d = newlyPosted(base, one).find((x) => had.has(x.id) && !same(now.get(x.id), had.get(x.id)));
    if (d) return `${words(String(d.id))} Open the saved company, see what the count says now, and go on from there.`;
  }
  const held = (side: Doc) => added(base, side, "inventory_docs").filter((d) => d.status === "open" && d.block).flatMap((d) => rows(d, "items").map((i) => ({ at: place(i), id: String(d.id), what: `${String(i.product)} at ${String(i.location)}` })));
  const posted = (side: Doc) => new Set(added(base, side, "movements").map(place));
  const theirSheet = held(theirs).find((i) => posted(mine).has(i.at)), mySheet = held(mine).find((i) => posted(theirs).has(i.at));
  if (theirSheet) return `${who} started to count ${theirSheet.what} (${theirSheet.id}), and postings for it wait until that count is done. Open the saved company and post yours after it.`;
  return mySheet ? `${who} posted ${mySheet.what} while you started to count it, so your sheet has the stock from before. Open the saved company and start the count again.` : null;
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

/** Goods one side billed to a customer while the other took back their delivery: the invoice would stand for nothing. */
function billedAndBack(base: Doc, bills: Doc, takesBack: Doc): string | undefined {
  const back = new Set(added(base, takesBack, "movements").flatMap((m) => /^Reversal of (.+)$/.exec(String(m.note ?? ""))?.[1] ?? []));
  return added(base, bills, "invoices").filter((i) => i.kind === "invoice" && !i.cancelled).flatMap((i) => rows(i, "lines")).filter((l) => texts(l.movements).some((m) => back.has(m))).map((l) => String(l.order ?? l.product))[0];
}

/** Why the two can't both be kept, or null. `who` saved first. */
export function cantBoth(base: Doc, mine: Doc, theirs: Doc, who: string): string | null {
  const first = actsOn(base, theirs), again = "Open the saved company, see what is still to do, and do that.";
  for (const [what] of actsOn(base, mine)) if (first.has(what)) return `${who} ${first.get(what)} at the same time, and doing it twice would be wrong. ${again}`;
  const twice = countedTwice(base, mine, theirs, who);
  if (twice) return twice;
  const billed = billedAndBack(base, mine, theirs), undone = billed ? undefined : billedAndBack(base, theirs, mine);
  if (billed) return `${who} took back the delivery of ${billed} while you invoiced it. ${again}`;
  if (undone) return `${who} invoiced ${undone} while you took back its delivery. Open the saved company, and cancel that invoice first, or take the goods back as a customer return.`;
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
