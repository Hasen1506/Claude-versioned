/** What is known about a purchase: its lines open and closed, what was received, invoiced and sent back, the price that
 *  holds, and who still has to release it. Read by the buying steps, the goods receipt, the books and the save check. */
import type { Dataset } from "../types.ts";
import { fxRateLookup, toCompanyCurrency } from "./core.ts";
import { moneyRounder } from "./money.ts";
import { outsideLines } from "./outsideRecords.ts";
import { packStep } from "./plan/lotsize.ts";
import { COUNT_UNITS } from "./plan/model.ts";
import { reversalTarget } from "./reversals.ts";
import { count, currencyOf, EPS, nameOf, r6, says, sum } from "./say.ts";

type List<K extends keyof Dataset> = NonNullable<Dataset[K]> extends (infer T)[] ? T : never;
export type Receipt = List<"receipts">;
export type Closed = List<"closed_orders">;
export type PurchaseOrder = List<"purchase_orders">;
export type SupplierInvoice = List<"supplier_invoices">;
export type Source = List<"purchasing_sources">;
/** Fields of a purchasing source that older files name differently. */
type SourceTerms = Source & { min_order_qty?: number | null; order_multiple?: number | null; fixed_vendor?: boolean };

export interface PurchaseLine {
  id: string; po: string | null; supplier: string; location: string; product: string; currency: string;
  /** What one unit costs on this order, in its currency; null when nobody has said. */
  price: number | null;
  ordered: number; received: number; open: number; closed: boolean; contract: string | null;
  /** The last day goods came in, and whether a goods receipt was posted here (old orders from a file have none). */
  last_receipt: string | null; posted: boolean;
  rec?: Receipt; done?: Closed;
}

export const isCredit = (kind: string) => kind === "credit_memo" || kind === "subsequent_credit";
export const vendorOf = (ds: Dataset, supplier: string | null | undefined) => (ds.vendors ?? []).find((v) => v.supplier === supplier);
export const orderOf = (ds: Dataset, id: string | null | undefined) => (id ? (ds.purchase_orders ?? []).find((p) => p.id === id) : undefined);

/** The supplier of an open or closed order line: the order's, else that of its source (which may be named by its own id). */
export function supplierOf(ds: Dataset, po: string | null | undefined, source: string | null | undefined): string {
  return orderOf(ds, po)?.supplier ?? (ds.purchasing_sources ?? []).find((p) => p.id === source)?.supplier ?? source ?? "";
}

export const minimumOf = (s: Source) => (s as SourceTerms).min_order_qty || s.moq || 0;
/** Packs of one are no packs: the other name may still hold the real pack size, as the plan reads it. */
export const packOf = (s: Source) => { const m = (s as SourceTerms).order_multiple; return (m && m !== 1 ? m : s.rounding_qty) || m || 0; };
export const isFixed = (s: Source) => !!((s as SourceTerms).fixed_vendor || s.fixed);
export const unitOf = (ds: Dataset, product: string): string => { const p = ds.products?.find((x) => x.id === product) as { base_uom?: string; uom?: string } | undefined; return p?.base_uom || p?.uom || "PCS"; };
/** Goods counted in whole pieces, as the plan takes them. */
export const isWhole = (ds: Dataset, product: string) => (ds.products?.find((p) => p.id === product) as { whole_units?: boolean | null } | undefined)?.whole_units ?? COUNT_UNITS.has(unitOf(ds, product).trim().toUpperCase());
/** The quantity this source delivers when `qty` is wanted: at least its minimum, in whole packs as the plan counts them. */
export function lotOf(ds: Dataset, s: Source, qty: number): number {
  const q = Math.max(qty, minimumOf(s)), pack = packOf(s), step = pack > 0 ? packStep([pack, isWhole(ds, s.product) ? 1 : null], q) : null;
  return r6(step ? Math.ceil(q / step - 1e-9) * step : q);
}

