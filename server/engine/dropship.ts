/** Third-party orders: a sale the supplier ships straight to the customer. No stock of ours moves, so planning never sees
 *  them. The supplier's dispatch note is at once our receipt from them and our delivery to the customer: it is billed to
 *  the customer with the other shipped lines, and the supplier's invoice is matched with it. */
import type { Dataset, S } from "../types.ts";
import { bookedRate, fxRateOf, toCompanyCurrency } from "./core.ts";
import { moneyRounder } from "./money.ts";
import { dispatchKey, shippedOn, standing, thirdPartyOf, toDispatch, type ThirdParty } from "./outsideRecords.ts";
import { lineRate, priceLine } from "./prices.ts";
import { agreedPrice, invoicedOn, rateKnown, validOn, vendorOf } from "./purchases.ts";
import { currencyOf, EPS, isDay, nameOf, no, numbered, r6, sum, today } from "./say.ts";
import { customerOf, overLimit } from "./selling.ts";
import type { Done } from "./jobwork.ts";

type Request = Omit<Partial<S["OutsideActionRequest"]>, "dataset"> & { date?: string | null; note?: string };

function orderOf(ds: Dataset, id: string | null | undefined): ThirdParty {
  const o = thirdPartyOf(ds).find((x) => x.id === id) ?? no(id ? `There is no third-party order ${id}.` : "Say which order.");
  return o.cancelled ? no(`${o.id} is cancelled.`) : o;
}
const keep = (ds: Dataset, o: ThirdParty): Dataset => ({ ...ds, third_party_orders: (ds.third_party_orders ?? []).map((x) => (x.id === o.id ? o : x)) });
const priced = (v: number | null | undefined, what: string) => (v == null ? null : Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : no(`${what} can't be below zero.`));

function order(ds: Dataset, q: Request, on: string): Done {
  const customer = customerOf(ds, q.customer), product = ds.products?.find((p) => p.id === q.product)?.id ?? no(q.product ? `There is no product ${q.product}.` : "Choose the product.");
  if (!ds.locations?.some((l) => l.id === q.supplier && l.type === "supplier")) no(q.supplier ? `${q.supplier} is not a supplier.` : "Choose the supplier who ships it.");
  const supplier = q.supplier!;
  if (vendorOf(ds, supplier)?.blocked) no(`${nameOf(ds, supplier)} is blocked: no order goes to them until that is lifted.`);
  const qty = r6(Number(q.qty)), wanted = isDay(q.wanted) ? q.wanted! : no("Say the day the customer wants it.");
  if (!(qty > EPS)) no("Enter a quantity above zero.");
  if (wanted < on) no(`${wanted} is in the past. Give a day the supplier can still meet.`);
  const price = priceLine(ds, customer, product, qty, priced(q.price, "The price")).net ?? no(`${nameOf(ds, product)} has no selling price. Enter one.`);
  const source = (ds.purchasing_sources ?? []).filter((s) => s.supplier === supplier && s.product === product).sort((a, b) => Number(validOn(b, on)) - Number(validOn(a, on)))[0];
  const cost = priced(q.cost, "The supplier's price") ?? (source ? agreedPrice(ds, source, qty, on).price : null) ?? no(`${nameOf(ds, supplier)} has no agreed price for ${nameOf(ds, product)}. Enter what they charge.`);
  const currency = source?.currency || currencyOf(ds), why = overLimit(ds, customer, qty * price * (1 + lineRate(ds, customer, product)));
  if (why) no(`${why}. Take the payment or raise the limit first.`);
  const id = numbered((ds.third_party_orders ?? []).map((o) => o.id), "TP");
  const made = { id, customer, product, qty, date: wanted, price, supplier, cost, currency, customer_ref: (q.customer_ref ?? "").trim(), ordered_on: on, sent_on: null, shipments: [], cancelled: false, note: q.note ?? "" } as ThirdParty;
  return { dataset: { ...ds, third_party_orders: [...(ds.third_party_orders ?? []), made] }, id,
    message: `${id}: ${qty} of ${nameOf(ds, product)} for ${nameOf(ds, customer)}, shipped by ${nameOf(ds, supplier)}, wanted ${wanted}. Print the order and send it to them, then mark it as sent.` };
}

