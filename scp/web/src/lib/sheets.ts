// The lists a planner takes to Excel, one row per thing to do, with names as well as codes. Amounts are plain numbers
// in the currency named beside them.
import type { Dataset, PlannedOrder, PoView, Requisition } from "../api/types";

type Cell = string | number | null;
const namer = (rows: { id: string; name?: string }[] | undefined) => { const m = new Map((rows ?? []).map((x) => [x.id, x.name || x.id])); return (id?: string | null) => (id ? m.get(id) ?? id : ""); };
const n2 = (v: number) => Math.round(v * 100) / 100;

/** The day the next purchase has to be ordered: the earliest of the list, whatever its order. */
export const nextOrderDate = (rows: Pick<Requisition, "order_date">[]): string => rows.reduce((d, r) => (!d || r.order_date < d ? r.order_date : d), "");

export function buyListRows(ds: Dataset, rows: Requisition[], currency: string): Cell[][] {
  const p = namer(ds.products), l = namer(ds.locations), uom = new Map((ds.products ?? []).map((x) => [x.id, x.base_uom ?? ""]));
  return [["Order by", "Supplier", "Supplier name", "Product", "Product name", "Deliver to", "Quantity", "Unit", "Needed on", "Price", "Price currency", `Value (${currency})`, "Late to order", "For demand", "For safety stock", "For order size"],
    ...rows.map((r): Cell[] => [r.wanted_order_date ?? r.order_date, r.supplier, l(r.supplier), r.product, p(r.product), l(r.location), n2(r.qty), uom.get(r.product) ?? "", r.need_date, r.price > 0 ? n2(r.price) : null, r.currency, r.price > 0 ? n2(r.value) : null, r.late ? "yes" : "",
      r.why ? n2(r.why.for_need) : null, r.why ? n2(r.why.for_buffer) : null, r.why ? n2(r.why.for_lot_size) : null])];
}

export function purchaseOrderRows(ds: Dataset, orders: PoView[]): Cell[][] {
  const p = namer(ds.products), l = namer(ds.locations);
  return [["Purchase order", "Status", "Supplier", "Supplier name", "Deliver to", "Product", "Product name", "Ordered", "Still to come", "Expected on", "Price", "Currency"],
    ...orders.flatMap((o) => o.lines.map((x): Cell[] => [o.id, o.status, o.supplier ?? "", l(o.supplier), l(o.location), x.product, p(x.product), n2(x.ordered), n2(x.closed ? 0 : x.open), x.expected_date, x.price == null ? null : n2(x.price), o.currency]))];
}

export function planRows(ds: Dataset, orders: PlannedOrder[], currency: string): Cell[][] {
  const p = namer(ds.products), l = namer(ds.locations), KIND = { make: "Make", buy: "Buy", transfer: "Move" };
  return [["Order", "Do", "Product", "Product name", "At", "From", "Quantity", "Start", "Ready", "Needed on", "Days late", `Cost (${currency})`],
    ...orders.map((o): Cell[] => [o.id, KIND[o.kind], o.product, p(o.product), l(o.location), o.kind === "make" ? "" : l(o.origin), n2(o.qty), o.start_date, o.available_date, o.need_date, o.delay_days === -1 ? "not covered" : o.delay_days ?? 0, n2(o.total_cost)])];
}
