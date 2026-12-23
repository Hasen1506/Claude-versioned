/** Job-work challans and third-party orders as records: read in one shape, and what they put on the bills of customers
 *  and suppliers. A job worker's charge and a supplier's dispatch are owed like received goods, though no stock came in. */
import type { Dataset, S } from "../types.ts";
import type { PurchaseLine } from "./purchases.ts";
import { currencyOf, EPS, r6, sum } from "./say.ts";
import { r3 } from "./stocklots.ts";

type Challan = S["JobWorkChallan"];
export type ThirdParty = S["ThirdPartyOrder"];

/** A challan as the job-work steps write it; earlier versions named some fields differently and kept a line's total value. */
function tidy(raw: Challan): Challan {
  const o = raw as unknown as Record<string, unknown> & Challan;
  if (o.job_worker && !o.supplier) return { ...raw, returns: raw.returns ?? [] };
  return { ...raw, job_worker: String(o.job_worker ?? o.supplier ?? ""), order: String(o.order ?? o.production_order ?? ""), charge: Number(o.charge ?? 0), vehicle: o.vehicle ?? "",
    cancelled: !!o.cancelled || o.status === "cancelled", closed_on: raw.closed_on ?? null,
    lines: raw.lines.map((l) => ({ ...l, value: l.qty > 0 ? l.value / l.qty : 0, capital_goods: !!l.capital_goods, location: l.location ?? o.ship_from })),
    returns: (raw.returns ?? []).map((r) => ({ ...r, kind: (r.kind as string) === "write_off" ? "lost" : r.kind, used: r.used ?? {} })) };
}
export const challansOf = (ds: Dataset): Challan[] => (ds.challans ?? []).map((c) => tidy(c as Challan));

/** Where a line's parts went, and how many are still at the job worker. */
export function lineBook(c: Challan, product: string) {
  const back = c.returns ?? [], of = (kind: string) => r3(sum(back.filter((r) => r.kind === kind && r.product === product), (r) => r.qty));
  const used = r3(sum(back, (r) => r.used?.[product] ?? 0)), unused = of("unused"), lost = of("lost"), sent = sum(c.lines.filter((l) => l.product === product), (l) => l.qty);
  return { used, unused, lost, there: c.cancelled ? 0 : Math.max(0, r3(sent - used - unused - lost)) };
}
export const processedOn = (c: Challan) => r3(sum((c.returns ?? []).filter((r) => r.kind === "processed"), (r) => r.qty));

/** A third-party order in one shape; earlier versions kept only the number shipped. */
export const thirdPartyOf = (ds: Dataset): ThirdParty[] => (ds.third_party_orders ?? []).map((raw) => {
  const o = raw as unknown as ThirdParty & { shipped?: number; status?: string };
  return { ...o, cancelled: !!o.cancelled || o.status === "cancelled", ordered_on: o.ordered_on || o.date, sent_on: o.sent_on ?? (o.shipped ? o.ordered_on || o.date : null),
    shipments: o.shipments ?? (o.shipped ? [{ date: o.date, qty: o.shipped, reference: "", final: o.shipped >= o.qty - EPS }] : []) } as ThirdParty;
});
/** The dispatches that still count, with their number from 0: a reversed one keeps its place, so the others keep their key. */
export const standing = (o: ThirdParty) => (o.shipments ?? []).map((s, n) => ({ ...s, n })).filter((s) => !s.reversed_on);
export const shippedOn = (o: ThirdParty) => r6(sum(standing(o), (s) => s.qty));
/** What was given up when a dispatch was called the last one. Earlier versions kept no number: what was missing that day. */
const closedShort = (o: ThirdParty, s: ReturnType<typeof standing>[number]) => (!s.final ? 0
  : s.short ?? Math.max(0, r6(o.qty - sum(o.shipments!.slice(0, s.n + 1).filter((x) => !x.reversed_on || x.reversed_on >= s.date), (x) => x.qty))));
/** What the supplier still has to dispatch: a dispatch taken back is to come again, also when a later one filled the order. */
export const toDispatch = (o: ThirdParty) => (o.cancelled ? 0 : Math.max(0, r6(o.qty - shippedOn(o) - sum(standing(o), (s) => closedShort(o, s)))));
/** Each dispatch is billed once: an invoice line keeps this key where other lines keep their goods movement. */
export const dispatchKey = (id: string, n: number) => `${id}#${n + 1}`;

/** What suppliers are owed for work and goods that never came through our stock, as purchase lines to match invoices with. */
export function outsideLines(ds: Dataset): PurchaseLine[] {
  const base = { po: null, location: "", closed: true, open: 0, contract: null, posted: true }, last = (days: string[]) => days.sort().pop() ?? null;
  return [
    ...challansOf(ds).filter((c) => !c.cancelled && c.charge > 0 && processedOn(c) > 0).map((c) => {
      const back = c.returns!.filter((r) => r.kind === "processed" && r.qty > 0), done = processedOn(c);
      return { ...base, id: c.id, supplier: c.job_worker, product: back[0].product, currency: currencyOf(ds), price: c.charge, ordered: done, received: done, last_receipt: last(back.map((r) => r.date)) };
    }),
    ...thirdPartyOf(ds).filter((o) => shippedOn(o) > 0).map((o) => ({ ...base, id: o.id, supplier: o.supplier, product: o.product, currency: o.currency || currencyOf(ds), price: o.cost, ordered: o.qty, received: shippedOn(o), last_receipt: last(standing(o).map((s) => s.date)) })),
  ];
}
