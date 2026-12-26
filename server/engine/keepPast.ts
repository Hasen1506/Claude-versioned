/** Papers saved before the books kept what they were worth: an invoice or a dispatch without its rate, a receipt without
 *  its cost, stock without the value it had when the books began. They are read at today's, so the day a rate
 *  or a cost changes they are given what they stood at until then, and the past stays as it was. */
import type { Dataset } from "../types.ts";
import { fxRateOf, toCompanyCurrency } from "./core.ts";
import { thirdPartyOf } from "./outsideRecords.ts";
import type { Stamp } from "./posted.ts";
import { invoiceLines, rateKnown } from "./purchases.ts";
import { currencyOf, r6 } from "./say.ts";
import { openingStandards } from "./stockbooks.ts";
import { unitValues } from "./unitvalue.ts";

/** What `ds` leaves open, at its own rates. */
export function keepPast(ds: Dataset): Stamp[] {
  const own = currencyOf(ds).toUpperCase(), foreign = (c?: string | null): c is string => !!c && c.toUpperCase() !== own && rateKnown(ds, c), out: Stamp[] = [];
  for (const i of ds.supplier_invoices ?? []) if (!i.fx_rate && foreign(i.currency)) out.push({ list: "supplier_invoices", id: i.id, set: { fx_rate: fxRateOf(ds, i.currency) } });
  for (const o of thirdPartyOf(ds)) if (foreign(o.currency) && o.shipments!.some((s) => !s.fx_rate)) out.push({ list: "third_party_orders", id: o.id, set: { shipments: o.shipments!.map((s) => (s.fx_rate ? s : { ...s, fx_rate: fxRateOf(ds, o.currency) })) } });
  const moves = ds.movements ?? [], lines = moves.length ? invoiceLines(ds) : new Map(), known = openingStandards(ds), worth = unitValues(ds);
  const sets = new Map<string, Record<string, unknown>>(), set = (id: string, more: Record<string, unknown>) => sets.set(id, { ...sets.get(id), ...more });
  for (const m of moves) {
    const l = m.reference && (m.type === "receipt" || m.type === "return") ? lines.get(m.reference) : undefined, value = worth(m.location, m.product).value;
    if (l?.price && !(m as { unit_cost?: number | null }).unit_cost && foreign(l.currency)) set(m.id!, { unit_cost: r6(toCompanyCurrency(ds, l.price, l.currency)) });
    // an earlier version wrote the price down as it was, 5 for 5 dollars: those goods are given the rate itself
    else if (l?.price && !m.fx_rate && (m as { unit_cost?: number | null }).unit_cost === l.price && foreign(l.currency) && fxRateOf(ds, l.currency) !== 1) set(m.id!, { fx_rate: fxRateOf(ds, l.currency) });
    if (!m.standard_price && value > 0 && m.type !== "status") { set(m.id!, { standard_price: value }); known.set(`${m.location}\u0001${m.product}`, value); }
  }
  const first = moves.find((m) => !m.opening_standards), opening: Record<string, Record<string, number>> = {};
  for (const x of ds.location_products ?? []) {
    const value = (x.on_hand ?? 0) > 0 && !known.has(`${x.location}\u0001${x.product}`) ? worth(x.location, x.product).value : 0;
    if (value > 0) (opening[x.location] ??= {})[x.product] = value;
  }
  if (first && Object.keys(opening).length) set(first.id!, { opening_standards: opening });
  for (const [id, x] of sets) out.push({ list: "movements", id, set: x });
  return out;
}
