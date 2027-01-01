/** The goods journal read against the stock: does it add up, did it ever dip below nothing, what is on the road, where
 *  each batch came from and who got it. */
import { measured } from "./accuracy.ts";
import type { Dataset, S } from "../types.ts";
import type { BatchRow, BatchView } from "./batchTypes.ts";
import { computePlanBundle, diffDays } from "./core.ts";
import { reversedMoves, shipsFrom, transferOrigin, usageEntered } from "./execution.ts";
import { supplierOf } from "./purchases.ts";
import { salesPace } from "./salesPace.ts";
import { batchBalances, lotsAt, r3, serialsAt, type Balances } from "./stocklots.ts";
import { signedQty } from "./stockbooks.ts";
import { reversalTarget } from "./reversals.ts";
import { unitValues } from "./unitvalue.ts";

type Movement = NonNullable<Dataset["movements"]>[number];
const EPS = 1e-6;
export const stockKey = (location: string, product: string) => `${location}\u0001${product}`;

export interface Balance {
  /** What the opening movement and everything since come to; null when no opening was posted, so there is nothing to compare. */
  journal: number | null;
  /** What was there before the first movement. */
  opening: number;
  negative_on: string | null;
  last_date: string | null;
  movements: number;
  by_type: Record<string, number>;
}

/** Per place and product with movements. Days are compared at their end: a receipt keyed in after the issue of the same day is no dip. */
export function balances(ds: Pick<Dataset, "movements" | "location_products">): Map<string, Balance> {
  const by = new Map<string, Movement[]>(), have = new Map((ds.location_products ?? []).map((x) => [stockKey(x.location, x.product), x.on_hand ?? 0])), out = new Map<string, Balance>();
  const typeById = new Map((ds.movements ?? []).map((m) => [m.id, m.type]));   // a movement taken back counts against its own kind
  for (const m of ds.movements ?? []) { const k = stockKey(m.location, m.product), all = by.get(k); if (all) all.push(m); else by.set(k, [m]); }
  for (const [k, moves] of by) {
    const by_type: Record<string, number> = {}, days = new Map<string, number>();
    let net = 0, opened = false;
    for (const m of moves) {
      const q = signedQty(m);
      const target = reversalTarget(m);
      const type = (target ? typeById.get(target) : undefined) ?? m.type;
      by_type[type] = r3((by_type[type] ?? 0) + (m.type === "status" ? 0 : q));
      days.set(m.date, (days.get(m.date) ?? 0) + q);
      net += q;
      opened ||= m.type === "opening";
    }
    const opening = opened ? 0 : r3((have.get(k) ?? 0) - net);
    let running = opening, negative_on: string | null = opening < -EPS ? [...days.keys()].sort()[0] : null;
    for (const day of [...days.keys()].sort()) { running += days.get(day)!; if (running < -EPS) { negative_on ??= day; break; } }
    out.set(k, { journal: opened ? r3(net) : null, opening, negative_on, last_date: [...days.keys()].sort().at(-1) ?? null, movements: moves.length, by_type });
  }
  return out;
}

/** Every number a movement may carry as its reference: orders open and closed, returns, inspection lots, outside work. */
export function knownReferences(ds: Dataset): Set<string> {
  const d = ds as unknown as Record<string, { id?: string | null }[] | undefined>;
  return new Set(["receipts", "demand", "closed_orders", "returns", "supplier_returns", "quality_lots", "third_party_orders", "challans", "deliveries", "inventory_docs", "purchase_orders", "sales_orders"].flatMap((name) => (Array.isArray(d[name]) ? d[name]! : []).map((x) => String(x.id ?? ""))).filter(Boolean));
}

/** Units of an open transfer that have left and not arrived. */
export function onTheRoad(ds: Dataset): Map<string, number> {
  const out = new Map<string, number>(), open = new Map((ds.receipts ?? []).filter((r) => r.kind === "transfer").map((r) => [r.id, r]));
  if (!open.size) return out;
  for (const m of ds.movements ?? []) {
    const r = m.reference ? open.get(m.reference) : undefined;
    if (!r || r.product !== m.product || m.type === "status") continue;
    const q = signedQty(m), from = m.location === r.location ? -q : m.location === transferOrigin(ds, r) ? -q : 0;
    out.set(r.id, r3((out.get(r.id) ?? 0) + from));
  }
  return out;
}

