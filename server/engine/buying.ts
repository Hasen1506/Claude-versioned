/** Procure to pay: purchase orders from the plan or by hand, their release, sending, confirmation and receipt, the
 *  supplier's invoice checked against order and receipt, payment, goods sent back, contracts and scheduling agreements.
 *  Every step says what it did or is refused with the reason; a refused step changes nothing. */
import { Refused } from "../refused.ts";
import type { Dataset, S } from "../types.ts";
import { addDays, diffDays, fxRateOf, runPlan, toCompanyCurrency } from "./core.ts";
import { farFrom, rateDoubt } from "./rates.ts";
import { postActual } from "./execution.ts";
import { moneyRounder } from "./money.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { scheduleBuy } from "./plan/leadtime.ts";
import { toDay, toIso } from "./plan/time.ts";
import { agreedPrice, asSent, billable, blockedReason, cannotRelease, invoicedOn, isCredit, levelsFor, levelsMissing, lotOf, minimumOf, orderOf, orderValue, packOf, invoiceLines, purchaseLines, rateKnown,
  replacementsDue, same, supplierInvoiceTotals, supplierTerms, validOn, vendorOf, type Closed, type PurchaseLine, type PurchaseOrder, type Receipt, type Source, type SupplierInvoice } from "./purchases.ts";
import { challansOf, thirdPartyOf } from "./outsideRecords.ts";
import { bookedOn } from "./stockbooks.ts";
import { settleRework } from "./rework.ts";
import { dayNow, pieceFields, readyStock, record, takeOut, type TakeOptions } from "./stocklots.ts";
import { count, currencyOf, EPS, isDay, money, nameOf, no, numbered, r6, says, sum, today } from "./say.ts";
import { suggested } from "./suggestions.ts";

export type BuyingRequest = Partial<S["PoActionRequest"]>;
export type LineInput = Partial<S["PoLineInput"]>;
interface Done { message: string; movements?: string[]; doc?: string; id?: string; sent?: string[]; dataset?: Dataset }
type Create = S["CreatePoResponse"];
interface Wanted { key: string; source: Source; qty: number; planned?: { qty: number; source: string; start: string; due: string }; due?: string | null; sales_order?: string | null; from?: ReturnType<ReturnType<typeof suggested>> }

const poIds = (ds: Dataset) => [...(ds.purchase_orders ?? []), ...(ds.cancelled_purchase_orders ?? [])].map((p) => p.id)
  .concat([...(ds.receipts ?? []).map((r) => r.po ?? ""), ...(ds.closed_orders ?? []).map((c) => c.po ?? "")]);
const dayOr = (d: unknown, other: string): string => (d == null || d === "" ? other : isDay(d) ? d : no(`“${String(d)}” is not a date.`));
const numberOf = (v: unknown, what: string): number => { const n = Number(v); return Number.isFinite(n) ? n : no(`${what} is not a number.`); };

// ------------------------------------------------------------------------------------------------ creating orders
/** The scheduling agreement that takes deliveries of a product due on a day, if there is a released one. */
function agreementFor(ds: Dataset, s: Source, on: string, due: string): PurchaseOrder | undefined {
  const cur = (c?: string | null) => (c || currencyOf(ds)).toUpperCase();
  return (ds.purchase_orders ?? []).find((p) => p.kind === "scheduling_agreement" && p.approved && p.supplier === s.supplier && p.location === s.location && p.product === s.product
    && cur(p.currency) === cur(s.currency) && p.order_date <= on && due <= (p.valid_to ?? "9999-12-31"));
}
/** The first day this source can deliver when it is ordered on `day`. */
const earliest = (data: ReturnType<typeof canonicalPlanInput>, s: Source, day: string) => {
  const p = scheduleBuy(data, s.id, { start: toDay(day), requisition: false });
  return { due: toIso(p.due_date), available: toIso(p.available_date) };
};

/** Put wanted lines on orders, one order per supplier, place and currency. A line that can't be ordered is left out with
 *  the reason. */
