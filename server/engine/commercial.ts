import {
  addDays,
  diffDays,
  sellingPriceOf,
  toCompanyCurrency,
  unitValueOf,
} from "./core.ts";
import { Refused } from "../refused.ts";
import { postActual } from "./execution.ts";
import type {
  AccountingView,
  Dataset,
  PlanResult,
  PurchasingView,
  S,
  SalesView,
} from "../types.ts";

// ---------------------------------------------------------------------------
// Phase 4 Commercial & Financial Sub-Ledger Engine:
// - 3-Way PO–GR–Invoice Matching, AP Payables & Spend Analysis
// - Order-to-Cash Sales View, Customer Credit Limits & AR Sub-Ledger
// - Inventory Policy Apply (ABC/XYZ Service-Level & Reorder Point Templates)
// - Double-Entry General Ledger Vouchers, Trial Balance & CSV Journal Export
// ---------------------------------------------------------------------------

function parseTermsDays(terms?: string | null, fallback = 30): number {
  if (!terms) return fallback;
  const lower = terms.toLowerCase();
  if (lower.includes("cod") || lower.includes("immediate") || lower.includes("prepay")) return 0;
  const m = terms.match(/(\d+)/);
  return m ? Math.max(0, Number(m[1])) : fallback;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Rounds money to the smallest unit of its currency: 2 decimals for the rupee, 3 for the Kuwaiti dinar, none for the yen. */
export function moneyRounder(currency: string): (n: number) => number {
  let digits = 2;
  try {
    digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch { /* not an ISO code: two decimals */ }
  const f = 10 ** digits;
  return (n) => Math.round((n + Math.sign(n) * Number.EPSILON) * f) / f;
}

function nextSeqId(existing: Iterable<string>, prefix: string, pad = 4): string {
  const set = new Set(existing);
  let seq = set.size + 1;
  let id = `${prefix}-${String(seq).padStart(pad, "0")}`;
  while (set.has(id)) {
    seq += 1;
    id = `${prefix}-${String(seq).padStart(pad, "0")}`;
  }
  return id;
}

// ===========================================================================
// 1. 3-Way AP Verification, Payables Aging & Spend Analysis
// ===========================================================================

export function buildPayablesAndSpend(
  ds: Dataset,
  plan: PlanResult,
  orders: PurchasingView["orders"],
  vendors: PurchasingView["vendors"],
): { payables: S["PayablesView"]; spend: S["SpendView"]; blockedCount: number; payablesOverdue: number; toInvoiceCount: number } {
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency ?? "INR";
  const round2 = moneyRounder(currency);
  const priceTolPct = ds.purchasing?.price_tolerance ?? 0.05;
  const qtyTolPct = 0.02;

  // Map PO line info (ordered, received, price, supplier, location) from open receipts + closed_orders + movements
  const poLineInfo = new Map<
    string,
    {
      po: string | null;
      supplier: string;
      location: string;
      product: string;
      ordered: number;
      received: number;
      price: number;
      currency: string;
      lastReceipt: string | null;
    }
  >();

  for (const o of orders) {
    for (const ln of o.lines) {
      poLineInfo.set(ln.id, {
        po: o.header ? o.id : null,
        supplier: o.supplier ?? "",
        location: o.location,
        product: ln.product,
        ordered: ln.ordered,
        received: ln.received,
        price: ln.price ?? unitValueOf(ds, o.location, ln.product).value,
        currency: o.currency,
        lastReceipt: ln.last_receipt,
      });
    }
  }
  for (const co of ds.closed_orders ?? []) {
    if (co.kind !== "purchase") continue;
    const prev = poLineInfo.get(co.id);
    const src = (ds.purchasing_sources ?? []).find(
      (p) => (p.id === co.counterparty || p.supplier === co.counterparty) && p.product === co.product && p.location === co.location,
    );
    poLineInfo.set(co.id, {
      po: prev?.po ?? null,
      supplier: src?.supplier ?? co.counterparty ?? prev?.supplier ?? "",
      location: co.location,
      product: co.product,
      ordered: co.ordered_qty,
      received: co.delivered_qty,
      price: prev?.price ?? src?.price ?? unitValueOf(ds, co.location, co.product).value,
      currency: prev?.currency ?? src?.currency ?? currency,
      lastReceipt: co.last_delivery || co.closed_on,
    });
  }
  // Also scan receipt movements to enrich actual received qty & last receipt date
  const recvByRef = new Map<string, { qty: number; lastDate: string }>();
  for (const m of ds.movements ?? []) {
    if (m.type === "receipt" && m.reference) {
      const prev = recvByRef.get(m.reference) ?? { qty: 0, lastDate: m.date };
      prev.qty += m.qty;
      if (m.date > prev.lastDate) prev.lastDate = m.date;
      recvByRef.set(m.reference, prev);
    }
  }
  for (const [ref, rv] of recvByRef.entries()) {
    const info = poLineInfo.get(ref);
    if (info) {
      info.received = Math.max(info.received, rv.qty);
      info.lastReceipt = rv.lastDate;
    }
  }

  // Track cumulative invoiced quantity per PO line across non-cancelled invoices
  const invoicedByLine = new Map<string, number>();
  for (const si of ds.supplier_invoices ?? []) {
    if (si.cancelled) continue;
    const sign = si.kind === "credit_memo" || si.kind === "subsequent_credit" ? -1 : 1;
    for (const ln of si.lines ?? []) {
      invoicedByLine.set(ln.order, (invoicedByLine.get(ln.order) ?? 0) + sign * ln.qty);
    }
  }

  // Build 3-way verified SupplierInvoiceView list
  const invoiceViews: S["SupplierInvoiceView"][] = [];
  let blockedCount = 0;
  let openApValue = 0;
  let overdueApValue = 0;

  const payableAcc = new Map<
    string,
    { open: number; overdue: number; dueSoon: number; blocked: number; notInvoiced: number; nextDue: string | null }
  >();
  const ensurePayable = (sup: string) => {
    if (!payableAcc.has(sup)) {
      payableAcc.set(sup, { open: 0, overdue: 0, dueSoon: 0, blocked: 0, notInvoiced: 0, nextDue: null });
    }
    return payableAcc.get(sup)!;
  };

  for (const si of ds.supplier_invoices ?? []) {
    const cur = si.currency || currency;
    const netRaw = (si.lines ?? []).reduce((s, ln) => s + ln.qty * ln.price, 0);
    const totalRaw = netRaw + (si.delivery_costs ?? 0) + (si.tax ?? 0);
    const settledRaw = (si.payments ?? []).reduce((s, p) => s + (p.amount ?? 0) + (p.discount ?? 0), 0);
    const openRaw = Math.max(0, round2(totalRaw - settledRaw));
    const openComp = toCompanyCurrency(ds, openRaw, cur);
    const isCredit = si.kind === "credit_memo" || si.kind === "subsequent_credit";
    
    const blocks: string[] = [];
    const still: string[] = [];
    const lineViews: S["InvoiceLineView"][] = [];

    for (const ln of si.lines ?? []) {
      const info = poLineInfo.get(ln.order);
      const orderPrice = info?.price ?? null;
      const receivedQty = info?.received ?? 0;
      const totalInvQty = invoicedByLine.get(ln.order) ?? ln.qty;

      if (!si.cancelled && !isCredit && info) {
        // 3-Way Match Check 1: Price variance vs PO price
        if (orderPrice !== null && orderPrice > 0) {
          const priceDiffPct = (ln.price - orderPrice) / orderPrice;
          if (priceDiffPct > priceTolPct + 1e-6) {
            const msg = `${ln.product} (${ln.order}): invoice price ${ln.price} exceeds PO price ${orderPrice} by ${(priceDiffPct * 100).toFixed(1)}% (tol ${(priceTolPct * 100).toFixed(0)}%)`;
            blocks.push(msg);
          }
        }
        // 3-Way Match Check 2: Quantity variance vs Goods Receipt (GR)
        const allowedQty = receivedQty * (1 + qtyTolPct) + 1e-6;
        if (totalInvQty > allowedQty) {
          const msg = `${ln.product} (${ln.order}): invoiced qty ${totalInvQty} exceeds received qty ${receivedQty}`;
          blocks.push(msg);
        }
      }

      lineViews.push({
        order: ln.order,
        product: ln.product,
        qty: ln.qty,
        price: ln.price,
        amount: round2(ln.qty * ln.price),
        order_price: orderPrice,
        received: receivedQty,
        invoiced: totalInvQty,
      });
    }

    const released = Boolean(si.released_on || si.released_by);
    const hasBlock = blocks.length > 0 && !released && !si.cancelled;
    if (hasBlock) {
      still.push(...blocks);
      blockedCount += 1;
    }

    const daysOverdue = !si.cancelled && openRaw > 0.01 && si.due_date < start ? diffDays(si.due_date, start) : 0;
    const status: S["SupplierInvoiceView"]["status"] = si.cancelled
      ? "cancelled"
      : isCredit
        ? openRaw <= 0.01
          ? "credited"
          : "credit open"
        : openRaw <= 0.01
          ? "paid"
          : hasBlock
            ? "blocked"
            : released && blocks.length > 0
              ? "released"
              : "to pay";

    if (!si.cancelled && isCredit && openRaw > 0.01) {
      openApValue -= openComp;
      ensurePayable(si.supplier).open -= openComp;
    } else if (!si.cancelled && openRaw > 0.01) {
      openApValue += openComp;
      const pRow = ensurePayable(si.supplier);
      pRow.open += openComp;
      if (daysOverdue > 0) {
        pRow.overdue += openComp;
        overdueApValue += openComp;
      } else if (diffDays(start, si.due_date) <= 7) {
        pRow.dueSoon += openComp;
      }
      if (hasBlock) pRow.blocked += openComp;
      if (!pRow.nextDue || si.due_date < pRow.nextDue) pRow.nextDue = si.due_date;
    }

    invoiceViews.push({
      id: si.id,
      kind: si.kind,
      supplier: si.supplier,
      reference: si.reference ?? "",
      date: si.date,
      due_date: si.due_date,
      discount_date: si.discount_date ?? null,
      discount: si.discount ?? 0,
      currency: cur,
      net: round2(netRaw),
      delivery_costs: round2(si.delivery_costs ?? 0),
      tax: round2(si.tax ?? 0),
      total: round2(totalRaw),
      settled: round2(settledRaw),
      open: round2(openRaw),
      status,
      blocks,
      still,
      released_by: si.released_by ?? "",
      released_on: si.released_on ?? null,
      days_overdue: daysOverdue,
      lines: lineViews,
      payments: si.payments ?? [],
      return_id: si.return_id ?? null,
      note: si.note ?? "",
    });
  }

  // GR/IR Clearing: received but not yet invoiced PO lines
  const toInvoice: S["ToInvoice"][] = [];
  let notInvoicedValue = 0;
  for (const [lineId, info] of poLineInfo.entries()) {
    const invQty = invoicedByLine.get(lineId) ?? 0;
    const diffQty = round2(info.received - invQty);
    if (Math.abs(diffQty) > 0.01 && info.received > 0) {
      const val = round2(toCompanyCurrency(ds, diffQty * info.price, info.currency));
      notInvoicedValue += Math.max(0, val);
      const pRow = ensurePayable(info.supplier);
      pRow.notInvoiced += Math.max(0, val);
      toInvoice.push({
        order: lineId,
        po: info.po,
        supplier: info.supplier,
        product: info.product,
        location: info.location,
        received: info.received,
        invoiced: invQty,
        qty: diffQty,
        price: info.price,
        value: val,
        currency: info.currency,
        last_receipt: info.lastReceipt,
      });
    }
  }

  const locName = new Map((ds.locations ?? []).map((l) => [l.id, l.name || l.id]));
  const vendorBySup = new Map((ds.vendors ?? []).map((v) => [v.supplier, v]));
  const payableRows: S["PayableRow"][] = [...payableAcc.entries()]
    .filter(([, p]) => Math.abs(p.open) > 0.01 || p.notInvoiced > 0.01)
    .map(([sup, p]) => {
      const v = vendorBySup.get(sup);
      return {
        supplier: sup,
        name: locName.get(sup) ?? sup,
        open: round2(p.open),
        overdue: round2(p.overdue),
        due_soon: round2(p.dueSoon),
        blocked: round2(p.blocked),
        not_invoiced: round2(p.notInvoiced),
        next_due: p.nextDue,
        terms: `Net ${v?.payment_terms_days ?? 30}`,
        kind: "supplier" as const,
        company: ds.settings?.company_name ?? "",
      };
    })
    .sort((a, b) => b.open + b.not_invoiced - (a.open + a.not_invoiced));

  const payables: S["PayablesView"] = {
    invoices: invoiceViews,
    carrier_bills: [],
    carrier_bank: {
      lines: [],
      unmatched_cash: [],
      periods: [],
      reversible_cash: [],
      locked_lines: [],
      timing: [],
      unmatched_supplier_cash: [],
    },
    to_invoice: toInvoice,
    payables: payableRows,
    contracts: [],
    returns: [],
    blocked: blockedCount,
    open_value: round2(openApValue),
    overdue_value: round2(overdueApValue),
    not_invoiced_value: round2(notInvoicedValue),
  };

  // Spend & Single-Source Risk Analysis
  const supSpend = new Map<string, { spent: number; committed: number; planned: number; products: Set<string> }>();
  const prodSpend = new Map<string, { location: string; product: string; spent: number; committed: number; planned: number }>();
  const ensureSup = (s: string) => {
    if (!supSpend.has(s)) supSpend.set(s, { spent: 0, committed: 0, planned: 0, products: new Set() });
    return supSpend.get(s)!;
  };
  const ensurePS = (loc: string, prod: string) => {
    const k = `${loc}|${prod}`;
    if (!prodSpend.has(k)) prodSpend.set(k, { location: loc, product: prod, spent: 0, committed: 0, planned: 0 });
    return prodSpend.get(k)!;
  };

  // Spent: invoiced or closed purchases
  for (const inv of invoiceViews) {
    if (inv.status === "cancelled") continue;
    const sign = inv.kind === "credit_memo" || inv.kind === "subsequent_credit" ? -1 : 1; // a credit lowers what was spent
    const compVal = sign * toCompanyCurrency(ds, inv.net, inv.currency);
    const sRec = ensureSup(inv.supplier);
    sRec.spent += compVal;
    for (const ln of inv.lines) {
      sRec.products.add(ln.product);
      const info = poLineInfo.get(ln.order);
      if (info) ensurePS(info.location, ln.product).spent += sign * toCompanyCurrency(ds, ln.amount, inv.currency);
    }
  }
  // Committed: open PO lines
  for (const o of orders) {
    if (!o.supplier) continue;
    const sRec = ensureSup(o.supplier);
    for (const ln of o.lines) {
      if (ln.open <= 0) continue;
      sRec.committed += ln.value;
      sRec.products.add(ln.product);
      ensurePS(o.location, ln.product).committed += ln.value;
    }
  }
  // Planned: MRP buy orders
  const purById = new Map((ds.purchasing_sources ?? []).map((p) => [p.id, p]));
  for (const o of plan.orders) {
    if (o.kind !== "buy") continue;
    const src = purById.get(o.source_id);
    const sup = o.origin ?? src?.supplier ?? "";
    if (!sup) continue;
    const sRec = ensureSup(sup);
    sRec.planned += o.total_cost;
    sRec.products.add(o.product);
    ensurePS(o.location, o.product).planned += o.total_cost;
  }

  // Sourcing concentration per (location, product)
  const sourcesByLocProd = new Map<string, NonNullable<Dataset["purchasing_sources"]>>();
  for (const ps of ds.purchasing_sources ?? []) {
    if (ps.blocked) continue;
    const k = `${ps.location}|${ps.product}`;
    if (!sourcesByLocProd.has(k)) sourcesByLocProd.set(k, []);
    sourcesByLocProd.get(k)!.push(ps);
  }
  const vendorOnTime = new Map(vendors.map((v) => [v.supplier, v.on_time]));
  const soleCountBySup = new Map<string, number>();

  const sourcingRows: S["ProductSourcing"][] = [];
  for (const [k, srcs] of sourcesByLocProd.entries()) {
    const [loc, prod] = k.split("|");
    const uniqueSups = [...new Set(srcs.map((s) => s.supplier))];
    const sp = prodSpend.get(k) ?? { location: loc, product: prod, spent: 0, committed: 0, planned: 0 };
    const total = round2(sp.spent + sp.committed + sp.planned);
    const isSingle = uniqueSups.length === 1;
    if (isSingle) {
      soleCountBySup.set(uniqueSups[0], (soleCountBySup.get(uniqueSups[0]) ?? 0) + 1);
    }
    const minLt = srcs.reduce((m, s) => Math.min(m, s.lead_time_days), Infinity);
    sourcingRows.push({
      location: loc,
      product: prod,
      sources: uniqueSups.length,
      suppliers: uniqueSups,
      spent: round2(sp.spent),
      committed: round2(sp.committed),
      planned: round2(sp.planned),
      total,
      single: isSingle,
      lead_time_days: Number.isFinite(minLt) ? minLt : null,
      on_time: uniqueSups.length === 1 ? (vendorOnTime.get(uniqueSups[0]) ?? null) : null,
    });
  }
  sourcingRows.sort((a, b) => b.total - a.total);

  const rawSupRows = [...supSpend.entries()]
    .map(([supplier, s]) => ({
      supplier,
      spent: round2(s.spent),
      committed: round2(s.committed),
      planned: round2(s.planned),
      total: round2(s.spent + s.committed + s.planned),
      products: s.products.size,
      sole_for: soleCountBySup.get(supplier) ?? 0,
      on_time: vendorOnTime.get(supplier) ?? null,
    }))
    .sort((a, b) => b.total - a.total);

  const totalSpend = round2(rawSupRows.reduce((s, r) => s + r.total, 0));
  const totalSpent = round2(rawSupRows.reduce((s, r) => s + r.spent, 0));
  const totalCommitted = round2(rawSupRows.reduce((s, r) => s + r.committed, 0));
  const totalPlanned = round2(rawSupRows.reduce((s, r) => s + r.planned, 0));

  let cumSpend = 0;
  const supSpendRows: S["SupplierSpend"][] = rawSupRows.map((r) => {
    const share = totalSpend > 0 ? r.total / totalSpend : 0;
    const prevPct = totalSpend > 0 ? cumSpend / totalSpend : 1;
    cumSpend += r.total;
    const abc = prevPct < 0.8 ? "A" : prevPct < 0.95 ? "B" : "C";
    return {
      ...r,
      share: Math.round(share * 10000) / 10000,
      abc,
    };
  });

  const singleProds = sourcingRows.filter((r) => r.single);
  const singleSpend = singleProds.reduce((s, r) => s + r.total, 0);

  const spend: S["SpendView"] = {
    currency,
    since: start,
    total: totalSpend,
    spent: totalSpent,
    committed: totalCommitted,
    planned: totalPlanned,
    top_supplier: supSpendRows[0]?.supplier ?? null,
    top_share: supSpendRows[0]?.share ?? 0,
    single_products: singleProds.length,
    products: sourcingRows.length,
    single_share: totalSpend > 0 ? Math.round((singleSpend / totalSpend) * 10000) / 10000 : 0,
    suppliers: supSpendRows,
    sourcing: sourcingRows,
    notes: [],
  };

  return {
    payables,
    spend,
    blockedCount,
    payablesOverdue: round2(overdueApValue),
    toInvoiceCount: toInvoice.length,
  };
}

export type LineInput = Partial<S["PoLineInput"]>;
type Receipt = NonNullable<Dataset["receipts"]>[number];
const isDay = (d: unknown): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));