const ratios = (forecast: number, actual: number, error: number) => {
  const wmape = actual > 0 ? r3(error / actual) : null;
  return { wmape, bias: actual > 0 ? r3((forecast - actual) / actual) : null, accuracy: wmape === null ? null : Math.max(0, r3(1 - wmape)) };
};
/** Forecast against what was sold, for each product and place and in total, from the weeks the plan has moved past. */
export function accuracyReport(records: S["AccuracyRecord"][]): S["AccuracyReport"] {
  const by = new Map<string, S["AccuracyRecord"][]>(), total = { forecast: 0, actual: 0, error: 0 };
  for (const r of records) {
    const k = stockKey(r.location, r.product), list = by.get(k);
    if (list) list.push(r); else by.set(k, [r]);
  }
  const series = [...by.values()].map((rs) => {
    const weeks = [...rs].sort((a, b) => a.start.localeCompare(b.start)).map(({ start, end, forecast, actual }) => ({ start, end, forecast, actual }));
    const forecast = r3(weeks.reduce((t, w) => t + w.forecast, 0)), actual = r3(weeks.reduce((t, w) => t + w.actual, 0)), error = r3(weeks.reduce((t, w) => t + Math.abs(w.forecast - w.actual), 0));
    total.forecast += forecast; total.actual += actual; total.error += error;
    return { location: rs[0].location, product: rs[0].product, forecast, actual, abs_error: error, ...ratios(forecast, actual, error), weeks };
  }).sort((a, b) => b.abs_error - a.abs_error);
  return { series, forecast: r3(total.forecast), actual: r3(total.actual), ...ratios(total.forecast, total.actual, total.error), periods: new Set(records.map((r) => r.start)).size };
}

/** What production orders really used of each part, beside what the parts list plans. Only orders posted with the usage
 *  somebody entered: the others repeat the parts list. Loss = 1 − needed without any loss ÷ used. */
export function measuredYields(ds: Dataset): S["YieldRow"][] {
  const back = reversedMoves(ds), orders = new Map([...(ds.receipts ?? []), ...(ds.closed_orders ?? []).map((c) => ({ ...(c.source_order ?? {}), id: c.id, kind: c.kind, location: c.location, product: c.product }))].filter((r) => r.kind === "production").map((r) => [r.id, r as { id: string; location: string; product: string; source?: string | null }]));
  const good = new Map<string, number>(), used = new Map<string, Map<string, number>>(), skip = new Set<string>();
  for (const m of ds.movements ?? []) {
    const o = m.reference ? orders.get(m.reference) : undefined;
    if (!o || back.has(m.id)) continue;
    if (m.type === "receipt" && m.product === o.product) good.set(o.id, (good.get(o.id) ?? 0) + m.qty);
    if (m.type !== "issue") continue;
    if (!usageEntered(m)) skip.add(o.id);
    const parts = used.get(o.id) ?? used.set(o.id, new Map()).get(o.id)!;
    parts.set(m.product, (parts.get(m.product) ?? 0) + m.qty);
  }
  const rows = new Map<string, S["YieldRow"] & { bare: number }>();
  for (const [id, parts] of used) {
    const o = orders.get(id)!, made = good.get(id) ?? 0;
    const ps = (o.source ? (ds.production_sources ?? []).find((p) => p.id === o.source) : undefined)
      ?? (ds.production_sources ?? []).find((p) => p.location === o.location && p.product === o.product);
    if (skip.has(id) || made <= EPS || !ps) continue;
    for (const c of ps.components ?? []) {
      if (!parts.has(c.product)) continue;
      const bare = (made / Math.max(EPS, ps.output_qty ?? 1)) * (c.qty ?? 1), k = stockKey(ps.id, c.product), scrap = c.scrap ?? 0;
      const r = rows.get(k) ?? rows.set(k, { source: ps.id, location: ps.location, product: ps.product, part: c.product, orders: 0, made: 0, planned: 0, used: 0, scrap_now: scrap, scrap_measured: 0, change: false, bare: 0 }).get(k)!;
      Object.assign(r, { orders: r.orders + 1, made: r3(r.made + made), bare: r.bare + bare, planned: r3(r.planned + bare / Math.max(0.01, 1 - scrap)), used: r3(r.used + parts.get(c.product)!) });
    }
  }
  return [...rows.values()].filter((r) => r.bare > EPS && r.used > EPS).map(({ bare, ...r }) => { const loss = Math.min(0.95, Math.max(0, 1 - bare / r.used)); return { ...r, scrap_measured: Math.round(loss * 1e4) / 1e4, change: Math.abs(loss - r.scrap_now) >= 0.005 }; });
}