/** The price for `qty` ordered on a day: the lowest of the contracts that hold, else the source's price for the quantity. */
export function agreedPrice(ds: Dataset, s: Source, qty: number, on: string): { price: number | null; contract: string | null } {
  const cur = (c: string | null | undefined) => (c || currencyOf(ds)).toUpperCase();
  let best: { price: number; contract: string } | null = null;
  for (const k of ds.contracts ?? []) {
    if (k.supplier !== s.supplier || (k.location && k.location !== s.location) || on < k.valid_from || on > k.valid_to || cur(k.currency) !== cur(s.currency)) continue;
    const line = k.lines.find((l) => l.product === s.product);
    if (line && (!best || line.price < best.price)) best = { price: line.price, contract: k.id };
  }
  if (best) return best;
  const scale = [...(s.price_scales ?? [])].filter((x) => qty >= x.from_qty - 1e-9).sort((a, b) => b.from_qty - a.from_qty)[0];
  return { price: scale?.price ?? (s.price || null), contract: null };
}

/** What the journal says came in and stayed, by `order|product`. */
export function cameIn(ds: Dataset): Map<string, number> {
  const kept = new Map<string, number>(), taken = new Set((ds.movements ?? []).flatMap((m) => reversalTarget(m) ?? []));
  for (const m of ds.movements ?? []) {
    if (!m.reference || (m.type !== "receipt" && m.type !== "return") || taken.has(m.id)) continue;
    const k = `${m.reference}|${m.product}`;
    kept.set(k, r6((kept.get(k) ?? 0) + (m.type === "receipt" ? m.qty : -m.qty)));
  }
  return kept;
}

/** Every purchase order line, open or closed, by its number. */
export function purchaseLines(ds: Dataset): Map<string, PurchaseLine> {
  const out = new Map<string, PurchaseLine>(), src = new Map((ds.purchasing_sources ?? []).map((s) => [s.id, s]));
  const headers = new Map((ds.purchase_orders ?? []).map((p) => [p.id, p])), taken = new Set<string>(), last = new Map<string, string>();
  for (const m of ds.movements ?? []) { const back = reversalTarget(m); if (back) taken.add(back); }
  for (const m of ds.movements ?? []) if (m.type === "receipt" && m.reference && !taken.has(m.id) && m.date > (last.get(m.reference) ?? "")) last.set(m.reference, m.date);
  const find = (id: string | null | undefined, location: string, product: string) => (id ? src.get(id) : undefined)
    ?? (ds.purchasing_sources ?? []).find((s) => s.supplier === id && s.location === location && s.product === product);
  const kept = cameIn(ds);   // an order closed with more than was ordered counts all of it
  const line = (id: string, po: string | null, source: string | null | undefined, at: { location: string; product: string }, price: number | null | undefined, ordered: number, received: number): PurchaseLine => {
    const h = po ? headers.get(po) : undefined, s = find(source, at.location, at.product);
    return { id, po: h ? po : null, supplier: h?.supplier ?? s?.supplier ?? source ?? "", location: at.location, product: at.product, currency: h?.currency || s?.currency || currencyOf(ds),
      price: price ?? (s ? agreedPrice(ds, s, ordered, "").price : null), ordered, received, open: 0, closed: false, contract: null, last_receipt: last.get(id) ?? null, posted: last.has(id) };
  };
  for (const r of ds.receipts ?? []) {
    if (r.kind !== "purchase") continue;
    const ordered = Math.max(r.ordered_qty ?? 0, r.qty);
    out.set(r.id, { ...line(r.id, r.po ?? null, r.source, r, r.price, ordered, r6(Math.max(0, ordered - r.qty))), open: r.qty, contract: r.contract ?? null, rec: r });
  }
  for (const c of ds.closed_orders ?? []) {
    if (c.kind !== "purchase") continue;
    const was = (c.source_order ?? {}) as Partial<Receipt>;
    const l = line(c.id, c.po ?? was.po ?? null, was.source ?? c.counterparty, c, c.price ?? was.price, c.ordered_qty, Math.max(c.delivered_qty, kept.get(`${c.id}|${c.product}`) ?? 0));
    out.set(c.id, { ...l, closed: true, contract: was.contract ?? null, last_receipt: l.last_receipt ?? c.last_delivery ?? c.closed_on, done: c });
  }
  return out;
}