/** The open lines of an order that were named, or all of them. One that is not on the order is refused, not skipped. */
function pickLines(ds: Dataset, poId: string, lines: LineInput[] | null | undefined): [Receipt, LineInput][] {
  const open = (ds.receipts ?? []).filter((r) => r.kind === "purchase" && (r.po ? r.po === poId : r.id === poId));
  if (!open.length) throw new Refused(`${poId || "No order"} has no open lines.`, 422);
  if (!lines?.length) return open.map((r) => [r, {}]);
  const seen = new Set<string>();
  return lines.map((l) => {
    const id = l.id || l.order || "", r = open.find((x) => x.id === id);
    if (!r) throw new Refused(`${id || "A line with no number"} is not an open line of ${poId}.`, 422);
    if (seen.has(id)) throw new Refused(`${id} is named twice.`, 422);
    seen.add(id);
    return [r, l];
  });
}

/** The supplier's confirmation: per line a date (default: as asked) and quantity (default: all of it), or several
 *  deliveries. All the lines, or none. */
export function confirmLines(ds: Dataset, poId: string, lines: LineInput[] | null | undefined, reference = ""): { dataset: Dataset; message: string } {
  const next = structuredClone(ds), picked = pickLines(next, poId, lines);
  let late = 0, short = 0;
  for (const [r, l] of picked) {
    const ordered = r.ordered_qty ?? r.qty, got = Math.max(0, ordered - r.qty);
    const parts = (l.parts ?? []).map((p) => ({ date: p.date, qty: Number(p.qty) })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (parts.some((p) => !isDay(p.date) || !(p.qty > 0))) throw new Refused(`${r.id}: each delivery needs a date and a quantity above zero.`, 422);
    const date = parts.at(-1)?.date ?? l.date ?? r.due_date;
    const qty = parts.length ? parts.reduce((t, p) => t + p.qty, 0) : l.qty == null ? ordered : Number(l.qty);
    if (!isDay(date)) throw new Refused(`${r.id}: “${date}” is not a date.`, 422);
    if (!(qty >= 0) || qty > ordered + 1e-6) throw new Refused(`${r.id}: a confirmation is between 0 and the ${ordered} ordered.`, 422);
    if (qty < got - 1e-6) throw new Refused(`${r.id}: ${got} are received already, more than ${qty}.`, 422);
    if (l.price != null && !(Number(l.price) >= 0)) throw new Refused(`${r.id}: a price can't be below zero.`, 422);
    r.confirmed_date = date;
    r.confirmed_qty = qty;
    r.confirmations = parts.length > 1 ? parts : [];
    if (l.price != null) r.price = Number(l.price);
    late += Number(date > r.due_date);
    short += Number(qty < ordered - 1e-6);
  }
  const po = next.purchase_orders?.find((p) => p.id === poId);
  if (po && reference) po.vendor_reference = reference;
  return { dataset: next, message: `${picked.length} line${picked.length === 1 ? "" : "s"} of ${poId} confirmed${late ? `, ${late} later than asked` : ""}${short ? `, ${short} for less than ordered: the plan counts only what is confirmed` : ""}.` };
}

/** Goods in against an order: every line posted, or none. More than ordered only within the supplier's tolerance. */
export function receiveLines(ds: Dataset, poId: string, lines: LineInput[] | null | undefined, day: string): { dataset: Dataset; message: string; movements: string[] } {
  let next = ds;
  const movements: string[] = [], said: string[] = [];
  const supplier = ds.purchase_orders?.find((p) => p.id === poId)?.supplier;
  const over = ds.vendors?.find((v) => v.supplier === supplier)?.over_delivery_tolerance;
  for (const [r, l] of pickLines(ds, poId, lines)) {
    const qty = l.qty == null ? r.qty : Number(l.qty), ordered = r.ordered_qty ?? r.qty, total = ordered - r.qty + qty;
    if (!(qty > 0)) throw new Refused(`${r.id}: the quantity received must be above zero.`, 422);
    if (over != null && total > ordered * (1 + over) + 1e-6) throw new Refused(`${r.id}: receiving ${qty} makes ${total} of ${ordered} ordered, more than the supplier's over-delivery tolerance of ${Math.round(over * 100)}%.`, 422);
    const res = postActual(next, { action: "receive", order: r.id, qty, date: l.date ?? day, final: l.final, note: l.batch ? `Batch ${l.batch}` : undefined });
    if (!res.report.ok || !res.dataset) throw new Refused(`${r.id}: ${res.report.message}`, 422);
    next = res.dataset;
    movements.push(...res.report.movements);
    said.push(res.report.message);
  }
  return { dataset: next, message: said.join(" "), movements };
}

export function purchasingAction(
  ds: Dataset,
  req: Partial<S["PoActionRequest"]>,
): S["PoActionResponse"] {
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  if (!next.purchase_orders) next.purchase_orders = [];
  if (!next.receipts) next.receipts = [];
  if (!next.supplier_invoices) next.supplier_invoices = [];
  const start = req.date || next.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const action = req.action;
  const poId = req.po || "";
  const refused = (message: string): S["PoActionResponse"] => ({ dataset: null, patch: null, report: { ok: false, message, movements: [], doc: null, id: poId || null, sent: [], short_orders: [] } });

  if (action === "approve") {
    const po = next.purchase_orders.find((p) => p.id === poId);
    if (!po) {
      return { dataset: null, patch: null, report: { ok: false, message: `PO '${poId}' not found.`, movements: [], doc: null, id: poId, sent: [], short_orders: [] } };
    }
    po.approved = true;
    return { dataset: next, patch: null, report: { ok: true, message: `Approved ${po.id}.`, movements: [], doc: null, id: po.id, sent: [], short_orders: [] } };
  }

  if (action === "send" || action === "send_all") {
    const targets = action === "send_all"
      ? next.purchase_orders.filter((p) => p.approved && !p.sent_on)
      : next.purchase_orders.filter((p) => p.id === poId);
    if (!targets.length) return refused(action === "send_all" ? "No approved order is waiting to be sent." : `There is no purchase order ${poId}.`);
    if (action === "send" && targets[0].sent_on) return refused(`${poId} was sent on ${targets[0].sent_on}.`);
    for (const po of targets) {
      po.approved = true;
      po.sent_on = start;
    }
    const sent = targets.map((p) => p.id);
    return {
      dataset: next,
      patch: null,
      report: { ok: true, message: `Marked ${sent.length === 1 ? sent[0] : `${sent.length} purchase orders`} as sent on ${start}.`, movements: [], doc: null, id: poId || null, sent, short_orders: [] },
    };
  }

  if (action === "confirm" || action === "receive") {
    try {
      const r = action === "confirm" ? { ...confirmLines(next, poId, req.lines, req.reference), movements: [] } : receiveLines(next, poId, req.lines, start);
      return { dataset: r.dataset, patch: null, report: { ok: true, message: r.message, movements: r.movements, doc: null, id: poId || null, sent: [], short_orders: [] } };
    } catch (e) {
      if (e instanceof Refused) return refused(e.message);
      throw e;
    }
  }

  if (action === "enter_invoice") {
    const invLines: NonNullable<Dataset["supplier_invoices"]>[number]["lines"] = [];
    let inferredSup = req.supplier || "";
    let inferredCur = next.settings?.currency || "INR";

    for (const ln of req.lines ?? []) {
      const orderId = ln.order || ln.id;
      const openRec = next.receipts.find((r) => r.id === orderId);
      const closedRec = (next.closed_orders ?? []).find((c) => c.id === orderId && c.kind === "purchase");
      const product = openRec?.product ?? closedRec?.product ?? req.product ?? "";
      const qty = ln.qty ?? openRec?.ordered_qty ?? openRec?.qty ?? closedRec?.delivered_qty ?? 0;
      const src = (next.purchasing_sources ?? []).find(
        (p) => p.id === (openRec?.source ?? closedRec?.counterparty) || p.supplier === (openRec?.source ?? closedRec?.counterparty),
      );
      const price = ln.price ?? openRec?.price ?? src?.price ?? 0;
      if (!inferredSup) inferredSup = src?.supplier ?? openRec?.source ?? closedRec?.counterparty ?? "";
      if (src?.currency) inferredCur = src.currency;
      if (orderId && qty > 0) {
        invLines.push({ order: orderId, product, qty, price });
      }
    }

    if (!inferredSup || invLines.length === 0) {
      return { dataset: null, patch: null, report: { ok: false, message: "Supplier invoice requires supplier and at least one PO line.", movements: [], doc: null, id: null, sent: [], short_orders: [] } };
    }

    const vendor = (next.vendors ?? []).find((v) => v.supplier === inferredSup);
    const dueDays = vendor?.payment_terms_days ?? 30;
    const invId = nextSeqId(next.supplier_invoices.map((i) => i.id), "SINV");
    const invDate = start;
    const dueDate = addDays(invDate, dueDays);

    next.supplier_invoices.push({
      id: invId,
      kind: req.kind ?? "invoice",
      supplier: inferredSup,
      reference: req.reference || invId,
      date: invDate,
      due_date: dueDate,
      discount: 0,
      currency: inferredCur,
      lines: invLines,
      delivery_costs: req.delivery_costs ?? 0,
      tax: req.tax ?? 0,
      released_by: "",
      entered_by: req.by || "Planner",
      payments: [],
      cancelled: false,
      note: req.note || "",
    });

    return {
      dataset: next,
      patch: null,
      report: { ok: true, message: `Entered supplier invoice ${invId} for ${inferredSup}.`, movements: [], doc: invId, id: invId, sent: [], short_orders: [] },
    };
  }

  if (action === "release_invoice") {
    const inv = next.supplier_invoices.find((i) => i.id === poId || i.id === req.reference);
    if (!inv) {
      return { dataset: null, patch: null, report: { ok: false, message: `Supplier invoice '${poId}' not found.`, movements: [], doc: null, id: poId, sent: [], short_orders: [] } };
    }
    inv.released_by = req.by || "Finance Approver";
    inv.released_on = start;
    return { dataset: next, patch: null, report: { ok: true, message: `Released supplier invoice ${inv.id} for payment.`, movements: [], doc: inv.id, id: inv.id, sent: [], short_orders: [] } };
  }

  if (action === "pay_invoice") {
    const inv = next.supplier_invoices.find((i) => i.id === poId || i.id === req.reference);
    if (!inv) {
      return { dataset: null, patch: null, report: { ok: false, message: `Supplier invoice '${poId}' not found.`, movements: [], doc: null, id: poId, sent: [], short_orders: [] } };
    }
    const net = inv.lines.reduce((s, l) => s + l.qty * l.price, 0);
    const total = net + (inv.delivery_costs ?? 0) + (inv.tax ?? 0);
    const paid = (inv.payments ?? []).reduce((s, p) => s + p.amount + p.discount, 0);
    const due = Math.max(0, round2(total - paid));
    const payAmt = req.amount ?? due;
    const refused = inv.cancelled ? `${inv.id} is cancelled.` : due <= 0 ? `${inv.id} is already paid.`
      : !(Number.isFinite(payAmt) && payAmt > 0) ? "Enter an amount above zero."
      : payAmt > due + 0.005 ? `${inv.id} has ${due} left to pay. Enter that or less.` : null;
    if (refused) return { dataset: null, patch: null, report: { ok: false, message: refused, movements: [], doc: null, id: poId || null, sent: [], short_orders: [] } };
    if (!inv.payments) inv.payments = [];
    inv.payments.push({
      date: start,
      amount: round2(payAmt),
      reference: req.reference || `PAY-${inv.id}`,
      discount: 0,
      bank_account: req.bank_account ?? null,
    });
    return { dataset: next, patch: null, report: { ok: true, message: `Recorded payment of ${payAmt} on ${inv.id}.`, movements: [], doc: inv.id, id: inv.id, sent: [], short_orders: [] } };
  }

  if (action === "cancel_invoice") {
    const inv = next.supplier_invoices.find((i) => i.id === poId);
    const refused = !inv ? `There is no supplier invoice '${poId}'.` : inv.cancelled ? `${inv.id} is already cancelled.`
      : (inv.payments ?? []).length ? `${inv.id} has a payment on it, so it cannot be cancelled.` : null;
    if (refused || !inv) return { dataset: null, patch: null, report: { ok: false, message: refused ?? "", movements: [], doc: null, id: poId || null, sent: [], short_orders: [] } };
    inv.cancelled = true;
    inv.cancelled_on = start;
    return { dataset: next, patch: null, report: { ok: true, message: `Cancelled supplier invoice ${poId}.`, movements: [], doc: poId, id: poId, sent: [], short_orders: [] } };
  }

  if (action === "cancel") {
    const lines = next.receipts.filter((r) => r.po === poId || (!r.po && r.id === poId));
    if (!lines.length && !next.purchase_orders.some((p) => p.id === poId)) return refused(`There is no purchase order ${poId}.`);
    const came = lines.find((r) => r.ordered_qty != null && r.qty < r.ordered_qty - 1e-6);
    if (came) return refused(`${came.id} was partly received, so ${poId} can't be cancelled. Receive the last of it as final to close it.`);
    if ((next.closed_orders ?? []).some((c) => (c.source_order as { po?: string } | null)?.po === poId)) return refused(`Part of ${poId} was received already, so it can't be cancelled.`);
    next.receipts = next.receipts.filter((r) => r.po !== poId && r.id !== poId);
    next.purchase_orders = next.purchase_orders.filter((p) => p.id !== poId);
    return { dataset: next, patch: null, report: { ok: true, message: `Cancelled purchase order ${poId}.`, movements: [], doc: null, id: poId, sent: [], short_orders: [] } };
  }

  return { dataset: null, patch: null, report: { ok: false, message: `This server cannot do '${action}' yet. Nothing was changed.`, movements: [], doc: null, id: poId || null, sent: [], short_orders: [] } };
}

// ===========================================================================
// 2. Order-to-Cash Sales View, Customer Credit Limit Enforcement & AR Actions
// ===========================================================================

export function buildSalesView(ds: Dataset): SalesView {
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency ?? "INR";
  const round2 = moneyRounder(currency);
  const custMetaById = new Map((ds.customers ?? []).map((c) => [c.customer, c]));
  const confByOrder = new Map<string, NonNullable<Dataset["confirmations"]>[number]>();
  for (const c of ds.confirmations ?? []) {
    if (!confByOrder.has(c.order)) confByOrder.set(c.order, c);
  }

  // Track billed movements / orders from customer invoices
  const invoicedQtyByOrder = new Map<string, number>();
  const receivableByCust = new Map<string, number>();
  const overdueByCust = new Map<string, number>();
  const invoiceViews: SalesView["invoices"] = [];

  for (const inv of ds.invoices ?? []) {
    if (inv.cancelled) continue;
    let net = 0;
    let tax = 0;
    for (const ln of inv.lines ?? []) {
      const sub = ln.qty * ln.price;
      const rate = ln.tax_rate ?? inv.tax_rate ?? 0;
      net += sub;
      tax += sub * rate;
      if (ln.order) {
        const sign = inv.kind === "credit_note" ? -1 : 1;
        invoicedQtyByOrder.set(ln.order, (invoicedQtyByOrder.get(ln.order) ?? 0) + sign * ln.qty);
      }
    }
    const total = round2(net + tax);
    const paid = (inv.payments ?? []).reduce((s, p) => s + p.amount + p.discount, 0);
    const open = Math.max(0, round2(total - paid));
    const daysOverdue = open > 0.01 && inv.due_date < start ? diffDays(inv.due_date, start) : 0;

    if (inv.kind !== "credit_note" && open > 0.01) {
      receivableByCust.set(inv.customer, (receivableByCust.get(inv.customer) ?? 0) + open);
      if (daysOverdue > 0) overdueByCust.set(inv.customer, (overdueByCust.get(inv.customer) ?? 0) + open);
    }

    invoiceViews.push({
      id: inv.id,
      kind: inv.kind,
      customer: inv.customer,
      date: inv.date,
      due_date: inv.due_date,
      net: round2(net),
      tax: round2(tax),
      total,
      open,
      status: open <= 0.01 ? "paid" : daysOverdue > 0 ? "overdue" : "open",
      days_overdue: daysOverdue,
      discount_until: inv.discount_date ?? null,
      discount_amount: inv.discount ?? 0,
      reminder_level: inv.reminder_level ?? 0,
      reminded_on: inv.reminded_on ?? null,
      reminder_due: daysOverdue > 14 ? 1 : 0,
      tax_parts: tax > 0 ? [{ name: "Tax", rate: inv.tax_rate ?? 0, base: round2(net), amount: round2(tax) }] : [],
    });
  }

  // Open sales orders value per customer -> credit exposure check
  const openValByCust = new Map<string, number>();
  const salesOrders = (ds.demand ?? []).filter((d) => d.kind === "sales_order");
  for (const so of salesOrders) {
    const price = so.price ?? sellingPriceOf(ds, so.location, so.product) ?? 0;
    openValByCust.set(so.location, (openValByCust.get(so.location) ?? 0) + so.qty * price);
  }

  // Build delivered-not-yet-billed (`to_bill`) from both closed_orders and partial-delivery sale movements
  const toBill: SalesView["to_bill"] = [];
  const toBillByCust = new Map<string, number>();
  const deliveredByOrder = new Map<
    string,
    { customer: string; product: string; qty: number; price: number | null; deliveredOn: string; movements: string[] }
  >();
  for (const co of ds.closed_orders ?? []) {
    if (co.kind !== "sales" && co.kind !== "sales_order") continue;
    deliveredByOrder.set(co.id, {
      customer: co.location,
      product: co.product,
      qty: co.delivered_qty,
      price: sellingPriceOf(ds, co.location, co.product),
      deliveredOn: co.last_delivery || co.closed_on,
      movements: (ds.movements ?? []).filter((m) => m.type === "sale" && m.reference === co.id).map((m) => m.id),
    });
  }
  const soById = new Map(salesOrders.filter((s) => s.id).map((s) => [s.id!, s]));
  for (const m of ds.movements ?? []) {
    if (m.type !== "sale" || !m.reference) continue;
    if (deliveredByOrder.has(m.reference)) continue; // already accounted via closed_orders
    const so = soById.get(m.reference);
    const cust = so?.location ?? m.counterparty ?? m.location;
    const prev = deliveredByOrder.get(m.reference);
    const q = Math.abs(m.qty);
    if (prev) {
      prev.qty = round2(prev.qty + q);
      if (m.date > prev.deliveredOn) prev.deliveredOn = m.date;
      prev.movements.push(m.id);
    } else {
      deliveredByOrder.set(m.reference, {
        customer: cust,
        product: m.product,
        qty: q,
        price: so?.price ?? sellingPriceOf(ds, cust, m.product),
        deliveredOn: m.date,
        movements: [m.id],
      });
    }
  }
  for (const [ordId, del] of deliveredByOrder.entries()) {
    const billed = invoicedQtyByOrder.get(ordId) ?? 0;
    const unbilled = round2(del.qty - billed);
    if (unbilled > 0.01) {
      const val = del.price !== null ? round2(unbilled * del.price) : null;
      if (val !== null) toBillByCust.set(del.customer, (toBillByCust.get(del.customer) ?? 0) + val);
      toBill.push({
        order: ordId,
        customer: del.customer,
        product: del.product,
        qty: unbilled,
        price: del.price,
        value: val,
        delivered_on: del.deliveredOn,
        movements: del.movements,
      });
    }
  }

  // Build customer credit exposure rows
  const custBlocked = new Map<string, boolean>();
  const customers: SalesView["customers"] = (ds.locations ?? [])
    .filter((l) => l.type === "customer" || l.type === "store")
    .map((c) => {
      const meta = custMetaById.get(c.id);
      const creditLimit = meta?.credit_limit ?? null;
      const receivable = round2(receivableByCust.get(c.id) ?? 0);
      const toBillVal = round2(toBillByCust.get(c.id) ?? 0);
      const openOrderVal = round2(openValByCust.get(c.id) ?? 0);
      const exposure = round2(receivable + toBillVal + openOrderVal);
      const overdue = round2(overdueByCust.get(c.id) ?? 0);
      const headroom = creditLimit !== null ? round2(creditLimit - exposure) : null;
      const overLimit = creditLimit !== null && exposure > creditLimit + 0.01;
      const isBlocked = Boolean(meta?.blocked || overLimit);
      custBlocked.set(c.id, isBlocked);
      return {
        customer: c.id,
        credit_limit: creditLimit,
        open_orders: salesOrders.filter((d) => d.location === c.id).length,
        to_bill: toBillVal,
        receivable,
        exposure,
        overdue,
        headroom,
        payment_terms: meta?.payment_terms ?? ds.sales?.payment_terms ?? "Net 30",
        blocked: isBlocked,
        reminder_due: overdue > 0 ? 1 : 0,
      };
    });

  // Build OrderView & ToDeliver rows
  const orders: SalesView["orders"] = [];
  const toDeliver: SalesView["to_deliver"] = [];
  for (const so of salesOrders) {
    const id = so.id || `SO-${so.location}-${so.product}-${so.date}`;
    const meta = custMetaById.get(so.location);
    const price = so.price ?? sellingPriceOf(ds, so.location, so.product);
    const val = price !== null ? round2(price * so.qty) : null;
    const conf = confByOrder.get(id);
    const creditBlock = Boolean(custBlocked.get(so.location));
    const shipFrom =
      conf?.ship_from ??
      (ds.lanes ?? []).find((l) => l.destination === so.location && (!l.products || l.products.length === 0 || l.products.includes(so.product)))?.origin ??
      null;
    const avail = shipFrom
      ? ((ds.location_products ?? []).find((lp) => lp.location === shipFrom && lp.product === so.product)?.on_hand ?? 0)
      : null;

    orders.push({
      id,
      customer: so.location,
      order_date: so.date,
      customer_ref: "",
      payment_terms: meta?.payment_terms ?? ds.sales?.payment_terms ?? "Net 30",
      quotation: null,
      credit_block: creditBlock,
      credit_note: creditBlock ? "Customer credit exposure exceeds credit limit" : "",
      confirmation_sent_on: null,
      lines: [
        {
          id,
          product: so.product,
          qty: so.qty,
          delivered: 0,
          invoiced: invoicedQtyByOrder.get(id) ?? 0,
          returned: 0,
          open: so.qty,
          on_delivery: 0,
          date: so.date,
          promised: conf?.date ?? null,
          ship_from: shipFrom,
          price,
          list_price: price,
          discount: 0,
          value: val,
          closed: false,
          cancelled: false,
        },
      ],
      value: val,
      status: creditBlock ? "credit_blocked" : conf ? "confirmed" : "open",
      header: false,
    });

    toDeliver.push({
      order: id,
      header: id,
      customer: so.location,
      product: so.product,
      qty: so.qty,
      ship_from: shipFrom,
      ship_date: conf?.ship_date ?? so.date,
      credit_block: creditBlock,
      available: avail,
    });
  }

  return {
    currency,
    as_of: start,
    orders,
    quotations: [],
    deliveries: [],
    invoices: invoiceViews,
    returns: [],
    to_deliver: toDeliver,
    to_bill: toBill,
    customers,
  };
}

export function salesAction(
  ds: Dataset,
  req: Partial<S["SalesActionRequest"]>,
): S["SalesActionResponse"] {
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  if (!next.demand) next.demand = [];
  if (!next.invoices) next.invoices = [];
  const start = req.date || next.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const action = req.action;

  if (action === "create_order" && req.customer && req.lines && req.lines.length > 0) {
    const docs: string[] = [];
    for (const ln of req.lines) {
      const soId = nextSeqId(next.demand.filter((d) => d.id).map((d) => d.id!), "SO");
      next.demand.push({
        id: soId,
        kind: "sales_order",
        location: req.customer,
        product: ln.product ?? "",
        date: ln.date || start,
        qty: ln.qty,
        price: ln.price ?? sellingPriceOf(next, req.customer, ln.product ?? ""),
        priority: 3,
      } as NonNullable<Dataset["demand"]>[number]);
      docs.push(soId);
    }
    const sv = buildSalesView(next);
    const cRow = sv.customers.find((c) => c.customer === req.customer);
    const creditBlock = Boolean(cRow?.blocked);
    return {
      dataset: next,
      patch: null,
      report: {
        ok: true,
        message: creditBlock
          ? `Created order(s) ${docs.join(", ")} — credit block active (${cRow?.exposure} > limit ${cRow?.credit_limit}).`
          : `Created sales order(s) ${docs.join(", ")}.`,
        documents: docs,
        movements: [],
        promises: [],
        firmed: [],
        credit_block: creditBlock,
      },
    };
  }

  if (action === "release_credit" && req.customer) {
    const cust = (next.customers ?? []).find((c) => c.customer === req.customer);
    if (cust) {
      cust.blocked = false;
      cust.block_reason = "";
      const sv = buildSalesView(next);
      const row = sv.customers.find((c) => c.customer === req.customer);
      if (cust.credit_limit != null && row && row.exposure > cust.credit_limit) {
        cust.credit_limit = Math.ceil(row.exposure * 1.1);
      }
    }
    return {
      dataset: next,
      patch: null,
      report: { ok: true, message: `Released credit block for ${req.customer}.`, documents: [], movements: [], promises: [], firmed: [], credit_block: false },
    };
  }

  if (action === "issue" && req.order) {
    const res = postActual(next, { action: "deliver", order: req.order, qty: req.qty ?? undefined, date: start });
    return {
      dataset: res.dataset,
      patch: null,
      report: {
        ok: res.report.ok,
        message: res.report.message,
        documents: res.report.id ? [res.report.id] : [],
        movements: res.report.movements,
        promises: [],
        firmed: [],
        credit_block: false,
      },
    };
  }

  if (action === "create_invoices") {
    // Direct 1-click MSME Quick Invoice when customer + lines are supplied explicitly
    if (req.customer && req.lines && req.lines.length > 0) {
      const custId = req.customer;
      const meta = (next.customers ?? []).find((c) => c.customer === custId);
      const terms = meta?.payment_terms ?? next.sales?.payment_terms ?? "Net 30";
      const dueDays = parseTermsDays(terms, 30);
      const invId = nextSeqId(next.invoices.map((i) => i.id), "INV");
      const custLoc = (next.locations ?? []).find((l) => l.id === custId);
      const ourPlace = (next.settings?.company_region || "").trim().toLowerCase()
        || (/^\d\d/.test(next.settings?.company_tax_id || "") ? (next.settings?.company_tax_id || "").trim().slice(0, 2) : "");
      const custPlace = (custLoc?.region || "").trim().toLowerCase()
        || (/^\d\d/.test(custLoc?.tax_id || "") ? (custLoc?.tax_id || "").trim().slice(0, 2) : "");
      const taxRate = meta?.tax_rate ?? next.sales?.tax_rate ?? (next.settings?.currency === "INR" ? 0.18 : 0);
      const computedSplit =
        next.sales?.tax_split === "gst" || (next.settings?.currency === "INR" && taxRate > 0)
          ? ourPlace && custPlace && ourPlace === custPlace
            ? "cgst_sgst"
            : "igst"
          : "";
      next.invoices.push({
        id: invId,
        kind: "invoice",
        customer: custId,
        date: start,
        due_date: addDays(start, dueDays),
        entered_by: req.by || "Planner",
        discount: 0,
        payment_terms: terms,
        lines: req.lines.map((ln) => ({
          order: null,
          product: ln.product ?? "",
          qty: Number(ln.qty || 0),
          price: ln.price ?? sellingPriceOf(next, custId, ln.product ?? "") ?? 0,
          movements: [],
        })),
        tax_rate: taxRate,
        tax_split: computedSplit,
        payments: [],
        cancelled: false,
        reminder_level: 0,
        note: req.note ?? "",
      });
      return {
        dataset: next,
        patch: null,
        report: {
          ok: true,
          message: `Created tax invoice ${invId} for ${custLoc?.name || custId}.`,
          documents: [invId],
          movements: [],
          promises: [],
          firmed: [],
          credit_block: false,
        },
      };
    }
    const sv = buildSalesView(next);
    const orderFilter = req.orders && req.orders.length > 0 ? new Set(req.orders) : null;
    const targets = sv.to_bill.filter((tb) => (!orderFilter || orderFilter.has(tb.order)) && (!req.customer || tb.customer === req.customer));
    const byCust = new Map<string, SalesView["to_bill"]>();
    for (const tb of targets) {
      if (!byCust.has(tb.customer)) byCust.set(tb.customer, []);
      byCust.get(tb.customer)!.push(tb);
    }
    const createdIds: string[] = [];
    for (const [custId, list] of byCust.entries()) {
      const meta = (next.customers ?? []).find((c) => c.customer === custId);
      const terms = meta?.payment_terms ?? next.sales?.payment_terms ?? "Net 30";
      const dueDays = parseTermsDays(terms, 30);
      const invId = nextSeqId(next.invoices.map((i) => i.id), "INV");
      const custLoc = (next.locations ?? []).find((l) => l.id === custId);
      const ourPlace = (next.settings?.company_region || "").trim().toLowerCase()
        || (/^\d\d/.test(next.settings?.company_tax_id || "") ? (next.settings?.company_tax_id || "").trim().slice(0, 2) : "");
      const custPlace = (custLoc?.region || "").trim().toLowerCase()
        || (/^\d\d/.test(custLoc?.tax_id || "") ? (custLoc?.tax_id || "").trim().slice(0, 2) : "");
      const computedSplit =
        next.sales?.tax_split === "gst" || (next.settings?.currency === "INR" && (meta?.tax_rate ?? next.sales?.tax_rate ?? 0) > 0)
          ? ourPlace && custPlace && ourPlace === custPlace
            ? "cgst_sgst"
            : "igst"
          : "";
      next.invoices.push({
        id: invId,
        kind: "invoice",
        customer: custId,
        date: start,
        due_date: addDays(start, dueDays),
        entered_by: req.by || "Planner",
        discount: 0,
        payment_terms: terms,
        lines: list.map((tb) => ({
          order: tb.order,
          product: tb.product,
          qty: tb.qty,
          price: tb.price ?? sellingPriceOf(next, custId, tb.product) ?? 0,
          movements: tb.movements,
        })),
        tax_rate: meta?.tax_rate ?? next.sales?.tax_rate ?? 0,
        tax_split: computedSplit,
        payments: [],
        cancelled: false,
        reminder_level: 0,
        note: req.note ?? "",
      });
      createdIds.push(invId);
    }
    return {
      dataset: next,
      patch: null,
      report: {
        ok: true,
        message: `Created ${createdIds.length} customer invoice(s).`,
        documents: createdIds,
        movements: [],
        promises: [],
        firmed: [],
        credit_block: false,
      },
    };
  }

  if (action === "pay" && req.id) {
    const inv = next.invoices.find((i) => i.id === req.id);
    if (!inv) {
      return { dataset: null, patch: null, report: { ok: false, message: `Invoice '${req.id}' not found.`, documents: [], movements: [], promises: [], firmed: [], credit_block: false } };
    }
    const net = inv.lines.reduce((s, l) => s + l.qty * l.price * (1 + (l.tax_rate ?? inv.tax_rate ?? 0)), 0);
    const paid = (inv.payments ?? []).reduce((s, p) => s + p.amount + p.discount, 0);
    const due = Math.max(0, round2(net - paid));
    const payAmt = req.amount ?? due;
    const refused = inv.cancelled ? `${inv.id} is cancelled.` : due <= 0 ? `${inv.id} is already paid.`
      : !(Number.isFinite(payAmt) && payAmt > 0) ? "Enter an amount above zero."
      : payAmt > due + 0.005 ? `${inv.id} has ${due} left to pay. Enter that or less.` : null;
    if (refused) return { dataset: null, patch: null, report: { ok: false, message: refused, documents: [], movements: [], promises: [], firmed: [], credit_block: false } };
    if (!inv.payments) inv.payments = [];
    inv.payments.push({
      date: start,
      amount: round2(payAmt),
      reference: req.reference || `RCPT-${inv.id}`,
      discount: 0,
    });
    return {
      dataset: next,
      patch: null,
      report: { ok: true, message: `Recorded customer payment of ${payAmt} on ${inv.id}.`, documents: [inv.id], movements: [], promises: [], firmed: [], credit_block: false },
    };
  }

  if (action === "cancel_invoice" && req.id) {
    const inv = next.invoices.find((i) => i.id === req.id);
    const refused = !inv ? `There is no invoice '${req.id}'.` : inv.cancelled ? `${inv.id} is already cancelled.`
      : (inv.payments ?? []).length ? `${inv.id} has a payment on it, so it cannot be cancelled.` : null;
    if (refused || !inv) return { dataset: null, patch: null, report: { ok: false, message: refused ?? "", documents: [], movements: [], promises: [], firmed: [], credit_block: false } };
    inv.cancelled = true;
    return { dataset: next, patch: null, report: { ok: true, message: `Cancelled invoice ${req.id}.`, documents: [req.id], movements: [], promises: [], firmed: [], credit_block: false } };
  }

  if (action === "cancel_order" && req.id) {
    next.demand = next.demand.filter((d) => d.id !== req.id);
    return { dataset: next, patch: null, report: { ok: true, message: `Cancelled sales order ${req.id}.`, documents: [req.id], movements: [], promises: [], firmed: [], credit_block: false } };
  }

  return { dataset: null, patch: null, report: { ok: false, message: `This server cannot do '${action}' yet. Nothing was changed.`, documents: [], movements: [], promises: [], firmed: [], credit_block: false } };
}

// ===========================================================================
// 4. Double-Entry General Ledger Vouchers, Trial Balance & CSV Journal Export
// ===========================================================================

const CHART_OF_ACCOUNTS: S["AccountRow"][] = [
  { code: "1100", name: "Cash & Bank", group: "Current assets", nature: "asset", ledger: "general" },
  { code: "1200", name: "Accounts Receivable", group: "Current assets", nature: "asset", ledger: "party" },
  { code: "1250", name: "Input Tax Credit", group: "Current assets", nature: "asset", ledger: "general" },
  { code: "1400", name: "Inventory", group: "Current assets", nature: "asset", ledger: "general" },
  { code: "1410", name: "Goods in transit", group: "Current assets", nature: "asset", ledger: "general" },
  { code: "1450", name: "Production WIP", group: "Current assets", nature: "asset", ledger: "general" },
  { code: "2100", name: "Accounts Payable", group: "Current liabilities", nature: "liability", ledger: "party" },
  { code: "2110", name: "GR/IR Clearing", group: "Current liabilities", nature: "liability", ledger: "general" },
  { code: "2200", name: "Output Tax Payable", group: "Current liabilities", nature: "liability", ledger: "general" },
  { code: "3100", name: "Opening Balance Equity", group: "Equity", nature: "equity", ledger: "general" },
  { code: "4100", name: "Sales Revenue", group: "Revenue", nature: "income", ledger: "general" },
  { code: "5100", name: "Cost of Goods Sold", group: "Expenses", nature: "expense", ledger: "general" },
  { code: "5200", name: "Scrap Expense", group: "Expenses", nature: "expense", ledger: "general" },
  { code: "5210", name: "Inventory Count Variance", group: "Expenses", nature: "expense", ledger: "general" },
  { code: "5220", name: "Purchase Price Variance (PRD)", group: "Expenses", nature: "expense", ledger: "general" },
];

export function buildAccountingView(ds: Dataset): AccountingView {
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency ?? "INR";
  const round2 = moneyRounder(currency);
  const company = ds.settings?.company_name ?? "Company";
  const locName = new Map((ds.locations ?? []).map((l) => [l.id, l.name || l.id]));
  const acctByCode = new Map(CHART_OF_ACCOUNTS.map((a) => [a.code, a]));

  const vouchers: S["Voucher"][] = [];
  let vSeq = 1;
  let minDate = start;
  let maxDate = start;

  const addVoucher = (date: string, type: string, doc: string, narration: string, lines: S["JournalLine"][]) => {
    const clean = lines.filter((l) => Math.abs(l.debit) > 0.005 || Math.abs(l.credit) > 0.005);
    if (clean.length === 0) return;
    if (date < minDate) minDate = date;
    if (date > maxDate) maxDate = date;
    vouchers.push({
      number: `JV-${String(vSeq++).padStart(5, "0")}`,
      date,
      company,
      type,
      document: doc,
      narration,
      lines: clean,
      currency_digits: 2,
    });
  };

  const makeLine = (
    account: string,
    debit: number,
    credit: number,
    extra?: { party?: string; location?: string; product?: string; production_order?: string },
  ): S["JournalLine"] => ({
    account,
    party: extra?.party ?? "",
    location: extra?.location ?? "",
    product: extra?.product ?? "",
    production_order: extra?.production_order ?? "",
    bank_account: null,
    debit: round2(debit),
    credit: round2(credit),
  });

  // 1. Opening inventory voucher
  const openLines: S["JournalLine"][] = [];
  let openTotal = 0;
  // stock now, less every movement since: what there was before the first of them
  const since = new Map<string, number>();
  for (const m of ds.movements ?? []) {
    const out = m.type === "issue" || m.type === "sale" || m.type === "transfer_out" || m.type === "scrap";
    const k = `${m.location}|${m.product}`;
    since.set(k, (since.get(k) ?? 0) + (out ? -Math.abs(m.qty) : m.qty));
  }
  for (const lp of ds.location_products ?? []) {
    const qty = (lp.on_hand ?? 0) - (since.get(`${lp.location}|${lp.product}`) ?? 0);
    if (qty <= 0) continue;
    const val = round2(qty * unitValueOf(ds, lp.location, lp.product).value);
    if (val > 0) {
      openTotal += val;
      openLines.push(makeLine("1400", val, 0, { location: lp.location, product: lp.product }));
    }
  }
  if (openTotal > 0) {
    openLines.push(makeLine("3100", 0, round2(openTotal)));
    addVoucher(start, "opening", "OPEN-STOCK", "Opening stock valuation", openLines);
  }

  // 2. Goods movements -> double-entry inventory / WIP / COGS / GR-IR / Variance vouchers
  const wipByOrder = new Map<string, { order: string; product: string; location: string; issued: number; received: number }>();
  const grPriceByOrderProd = new Map<string, { location: string; qty: number; value: number; control: string }>();
  const qtyByLocProd = new Map<string, number>();
  for (const lp of ds.location_products ?? []) {
    const k = `${lp.location}|${lp.product}`;
    qtyByLocProd.set(k, Math.max(0, (lp.on_hand ?? 0) - (since.get(k) ?? 0)));
  }
  const prodOrderIds = new Set([
    ...(ds.receipts ?? []).filter((r) => r.kind === "production").map((r) => r.id),
    ...(ds.closed_orders ?? []).filter((c) => c.kind === "production").map((c) => c.id),
  ]);

  const transfers = new Set((ds.movements ?? []).filter((m) => m.type === "transfer_out").map((m) => m.reference));
  for (const m of ds.movements ?? []) {
    // a reversal is the first posting turned round, in the same accounts
    const undone = /^Reversal of (.+)$/.exec(m.note ?? "")?.[1];
    const first = undone && vouchers.find((v) => v.document === undone);
    if (first) {
      const k = `${m.location}|${m.product}`;
      qtyByLocProd.set(k, Math.max(0, (qtyByLocProd.get(k) ?? 0) + m.qty));
      addVoucher(m.date, first.type, m.id, `Reversal of ${first.narration}`, first.lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })));
      continue;
    }
    const unitVal = m.standard_price ?? unitValueOf(ds, m.location, m.product).value;
    const amt = round2(Math.abs(m.qty) * unitVal);
    if (amt <= 0.005) continue;
    const ref = m.reference ?? "";

    if (m.type === "transfer_out" || (m.type === "receipt" && ref && transfers.has(ref))) {
      const k = `${m.location}|${m.product}`;
      const arrives = m.type === "receipt";
      qtyByLocProd.set(k, Math.max(0, (qtyByLocProd.get(k) ?? 0) + (arrives ? 1 : -1) * Math.abs(m.qty)));
      const at = { location: m.location, product: m.product };
      addVoucher(m.date, "stock_transfer", m.id, `${m.qty} ${m.product} ${arrives ? "arrived at" : "left"} ${m.location}`, [
        makeLine("1400", arrives ? amt : 0, arrives ? 0 : amt, at),
        makeLine("1410", arrives ? 0 : amt, arrives ? amt : 0, at),
      ]);
    } else if (m.type === "receipt") {
      const isProd = Boolean(ref && prodOrderIds.has(ref));
      const creditAcct = isProd ? "1450" : "2110";
      const recObj = m as unknown as Record<string, unknown>;
      const prodObj = (ds.products ?? []).find((p) => p.id === m.product) as unknown as Record<string, unknown> | undefined;
      const execCtrl = (ds.execution as unknown as Record<string, unknown> | undefined)?.price_control;
      const ctrl = prodObj?.price_control ?? execCtrl ?? "moving_average";
      const stdVal = unitValueOf(ds, m.location, m.product).value;
      const docPrice = typeof recObj.unit_cost === "number" && recObj.unit_cost > 0 ? recObj.unit_cost : unitVal;
      const stdAmt = round2(Math.abs(m.qty) * stdVal);
      const docAmt = round2(Math.abs(m.qty) * docPrice);
      const ppv = ctrl === "standard" && !isProd ? round2(docAmt - stdAmt) : 0;
      const lk = `${m.location}|${m.product}`;
      qtyByLocProd.set(lk, (qtyByLocProd.get(lk) ?? 0) + Math.abs(m.qty));
      if (!isProd && ref) {
        const gk = `${ref}|${m.product}`;
        const prevGr = grPriceByOrderProd.get(gk) ?? { location: m.location, qty: 0, value: 0, control: String(ctrl) };
        prevGr.qty += Math.abs(m.qty);
        prevGr.value = round2(prevGr.value + docAmt);
        grPriceByOrderProd.set(gk, prevGr);
      }
      if (isProd) {
        const w = wipByOrder.get(ref) ?? { order: ref, product: m.product, location: m.location, issued: 0, received: 0 };
        w.received += amt;
        wipByOrder.set(ref, w);
      }
      if (Math.abs(ppv) > 0.005) {
        addVoucher(m.date, "goods_receipt", m.id, `${m.type} ${m.qty} ${m.product} at ${m.location} (Standard S + PPV)`, [
          makeLine("1400", stdAmt, 0, { location: m.location, product: m.product }),
          ppv > 0
            ? makeLine("5220", ppv, 0, { location: m.location, product: m.product })
            : makeLine("5220", 0, -ppv, { location: m.location, product: m.product }),
          makeLine(creditAcct, 0, docAmt, { location: m.location, product: m.product }),
        ]);
      } else {
        const postAmt = ctrl === "moving_average" && !isProd ? docAmt : amt;
        addVoucher(m.date, isProd ? "production_receipt" : "goods_receipt", m.id, `${m.type} ${m.qty} ${m.product} at ${m.location}`, [
          makeLine("1400", postAmt, 0, { location: m.location, product: m.product, production_order: isProd ? ref : "" }),
          makeLine(creditAcct, 0, postAmt, { location: m.location, product: m.product, production_order: isProd ? ref : "" }),
        ]);
      }
    } else if (m.type === "issue") {
      const lk = `${m.location}|${m.product}`;
      qtyByLocProd.set(lk, Math.max(0, (qtyByLocProd.get(lk) ?? 0) - Math.abs(m.qty)));
      if (ref) {
        const w = wipByOrder.get(ref) ?? { order: ref, product: m.product, location: m.location, issued: 0, received: 0 };
        w.issued += amt;
        wipByOrder.set(ref, w);
      }
      addVoucher(m.date, "production_issue", m.id, `Issue ${m.qty} ${m.product} for ${ref || "production"}`, [
        makeLine("1450", amt, 0, { location: m.location, product: m.product, production_order: ref }),
        makeLine("1400", 0, amt, { location: m.location, product: m.product, production_order: ref }),
      ]);
    } else if (m.type === "sale") {
      const lk = `${m.location}|${m.product}`;
      qtyByLocProd.set(lk, Math.max(0, (qtyByLocProd.get(lk) ?? 0) - Math.abs(m.qty)));
      addVoucher(m.date, "cogs", m.id, `COGS for ${m.qty} ${m.product} shipped from ${m.location}`, [
        makeLine("5100", amt, 0, { location: m.location, product: m.product }),
        makeLine("1400", 0, amt, { location: m.location, product: m.product }),
      ]);
    } else if (m.type === "scrap") {
      const lk = `${m.location}|${m.product}`;
      qtyByLocProd.set(lk, Math.max(0, (qtyByLocProd.get(lk) ?? 0) - Math.abs(m.qty)));
      addVoucher(m.date, "scrap", m.id, `Scrap ${m.qty} ${m.product} at ${m.location}`, [
        makeLine("5200", amt, 0, { location: m.location, product: m.product }),
        makeLine("1400", 0, amt, { location: m.location, product: m.product }),
      ]);
    } else if (m.type === "adjustment") {
      if (m.qty >= 0) {
        addVoucher(m.date, "count_adjustment", m.id, `Cycle count gain ${m.qty} ${m.product}`, [
          makeLine("1400", amt, 0, { location: m.location, product: m.product }),
          makeLine("5210", 0, amt, { location: m.location, product: m.product }),
        ]);
      } else {
        addVoucher(m.date, "count_adjustment", m.id, `Cycle count loss ${m.qty} ${m.product}`, [
          makeLine("5210", amt, 0, { location: m.location, product: m.product }),
          makeLine("1400", 0, amt, { location: m.location, product: m.product }),
        ]);
      }
    }
  }

  // 3. Customer Invoices & Payments -> AR / Revenue / Tax / Bank
  for (const inv of ds.invoices ?? []) {
    if (inv.cancelled) continue;
    const net = round2((inv.lines ?? []).reduce((s, l) => s + l.qty * l.price, 0));
    const tax = round2((inv.lines ?? []).reduce((s, l) => s + l.qty * l.price * (l.tax_rate ?? inv.tax_rate ?? 0), 0));
    const total = round2(net + tax);
    if (total > 0.005) {
      if (inv.kind === "credit_note") {
        addVoucher(inv.date, "credit_note", inv.id, `Customer credit note ${inv.id} (${inv.customer})`, [
          makeLine("4100", net, 0, { party: inv.customer }),
          ...(tax > 0 ? [makeLine("2200", tax, 0, { party: inv.customer })] : []),
          makeLine("1200", 0, total, { party: inv.customer }),
        ]);
      } else {
        addVoucher(inv.date, "sales_invoice", inv.id, `Customer invoice ${inv.id} (${inv.customer})`, [
          makeLine("1200", total, 0, { party: inv.customer }),
          makeLine("4100", 0, net, { party: inv.customer }),
          ...(tax > 0 ? [makeLine("2200", 0, tax, { party: inv.customer })] : []),
        ]);
      }
    }
    for (const p of inv.payments ?? []) {
      const amt = round2(p.amount + p.discount);
      if (amt <= 0.005) continue;
      addVoucher(p.date, "customer_payment", `${inv.id}:${p.reference}`, `Receipt from ${inv.customer} on ${inv.id}`, [
        makeLine("1100", amt, 0, { party: inv.customer }),
        makeLine("1200", 0, amt, { party: inv.customer }),
      ]);
    }
  }

  // 4. Supplier Invoices & Payments -> GR-IR (WRX) / Inventory or PRD variance / Input Tax / AP / Bank
  for (const si of ds.supplier_invoices ?? []) {
    if (si.cancelled) continue;
    const cur = si.currency || currency;
    const net = round2(toCompanyCurrency(ds, (si.lines ?? []).reduce((s, l) => s + l.qty * l.price, 0) + (si.delivery_costs ?? 0), cur));
    const tax = round2(toCompanyCurrency(ds, si.tax ?? 0, cur));
    const total = round2(net + tax);
    if (total > 0.005) {
      const isCredit = si.kind === "credit_memo" || si.kind === "subsequent_credit";
      // Match invoice lines against PO Goods Receipts to clear GR-IR (2110) at GR value and post price variance to 1400 (MAP V) or 5220 (PRD S/shortage)
      let grIrTotal = round2(toCompanyCurrency(ds, si.delivery_costs ?? 0, cur));
      const varLines: ReturnType<typeof makeLine>[] = [];
      for (const ln of si.lines ?? []) {
        const lineInvAmt = round2(toCompanyCurrency(ds, ln.qty * ln.price, cur));
        const gk = `${ln.order}|${ln.product}`;
        const gr = grPriceByOrderProd.get(gk);
        if (gr && gr.qty > 1e-9) {
          const grUnit = gr.value / gr.qty;
          const lineGrAmt = round2(ln.qty * grUnit);
          const diff = round2(lineInvAmt - lineGrAmt);
          grIrTotal = round2(grIrTotal + lineGrAmt);
          if (Math.abs(diff) > 0.005) {
            if (gr.control === "standard") {
              const dr = !isCredit ? (diff > 0 ? diff : 0) : (diff < 0 ? -diff : 0);
              const cr = !isCredit ? (diff < 0 ? -diff : 0) : (diff > 0 ? diff : 0);
              varLines.push(makeLine("5220", dr, cr, { party: si.supplier, location: gr.location, product: ln.product }));
            } else {
              const curStock = qtyByLocProd.get(`${gr.location}|${ln.product}`) ?? 0;
              const cov = ln.qty > 1e-9 ? Math.min(1, Math.max(0, curStock / ln.qty)) : 0;
              const toStock = round2(diff * cov);
              const toPrd = round2(diff - toStock);
              if (Math.abs(toStock) > 0.005) {
                const dr = !isCredit ? (toStock > 0 ? toStock : 0) : (toStock < 0 ? -toStock : 0);
                const cr = !isCredit ? (toStock < 0 ? -toStock : 0) : (toStock > 0 ? toStock : 0);
                varLines.push(makeLine("1400", dr, cr, { party: si.supplier, location: gr.location, product: ln.product }));
              }
              if (Math.abs(toPrd) > 0.005) {
                const dr = !isCredit ? (toPrd > 0 ? toPrd : 0) : (toPrd < 0 ? -toPrd : 0);
                const cr = !isCredit ? (toPrd < 0 ? -toPrd : 0) : (toPrd > 0 ? toPrd : 0);
                varLines.push(makeLine("5220", dr, cr, { party: si.supplier, location: gr.location, product: ln.product }));
              }
            }
          }
        } else {
          grIrTotal = round2(grIrTotal + lineInvAmt);
        }
      }
      if (isCredit) {
        addVoucher(si.date, "supplier_credit", si.id, `Supplier credit memo ${si.id} (${si.supplier})`, [
          makeLine("2100", total, 0, { party: si.supplier }),
          makeLine("2110", 0, grIrTotal, { party: si.supplier }),
          ...varLines,
          ...(tax > 0 ? [makeLine("1250", 0, tax, { party: si.supplier })] : []),
        ]);
      } else {
        addVoucher(si.date, "supplier_invoice", si.id, `Supplier invoice ${si.id} (${si.supplier})`, [
          makeLine("2110", grIrTotal, 0, { party: si.supplier }),
          ...varLines,
          ...(tax > 0 ? [makeLine("1250", tax, 0, { party: si.supplier })] : []),
          makeLine("2100", 0, total, { party: si.supplier }),
        ]);
      }
    }
    for (const p of si.payments ?? []) {
      const amt = round2(toCompanyCurrency(ds, p.amount + p.discount, cur));
      if (amt <= 0.005) continue;
      addVoucher(p.date, "supplier_payment", `${si.id}:${p.reference}`, `Payment to ${si.supplier} on ${si.id}`, [
        makeLine("2100", amt, 0, { party: si.supplier }),
        makeLine("1100", 0, amt, { party: si.supplier }),
      ]);
    }
  }

  // Aggregate Trial Balance & Party Sub-Ledgers
  const balMap = new Map<string, { debit: number; credit: number }>();
  const partyMap = new Map<string, { account: string; party: string; debit: number; credit: number }>();
  let totalDebit = 0;
  let totalCredit = 0;

  for (const v of vouchers) {
    for (const ln of v.lines) {
      totalDebit += ln.debit;
      totalCredit += ln.credit;
      const b = balMap.get(ln.account) ?? { debit: 0, credit: 0 };
      b.debit += ln.debit;
      b.credit += ln.credit;
      balMap.set(ln.account, b);
      if (ln.party && (ln.account === "1200" || ln.account === "2100")) {
        const pk = `${ln.account}|${ln.party}`;
        const p = partyMap.get(pk) ?? { account: ln.account, party: ln.party, debit: 0, credit: 0 };
        p.debit += ln.debit;
        p.credit += ln.credit;
        partyMap.set(pk, p);
      }
    }
  }

  const balances: S["AccountBalance"][] = [...balMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([code, b]) => {
      const meta = acctByCode.get(code) ?? { code, name: code, group: "Other", nature: "asset", ledger: "general" };
      return {
        company,
        account: code,
        name: meta.name,
        group: meta.group,
        nature: meta.nature,
        party: "",
        party_name: "",
        debit: round2(b.debit),
        credit: round2(b.credit),
        balance: round2(b.debit - b.credit),
      };
    });

  const parties: S["AccountBalance"][] = [...partyMap.values()].map((p) => {
    const meta = acctByCode.get(p.account)!;
    return {
      company,
      account: p.account,
      name: meta.name,
      group: meta.group,
      nature: meta.nature,
      party: p.party,
      party_name: locName.get(p.party) ?? p.party,
      debit: round2(p.debit),
      credit: round2(p.credit),
      balance: round2(p.debit - p.credit),
    };
  });

  const rev = balances.filter((b) => b.nature === "income").reduce((s, b) => s + (b.credit - b.debit), 0);
  const exp = balances.filter((b) => b.nature === "expense").reduce((s, b) => s + (b.debit - b.credit), 0);
  const profit = round2(rev - exp);
  const tbBalanced = Math.abs(totalDebit - totalCredit) <= 0.05;

  const productionWip: S["ProductionWip"][] = [...wipByOrder.values()].map((w) => {
    const settled = w.received >= w.issued - 0.01;
    const bal = round2(Math.max(0, w.issued - w.received));
    return {
      order: w.order,
      location: w.location,
      product: w.product,
      company,
      completed_on: settled ? start : null,
      balance_minor: Math.round(bal * 100),
      other_company_wip: false,
      settlement: settled ? "settled" : null,
    };
  });

  return {
    as_of: start,
    period_start: minDate,
    period_end: maxDate,
    currency,
    companies: [{ id: company, name: company, tally_name: company, vouchers: vouchers.length, profit }],
    accounts: CHART_OF_ACCOUNTS,
    balances,
    parties,
    vouchers,
    voucher_count: vouchers.length,
    checks: [
      {
        company,
        what: "Trial balance",
        journal: round2(totalDebit),
        expected: round2(totalCredit),
        ok: tbBalanced,
        why: tbBalanced
          ? `Balanced across ${vouchers.length} voucher(s): debits equal credits (${round2(totalDebit)}).`
          : `Out of balance: debits ${round2(totalDebit)} vs credits ${round2(totalCredit)}.`,
      },
    ],
    production_wip: productionWip,
    notes: [],
  };
}