/** The stock and its journal, the open orders and what they still wait for: the Stock page. */
export function runActuals(ds: Dataset, asOf?: string): S["ActualsView"] {
  const day = asOf || ds.settings?.planning_start || new Date().toISOString().slice(0, 10), inspected = ds.execution?.quality_in_planning ?? true;
  const book = balances(ds), lotsBy = ds.batches?.length ? batchBalances(ds) : new Map() as Balances, road = onTheRoad(ds), coming = new Map<string, number>(), counting = new Map<string, string>(), back = reversedMoves(ds);
  for (const r of ds.receipts ?? []) if (road.get(r.id)) coming.set(stockKey(r.location, r.product), r3((coming.get(stockKey(r.location, r.product)) ?? 0) + Math.max(0, road.get(r.id)!)));
  for (const d of ds.inventory_docs ?? []) if ((d.status ?? "open") === "open") for (const i of d.items ?? []) counting.set(stockKey(i.location, i.product), d.id);
  const numbered = new Set((ds.products ?? []).filter((p) => (p as { serial_numbers?: boolean }).serial_numbers).map((p) => p.id));
  const stock = (ds.location_products ?? []).map((lp) => {
    const k = stockKey(lp.location, lp.product), b = book.get(k), lots = lotsAt(ds, lp.location, lp.product, day, lotsBy), of = (kind: string, expired = false) => r3(lots.filter((l) => l.stock_type === kind && l.expired === expired).reduce((t, l) => t + l.qty, 0));
    const unrestricted = of("unrestricted"), quality = of("quality"), blocked = r3(of("blocked") + of("blocked", true)), qty = lp.on_hand ?? 0;
    return { location: lp.location, product: lp.product, master_on_hand: qty, movement_stock: b ? b.journal ?? qty : null, difference: b?.journal == null ? 0 : r3(qty - b.journal), movements: b?.movements ?? 0, last_date: b?.last_date ?? null, by_type: b?.by_type ?? {},
      negative_on: b?.negative_on ?? null, opening_from_setup: qty > EPS && b?.journal == null, unrestricted, quality, blocked, expired: r3(of("unrestricted", true) + of("quality", true)), lots, serials: numbered.has(lp.product) ? serialsAt(ds, lp.location, lp.product) : [],
      in_transit: coming.get(k) ?? 0, held: {}, planning_stock: r3(unrestricted + (inspected ? quality : 0)), counting: counting.get(k) ?? null };
  });
  const orders: S["OpenOrderRow"][] = (ds.receipts ?? []).map((r) => {
    const ordered = r.ordered_qty ?? r.qty ?? 0, open = Math.max(0, r.qty ?? 0);
    return { kind: r.kind, id: r.id, location: r.location, product: r.product, counterparty: r.kind === "purchase" ? supplierOf(ds, r.po, r.source) || (r.source ?? null) : r.kind === "transfer" ? transferOrigin(ds, r) : r.source ?? null, ordered, delivered: r3(Math.max(0, ordered - open)), open, in_transit: Math.max(0, road.get(r.id) ?? 0),
      due_date: r.due_date, past_due: r.due_date < day && open > EPS, reservations_open: r3((r.reservations ?? []).reduce((t, v) => t + v.qty, 0)), planned_as: r.planned_as ?? null };
  });
  const sold = new Map<string, { qty: number; from: string }>();
  for (const m of ds.movements ?? []) if (m.type === "sale" && m.reference && !back.has(m.id)) sold.set(m.reference, { qty: (sold.get(m.reference)?.qty ?? 0) + m.qty, from: m.location });
  for (const d of ds.demand ?? []) {
    if (d.kind !== "sales_order" || !d.id) continue;
    const gone = r3(sold.get(d.id)?.qty ?? 0);
    orders.push({ kind: "sales", id: d.id, location: d.location, product: d.product, counterparty: sold.get(d.id)?.from ?? shipsFrom(ds, d), ordered: d.ordered_qty ?? r3(d.qty + gone), delivered: gone, open: d.qty, in_transit: 0, due_date: d.date, past_due: d.date < day && d.qty > EPS, reservations_open: 0, planned_as: null });
  }
  const known = knownReferences(ds);
  return { as_of: day, stock, open_orders: orders, accuracy: accuracyReport(measured(ds)), movements: (ds.movements ?? []).length, unmatched: (ds.movements ?? []).filter((m) => m.reference && !known.has(m.reference)).map((m) => m.id), unbooked: null, yields: measuredYields(ds), sales: salesPace(ds, stock) };
}

/** Every batch there is or was: where it lies, what it is worth and how long it keeps, where it came from, and who got it,
 *  also when it went out inside a product made of it. What a recall or an expiry list needs. */