/** A line's price as the supplier has it: while a change waits to be released, the one the order was sent with. */
const releasedPrice = (ds: Dataset, l: PurchaseLine): number | null => {
  const po = l.po ? (ds.purchase_orders ?? []).find((p) => p.id === l.po) : undefined;
  return (po && !po.approved ? po.sent_before?.lines.find((x) => x.id === l.id)?.price : undefined) ?? l.price;
};

/** Everything a supplier can invoice: the purchase order lines, job workers' charges and third-party dispatches. */
export function invoiceLines(ds: Dataset): Map<string, PurchaseLine> {
  const out = purchaseLines(ds);
  for (const l of out.values()) l.price = releasedPrice(ds, l);
  for (const l of outsideLines(ds)) out.set(l.id, l);
  return out;
}

export const supplierInvoiceTotals = (inv: SupplierInvoice, currency: string) => {
  const round = moneyRounder(inv.currency || currency);
  const net = round(sum(inv.lines ?? [], (l) => l.qty * l.price) + (inv.delivery_costs ?? 0)), tax = round(inv.tax ?? 0), total = round(net + tax);
  const settled = round(sum(inv.payments ?? [], (p) => (p.amount ?? 0) + (p.discount ?? 0)));
  return { net, tax, total, settled, open: inv.cancelled ? 0 : Math.max(0, round(total - settled)) };
};

/** What was invoiced per line (credit memos taken off), and the last price it was invoiced at with later corrections. */
export function invoicedOn(ds: Dataset) {
  const net = new Map<string, number>(), credited = new Map<string, number>(), price = new Map<string, number>();
  for (const i of ds.supplier_invoices ?? []) {
    if (i.cancelled) continue;
    for (const l of i.lines ?? []) {
      if (i.kind === "subsequent_debit") price.set(l.order, r6((price.get(l.order) ?? 0) + l.price));
      else if (i.kind === "subsequent_credit") price.set(l.order, r6((price.get(l.order) ?? 0) - l.price));
      else if (i.kind === "credit_memo") { net.set(l.order, r6((net.get(l.order) ?? 0) - l.qty)); credited.set(l.order, r6((credited.get(l.order) ?? 0) + l.qty)); }
      else { net.set(l.order, r6((net.get(l.order) ?? 0) + l.qty)); price.set(l.order, l.price); }
    }
  }
  return { net, credited, price };
}

/** What is still to come of a purchase: the supplier's promise is for the whole order, so what is here of it comes off. */
export const stillToCome = (r: Pick<Receipt, "qty"> & Partial<Pick<Receipt, "ordered_qty" | "confirmed_qty">>): number =>
  r.confirmed_qty == null ? r.qty : Math.max(0, Math.min(r.qty, r6(r.confirmed_qty - Math.max(0, (r.ordered_qty ?? r.qty) - r.qty))));

/** Goods sent back that still wait for their replacement (per return), the first sent back being the first replaced. */
export function replacementsDue(ds: Dataset): Map<string, number> {
  const due = new Map<string, number>(), wants = (ds.supplier_returns ?? []).filter((r) => r.replace);
  if (!wants.length) return due;
  const open = new Set((ds.receipts ?? []).map((r) => r.id)), over = new Set((ds.closed_orders ?? []).flatMap((c) => (open.has(c.id) ? [] : [c.id])));
  const back = new Set((ds.movements ?? []).flatMap((m) => reversalTarget(m) ?? []));
  for (const m of ds.movements ?? []) {
    if (back.has(m.id)) continue;
    if (m.type === "return") { const r = wants.find((x) => x.movement === m.id); if (r) due.set(r.id, r.qty); }
    if (m.type !== "receipt") continue;
    let came = m.qty;
    for (const r of wants) {
      if (r.order !== m.reference || !(due.get(r.id)! > EPS) || came <= EPS) continue;
      const q = Math.min(came, due.get(r.id)!);
      due.set(r.id, r6(due.get(r.id)! - q));
      came -= q;
    }
  }
  // an order closed before all of it was replaced brings no more
  for (const r of wants) if (over.has(r.order)) due.delete(r.id);
  return due;
}