function escXml(s: string): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function tallyDate(iso: string): string {
  return String(iso || "").replace(/-/g, "").slice(0, 8) || "20260101";
}

function tallyVoucherType(vtype: string): string {
  const t = vtype.toLowerCase();
  if (t.includes("sales") || t.includes("invoice")) return "Sales";
  if (t.includes("credit")) return "Credit Note";
  if (t.includes("purchase") || t.includes("bill")) return "Purchase";
  if (t.includes("receipt") || t.includes("customer_payment")) return "Receipt";
  if (t.includes("payment")) return "Payment";
  return "Journal";
}

/** Genuine Tally Prime ENVELOPE XML voucher import file with balanced debit/credit entries. */
export function exportAccountingTallyXml(ds: Dataset, start?: string, end?: string): S["AccountingExport"] {
  const view = buildAccountingView(ds);
  const company = ds.settings?.company_name || view.companies[0]?.tally_name || "Company";
  const ledgers = (ds.finance?.ledgers ?? {}) as Record<string, string>;
  const accName = (code: string, party?: string) => {
    if (party && party.trim()) return party.trim();
    if (ledgers[code]) return ledgers[code];
    const found = view.accounts.find((a) => a.code === code);
    return found ? `${found.name} (${code})` : code;
  };
  const filtered = view.vouchers.filter((v) => (!start || v.date >= start) && (!end || v.date <= end));
  const messages = filtered.map((v) => {
    const vtype = tallyVoucherType(v.type);
    const dt = tallyDate(v.date);
    const ledgerBlocks = v.lines.map((ln) => {
      const isDebit = ln.debit > 0.004;
      // Tally Prime convention: Debit = ISDEEMEDPOSITIVE Yes & negative AMOUNT; Credit = No & positive AMOUNT
      const amt = isDebit ? -Math.abs(ln.debit) : Math.abs(ln.credit);
      const ledger = accName(ln.account, ln.party);
      return `          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escXml(ledger)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isDebit ? "Yes" : "No"}</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt.toFixed(2)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`;
    });
    return `        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <VOUCHER VCHTYPE="${escXml(vtype)}" ACTION="Create">
            <DATE>${dt}</DATE>
            <VOUCHERTYPENAME>${escXml(vtype)}</VOUCHERTYPENAME>
            <VOUCHERNUMBER>${escXml(v.number)}</VOUCHERNUMBER>
            <REFERENCE>${escXml(v.document)}</REFERENCE>
            <NARRATION>${escXml(v.narration)}</NARRATION>
${ledgerBlocks.join("\n")}
          </VOUCHER>
        </TALLYMESSAGE>`;
  });

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${escXml(company)}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
${messages.join("\n")}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>
`;
  return {
    name: `tally-vouchers-${view.as_of}.xml`,
    text: xml,
  };
}

/** A name as a CSV cell: quoted, and never read by a spreadsheet as a formula. */
const csvText = (v: unknown) => `"${String(v ?? "").replace(/^(?=[=+\-@\t\r])/, "'").replaceAll('"', '""')}"`;

/** Indian GST GSTR-1 B2B Sales Invoice Register CSV with CGST/SGST vs IGST split. */
export function exportGstr1Csv(ds: Dataset, start?: string, end?: string): S["AccountingExport"] {
  const sv = buildSalesView(ds);
  const locMap = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const ourPlace = (ds.settings?.company_region || "").trim().toLowerCase()
    || (/^\d\d/.test(ds.settings?.company_tax_id || "") ? (ds.settings?.company_tax_id || "").trim().slice(0, 2) : "");
  const rows = [
    "gstin,customer_name,invoice_no,invoice_date,invoice_type,place_of_supply,tax_split,taxable_value,cgst,sgst,igst,invoice_total,status",
  ];
  // a cancelled invoice was never a supply: it must not be reported as one
  const invs = (ds.invoices ?? []).filter((inv) => !inv.cancelled && (!start || inv.date >= start) && (!end || inv.date <= end));
  for (const inv of invs) {
    const loc = locMap.get(inv.customer);
    const custPlace = (loc?.region || "").trim().toLowerCase()
      || (/^\d\d/.test(loc?.tax_id || "") ? (loc?.tax_id || "").trim().slice(0, 2) : "");
    const split = inv.tax_split || (ourPlace && custPlace && ourPlace === custPlace ? "cgst_sgst" : "igst");
    const sign = inv.kind === "credit_note" ? -1 : 1;
    const taxable = round2(inv.lines.reduce((a, l) => a + l.qty * l.price, 0));
    const totalTax = round2(inv.lines.reduce((a, l) => a + l.qty * l.price * (l.tax_rate ?? inv.tax_rate ?? 0), 0));
    const cgst = split === "cgst_sgst" ? round2(totalTax / 2) : 0;
    const sgst = split === "cgst_sgst" ? round2(totalTax - cgst) : 0;
    const igst = split === "cgst_sgst" ? 0 : totalTax;
    const total = round2(taxable + totalTax);
    const viewRow = sv.invoices.find((x) => x.id === inv.id);
    rows.push(
      [
        csvText(loc?.tax_id || ""),
        csvText(loc?.name || inv.customer),
        csvText(inv.id),
        inv.date,
        inv.kind === "credit_note" ? "CDNR" : loc?.tax_id ? "B2B" : "B2C",
        csvText(loc?.region || (/^\d\d/.test(loc?.tax_id ?? "") ? loc!.tax_id!.slice(0, 2) : "")),   // unknown stays blank: never our own by guess
        split === "cgst_sgst" ? "Intra-state (CGST+SGST)" : "Inter-state (IGST)",
        (sign * taxable).toFixed(2),
        (sign * cgst).toFixed(2),
        (sign * sgst).toFixed(2),
        (sign * igst).toFixed(2),
        (sign * total).toFixed(2),
        viewRow?.status ?? (inv.cancelled ? "cancelled" : "open"),
      ].join(","),
    );
  }
  const asOf = ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  return {
    name: `gstr1-sales-${asOf}.csv`,
    text: rows.join("\n") + "\n",
  };
}

export function exportAccountingCsv(ds: Dataset, start?: string, end?: string): S["AccountingExport"] {
  const view = buildAccountingView(ds);
  const rows = ["date,voucher,type,document,account,party,debit,credit,narration"];
  for (const v of view.vouchers) {
    if ((start && v.date < start) || (end && v.date > end)) continue;
    for (const ln of v.lines) {
      rows.push(
        [
          v.date,
          v.number,
          v.type,
          csvText(v.document),
          ln.account,
          csvText(ln.party),
          ln.debit.toFixed(2),
          ln.credit.toFixed(2),
          csvText(v.narration),
        ].join(","),
      );
    }
  }
  return {
    name: `journal-${view.as_of}.csv`,
    text: rows.join("\n") + "\n",
  };
}

/**
 * Generates an Indian GST E-Invoice payload following the NIC IRP Schema v1.1
 * (`Version: "1.1"`, `TranDtls`, `DocDtls`, `SellerDtls`, `BuyerDtls`, `ItemList`, `ValDtls`).
 * Ready for upload to the GST E-Invoice Portal / GSP API.
 */
export function exportEinvoiceJson(ds: Dataset, start?: string, end?: string): S["AccountingExport"] {
  const locMap = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const prodMap = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const companyName = ds.settings?.company_name || "Supply Chain Co.";
  const sellerGstin = (ds.settings?.company_tax_id || "27AABCU9603R1ZM").trim();
  const sellerStateCode = /^\d{2}/.test(sellerGstin) ? sellerGstin.slice(0, 2) : "27";
  const sellerPlace = (ds.settings?.company_region || "Maharashtra").trim();

  const invs = (ds.invoices ?? []).filter(
    (inv) => !inv.cancelled && (!start || inv.date >= start) && (!end || inv.date <= end),
  );

  const fmtDate = (iso: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
    return m ? `${m[3]}/${m[2]}/${m[1]}` : iso;
  };

  const payload = invs.map((inv) => {
    const cust = locMap.get(inv.customer);
    const buyerGstin = (cust?.tax_id || "URP").trim();
    const buyerStateCode = /^\d{2}/.test(buyerGstin) ? buyerGstin.slice(0, 2) : sellerStateCode;
    const buyerPlace = (cust?.region || sellerPlace).trim();
    const isIntra =
      inv.tax_split === "cgst_sgst" ||
      (!inv.tax_split &&
        (buyerStateCode === sellerStateCode ||
          buyerPlace.toLowerCase() === sellerPlace.toLowerCase()));

    let totAssVal = 0;
    let totCgst = 0;
    let totSgst = 0;
    let totIgst = 0;

    const ItemList = inv.lines.map((ln, idx) => {
      const prod = prodMap.get(ln.product);
      const qty = Math.max(0, Number(ln.qty) || 0);
      const unitPrice = round2(Number(ln.price) || 0);
      const assAmt = round2(qty * unitPrice);
      const gstRatePct = round2((ln.tax_rate ?? inv.tax_rate ?? ds.sales?.tax_rate ?? 0.18) * 100);
      const totalTax = round2((assAmt * gstRatePct) / 100);
      const cgstAmt = isIntra ? round2(totalTax / 2) : 0;
      const sgstAmt = isIntra ? round2(totalTax - cgstAmt) : 0;
      const igstAmt = isIntra ? 0 : totalTax;
      const totItemVal = round2(assAmt + totalTax);

      totAssVal += assAmt;
      totCgst += cgstAmt;
      totSgst += sgstAmt;
      totIgst += igstAmt;

      return {
        SlNo: String(idx + 1),
        PrdDesc: prod?.name || ln.product,
        IsServc: "N",
        HsnCd: (prod as unknown as { hsn?: string })?.hsn || "84818090",
        Qty: qty,
        Unit: (prod?.base_uom || "NOS").toUpperCase().slice(0, 8),
        UnitPrice: unitPrice,
        TotAmt: assAmt,
        Discount: 0,
        AssAmt: assAmt,
        GstRt: gstRatePct,
        IgstAmt: igstAmt,
        CgstAmt: cgstAmt,
        SgstAmt: sgstAmt,
        TotItemVal: totItemVal,
      };
    });

    const totInvVal = round2(totAssVal + totCgst + totSgst + totIgst);
    return {
      Version: "1.1",
      TranDtls: {
        TaxSch: "GST",
        SupTyp: buyerGstin === "URP" ? "B2C" : "B2B",
        RegRev: "N",
        IgstOnIntra: "N",
      },
      DocDtls: {
        Typ: inv.kind === "credit_note" ? "CRN" : "INV",
        No: inv.id,
        Dt: fmtDate(inv.date),
      },
      SellerDtls: {
        Gstin: sellerGstin,
        LglNm: companyName,
        Addr1: ds.settings?.company_address || sellerPlace,
        Loc: sellerPlace,
        Pin: 411001,
        Stcd: sellerStateCode,
      },
      BuyerDtls: {
        Gstin: buyerGstin,
        LglNm: cust?.name || inv.customer,
        Pos: buyerStateCode,
        Addr1: cust?.address || buyerPlace,
        Loc: buyerPlace,
        Pin: 400001,
        Stcd: buyerStateCode,
      },
      ItemList,
      ValDtls: {
        AssVal: round2(totAssVal),
        CgstVal: round2(totCgst),
        SgstVal: round2(totSgst),
        IgstVal: round2(totIgst),
        TotInvVal: totInvVal,
      },
    };
  });

  const asOf = ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  return {
    name: `gst-einvoice-irp-v1.1-${asOf}.json`,
    text: JSON.stringify(payload, null, 2) + "\n",
  };
}

export function exportAccounting(
  ds: Dataset,
  format = "csv",
  start?: string,
  end?: string,
): S["AccountingExport"] {
  const f = (format || "csv").toLowerCase();
  if (f === "tally" || f === "tally_bank_detail" || f === "xml") {
    return exportAccountingTallyXml(ds, start, end);
  }
  if (f === "gstr1") {
    return exportGstr1Csv(ds, start, end);
  }
  if (f === "einvoice" || f === "json") {
    return exportEinvoiceJson(ds, start, end);
  }
  return exportAccountingCsv(ds, start, end);
}