function placeOrders(ds: Dataset, wanted: Wanted[], day: string, skipped: Record<string, string>): Create {
  const next = structuredClone(ds), data = canonicalPlanInput(ds), created: S["CreatedPo"][] = [], lineOf: Record<string, string> = {};
  next.purchase_orders ??= [];
  next.receipts ??= [];
  const groups = new Map<string, { po: PurchaseOrder; fresh: boolean; notes: string[]; lines: string[]; value: number }>();
  for (const w of wanted) {
    const s = w.source, name = nameOf(ds, s.product), who = nameOf(ds, s.supplier), cur = s.currency || currencyOf(ds);
    const first = earliest(data, s, w.planned && w.planned.start > day ? w.planned.start : day).due;
    const moved = !w.planned || w.planned.source !== s.id || day > w.planned.start;
    const asked = w.due ?? w.planned?.due ?? first, due = moved && first > asked ? first : asked;
    const stop = blockedReason(ds, s) || (validOn(s, due) ? "" : `${who} may supply ${name} only ${[s.valid_from && `from ${s.valid_from}`, s.valid_to && `until ${s.valid_to}`].filter(Boolean).join(" ")}, and this is due on ${due}`);
    if (stop) { skipped[w.key] = `${stop[0].toUpperCase()}${stop.slice(1)}.`; continue; }
    const qty = lotOf(s, w.qty), deal = agreedPrice(ds, s, qty, day), notes: string[] = [];
    if (qty > w.qty + EPS) notes.push(`${name}: ${qty} instead of ${w.qty} (${[minimumOf(s) > 0 && `the supplier's minimum is ${minimumOf(s)}`, packOf(s) > 1 && `packs of ${packOf(s)}`].filter(Boolean).join(", ")}).`);
    if (due > asked) notes.push(`${name}: ${who} can deliver on ${due}, ${count(diffDays(asked, due), "day")} after it was wanted.`);
    if (deal.contract) notes.push(`${name} at ${money(deal.price!, cur)}, the price agreed in contract ${deal.contract}.`);
    if (deal.price === null) notes.push(`No price is known for ${name} from ${who}: change the line to enter one.`);
    const agreement = agreementFor(next, s, day, due), key = agreement?.id ?? `${s.supplier}\u0001${s.location}\u0001${cur}`;
    let g = groups.get(key);
    if (!g) {
      const po: PurchaseOrder = agreement ?? { id: numbered([...poIds(next), ...[...groups.values()].map((x) => x.po.id)], "PO"), kind: "standard", supplier: s.supplier, location: s.location, order_date: day, currency: cur,
        approved: true, sent_on: null, approvals: [], vendor_reference: "", note: "", erp_ref: "", erp_sent: "", erp_generation: "" };
      groups.set(key, g = { po, fresh: !agreement, notes: [], lines: [], value: 0 });
      if (!agreement) next.purchase_orders.push(po);
    }
    let n = 0;
    for (const id of [...next.receipts.map((r) => r.id), ...(ds.closed_orders ?? []).map((c) => c.id), ...(g.po.cancelled_lines ?? []).map((r) => r.id)])
      if (id.startsWith(`${g.po.id}-`)) n = Math.max(n, Number(id.slice(g.po.id.length + 1)) || 0);
    const id = `${g.po.id}-${(Math.floor(n / 10) + 1) * 10}`;
    next.receipts.push({ id, kind: "purchase", location: s.location, product: s.product, qty, ordered_qty: qty, due_date: due, start_date: day, source: s.id, po: g.po.id, price: deal.price, contract: deal.contract,
      ...(w.from ?? { planned_as: null }), sales_order: w.sales_order ?? null, scheduled: false, erp_ref: "", erp_sent: "", erp_generation: "" });
    lineOf[w.key] = id;
    g.lines.push(id);
    g.notes.push(...notes);
    g.value += qty * (deal.price ?? 0);
  }
  for (const { po, fresh, notes, lines, value } of groups.values()) {
    const all = purchaseLines(next), worth = orderValue(next, po, all), least = vendorOf(ds, po.supplier)?.min_order_value ?? 0;
    if (fresh) {
      const need = levelsFor(ds, worth);
      po.approved = !need.length;
      if (need.length) notes.push(`Worth ${says(ds, worth)}: ${need.length === 1 && need[0].name === "Approval" ? `above the approval limit of ${says(ds, need[0].above)}, so approve it before sending` : `to be released by ${need.map((l) => l.name).join(", then ")} before sending`}.`);
      if (value < least - 0.005) notes.push(`${nameOf(ds, po.supplier)} asks for orders of at least ${money(least, po.currency || currencyOf(ds))}; this one is ${money(value, po.currency || currencyOf(ds))}.`);
    } else {
      Object.assign(po, { sent_before: asSent(ds, po), sent_on: null });
      const taken = sum([...all.values()].filter((l) => l.po === po.id), (l) => l.ordered);
      notes.push(`Added to scheduling agreement ${po.id}: send the changed schedule.`);
      if (po.target_qty && taken > po.target_qty + EPS) notes.push(`${taken} are called off, more than the ${po.target_qty} agreed.`);
    }
    if (!rateKnown(ds, po.currency || currencyOf(ds))) notes.push(`No exchange rate is set for ${po.currency}, so its value counts one to one: enter the rate in the settings.`);
    created.push({ id: po.id, supplier: po.supplier, location: po.location, currency: po.currency || currencyOf(ds), value: moneyRounder(po.currency || currencyOf(ds))(value), lines, approved: po.approved, notes });
  }
  return { dataset: created.length ? next : null, patch: null, report: { ok: created.length > 0, created, lines: lineOf, skipped } };
}

/** Purchase orders for what the plan wants bought: the suggested source and quantity, or those chosen instead. */
export function createPurchaseOrders(ds: Dataset, picks: { requisition_id?: string; id?: string; source_id?: string | null; qty?: number | null }[], orderDate?: string | null): Create {
  const day = dayOr(orderDate, today(ds)), planned = runPlan(ds).orders, plan = new Map(planned.map((o) => [o.id, o])), from = suggested(planned), skipped: Record<string, string> = {}, wanted: Wanted[] = [];
  for (const p of picks ?? []) {
    const id = (p.requisition_id || p.id || "").trim(), o = plan.get(id), key = id || "(no number)";
    if (skipped[key] || wanted.some((w) => w.key === key)) continue;
    const source = o && (ds.purchasing_sources ?? []).find((s) => s.id === (p.source_id || o.source_id)), qty = p.qty == null ? o?.qty ?? 0 : Number(p.qty);
    if (!o) skipped[key] = "This is not in the current plan. Plan again and choose from what it wants now.";
    else if (o.kind !== "buy") skipped[key] = "This is not bought: the plan makes or moves it.";
    else if (!source) skipped[key] = `There is no source ${p.source_id || o.source_id}.`;
    else if (source.product !== o.product || source.location !== o.location) skipped[key] = `${nameOf(ds, source.supplier)} does not sell ${nameOf(ds, o.product)} to ${nameOf(ds, o.location)} under source ${source.id}.`;
    else if (!(qty > 0) || !Number.isFinite(qty)) skipped[key] = "The quantity must be more than 0.";
    else wanted.push({ key, source, qty, planned: { qty: o.qty, source: o.source_id, start: o.start_date, due: o.due_date }, sales_order: o.sales_order, from: from(o) });
  }
  return placeOrders(ds, wanted, day, skipped);
}

/** One order line that the plan did not ask for. */
export function createOneOffPo(ds: Dataset, sourceId: string, qty: number, dueDate?: string | null, orderDate?: string | null): Create {
  const s = (ds.purchasing_sources ?? []).find((p) => p.id === sourceId), skipped: Record<string, string> = {};
  if (!s) skipped[sourceId || "(no source)"] = `There is no source ${sourceId || "chosen"}.`;
  else if (!(Number(qty) > 0) || !Number.isFinite(Number(qty))) skipped[sourceId] = "The quantity must be more than 0.";
  return placeOrders(ds, s && !skipped[sourceId] ? [{ key: sourceId, source: s, qty: Number(qty), due: dueDate ? dayOr(dueDate, "") : null }] : [], dayOr(orderDate, today(ds)), skipped);
}

// ------------------------------------------------------------------------------------------------ the order's own steps
const header = (ds: Dataset, id: string): PurchaseOrder => orderOf(ds, id) ?? no(id ? `There is no purchase order ${id}.` : "Say which order.");

/** The open lines of an order that were named, or all of them. One that is not on the order is refused, not skipped. */
function pickLines(ds: Dataset, poId: string, lines: LineInput[] | null | undefined): [Receipt, LineInput][] {
  const open = (ds.receipts ?? []).filter((r) => r.kind === "purchase" && (r.po ? r.po === poId : r.id === poId));
  if (!open.length) no(`${poId || "No order"} has no open lines.`);
  if (!lines?.length) return open.map((r) => [r, {}]);
  const seen = new Set<string>();
  return lines.map((l) => {
    const id = l.id || l.order || "", r = open.find((x) => x.id === id) ?? no(`${id || "A line with no number"} is not an open line of ${poId}.`);
    if (seen.has(id)) no(`${id} is named twice.`);
    seen.add(id);
    return [r, l];
  });
}

function approve(ds: Dataset, req: BuyingRequest, day: string): Done {
  const po = header(ds, req.po ?? ""), by = (req.by ?? "").trim();
  if (po.approved) no(`${po.id} is released already.`);
  const missing = levelsMissing(ds, po), level = missing[0], single = !(ds.purchasing?.release_levels ?? []).length;
  if (!level) { po.approved = true; staleConfirmations(ds, po); return { message: `${po.id} is below every limit now and can be sent.`, id: po.id }; }
  const why = cannotRelease(po, level, by);
  if (why) no(why);
  po.approvals = [...(po.approvals ?? []), { level: level.name, by, on: day, value: orderValue(ds, po) }];
  po.approved = missing.length === 1;
  if (po.approved) staleConfirmations(ds, po);
  const then = missing[1];
  return { id: po.id, message: then ? `${po.id} is released at level ${level.name}. Next: ${then.name}${then.approvers.length ? ` (${then.approvers.join(" or ")})` : ""}.` : `${po.id} is ${single ? "approved" : "released"}. ${po.sent_before ? `Tell the supplier about the change: they have the order as sent on ${po.sent_before.on}` : "Send it to the supplier"}.` };
}
/** What the supplier confirmed while a change waited to be released was the order they had, not the one released now. */
function staleConfirmations(ds: Dataset, po: PurchaseOrder): void {
  for (const l of po.sent_before?.lines ?? []) {
    const r = (ds.receipts ?? []).find((x) => x.id === l.id);
    if (r && (Math.abs((r.ordered_qty ?? r.qty) - l.qty) > EPS || r.due_date !== l.due_date)) Object.assign(r, { confirmed_date: null, confirmed_qty: null, confirmations: [] });
  }
}

function sendOne(ds: Dataset, po: PurchaseOrder, day: string): void {
  if (!po.approved) { const m = levelsMissing(ds, po)[0]; no(`${po.id} is not released yet${m && m.name !== "Approval" ? ` (waiting for ${m.name})` : ""}. Approve it before it is sent.`); }
  if (po.sent_on) no(`${po.id} was sent on ${po.sent_on}.`);
  if (po.kind !== "scheduling_agreement" && !(ds.receipts ?? []).some((r) => r.po === po.id)) no(`${po.id} has no open lines to send.`);
  if (day < po.order_date) no(`${po.id} was ordered on ${po.order_date}: it can't have been sent before that.`);
  po.sent_on = day;
  delete po.sent_before;
}
function send(ds: Dataset, req: BuyingRequest, day: string): Done {
  const po = header(ds, req.po ?? "");
  sendOne(ds, po, day);
  const v = vendorOf(ds, po.supplier);
  return { id: po.id, sent: [po.id], message: `${po.id} is marked as sent on ${day}.${v?.confirmation_required ? ` ${nameOf(ds, po.supplier)} should confirm it within ${count(v.confirmation_days ?? 3, "day")}.` : ""}` };
}
function sendAll(ds: Dataset, req: BuyingRequest, day: string): Done {
  const chosen = req.orders ? req.orders.map((id) => header(ds, id)) : (ds.purchase_orders ?? []).filter((p) => !p.sent_on);
  const open = chosen.filter((p) => !p.sent_on && (ds.receipts ?? []).some((r) => r.po === p.id)), ready = open.filter((p) => p.approved), wait = open.filter((p) => !p.approved);
  if (!ready.length) no(wait.length ? `Nothing was sent: ${wait.map((p) => p.id).join(", ")} still ${wait.length === 1 ? "waits" : "wait"} for release.` : "No order is waiting to be sent.");
  for (const p of ready) sendOne(ds, p, day < p.order_date ? p.order_date : day);
  return { sent: ready.map((p) => p.id), message: `${ready.length === 1 ? `${ready[0].id} is` : `${count(ready.length, "order")} are`} marked as sent on ${day}.${wait.length ? ` Still waiting for release: ${wait.map((p) => p.id).join(", ")}.` : ""}` };
}

/** The supplier's confirmation: per line a date (default: as asked) and quantity (default: all of it), or several
 *  deliveries. All the lines, or none. */
export function confirmLines(ds: Dataset, poId: string, lines: LineInput[] | null | undefined, reference = ""): { dataset: Dataset; message: string } {
  const next = structuredClone(ds), picked = pickLines(next, poId, lines), po = orderOf(next, poId), was = po ? orderValue(ds, po) : 0, sent = po ? asSent(next, po) : null;
  let late = 0, short = 0;
  if (po && !po.approved && !sent) no(`${poId} is not released yet, so the supplier can't have it. Approve it first.`);
  for (const [r, l] of picked) {
    const had = po && !po.approved ? sent!.lines.find((x) => x.id === r.id) ?? no(`${r.id} is not released yet, so the supplier can't have it. Approve ${poId} first.`) : null;
    const now = r.ordered_qty ?? r.qty, got = Math.max(0, now - r.qty), ordered = had ? Math.min(now, had.qty) : now;
    const parts = (l.parts ?? []).map((p) => ({ date: p.date, qty: Number(p.qty) })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (parts.some((p) => !isDay(p.date) || !(p.qty > 0))) no(`${r.id}: each delivery needs a date and a quantity of more than 0.`);
    const date = parts.at(-1)?.date ?? l.date ?? r.due_date;
    const qty = parts.length ? sum(parts, (p) => p.qty) : l.qty == null ? ordered : Number(l.qty);
    if (!isDay(date)) no(`${r.id}: “${date}” is not a date.`);
    if (!(qty >= 0) || qty > ordered + EPS) no(`${r.id}: a confirmation is between 0 and the ${ordered} ordered${had ? " when it was sent" : ""}.`);
    if (qty < got - EPS) no(`${r.id}: ${got} are received already, more than ${qty}.`);
    if (l.price != null && (!Number.isFinite(Number(l.price)) || Number(l.price) < 0)) no(`${r.id}: a price must be a finite number of 0 or more.`);
    r.confirmed_date = date;
    r.confirmed_qty = qty;
    r.confirmations = parts.length > 1 ? parts : [];
    if (l.price != null && got <= EPS) r.price = Number(l.price);
    late += Number(date > r.due_date);
    short += Number(qty < ordered - EPS);
  }
  const again = po ? raised(next, po, was, sent) : "";
  if (po && reference) po.vendor_reference = reference;
  return { dataset: next, message: `${count(picked.length, "line")} of ${poId} confirmed${late ? `, ${late} later than asked` : ""}${short ? `, ${short} for less than ordered: the plan counts only what is confirmed` : ""}.${again}` };
}

/** Goods in against an order: every line posted, or none. The supplier's tolerances are checked where the goods are posted. */
export function receiveLines(ds: Dataset, poId: string, lines: LineInput[] | null | undefined, day: string, deliveryNote = ""): { dataset: Dataset; message: string; movements: string[] } {
  let next = ds;
  const movements: string[] = [], said: string[] = [];
  for (const [r, l] of pickLines(ds, poId, lines)) {
    const qty = l.qty == null ? r.qty : Number(l.qty);
    if (!Number.isFinite(qty) || qty <= 0) no(`${r.id}: the quantity received must be a finite number above 0.`);
    const note = deliveryNote && `Delivery note ${deliveryNote}`;
    const res = postActual(next, { action: "receive", order: r.id, qty, date: l.date ?? day, final: l.final, over_reason: l.over_reason, note: note || undefined, batch: l.batch, expires_on: l.expires_on, supplier_batch: l.supplier_batch, serials: l.serials });
    if (!res.report.ok || !res.dataset) no(res.report.message.startsWith(r.id) ? res.report.message : `${r.id}: ${res.report.message}`);
    next = res.dataset!;
    movements.push(...res.report.movements);
    said.push(res.report.message);
  }
  return { dataset: next, message: said.join(" "), movements };
}

/** An order over a limit that is worth more than it was released at goes back to be released; said in words, or "".
 *  `was`: what it was worth before this change; `sent`: the order the supplier has. */
function raised(ds: Dataset, po: PurchaseOrder, was: number, sent: ReturnType<typeof asSent>): string {
  const value = orderValue(ds, po), given = po.approvals ?? [];
  if (!(po.approved || given.length) || value <= was + 0.005) return "";
  if (levelsFor(ds, value).every((l) => given.some((a) => a.level === l.name && a.value != null && value <= a.value + 0.005))) return "";
  Object.assign(po, { approved: false, sent_on: null, approvals: [], ...(sent ? { sent_before: sent } : {}) });
  return ` ${po.id} is now worth ${says(ds, value)} and has to be released again before it is sent.${sent ? ` The supplier has the order as sent on ${sent.on}: that much can still be received. Tell them about the change once it is released.` : ""}`;
}

/** A line with nothing left to come is closed. */
function closeLine(ds: Dataset, r: Receipt, day: string): void {
  const l = purchaseLines(ds).get(r.id)!;
  ds.receipts = ds.receipts!.filter((x) => x !== r);
  (ds.closed_orders ??= []).push({ kind: "purchase", id: r.id, location: r.location, product: r.product, counterparty: l.supplier, po: r.po ?? null, price: l.price, ordered_qty: l.ordered, delivered_qty: l.received,
    due_date: r.due_date, promised_date: r.confirmed_date ?? null, last_delivery: l.last_receipt, closed_on: day, cancelled: false, source_order: { ...r } } as Closed);
}

function change(ds: Dataset, req: BuyingRequest, day: string): Done {
  const id = req.po ?? "", po = orderOf(ds, id), said: string[] = [], dropped: string[] = [];
  if (!req.lines?.length) no("Say which line to change, and to what.");
  const was = po ? orderValue(ds, po) : 0, sent = po ? asSent(ds, po) : null;
  for (const [r, l] of pickLines(ds, id, req.lines)) {
    const ordered = r.ordered_qty ?? r.qty, got = r6(ordered - r.qty), what: string[] = [];
    if (l.qty != null && Math.abs(numberOf(l.qty, `${r.id}: the quantity`) - ordered) > EPS) {
      const q = Number(l.qty);
      if (q <= 0) no(`${r.id}: the quantity must be more than 0. To drop the line, cancel it.`);
      if (q < got - EPS) no(`${r.id}: ${got} are received already, so it can't go down to ${q}.`);
      Object.assign(r, { ordered_qty: q, qty: r6(q - got) });
      what.push(`${ordered} to ${q}`);
    }
    if (l.date && l.date !== r.due_date) { what.push(`due ${dayOr(l.date, "")}, not ${r.due_date}`); r.due_date = l.date; }
    const price = purchaseLines(ds).get(r.id)!.price;
    if (what.length && (r.confirmed_date || r.confirmed_qty != null)) { Object.assign(r, { confirmed_date: null, confirmed_qty: null, confirmations: [] }); dropped.push(r.id); }
    if (l.price != null && numberOf(l.price, `${r.id}: the price`) !== price) {
      if (Number(l.price) < 0) no(`${r.id}: a price can't be less than 0.`);
      if (got > EPS) no(`${r.id}: goods are received at ${price ?? "no"} already. Put the price right on the invoice with a subsequent debit or credit.`);
      Object.assign(r, { price: Number(l.price), contract: null });
      what.push(`price ${price ?? "none"} to ${l.price}`);
    }
    if (what.length) said.push(`${r.id}: ${what.join(", ")}`);
    if (r.qty <= EPS) closeLine(ds, r, day);
  }
  if (!said.length) no("Nothing would change.");
  const again = po ? raised(ds, po, was, sent) : "";
  return { id, message: `${said.join("; ")}.${dropped.length ? ` The supplier's confirmation of ${dropped.join(", ")} was for the old line and no longer counts.` : ""}${again || (po?.sent_on ? " Tell the supplier: the order went out before this change." : "")}` };
}

function cancel(ds: Dataset, req: BuyingRequest): Done {
  const id = req.po ?? "", po = orderOf(ds, id), { net } = invoicedOn(ds);
  if (!po && !(ds.receipts ?? []).some((r) => r.kind === "purchase" && !r.po && r.id === id)) no(id ? `There is no purchase order ${id}.` : "Say which order.");
  const mine = (ds.receipts ?? []).filter((r) => r.kind === "purchase" && (r.po ? r.po === id : r.id === id)), untouched = (r: Receipt) => (r.ordered_qty ?? r.qty) - r.qty <= EPS;
  const chosen = req.lines?.length ? pickLines(ds, id, req.lines).map(([r]) => r) : mine, lines = chosen.filter(untouched), came = chosen.find((r) => !untouched(r));
  if (came && (req.lines?.length || !lines.length)) no(`${came.id} was partly received, so it can't be cancelled. Receive the last of it as final to close it.`);
  if (!lines.length && [...purchaseLines(ds).values()].some((l) => l.po === id)) no(`Everything on ${id} was received, so there is nothing to cancel.`);
  const billed = lines.find((r) => (net.get(r.id) ?? 0) > EPS);
  if (billed) no(`${billed.id} is invoiced. Cancel the invoice first.`);
  ds.receipts = (ds.receipts ?? []).filter((r) => !lines.includes(r));
  if (!po) return { id, message: `${id} is cancelled.` };
  po.cancelled_lines = [...(po.cancelled_lines ?? []), ...lines];
  const left = [...purchaseLines(ds).values()].filter((l) => l.po === id);
  if (left.length) return { id, message: `${lines.map((r) => r.id).join(", ")} ${lines.length === 1 ? "is" : "are"} cancelled. ${count(left.length, "line")} of ${id} ${left.length === 1 ? "stays" : "stay"}.${po.sent_on || po.sent_before ? ` Tell the supplier: the order went out on ${po.sent_on || po.sent_before!.on}.` : ""}` };
  ds.purchase_orders = ds.purchase_orders!.filter((p) => p !== po);
  ds.cancelled_purchase_orders = [...(ds.cancelled_purchase_orders ?? []), po];
  return { id, message: `${id} is cancelled.${po.sent_on || po.sent_before ? ` It was sent on ${po.sent_on || po.sent_before!.on}: tell the supplier.` : ""}` };
}

function createAgreement(ds: Dataset, req: BuyingRequest, day: string): Done {
  const { supplier = "", location = "", product = "", valid_to: until } = req;
  const s = (ds.purchasing_sources ?? []).find((x) => x.supplier === supplier && x.location === location && x.product === product) ?? no(`${nameOf(ds, supplier!)} has no price for ${nameOf(ds, product!)} at ${nameOf(ds, location!)}. Add the source first.`);
  const stop = blockedReason(ds, s);
  if (stop) no(`${stop[0].toUpperCase()}${stop.slice(1)}.`);
  if (!isDay(until) || until < day) no("Say until when the agreement holds, on or after today.");
  const target = req.qty == null ? null : numberOf(req.qty, "The target quantity");
  if (target !== null && target <= 0) no("The target quantity must be more than 0.");
  const other = (ds.purchase_orders ?? []).find((p) => p.kind === "scheduling_agreement" && p.supplier === supplier && p.location === location && p.product === product && (p.valid_to ?? "9999") >= day);
  if (other) no(`${other.id} holds for this already, until ${other.valid_to ?? "further notice"}.`);
  const po: PurchaseOrder = { id: numbered(poIds(ds), "SA"), kind: "scheduling_agreement", supplier: supplier!, location: location!, product, order_date: day, valid_to: until, target_qty: target, currency: s.currency || currencyOf(ds), approved: true,
    sent_on: null, approvals: [], vendor_reference: req.reference ?? "", note: req.note ?? "", erp_ref: "", erp_sent: "", erp_generation: "" };
  const need = levelsFor(ds, orderValue(ds, po));
  po.approved = !need.length;
  (ds.purchase_orders ??= []).push(po);
  return { id: po.id, doc: po.id, message: `Scheduling agreement ${po.id} with ${nameOf(ds, supplier!)} for ${nameOf(ds, product!)} until ${until}. ${need.length ? `Its target is worth ${says(ds, orderValue(ds, po))}: release it first (${need.map((l) => l.name).join(", ")}).` : "New orders for it are added as deliveries on it."}` };
}

// ------------------------------------------------------------------------------------------------ invoices
/** Why an invoice can't be paid as it stands: a price above the order's by more than the tolerances, or more units than
 *  were received. A quantity block goes by itself when the goods are in; a price block stays until someone releases it. */
export function invoiceBlocks(ds: Dataset, inv: SupplierInvoice, lines = invoiceLines(ds)): string[] {
  if (inv.cancelled || isCredit(inv.kind)) return [];
  const pct = ds.purchasing?.price_tolerance ?? 0.05, amount = ds.purchasing?.amount_tolerance ?? 0, cur = inv.currency || currencyOf(ds), out: string[] = [];
  const all = ds.supplier_invoices ?? [], at = all.findIndex((x) => x.id === inv.id), earlier = (at < 0 ? all : all.slice(0, at)).filter((x) => !x.cancelled && x.kind === "invoice");
  const credited = invoicedOn(ds).credited, due = replacementsDue(ds), mine = new Map<string, number>();
  for (const l of inv.lines ?? []) {
    const o = lines.get(l.order), extra = inv.kind === "subsequent_debit" ? l.price : l.price - (o?.price ?? 0);
    if (!o) { out.push(`${l.order}: there is no such order line`); continue; }
    if (o.price === null) out.push(`${l.order}: the order has no price to check against`);
    else if (extra > o.price * pct + 1e-9 && toCompanyCurrency(ds, extra * l.qty, cur) > amount + 0.005)
      out.push(inv.kind === "subsequent_debit" ? `${l.order}: ${money(l.price, cur)} a unit is added to the order price of ${money(o.price, cur)}` : `${l.order}: price ${money(l.price, cur)} is over the order's ${money(o.price, cur)}${o.price ? ` (${Math.round((l.price / o.price - 1) * 1000) / 10}% more)` : ""}`);
    if (inv.kind !== "invoice") continue;
    const billed = r6((mine.get(l.order) ?? 0) + l.qty), before = sum(earlier, (x) => sum(x.lines.filter((y) => y.order === l.order), (y) => y.qty));
    mine.set(l.order, billed);
    const free = r6(billable(ds, o, due) - before + (credited.get(l.order) ?? 0));
    if (billed > free + EPS) out.push(`${l.order}: ${billed} billed, ${Math.max(0, free)} received and not invoiced yet`);
  }
  return out;
}

/** Received (or gone back) and not billed (or credited) yet: a minus is a credit memo to come. */
export function toInvoice(ds: Dataset, lines = invoiceLines(ds)): S["ToInvoice"][] {
  const { net } = invoicedOn(ds), due = replacementsDue(ds), out: S["ToInvoice"][] = [];
  for (const l of lines.values()) {
    const got = l.received + sum((ds.supplier_returns ?? []).filter((r) => r.order === l.id && r.replace), (r) => due.get(r.id) ?? 0), billed = net.get(l.id) ?? 0, qty = r6(got - billed);
    if (Math.abs(qty) <= EPS || (!l.posted && !net.has(l.id))) continue;
    out.push({ order: l.id, po: l.po, supplier: l.supplier, product: l.product, location: l.location, received: l.received, invoiced: billed, qty, price: l.price,
      value: moneyRounder(currencyOf(ds))(toCompanyCurrency(ds, qty * (l.price ?? 0), l.currency)), currency: l.currency, last_receipt: l.last_receipt });
  }
  return out.sort((a, b) => (a.last_receipt ?? "").localeCompare(b.last_receipt ?? "") || a.order.localeCompare(b.order));
}

const PREFIX = { invoice: "SI", credit_memo: "CM", subsequent_debit: "SD", subsequent_credit: "SC" } as const;
const KIND = { invoice: "Invoice", credit_memo: "Credit memo", subsequent_debit: "Subsequent debit", subsequent_credit: "Subsequent credit" } as const;

/** Vouchers posted before a bill was entered stay as they are: one with an earlier date than theirs is booked after them. */
function whenBooked(ds: Dataset, inv: SupplierInvoice): Pick<SupplierInvoice, "booked_on" | "booked_after"> {
  const orders = new Set(inv.lines.map((l) => l.order)), products = new Set(inv.lines.map((l) => l.product)), moves = ds.movements ?? [];
  const posted = [...moves.filter((m) => (m.reference && orders.has(m.reference)) || products.has(m.product)).map((m) => m.date),
    ...challansOf(ds).filter((c) => orders.has(c.id)).flatMap((c) => c.returns!.map((r) => r.date)), ...thirdPartyOf(ds).filter((o) => orders.has(o.id)).flatMap((o) => o.shipments!.map((s) => s.date)),
    ...(ds.supplier_invoices ?? []).filter((i) => !i.cancelled && i.lines.some((l) => orders.has(l.order) || products.has(l.product))).map(bookedOn)];
  const last = posted.reduce((a, b) => (b > a ? b : a), ""), start = ds.settings.planning_start ?? "", today = start < dayNow(ds) ? start : dayNow(ds);
  return { booked_after: moves.at(-1)?.id ?? "", ...(last > inv.date ? { booked_on: last > today ? last : today } : {}) };
}

function enterInvoice(ds: Dataset, req: BuyingRequest, day: string): Done {
  const ret = req.return_id ? (ds.supplier_returns ?? []).find((r) => r.id === req.return_id) ?? no(`There is no return ${req.return_id}.`) : null;
  const kind = ret ? "credit_memo" : req.kind ?? "invoice", known = invoiceLines(ds), { net, price: last } = invoicedOn(ds), waiting = new Map(toInvoice(ds, known).map((w) => [w.order, w]));
  if (!PREFIX[kind]) no(`There is no document of the kind ${String(kind)}.`);
  if (ret?.replace) no(`${ret.id} is to be replaced, not credited.`);
  if (ret?.credit_memo) no(`${ret.id} is credited with ${ret.credit_memo} already.`);
  const asked: LineInput[] = req.lines?.length ? req.lines : ret ? [{ id: ret.order, qty: ret.qty }] : req.po ? [...waiting.values()].filter((w) => (w.po ?? w.order) === req.po && w.qty > 0).map((w) => ({ id: w.order })) : [];
  if (!asked.length) no(req.po ? `Nothing on ${req.po} is received and not invoiced yet.` : "Choose at least one order line.");
  const seen = new Set<string>();
  const lines = asked.map((x) => {
    const id = x.order || x.id || "", l = known.get(id) ?? no(`${id || "A line with no number"} is not a purchase order line.`), billed = net.get(id) ?? 0, wait = waiting.get(id)?.qty ?? 0;
    if (seen.has(id)) no(`${id} is named twice.`);
    seen.add(id);
    const adjusts = kind === "subsequent_debit" || kind === "subsequent_credit";
    const qty = x.qty != null ? numberOf(x.qty, `${id}: the quantity`) : adjusts ? billed : kind === "credit_memo" ? Math.max(0, -wait) : Math.max(0, wait);
    if (qty <= 0) no(x.qty != null ? `${id}: the quantity must be more than 0.` : kind === "invoice" ? `${id}: nothing is received and not invoiced yet. Enter the quantity on the invoice.` : kind === "credit_memo" ? `${id}: nothing waits to be credited. Enter the quantity on the credit memo.` : `${id} is not invoiced yet.`);
    if (kind !== "invoice" && qty > billed + EPS) no(`${id}: ${billed} are invoiced, so ${qty} can't be ${adjusts ? "corrected" : "credited"}.`);
    const price = x.price != null ? numberOf(x.price, `${id}: the price`) : adjusts ? 0 : kind === "credit_memo" ? last.get(id) ?? l.price : l.price;
    if (price === null) return no(`${id} has no price on the order. Enter the price on the invoice.`);
    if (price < 0 || (adjusts && price === 0)) no(adjusts ? `${id}: enter how much a unit is dearer or cheaper.` : `${id}: a price can't be less than 0.`);
    return { l, line: { order: id, product: l.product, qty: r6(qty), price } };
  });
  const suppliers = [...new Set(lines.map((x) => x.l.supplier))], currencies = [...new Set(lines.map((x) => x.l.currency))], supplier = suppliers[0], currency = currencies[0];
  if (suppliers.length > 1) no(`These lines are from ${suppliers.map((s) => nameOf(ds, s)).join(" and ")}. One invoice comes from one supplier.`);
  if (req.supplier && req.supplier !== supplier) no(`${lines[0].l.id} was ordered from ${nameOf(ds, supplier)}, not ${nameOf(ds, req.supplier)}.`);
  if (currencies.length > 1) no(`These lines are in ${currencies.join(" and ")}. Enter one invoice per currency.`);
  const booked = rateFor(ds, currency, req);
  const reference = (req.reference ?? "").trim(), twice = reference && (ds.supplier_invoices ?? []).find((i) => !i.cancelled && i.kind === kind && i.supplier === supplier && same(i.reference, reference));
  if (twice) no(`${nameOf(ds, supplier)}'s number ${reference} is entered already, as ${twice.id} of ${twice.date}.`);
  const freight = req.delivery_costs == null ? 0 : numberOf(req.delivery_costs, "The delivery cost"), round = moneyRounder(currency);
  if (freight < 0) no("Delivery costs can't be less than 0.");
  const vendorRate = vendorOf(ds, supplier)?.tax_rate ?? ds.purchasing?.tax_rate ?? 0;
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const taxByRate = new Map<number, number>();
  for (const x of lines) {
    const r = prodById.get(x.line.product)?.tax_rate ?? vendorRate;
    taxByRate.set(r, (taxByRate.get(r) ?? 0) + x.line.qty * x.line.price);
  }
  if (freight > 0) taxByRate.set(vendorRate, (taxByRate.get(vendorRate) ?? 0) + freight);
  const tax = req.tax == null ? round(sum([...taxByRate], ([r, base]) => round(base * r))) : numberOf(req.tax, "The tax");
  if (tax < 0) no("Tax can't be less than 0.");
  const terms = supplierTerms(ds, supplier), credit = isCredit(kind), id = numbered((ds.supplier_invoices ?? []).map((i) => i.id), PREFIX[kind]);
  const inv: SupplierInvoice = { id, kind, supplier, reference, date: day, due_date: credit ? day : addDays(day, terms.net), discount_date: !credit && terms.discount > 0 ? addDays(day, terms.discountDays) : null, discount: credit ? 0 : terms.discount, currency, ...booked,
    lines: lines.map((x) => x.line), delivery_costs: freight, tax, blocks: [], released_by: "", released_on: null, entered_by: (req.by ?? "").trim(), payments: [], return_id: ret?.id ?? null, cancelled: false, note: req.note ?? "" };
  Object.assign(inv, whenBooked(ds, inv));
  inv.blocks = invoiceBlocks(ds, inv, known);
  (ds.supplier_invoices ??= []).push(inv);
  if (ret) ret.credit_memo = id;
  const t = supplierInvoiceTotals(inv, currency), total = money(t.total, currency);
  return { id, doc: id, message: credit ? `${KIND[kind]} ${id} over ${total} from ${nameOf(ds, supplier)}. It is taken off what you owe them.`
    : `${KIND[kind]} ${id} over ${total} from ${nameOf(ds, supplier)}. ${inv.blocks.length ? `It is blocked for payment: ${inv.blocks.join("; ")}.` : `It matches the order and the goods received, and is due on ${inv.due_date}${inv.discount_date ? `; paid by ${inv.discount_date} it is ${money(round(t.total * terms.discount), currency)} less` : ""}.`}` };
}

/** The rate a document in another currency is booked at: the one given, else today's; nothing for our own currency. One that
 *  is far from what is known (the settings, `billed` on the invoice paid) is a slip of the decimal point until somebody says it is right. */
function rateFor(ds: Dataset, currency: string, req: Pick<BuyingRequest, "fx_rate" | "rate_checked">, billed?: number | null): { fx_rate?: number } {
  const given = req.fx_rate;
  if (currency.toUpperCase() === currencyOf(ds).toUpperCase()) return given != null && given !== 1 ? no(`${currency} is the company's own currency: it has no exchange rate.`) : {};
  if (given == null && !rateKnown(ds, currency)) no(`There is no exchange rate for ${currency}. Enter the rate of the day, or one in the settings.`);
  const rate = given == null ? fxRateOf(ds, currency) : numberOf(given, "The exchange rate");
  if (!(rate > 0)) no("The exchange rate must be more than 0.");
  const known = given == null || req.rate_checked ? null : farFrom(rate, [billed, rateKnown(ds, currency) ? fxRateOf(ds, currency) : null, ...(ds.supplier_invoices ?? []).filter((i) => !i.cancelled && i.currency?.toUpperCase() === currency.toUpperCase()).map((i) => i.fx_rate).slice(-1)]);
  if (known) no(`${rateDoubt(rate, known, currency, currencyOf(ds))} Is the decimal point in the right place? If the rate is right, confirm it.`);
  return { fx_rate: rate };
}

const invoiceOf = (ds: Dataset, id: string): SupplierInvoice => (ds.supplier_invoices ?? []).find((i) => i.id === id) ?? no(id ? `There is no supplier invoice ${id}.` : "Say which invoice.");
const blockedNow = (ds: Dataset, inv: SupplierInvoice, lines?: Map<string, PurchaseLine>) => (inv.released_on || inv.released_by ? [] : invoiceBlocks(ds, inv, lines));

function releaseInvoice(ds: Dataset, req: BuyingRequest, day: string): Done {
  const inv = invoiceOf(ds, req.po ?? "");
  if (inv.cancelled) no(`${inv.id} is cancelled.`);
  if (inv.released_on || inv.released_by) no(`${inv.id} was released${inv.released_on ? ` on ${inv.released_on}` : ""} already.`);
  const why = invoiceBlocks(ds, inv);
  if (!why.length) no(`${inv.id} is not blocked, so there is nothing to release.`);
  if (day < inv.date) no(`${inv.id} is dated ${inv.date}: it can't be released before that.`);
  Object.assign(inv, { released_by: (req.by ?? "").trim(), released_on: day, blocks: [...new Set([...(inv.blocks ?? []), ...why])] });
  return { id: inv.id, doc: inv.id, message: `${inv.id} is released for payment although ${why.join("; ")}.` };
}

/** Checked on every save, whichever way it arrives: no payment on an invoice that is blocked. `may` lets an owner load
 *  invoices that were paid in another system. */
export function paymentProblem(before: Dataset, after: Dataset, may: boolean): string | null {
  const was = new Map((before.supplier_invoices ?? []).map((i) => [i.id, i]));
  let lines: Map<string, PurchaseLine> | undefined;
  for (const inv of after.supplier_invoices ?? []) {
    const old = was.get(inv.id), had = new Set((old?.payments ?? []).map((p) => JSON.stringify(p)));
    if ((!old && may) || !(inv.payments ?? []).some((p) => !had.has(JSON.stringify(p)))) continue;
    const why = blockedNow(after, inv, lines ??= invoiceLines(after));
    if (why.length) return `${inv.id} is blocked for payment: ${why.join("; ")}. Release it first, or put it right.`;
  }
  return null;
}

function payInvoice(ds: Dataset, req: BuyingRequest, day: string): Done {
  const inv = invoiceOf(ds, req.po ?? ""), cur = inv.currency || currencyOf(ds), round = moneyRounder(cur), t = supplierInvoiceTotals(inv, cur), credit = isCredit(inv.kind);
  if (inv.cancelled) no(`${inv.id} is cancelled.`);
  if (t.open <= 0) no(`${inv.id} is ${credit ? "settled" : "paid"} already.`);
  const why = blockedNow(ds, inv);
  if (why.length) no(`${inv.id} is blocked for payment: ${why.join("; ")}. Release it first, or put it right.`);
  if (day < inv.date) no(`${inv.id} is dated ${inv.date}: a payment can't be earlier.`);
  const off = !credit && t.settled === 0 && inv.discount_date && day <= inv.discount_date ? round(t.total * (inv.discount ?? 0)) : 0, full = round(t.open - off);
  const amount = req.amount == null ? full : round(numberOf(req.amount, "The amount"));
  if (amount <= 0) no("Enter an amount of more than 0.");
  if (amount > t.open + 0.0005) no(`${inv.id} has ${money(t.open, cur)} open. Enter that or less.`);
  const paidAt = rateFor(ds, cur, req, inv.fx_rate);
  if (!inv.fx_rate && paidAt.fx_rate) inv.fx_rate = rateKnown(ds, cur) ? rateFor(ds, cur, {}).fx_rate : paidAt.fx_rate;   // entered before rates were kept: it stays at what it is worth now
  const discount = off > 0 && Math.abs(amount - full) < 0.0005 ? off : 0;
  inv.payments = [...(inv.payments ?? []), { date: day, amount, reference: (req.reference ?? "").trim(), discount, bank_account: req.bank_account ?? null, ...paidAt }];
  const left = supplierInvoiceTotals(inv, cur).open;
  return { id: inv.id, doc: inv.id, message: `${credit ? "Refund" : "Payment"} of ${money(amount, cur)} on ${inv.id} is recorded${discount ? `, with ${money(discount, cur)} cash discount` : ""}. ${left > 0 ? `${money(left, cur)} stay open.` : "It is settled."}` };
}

/** Payments of an invoice that still stand, by their number (from 1). */
export const standingPayments = (inv: SupplierInvoice): number[] => (inv.payments ?? []).flatMap((p, i) => (p.reverses || (inv.payments ?? []).some((x) => x.reverses === i + 1) ? [] : [i + 1]));

function reversePayment(ds: Dataset, req: BuyingRequest, day: string): Done {
  const inv = invoiceOf(ds, req.po ?? ""), standing = standingPayments(inv), n = req.payment_number ?? (standing.length === 1 ? standing[0] : 0), cur = inv.currency || currencyOf(ds);
  if (!standing.includes(n)) no(standing.length ? `Say which payment of ${inv.id} to reverse: ${standing.join(", ")}.` : `${inv.id} has no payment to reverse.`);
  const p = inv.payments![n - 1], reason = (req.note ?? "").trim();
  if (!reason) no("Say why the payment is reversed.");
  if (day < p.date) no(`The payment is dated ${p.date}: its reversal can't be earlier.`);
  inv.payments!.push({ date: day, amount: -p.amount, discount: -(p.discount ?? 0), reference: (req.reference ?? "").trim() || p.reference, bank_account: req.bank_account ?? p.bank_account ?? null, reverses: n, reason, ...(p.fx_rate ? { fx_rate: p.fx_rate } : {}) });
  return { id: inv.id, doc: inv.id, message: `The payment of ${money(p.amount, cur)} on ${inv.id} is reversed. ${money(supplierInvoiceTotals(inv, cur).open, cur)} are open again.` };
}

function cancelInvoice(ds: Dataset, req: BuyingRequest, day: string): Done {
  const inv = invoiceOf(ds, req.po ?? "");
  if (inv.cancelled) no(`${inv.id} is cancelled already.`);
  if (standingPayments(inv).length) no(`${inv.id} has a payment on it. Reverse the payment first.`);
  if (day < inv.date) no(`${inv.id} is dated ${inv.date}: it can't be cancelled before that.`);
  const all = ds.supplier_invoices ?? [], when = whenBooked(ds, { ...inv, date: day }), on = when.booked_on ?? day;   // in the books on its own day, and taken back today
  Object.assign(inv, { cancelled: true, cancelled_on: on, cancelled_entry: { movement: when.booked_after ?? "", invoice: all.at(-1)!.id, no: 1 + all.filter((i) => i.cancelled).length } });
  if (inv.kind === "invoice") {
    const { net } = invoicedOn(ds);
    for (const l of inv.lines) {
      const later = (ds.supplier_invoices ?? []).find((x) => !x.cancelled && x.kind !== "invoice" && x.lines.some((y) => y.order === l.order && (x.kind === "credit_memo" ? (net.get(l.order) ?? 0) < -EPS : y.qty > (net.get(l.order) ?? 0) + EPS)));
      if (later) no(`${later.id} corrects ${inv.id}. Cancel that first.`);
    }
  }
  const ret = (ds.supplier_returns ?? []).find((r) => r.credit_memo === inv.id);
  if (ret) ret.credit_memo = null;
  return { id: inv.id, doc: inv.id, message: `${inv.id} is cancelled${inv.kind === "invoice" ? ", and its lines can be invoiced again" : ""}.${on === day ? "" : ` It is in the books on ${on}: goods of a later day were booked already.`}` };
}

// ------------------------------------------------------------------------------------------------ goods sent back
/** The supplier's promise is for the whole order: goods of it that went back for good, the first to come, are no part of it. */
function promiseLess(r: Receipt, qty: number): void {
  if (r.confirmed_qty != null) r.confirmed_qty = Math.max(0, r6(r.confirmed_qty - qty));
  let left = qty;
  if (r.confirmations?.length) r.confirmations = r.confirmations.map((c, i) => { const n = left < 0 ? (i ? 0 : left) : Math.min(left, c.qty); left = r6(left - n); return { ...c, qty: r6(c.qty - n) }; });
}

/** Goods sent back to the supplier: out of stock, and either replaced (the order is open for them again) or credited
 *  (the order counts for less, and a credit memo is expected). Changes `ds` itself. */
export function sendBack(ds: Dataset, line: { order: string; qty: number; batch?: string | null }, o: { day: string; reason: string; replace: boolean; stock_type: S["StockType"]; take?: TakeOptions }): { ids: string[]; movements: string[] } {
  const l = purchaseLines(ds).get(line.order) ?? no(`${line.order || "A line with no number"} is not a purchase order line.`), q = r6(numberOf(line.qty, `${line.order}: the quantity`));
  if (q <= 0) no(`${l.id}: the quantity sent back must be more than 0.`);
  if (q > l.received + EPS) no(`${l.id}: ${l.received} were received, so ${q} can't go back.`);
  const cost = l.price === null || !rateKnown(ds, l.currency) ? null : r6(toCompanyCurrency(ds, l.price, l.currency));
  const pieces = takeOut(ds, l.location, l.product, q, { from: [o.stock_type], batch: line.batch || null, expired: true, on: o.day, order: l.id, ...o.take });
  const movements = pieces.map((p) => record(ds, { type: "return", date: o.day, location: l.location, product: l.product, qty: p.qty, ...(cost !== null ? { unit_cost: cost } : {}), reference: l.id, counterparty: l.supplier, ...pieceFields(p), stock_type: o.stock_type, note: o.reason }));
  // goods that came on top of the order go back first: the order itself then counts for no less
  let above = l.done && !o.replace ? Math.max(0, r6(l.received - l.ordered)) : 0;
  const cut = pieces.map((p) => { const n = Math.min(above, p.qty); above = r6(above - n); return n; }), less = r6(q - sum(cut, (n) => n));
  // a return is one batch: goods of several batches go back as a return each
  const ids = pieces.map((p, i) => {
    const id = numbered((ds.supplier_returns ?? []).map((r) => r.id), "RS");
    (ds.supplier_returns ??= []).push({ id, supplier: l.supplier, order: l.id, product: l.product, location: l.location, qty: p.qty, date: o.day, reason: o.reason, stock_type: o.stock_type, batch: p.batch ?? line.batch ?? null, replace: o.replace, movement: movements[i], credit_memo: null, ...(cut[i] > EPS ? { extra: cut[i] } : {}) });
    return id;
  });
  if (l.rec && o.replace) Object.assign(l.rec, { ordered_qty: l.ordered, qty: r6(l.rec.qty + q) });
  else if (l.rec) { l.rec.ordered_qty = r6(l.ordered - q); promiseLess(l.rec, q); }
  else if (l.done && o.replace) {
    ds.closed_orders = ds.closed_orders!.filter((c) => c !== l.done);
    const was = (l.done.source_order ?? {}) as Partial<Receipt>;
    (ds.receipts ??= []).push({ scheduled: false, erp_ref: "", erp_sent: "", erp_generation: "", ...was, id: l.id, kind: "purchase", location: l.location, product: l.product, qty: q, ordered_qty: l.received, due_date: o.day > l.done.due_date ? o.day : l.done.due_date,
      source: was.source ?? l.done.counterparty ?? null, po: l.po, price: l.price, confirmed_date: null, confirmed_qty: null, confirmations: [] } as Receipt);
  } else if (l.done) {
    Object.assign(l.done, { ordered_qty: r6(l.done.ordered_qty - less), delivered_qty: r6(l.received - q) });
    const was = l.done.source_order as { ordered_qty?: number } | null | undefined;
    if (was?.ordered_qty != null) was.ordered_qty = r6(was.ordered_qty - less);
  }
  return { ids, movements };
}

/** Undoes a return whose movement is reversed: the goods are here again and the order counts them again. Refused once the
 *  supplier has credited or replaced them. Changes `ds` itself. */
export function undoReturn(ds: Dataset, movement: string, day: string): void {
  const r = (ds.supplier_returns ?? []).find((x) => x.movement === movement);
  if (!r) return;
  if (r.credit_memo) no(`${r.id} is credited with ${r.credit_memo}. Cancel the credit memo first.`);
  const l = purchaseLines(ds).get(r.order);
  if (r.replace && ((replacementsDue(ds).get(r.id) ?? 0) < r.qty - EPS || (l && l.open < r.qty - EPS))) no(`${r.id} is replaced already, or its order is closed, so it can't be undone.`);
  if (l?.rec && r.replace) { l.rec.ordered_qty = l.ordered; l.rec.qty = r6(l.rec.qty - r.qty); if (l.rec.qty <= EPS) closeLine(ds, l.rec, day); }
  else if (l?.rec) { l.rec.ordered_qty = r6(l.ordered + r.qty); promiseLess(l.rec, -r.qty); }
  else if (l?.done && !r.replace) {
    const more = r6(r.qty - (r.extra ?? 0));
    Object.assign(l.done, { ordered_qty: r6(l.done.ordered_qty + more), delivered_qty: r6(l.done.delivered_qty + r.qty) });
    const was = l.done.source_order as { ordered_qty?: number } | null | undefined;
    if (was?.ordered_qty != null) was.ordered_qty = r6(was.ordered_qty + more);
  }
  ds.supplier_returns = ds.supplier_returns!.filter((x) => x !== r);
}

function returnGoods(ds: Dataset, req: BuyingRequest, day: string): Done {
  const kind = req.stock_type ?? "blocked", reason = (req.note ?? "").trim(), ids: string[] = [], movements: string[] = [], said: string[] = [];
  if (!req.lines?.length) no("Choose the order line the goods came on.");
  if (kind === "quality") no("These goods are still in inspection. Decide on them under Quality: “return to supplier” sends them back.");
  for (const l of req.lines!) {
    const order = l.order || l.id || "", line = purchaseLines(ds).get(order) ?? no(`${order || "A line with no number"} is not a purchase order line.`), qty = Number(l.qty ?? 0), s = readyStock(ds, line.location, line.product), name = nameOf(ds, line.product);
    const have = kind === "blocked" ? s.blocked : s.ready;
    if (qty > have + EPS) no(`${nameOf(ds, line.location)} has ${have} of ${name} ${kind === "blocked" ? "blocked" : "free to use"}, so ${qty} can't be sent back from there.`);
    const r = sendBack(ds, { order, qty, batch: l.batch }, { day, reason, replace: !!req.replace, stock_type: kind });
    ids.push(...r.ids);
    movements.push(...r.movements);
    said.push(`${qty} of ${name} go back to ${nameOf(ds, line.supplier)} (${r.ids.join(", ")}).`);
  }
  return { id: ids[0], doc: ids[0], movements, message: `${said.join(" ")} ${req.replace ? "They are to be replaced: the order is open for them again." : "A credit memo is expected."}` };
}

// ------------------------------------------------------------------------------------------------ the action door
const ACTIONS: Record<string, (ds: Dataset, req: BuyingRequest, day: string) => Done> = {
  approve, send, send_all: sendAll, change, cancel, create_agreement: createAgreement, enter_invoice: enterInvoice, release_invoice: releaseInvoice, pay_invoice: payInvoice, reverse_invoice_payment: reversePayment,
  cancel_invoice: cancelInvoice, return_goods: returnGoods,
  confirm: (ds, req) => ({ ...confirmLines(ds, req.po ?? "", req.lines, req.reference), id: req.po }),
  receive: (ds, req, day) => ({ ...receiveLines(ds, req.po ?? "", req.lines, day, req.reference), id: req.po }),
};

export function purchasingAction(ds: Dataset, req: BuyingRequest): S["PoActionResponse"] {
  const answer = (dataset: Dataset | null, r: Done) => ({ dataset, patch: null, report: { ok: !!dataset, message: r.message, movements: r.movements ?? [], doc: r.doc ?? null, id: r.id ?? req.po ?? null, sent: r.sent ?? [], short_orders: [] } });
  try {
    const step = (Object.hasOwn(ACTIONS, req.action ?? "") && ACTIONS[req.action!]) || no(`This server cannot do '${req.action}' yet. Nothing was changed.`), next = structuredClone(ds);
    const done = step(next, req, dayOr(req.date, today(ds)));
    const rework = settleRework(ds, done.dataset ?? next);
    return answer(done.dataset ?? next, rework.length ? { ...done, message: `${done.message} ${rework.join(" ")}` } : done);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return answer(null, { message: e.message });
  }
}