export function batchBook(ds: Dataset, asOf?: string): BatchView {
  const day = asOf || ds.settings?.planning_start || new Date().toISOString().slice(0, 10), worth = unitValues(ds), back = reversedMoves(ds), round = (n: number) => Math.round(n * 100) / 100;
  const id = (product: string, batch: string) => stockKey(product, batch), moves = (ds.movements ?? []).filter((m) => m.batch && !back.has(m.id)), of = new Map<string, typeof moves>(), byOrder = new Map<string, typeof moves>();
  for (const m of moves) {
    const k = id(m.product, m.batch!), list = of.get(k);
    if (list) list.push(m); else of.set(k, [m]);
    if (m.reference) {
      const ordList = byOrder.get(m.reference);
      if (ordList) ordList.push(m); else byOrder.set(m.reference, [m]);
    }
  }
  const orders = new Map([...(ds.receipts ?? []), ...(ds.closed_orders ?? [])].map((r) => [r.id, r])), here = batchBalances(ds), lying = new Map<string, BatchRow["at"]>();
  for (const lp of ds.location_products ?? []) for (const l of lotsAt(ds, lp.location, lp.product, day, here)) if (l.batch && Math.abs(l.qty) > EPS) {
    const k = id(lp.product, l.batch), entry = { location: lp.location, stock_type: l.stock_type, qty: l.qty, value: round(l.qty * worth(lp.location, lp.product).value) };
    const list = lying.get(k);
    if (list) list.push(entry); else lying.set(k, [entry]);
  }
  /** Who got the batch, itself or in what was made of it. */
  const reached = (product: string, batch: string, seen: Set<string>): BatchRow["customers"] => {
    const k = id(product, batch);
    if (seen.has(k)) return [];
    seen.add(k);
    return (of.get(k) ?? []).flatMap((m) => {
      if (m.type === "sale") return [{ customer: m.counterparty ?? "", order: m.reference ?? "", date: m.date, qty: m.qty, product: m.product, batch: m.batch! }];
      const made = m.type === "issue" && m.reference && orders.get(m.reference)?.kind === "production" ? (byOrder.get(m.reference) ?? []).filter((x) => x.type === "receipt") : [];
      return made.flatMap((x) => reached(x.product, x.batch!, seen));
    });
  };
  const rows = (ds.batches ?? []).map((b): BatchRow => {
    const mine = of.get(id(b.product, b.id)) ?? [], at = lying.get(id(b.product, b.id)) ?? [], left = b.expires_on ? diffDays(day, b.expires_on) : null;
    const from = mine.filter((m) => m.type === "receipt" || m.type === "opening").filter((m) => !m.reference || orders.get(m.reference)?.kind !== "transfer");
    return { product: b.product, batch: b.id, supplier_batch: b.supplier_batch ?? "", made_on: b.made_on ?? null, expires_on: b.expires_on ?? null, days_left: left, expired: left !== null && left < 0, at, qty: r3(at.reduce((t, x) => t + x.qty, 0)), value: round(at.reduce((t, x) => t + x.value, 0)),
      came: from.map((m) => ({ date: m.date, qty: m.qty, location: m.location, order: m.reference ?? null, from: orders.get(m.reference ?? "")?.kind === "purchase" ? supplierOf(ds, (orders.get(m.reference!) as { po?: string | null }).po, (orders.get(m.reference!) as { source?: string | null }).source) || m.counterparty || null : m.counterparty ?? null })),
      used: mine.filter((m) => m.type === "issue" && m.reference).map((m) => ({ order: m.reference!, product: orders.get(m.reference!)?.product ?? null, date: m.date, qty: m.qty, batches: (byOrder.get(m.reference!) ?? []).filter((x) => x.type === "receipt").map((x) => x.batch!) })),
      customers: reached(b.product, b.id, new Set()) };
  });
  // what the plan expects to be left over when it expires
  const unused = rows.some((r) => r.expires_on && r.qty > EPS) ? computePlanBundle(ds).plan.nodes.flatMap((n) => { const qty = r3(n.buckets.reduce((t, b) => t + b.expiring, 0)); return qty > EPS ? [{ location: n.location, product: n.product, qty, value: round(qty * worth(n.location, n.product).value) }] : []; }) : [];
  return { as_of: day, currency: ds.settings?.currency ?? "INR", rows: rows.sort((a, b) => Number(b.qty > EPS) - Number(a.qty > EPS) || (a.expires_on ?? "9999").localeCompare(b.expires_on ?? "9999") || a.batch.localeCompare(b.batch)), unused };
}