/** Units of a line the supplier may bill in all: received, and gone back but not credited or replaced yet. */
export function billable(ds: Dataset, l: PurchaseLine, due = replacementsDue(ds)): number {
  return r6(l.received + sum((ds.supplier_returns ?? []).filter((r) => r.order === l.id), (r) => (r.replace ? due.get(r.id) ?? 0 : r.credit_memo ? 0 : r.qty)));
}

// ------------------------------------------------------------------------------------------------ release
interface Level { name: string; above: number; approvers: string[] }
/** The levels an order is released at, lowest first: the company's own, else its single approval limit. */
export function releaseLevels(ds: Dataset): Level[] {
  const own = ((ds.purchasing?.release_levels ?? []) as (Partial<Level> & { up_to?: number; approver?: string })[])
    .map((l, i) => ({ name: l.name || `Level ${i + 1}`, above: Number(l.above ?? l.up_to ?? 0), approvers: (l.approvers ?? (l.approver ? [l.approver] : [])).map(String).filter(Boolean) }));
  if (own.length) return own.sort((a, b) => a.above - b.above);
  const limit = ds.purchasing?.approval_limit;
  return limit == null ? [] : [{ name: "Approval", above: limit, approvers: [] }];
}
export const levelsFor = (ds: Dataset, value: number) => releaseLevels(ds).filter((l) => value > l.above + 0.005);

/** What an order comes to in the company's currency; a scheduling agreement counts for its target quantity. */
export function orderValue(ds: Dataset, po: PurchaseOrder, lines = purchaseLines(ds)): number {
  const own = [...lines.values()].filter((l) => l.po === po.id), v = sum(own, (l) => l.ordered * (l.price ?? 0));
  const s = po.kind === "scheduling_agreement" && po.target_qty ? (ds.purchasing_sources ?? []).find((x) => x.supplier === po.supplier && x.location === po.location && x.product === po.product) : undefined;
  const target = s ? (agreedPrice(ds, s, po.target_qty!, po.order_date).price ?? 0) * po.target_qty! : 0;
  return moneyRounder(currencyOf(ds))(toCompanyCurrency(ds, Math.max(v, target), po.currency));
}
/** The levels an order needs and has not been released at yet. A release counts for what the order was worth then. */
export function levelsMissing(ds: Dataset, po: PurchaseOrder, value = orderValue(ds, po)): Level[] {
  const given = new Set((po.approvals ?? []).filter((a) => a.value == null || value <= a.value + 0.005).map((a) => a.level));
  return levelsFor(ds, value).filter((l) => !given.has(l.name));
}
export const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
/** Why this person can't release at this level, or null. */
export function cannotRelease(po: PurchaseOrder, level: Level, by: string): string | null {
  if (level.approvers.length && !level.approvers.some((a) => same(a, by))) return `${po.id} is released at level ${level.name} only by ${level.approvers.join(" or ")}${by ? `, not by ${by}` : ". Sign in as that person"}.`;
  const done = by ? (po.approvals ?? []).find((a) => same(a.by, by)) : undefined;
  return done ? `${by} released ${po.id} at level ${done.level} already. Level ${level.name} needs someone else.` : null;
}

/** Checked on every save, whatever the browser said: an order over a limit counts as released only with a release at every
 *  level, each by a person who may and no person twice. `may` lets an owner load orders that were released elsewhere. */