function sendOrder(ds: Dataset, q: Request, on: string): Done {
  const o = orderOf(ds, q.id);
  if (o.sent_on) no(`${o.id} was sent on ${o.sent_on}.`);
  if (vendorOf(ds, o.supplier)?.blocked) no(`${nameOf(ds, o.supplier)} is blocked: no order goes to them until that is lifted.`);
  if (o.ordered_on && on < o.ordered_on) no(`${on} is before the order was taken (${o.ordered_on}).`);
  return { dataset: keep(ds, { ...o, sent_on: on }), id: o.id, message: `${o.id} marked as sent to ${nameOf(ds, o.supplier)} on ${on}.` };
}

function dispatch(ds: Dataset, q: Request, on: string): Done {
  const o = orderOf(ds, q.id), left = toDispatch(o), qty = q.qty == null ? left : r6(Number(q.qty)), sent = o.sent_on ?? no(`${o.id} was not sent to ${nameOf(ds, o.supplier)} yet. Mark it as sent first.`);
  if (left <= EPS) no(`${o.id} is dispatched in full.`);
  if (!(qty > EPS)) no("Say how much was dispatched: more than 0.");
  const last = [sent, ...standing(o).map((s) => s.date)].sort().pop()!, over = vendorOf(ds, o.supplier)?.over_delivery_tolerance ?? 0, total = r6(shippedOn(o) + qty);
  if (on < last) no(`${on} is before ${last === sent ? "the order was sent" : "the last dispatch"} (${last}).`);
  if (total > o.qty * (1 + over) + EPS) no(`${o.id} has ${left} left to dispatch, not ${qty}${over ? `, even with the ${Math.round(over * 1000) / 10}% the supplier may deliver over` : ""}.`);
  const foreign = !!o.currency && o.currency.toUpperCase() !== currencyOf(ds).toUpperCase() && rateKnown(ds, o.currency);   // owed at the rate of the day it left
  const final = !!q.final || total >= o.qty - EPS, short = final ? Math.max(0, r6(left - qty)) : 0, now = { ...o, shipments: [...o.shipments!, { date: on, qty, reference: (q.reference ?? "").trim(), final, short, ...(foreign ? { fx_rate: fxRateOf(ds, o.currency) } : {}) }] };
  return { dataset: keep(ds, now), id: o.id, message: `${qty} of ${nameOf(ds, o.product)} on ${o.id} went to ${nameOf(ds, o.customer)} on ${on}. ${short > EPS ? `The order is closed ${short} short. ` : final ? "" : `${toDispatch(now)} still to come. `}`
    + `It is waiting for the customer's invoice on Selling and the supplier's on Buying.` };
}

/** A dispatch entered by mistake, or turned back before it arrived: the order is open for it again. */
function reverseDispatch(ds: Dataset, q: Request, on: string): Done {
  const o = orderOf(ds, q.id), left = standing(o), n = q.dispatch_number ?? (left.length === 1 ? left[0].n + 1 : 0), s = left.find((x) => x.n === n - 1), reason = (q.note ?? "").trim();
  if (!s) return no(left.length ? `Say which dispatch of ${o.id} to reverse: ${left.map((x) => x.n + 1).join(", ")}.` : `${o.id} has no dispatch to reverse.`);
  if (!reason) no("Say why the dispatch is reversed.");
  if (on < s.date) no(`The dispatch is dated ${s.date}: its reversal can't be earlier.`);
  const key = dispatchKey(o.id, n - 1), bill = (ds.invoices ?? []).find((i) => !i.cancelled && i.kind !== "credit_note" && (i.lines ?? []).some((l) => l.movements?.includes(key)));
  if (bill) no(`${bill.id} bills this dispatch to ${nameOf(ds, o.customer)}. Cancel that invoice first.`);
  const billed = invoicedOn(ds).net.get(o.id) ?? 0, after = r6(shippedOn(o) - s.qty);
  if (billed > after + EPS) no(`${nameOf(ds, o.supplier)} has invoiced ${r6(billed)} on ${o.id}, and only ${after} would still be dispatched. Cancel their invoice first, or enter the credit memo.`);
  const now = { ...o, shipments: o.shipments!.map((x, i) => (i === n - 1 ? { ...x, reversed_on: on, reversal_reason: reason } : x)) };
  return { dataset: keep(ds, now), id: o.id, message: `The dispatch of ${s.qty} ${nameOf(ds, o.product)} on ${s.date} is reversed. ${toDispatch(now)} on ${o.id} are to be dispatched again.` };
}