export function releaseProblem(before: Dataset, after: Dataset, may: boolean): string | null {
  if (!releaseLevels(after).length) return null;
  const was = new Map((before.purchase_orders ?? []).map((p) => [p.id, p])), now = purchaseLines(after);
  let then: Map<string, PurchaseLine> | null = null;
  for (const po of after.purchase_orders ?? []) {
    const old = was.get(po.id), had = old?.approvals ?? [];
    const levels = releaseLevels(after);
    for (const [i, a] of (po.approvals ?? []).entries()) {
      const prior = had.find((h) => h.level === a.level && same(h.by, a.by) && h.on === a.on);
      if (prior) {
        if (prior.value != null && (a.value == null || !Number.isFinite(a.value) || a.value > prior.value + 0.005)) {
          return `${po.id}: the release value recorded by ${prior.by} (${prior.level}) can't be changed.`;
        }
        continue;
      }
      const level = levels.find((l) => l.name === a.level);
      const why = level && cannotRelease({ ...po, approvals: (po.approvals ?? []).slice(0, i) }, level, a.by);
      if (why) return why;
    }
    if (!po.approved || (!old && may)) continue;
    const value = orderValue(after, po, now), needs = levelsFor(after, value);
    // what it was worth when it was last saved, at today's exchange rates: a rate that moves is not an order that grew
    const worth = () => orderValue({ ...after, purchase_orders: before.purchase_orders, receipts: before.receipts, closed_orders: before.closed_orders } as Dataset, old!, then ??= purchaseLines(before));
    let missing = levelsMissing(after, po, value);
    // a release from before its value was kept counts until the order grows
    if (!missing.length && old?.approved && (po.approvals ?? []).some((a) => a.value == null && needs.some((l) => l.name === a.level)) && value > worth() + 0.005) missing = needs;
    const gone = old?.approved ? had.find((h) => !(po.approvals ?? []).some((a) => h.level === a.level && same(h.by, a.by) && h.on === a.on)) : undefined;
    if (!missing.length || (gone && value <= worth() + 0.005)) {
      if (gone) return `${po.id} was released by ${gone.by} (${gone.level}) on ${gone.on}. That stays on record while the order is released.`;
      continue;
    }
    // an order that was let through before the limit was set, and has not grown since, stays as it is
    if (old?.approved && worth() >= value - 0.005) continue;
    return `${po.id} is worth ${says(after, value)} and still has to be released: ${missing.map((l) => l.name).join(", ")}.${old?.approved ? ` It was released at ${says(after, worth())}: change its quantity or price under Buying, and it goes back to be released.` : ""}`;
  }
  return null;
}

type Sent = NonNullable<PurchaseOrder["sent_before"]>;
/** The order as the supplier has it: what was released and sent, kept while a change to it still has to be released or sent. */
export function asSent(ds: Dataset, po: PurchaseOrder): Sent | null {
  return !po.sent_on ? po.sent_before ?? null
    : { on: po.sent_on, lines: [...purchaseLines(ds).values()].filter((l) => l.po === po.id).map((l) => ({ id: l.id, qty: l.ordered, price: l.price, due_date: l.rec?.due_date ?? null })) };
}

/** Said when goods arrive for a line: over the supplier's tolerance is refused, and just short of the order closes it.
 *  Where no tolerance is agreed, more than was ordered comes in only with the reason it is kept (`over_reason`), and not
 *  when it takes the order over a limit nobody released it for. `extra`: the units above the order that come in now. */