function cancelOrder(ds: Dataset, q: Request): Done {
  const o = orderOf(ds, q.id);
  if (standing(o).length) no(`${o.id} was dispatched already, so it can't be cancelled. Reverse the dispatch if it never left, or record the last one as final to close it short.`);
  return { dataset: keep(ds, { ...o, cancelled: true, note: q.note || o.note }), id: o.id, message: `${o.id} cancelled.${o.sent_on ? ` It was sent on ${o.sent_on}: tell ${nameOf(ds, o.supplier)}.` : ""}` };
}

export const DROPSHIP = { order, send_order: sendOrder, dispatch, reverse_dispatch: reverseDispatch, cancel_order: cancelOrder } as const;

export function dropShipView(ds: Dataset, asOf = today(ds)): S["DropShipView"] {
  const round = moneyRounder(currencyOf(ds)), billed = new Set((ds.invoices ?? []).filter((i) => !i.cancelled && i.kind !== "credit_note").flatMap((i) => (i.lines ?? []).flatMap((l) => l.movements ?? []))), invoiced = invoicedOn(ds).net;
  const orders = thirdPartyOf(ds).map((o): S["ThirdPartyRow"] => {
    const live = standing(o), shipped = shippedOn(o), done = r6(sum(live.filter((s) => billed.has(dispatchKey(o.id, s.n))), (s) => s.qty)), left = toDispatch(o), count = shipped > 0 && left <= EPS ? shipped : o.qty, currency = o.currency || currencyOf(ds);
    const allBooked = live.length > 0 && live.every((s) => !!s.fx_rate && s.fx_rate > 0);
    const known = rateKnown(ds, currency) || (left <= EPS && allBooked);
    const costBase = live.length
      ? sum(live, (s) => s.qty * o.cost * bookedRate(ds, { currency, fx_rate: s.fx_rate })) + (shipped > 0 && left <= EPS ? 0 : left * toCompanyCurrency(ds, o.cost, currency))
      : count * toCompanyCurrency(ds, o.cost, currency);
    return { id: o.id, customer: o.customer, customer_name: nameOf(ds, o.customer), product: o.product, product_name: nameOf(ds, o.product), supplier: o.supplier, supplier_name: nameOf(ds, o.supplier), qty: o.qty, date: o.date, price: o.price, cost: o.cost, currency,
      margin: known ? round(count * o.price - costBase) : null, ordered_on: o.ordered_on, sent_on: o.sent_on ?? null, shipped, billed: done, supplier_invoiced: r6(invoiced.get(o.id) ?? 0),
      status: o.cancelled ? "cancelled" : !shipped ? (o.sent_on ? "sent" : "to send") : left > EPS ? "partly dispatched" : done >= shipped - EPS ? "billed" : "dispatched",
      late: left > EPS && o.date < asOf, shipments: o.shipments!, customer_ref: o.customer_ref ?? "", note: o.note ?? "" };
  }).sort((a, b) => b.id.localeCompare(a.id));
  const live = orders.filter((o) => o.status !== "cancelled"), raw = new Map(thirdPartyOf(ds).map((o) => [o.id, o]));
  return { as_of: asOf, currency: currencyOf(ds), orders, open_value: round(sum(live, (o) => toDispatch(raw.get(o.id)!) * o.price)), margin: round(sum(live, (o) => o.margin ?? 0)) };
}