export function deliveryLimits(ds: Dataset, r: Receipt, qty: number, reason = ""): { refused: string | null; closes: boolean; extra: number } {
  const po = orderOf(ds, r.po), v = vendorOf(ds, supplierOf(ds, r.po, r.source)), ordered = r.ordered_qty ?? r.qty, total = r6(ordered - r.qty + qty);
  const over = v?.over_delivery_tolerance;
  if (po && !po.approved) {
    // what was released and sent before the order was raised is on its way, and comes in as ordered then
    const had = po.sent_before?.lines.find((l) => l.id === r.id);
    if (!had) return { refused: `${po.id} is not released yet. Approve it before goods are received on it.`, closes: false, extra: 0 };
    if (total > had.qty * (1 + (over ?? 0)) + EPS) return { refused: `${r.id}: ${had.qty} were released and sent on ${po.sent_before!.on}, and ${total} would be received. ${po.id} was raised since: approve it before more than the ${had.qty} are received on it.`, closes: false, extra: 0 };
  }
  if (over != null && total > ordered * (1 + over) + EPS) return { refused: `${r.id}: receiving ${qty} makes ${total} of ${ordered} ordered, more than the supplier's over-delivery tolerance of ${Math.round(over * 1000) / 10}%.`, closes: false, extra: 0 };
  const extra = Math.max(0, r6(total - ordered));
  if (extra > EPS && over == null) {
    if (!reason.trim()) return { refused: `${r.id}: receiving ${qty} makes ${total} of ${ordered} ordered. Receive ${r6(r.qty)} and send the other ${extra} back with the driver, or say why the ${extra} extra are kept.`, closes: false, extra };
    const l = purchaseLines(ds).get(r.id), was = po ? orderValue(ds, po) : 0, now = was + toCompanyCurrency(ds, extra * (l?.price ?? 0), l?.currency);
    const above = po ? levelsFor(ds, now).filter((x) => was <= x.above + 0.005) : [];
    if (above.length) return { refused: `${r.id}: the ${extra} extra take ${po!.id} over the limit of ${above[0].above} it was released under. Receive ${r6(r.qty)}, or change the order to ${total} and have it released first.`, closes: false, extra };
  }
  return { refused: null, closes: (v?.under_delivery_tolerance ?? 0) > 0 && total < ordered - EPS && total >= ordered * (1 - v!.under_delivery_tolerance) - EPS, extra };
}
/** What one received unit cost in the company's currency: the order's price; null when the order has none, or no exchange rate is known. */
export function receivedCost(ds: Dataset, r: Receipt): number | null {
  const l = purchaseLines(ds).get(r.id), price = l && releasedPrice(ds, l);
  return l && price != null && rateKnown(ds, l.currency) ? r6(toCompanyCurrency(ds, price, l.currency)) : null;
}
/** Can an amount in this currency be turned into the company's? */
export function rateKnown(ds: Dataset, currency: string): boolean {
  try {
    return fxRateLookup(ds, currency) !== null;
  } catch {
    return false;
  }
}

interface Terms { net: number; discountDays: number; discount: number; text: string }
/** A supplier's payment terms: the named ones, else its own days, else 30 days, said as assumed. */
export function supplierTerms(ds: Dataset, supplier: string): Terms {
  const v = vendorOf(ds, supplier), t = (ds.payment_terms ?? []).find((x) => x.id === v?.payment_terms);
  if (t) {
    const net = t.net_days ?? 0, discount = t.discount ?? 0, last = net > 0 ? `net ${count(net, "day")}` : "due at once";
    return { net, discountDays: t.discount_days ?? 0, discount, text: discount > 0 ? `${+(discount * 100).toFixed(2)}% within ${count(t.discount_days ?? 0, "day")}, ${last}` : last };
  }
  const net = v?.payment_terms_days;
  return { net: net ?? 30, discountDays: 0, discount: 0, text: net == null ? "net 30 days (assumed)" : net > 0 ? `net ${count(net, "day")}` : "due at once" };
}

/** Why nothing may be bought from this source, or "". */
export function blockedReason(ds: Dataset, s: Source): string {
  const v = vendorOf(ds, s.supplier);
  if (v?.blocked) return `${nameOf(ds, s.supplier)} is blocked${v.block_reason ? ` (${v.block_reason})` : ""}`;
  return s.blocked ? `buying ${nameOf(ds, s.product)} from ${nameOf(ds, s.supplier)} is blocked` : "";
}
export const validOn = (s: Source, day: string) => (!s.valid_from || s.valid_from <= day) && (!s.valid_to || day <= s.valid_to);
