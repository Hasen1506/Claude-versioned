/** What the Buying screens show: what the plan wants bought, the orders and what they wait for, the suppliers and how well
 *  they deliver, invoices and what is owed, contracts, returns and where the money goes. */
import type { Dataset, PlanResult, PurchasingView, S } from "../types.ts";
import { invoiceBlocks, toInvoice } from "./buying.ts";
import { addDays, bookedRate, diffDays, runPlan, toCompanyCurrency } from "./core.ts";
import { moneyRounder } from "./money.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { scheduleBuy } from "./plan/leadtime.ts";
import { toDay, toIso } from "./plan/time.ts";
import { whyOrders } from "./plan/why.ts";
import { agreedPrice, blockedReason, invoicedOn, invoiceLines, isCredit, isFixed, levelsFor, levelsMissing, lotOf, minimumOf, orderValue, packOf, purchaseLines, releaseLevels, replacementsDue, supplierInvoiceTotals, supplierTerms, validOn, vendorOf,
  type PurchaseLine, type PurchaseOrder, type Source } from "./purchases.ts";
import { count, currencyOf, EPS, nameOf, r6, sum, today } from "./say.ts";

type View = PurchasingView;
type Order = View["orders"][number];
const share = (n: number) => Math.round(n * 1e4) / 1e4;

// ------------------------------------------------------------------------------------------------ suppliers
/** How far each source's receipts land from their due dates over the last year: the spread safety stock should cover.
 *  From the source's own lines, else from all its supplier's; fewer than three lines measure nothing. */
function measuredSpreads(ds: Dataset, lines: PurchaseLine[]): Map<string, S["LeadTimeSpread"]> {
  const since = addDays(today(ds), -365), own = new Map<string, number[]>(), all = new Map<string, number[]>(), out = new Map<string, S["LeadTimeSpread"]>();
  const add = (m: Map<string, number[]>, k: string, v: number) => m.set(k, [...(m.get(k) ?? []), v]);
  for (const l of lines) {
    if (!l.done || l.done.cancelled || !l.done.last_delivery || l.done.closed_on < since) continue;
    const late = diffDays(l.done.due_date, l.done.last_delivery);
    add(own, `${l.supplier}\u0001${l.location}\u0001${l.product}`, late);
    add(all, l.supplier, late);
  }
  for (const s of ds.purchasing_sources ?? []) {
    const mine = own.get(`${s.supplier}\u0001${s.location}\u0001${s.product}`) ?? [], days = mine.length >= 3 ? mine : all.get(s.supplier) ?? [];
    if (days.length < 3) continue;
    const mean = sum(days, (d) => d) / days.length, sd = Math.sqrt(sum(days, (d) => (d - mean) ** 2) / (days.length - 1));
    out.set(s.id, { lines: days.length, mean_days_late: Math.round(mean * 100) / 100, std_days: Math.round(sd * 100) / 100, basis: mine.length >= 3 ? "source" : "supplier" });
  }
  return out;
}

function vendorRows(ds: Dataset, lines: PurchaseLine[]): View["vendors"] {
  const spread = measuredSpreads(ds, lines), round = moneyRounder(currencyOf(ds)), back = new Set((ds.supplier_returns ?? []).map((r) => r.order));
  return (ds.locations ?? []).filter((l) => l.type === "supplier" || (ds.purchasing_sources ?? []).some((s) => s.supplier === l.id)).map((loc) => {
    const v = vendorOf(ds, loc.id), mine = lines.filter((l) => l.supplier === loc.id), open = mine.filter((l) => !l.closed && l.open > EPS), closed = mine.filter((l) => l.done && !l.done.cancelled).map((l) => l.done!);
    const late = (c: typeof closed[number]) => Math.max(0, diffDays(c.due_date, c.last_delivery || c.closed_on)), rate = (n: number) => (closed.length ? Math.round((n / closed.length) * 1000) / 1000 : null);
    return {
      supplier: loc.id, name: loc.name || loc.id, has_record: !!v, blocked: !!v?.blocked, block_reason: v?.block_reason ?? "", confirmation_required: !!v?.confirmation_required,
      payment_terms_days: supplierTerms(ds, loc.id).net, terms: supplierTerms(ds, loc.id).text, currency: v?.currency || (ds.purchasing_sources ?? []).find((s) => s.supplier === loc.id && s.currency)?.currency || currencyOf(ds),
      open_lines: open.length, open_value: round(sum(open, (l) => toCompanyCurrency(ds, l.open * (l.price ?? 0), l.currency))), closed_lines: closed.length,
      on_time: rate(closed.filter((c) => late(c) === 0).length), in_full: rate(closed.filter((c) => c.delivered_qty >= c.ordered_qty - EPS).length),
      avg_days_late: closed.length ? Math.round((sum(closed, late) / closed.length) * 10) / 10 : null,
      confirmed_late: open.filter((l) => l.rec!.confirmed_date && l.rec!.confirmed_date > l.rec!.due_date).length,
      received_lines: mine.filter((l) => l.received > EPS || back.has(l.id)).length, returned_lines: mine.filter((l) => back.has(l.id)).length,
      last_delivery: mine.map((l) => l.last_receipt ?? "").sort().at(-1) || null,
      info_records: (ds.purchasing_sources ?? []).filter((s) => s.supplier === loc.id).map((s) => ({
        source_id: s.id, product: s.product, location: s.location, price: s.price, currency: s.currency || currencyOf(ds), price_scales: s.price_scales ?? [], moq: minimumOf(s), rounding_qty: packOf(s) || null,
        lead_time_days: s.lead_time_days ?? 7, lead_time_std_days: s.lead_time_std_days ?? 0, measured: spread.get(s.id) ?? null, valid_from: s.valid_from ?? null, valid_to: s.valid_to ?? null, fixed: isFixed(s), blocked: !!s.blocked,
        priority: s.priority ?? 1, quota: s.quota ?? (s as Source & { share?: number }).share ?? null, vendor_material: s.vendor_material ?? "" })),
    };
  });
}

// ------------------------------------------------------------------------------------------------ what the plan wants bought
function requisitionRows(ds: Dataset, plan: PlanResult): View["requisitions"] {
  const day = today(ds), round = moneyRounder(currencyOf(ds)), data = canonicalPlanInput(ds), orders = plan.orders.filter((o) => o.kind === "buy"), why = whyOrders(ds, orders, plan.requirements, plan.pegs);
  return orders.map((o) => {
    const own = (ds.purchasing_sources ?? []).find((s) => s.id === o.source_id);
    const choice = (s: Source): S["SourceChoice"] => {
      const assigned = s.id === o.source_id, qty = assigned ? o.qty : lotOf(ds, s, o.qty), deal = agreedPrice(ds, s, qty, o.start_date), sched = scheduleBuy(data, s.id, { start: toDay(day), requisition: false });
      return { source_id: s.id, supplier: s.supplier, price: deal.price ?? 0, currency: s.currency || currencyOf(ds), value: round(toCompanyCurrency(ds, qty * (deal.price ?? 0), s.currency) * (1 + (s.duty_rate ?? 0))), qty, lead_time_days: s.lead_time_days ?? 7,
        arrives: toIso(sched.due_date), days_late: Math.max(0, diffDays(o.need_date, toIso(sched.available_date))), fixed: isFixed(s), assigned, blocked: blockedReason(ds, s), contract: deal.contract };
    };
    const choices = (ds.purchasing_sources ?? []).filter((s) => s.product === o.product && s.location === o.location && (s.id === o.source_id || validOn(s, o.need_date))).map(choice)
      .sort((a, b) => Number(b.assigned) - Number(a.assigned) || Number(!!a.blocked) - Number(!!b.blocked) || a.days_late - b.days_late || a.value - b.value);
    const deal = own ? agreedPrice(ds, own, o.qty, o.start_date) : { price: null, contract: null };
    const agreement = own && (ds.purchase_orders ?? []).find((p) => p.kind === "scheduling_agreement" && p.approved && p.supplier === own.supplier && p.location === own.location && p.product === own.product && p.order_date <= o.start_date && o.due_date <= (p.valid_to ?? "9999"));
    return { id: o.id, location: o.location, product: o.product, qty: o.qty, need_date: o.need_date, order_date: o.start_date, due_date: o.due_date, source_id: o.source_id, supplier: own?.supplier ?? o.origin ?? "", price: deal.price ?? 0, currency: own?.currency || currencyOf(ds),
      value: round(toCompanyCurrency(ds, o.qty * (deal.price ?? 0), own?.currency) * (1 + (own?.duty_rate ?? 0))), due_now: diffDays(day, o.start_date) < (ds.purchasing?.release_window_days ?? 7), late: o.start_in_past, wanted_order_date: o.wanted_start ?? o.start_date, choices, open_later: o.open_later,
      why: why.get(o.id), contract: deal.contract, agreement: agreement?.id ?? null };
  });
}

// ------------------------------------------------------------------------------------------------ orders
const RANK: Order["status"][] = ["awaiting approval", "to send", "awaiting confirmation", "partly received", "sent", "confirmed", "received", "closed"];
function orderRows(ds: Dataset, all: Map<string, PurchaseLine>): Order[] {
  const day = today(ds), billed = invoicedOn(ds).net, returned = new Map<string, number>(), byPo = new Map<string, PurchaseLine[]>();
  for (const r of ds.supplier_returns ?? []) returned.set(r.order, r6((returned.get(r.order) ?? 0) + r.qty));
  for (const l of all.values()) if (l.po) byPo.set(l.po, [...(byPo.get(l.po) ?? []), l]);
  const lineView = (l: PurchaseLine): Order["lines"][number] => {
    const r = l.rec, due = r?.due_date ?? l.done!.due_date, sure = r?.confirmed_date ?? l.done?.confirmed_date ?? null, expected = sure ?? due, open = l.closed ? 0 : l.open, came = l.closed ? l.last_receipt : null;
    const overdue = open > EPS && expected < day, needs = !!vendorOf(ds, l.supplier)?.confirmation_required && !!l.po;
    const status = l.closed ? "closed" : l.received > EPS ? "partly received" : overdue ? "overdue" : r!.confirmed_qty != null && r!.confirmed_qty < l.ordered - EPS ? "confirmed short" : sure && sure > due ? "confirmed late"
      : sure ? "confirmed" : needs ? "awaiting confirmation" : "open";
    return { id: l.id, product: l.product, ordered: l.ordered, received: l.received, open, price: l.price, value: r6(l.ordered * (l.price ?? 0)), due_date: due, confirmed_date: sure, confirmed_qty: r?.confirmed_qty ?? null, expected_date: expected, status,
      days_late: l.closed ? Math.max(0, came ? diffDays(due, came) : 0) : Math.max(0, diffDays(due, expected), overdue ? diffDays(expected, day) : 0), closed: l.closed, last_receipt: l.last_receipt, source: r?.source ?? null, confirmations: r?.confirmations ?? [],
      contract: l.contract, invoiced: billed.get(l.id) ?? 0, returned: returned.get(l.id) ?? 0 };
  };
  const view = (po: PurchaseOrder | null, own: PurchaseLine[]): Order => {
    const lines = own.map(lineView).sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true })), open = lines.filter((l) => !l.closed), first = own[0], supplier = po?.supplier ?? first.supplier, v = vendorOf(ds, supplier), agreement = po?.kind === "scheduling_agreement";
    const cur = po?.currency || first?.currency || currencyOf(ds), round = moneyRounder(cur), need = po ? levelsFor(ds, orderValue(ds, po, all)) : [], next = po && !po.approved ? levelsMissing(ds, po, orderValue(ds, po, all))[0] : undefined, attention: string[] = [];
    const release = next && releaseLevels(ds).length > 1 ? `release it at level ${next.name}` : "approve it before it is sent";
    const now = new Map(lines.map((l) => [l.id, l])), differs = (po?.sent_before?.lines ?? []).filter((s) => now.has(s.id)).flatMap((s) => { const l = now.get(s.id)!;
      const what = [Math.abs(s.qty - l.ordered) > EPS && `${s.qty}, now ${l.ordered}`, s.price !== l.price && `at ${s.price ?? "no price"}, now ${l.price ?? "none"}`, s.due_date && s.due_date !== l.due_date && `due ${s.due_date}, now ${l.due_date}`].filter(Boolean);
      return what.length ? [`${s.id} ${what.join(", ")}`] : []; });
    const before = po?.sent_before && !po.sent_on ? `they have the order as sent on ${po.sent_before.on}${differs.length ? ` (${differs.join("; ")})` : ""}` : "";
    let status: Order["status"];
    if (po && !po.approved && (agreement || open.length)) { status = "awaiting approval"; attention.push(before ? `${release}: ${before}. What they have can still be received; tell them about the change once it is released` : release); }
    else if (!open.length && (!agreement || lines.length)) status = !lines.length || lines.every((l) => l.invoiced >= l.received - EPS) || !own.some((l) => l.posted) ? "closed" : "received";
    else if (po && !po.sent_on) { status = "to send"; attention.push(agreement && lines.length ? "send the changed delivery schedule" : before ? `tell the supplier about the change: ${before}` : "send it to the supplier"); }
    else if (lines.some((l) => l.received > EPS)) status = "partly received";
    else if (open.some((l) => l.status === "awaiting confirmation" || (v?.confirmation_required && po && !l.confirmed_date))) {
      status = "awaiting confirmation";
      if (po?.sent_on && diffDays(po.sent_on, day) > (v?.confirmation_days ?? 3)) attention.push(`confirmation overdue: sent on ${po.sent_on}, expected within ${count(v?.confirmation_days ?? 3, "day")}`);
    } else status = open.length && open.every((l) => l.confirmed_date) ? "confirmed" : "sent";
    const say = (n: number, what: string) => { if (n) attention.push(`${count(n, "line")} ${what}`); };
    say(open.filter((l) => l.expected_date < day).length, "overdue: chase or re-date");
    say(open.filter((l) => l.confirmed_date && l.confirmed_date > l.due_date).length, "confirmed later than asked");
    say(open.filter((l) => l.confirmed_qty != null && l.confirmed_qty < l.ordered - EPS).length, "confirmed short: the plan orders the rest elsewhere unless you change the line");
    say(open.filter((l) => l.price === null).length, "without a price: enter it before the invoice comes");
    if (v?.blocked && open.length) attention.push(`${nameOf(ds, supplier)} is blocked for purchasing`);
    return { id: po?.id ?? first.id, header: !!po, supplier, location: po?.location ?? first.location, order_date: po?.order_date ?? first?.rec?.start_date ?? null, currency: cur, approved: po?.approved ?? true, sent_on: po ? po.sent_on ?? null : null,
      vendor_reference: po?.vendor_reference ?? "", note: po?.note ?? "", status, value: round(sum(lines, (l) => l.value)), open_value: round(sum(open, (l) => l.open * (l.price ?? 0))), lines, attention, kind: po?.kind ?? "standard", approvals: po?.approvals ?? [],
      levels_needed: need.map((l) => l.name), next_level: next?.name ?? null, product: po?.product ?? null, valid_to: po?.valid_to ?? null, target_qty: po?.target_qty ?? null, released_qty: sum(lines, (l) => l.ordered) };
  };
  const out = (ds.purchase_orders ?? []).map((po) => view(po, byPo.get(po.id) ?? []));
  for (const l of all.values()) if (!l.po && !l.closed) out.push(view(null, [l]));
  return out.sort((a, b) => RANK.indexOf(a.status) - RANK.indexOf(b.status) || a.id.localeCompare(b.id, "en", { numeric: true }));
}

// ------------------------------------------------------------------------------------------------ invoices and what is owed
function invoiceRows(ds: Dataset): S["SupplierInvoiceView"][] {
  const day = today(ds), net = invoicedOn(ds).net, billable = invoiceLines(ds);
  return (ds.supplier_invoices ?? []).map((i) => {
    const cur = i.currency || currencyOf(ds), t = supplierInvoiceTotals(i, cur), round = moneyRounder(cur), now = invoiceBlocks(ds, i, billable), released = !!(i.released_on || i.released_by), still = released ? [] : now, credit = isCredit(i.kind);
    const stood = (i.blocks ?? []).filter((b) => !now.some((x) => x.split(":")[0] === b.split(":")[0]));
    const status: S["SupplierInvoiceView"]["status"] = i.cancelled ? "cancelled" : credit ? (t.open > 0 ? "credit open" : "credited") : t.open <= 0 ? "paid" : still.length ? "blocked" : released ? "released" : "to pay";
    return { id: i.id, kind: i.kind, supplier: i.supplier, reference: i.reference ?? "", date: i.date, due_date: i.due_date, discount_date: i.discount_date ?? null, discount: i.discount ?? 0, currency: cur, fx_rate: bookedRate(ds, { currency: cur, fx_rate: i.fx_rate }), net: t.net, delivery_costs: round(i.delivery_costs ?? 0), tax: t.tax, total: t.total,
      settled: t.settled, open: t.open, status, blocks: [...now, ...stood], still, released_by: i.released_by ?? "", released_on: i.released_on ?? null, days_overdue: !credit && t.open > 0 ? Math.max(0, diffDays(i.due_date, day)) : 0,
      lines: (i.lines ?? []).map((l) => ({ order: l.order, product: l.product, qty: l.qty, price: l.price, amount: round(l.qty * l.price), order_price: billable.get(l.order)?.price ?? null, received: billable.get(l.order)?.received ?? 0, invoiced: net.get(l.order) ?? 0 })),
      payments: i.payments ?? [], return_id: i.return_id ?? null, note: i.note ?? "" };
  });
}

function contractRows(ds: Dataset, lines: Map<string, PurchaseLine>): S["ContractView"][] {
  const day = today(ds);
  return (ds.contracts ?? []).map((k) => {
    const mine = [...lines.values()].filter((l) => l.contract === k.id), cur = k.currency || currencyOf(ds), round = moneyRounder(cur), value = round(sum(mine, (l) => l.ordered * (l.price ?? 0))), attention: string[] = [];
    const rows = k.lines.map((l) => { const ordered = r6(sum(mine.filter((x) => x.product === l.product), (x) => x.ordered)); return { product: l.product, price: l.price, target_qty: l.target_qty ?? null, ordered, left: l.target_qty == null ? null : r6(Math.max(0, l.target_qty - ordered)) }; });
    const full = (k.target_value != null && value >= k.target_value - 0.005) || (rows.length > 0 && rows.every((l) => l.left === 0));
    const status: S["ContractView"]["status"] = k.valid_to < day ? "expired" : k.valid_from > day ? "not started" : full ? "used up" : "active", ends = diffDays(day, k.valid_to);
    if (status === "active" && ends <= 30) attention.push(`ends in ${count(ends, "day")}: agree the next one`);
    for (const l of rows) if (l.target_qty != null && l.ordered > l.target_qty + EPS) attention.push(`${nameOf(ds, l.product)}: ${l.ordered} ordered, more than the ${l.target_qty} agreed`);
    if (k.target_value != null && value > k.target_value + 0.005) attention.push("more is ordered than the value agreed");
    return { id: k.id, supplier: k.supplier, location: k.location ?? null, valid_from: k.valid_from, valid_to: k.valid_to, currency: cur, target_value: k.target_value ?? null, ordered_value: value, status, lines: rows, attention, supplier_reference: k.supplier_reference ?? "", note: k.note ?? "" };
  });
}

function returnRows(ds: Dataset): S["SupplierReturnView"][] {
  const due = replacementsDue(ds);
  return (ds.supplier_returns ?? []).map((r) => ({ id: r.id, supplier: r.supplier, order: r.order, product: r.product, location: r.location, qty: r.qty, date: r.date, reason: r.reason ?? "", replace: !!r.replace, stock_type: r.stock_type ?? "blocked", batch: r.batch ?? null,
    status: r.replace ? ((due.get(r.id) ?? 0) > EPS ? "replacement due" as const : "replaced" as const) : r.credit_memo ? "credited" as const : "to credit" as const, credit_memo: r.credit_memo ?? null }));
}

function payablesOf(ds: Dataset, lines: Map<string, PurchaseLine>): S["PayablesView"] {
  const day = today(ds), round = moneyRounder(currencyOf(ds)), invoices = invoiceRows(ds), waiting = toInvoice(ds), rows = new Map<string, S["PayableRow"]>();
  const at = (supplier: string) => {
    if (!rows.has(supplier)) rows.set(supplier, { supplier, name: nameOf(ds, supplier), open: 0, overdue: 0, due_soon: 0, blocked: 0, not_invoiced: 0, next_due: null, terms: supplierTerms(ds, supplier).text, kind: "supplier", company: ds.settings?.company_name ?? "" });
    return rows.get(supplier)!;
  };
  for (const i of invoices) {
    if (i.status === "cancelled" || i.open <= 0) continue;
    const r = at(i.supplier), v = i.open * i.fx_rate;
    if (isCredit(i.kind)) { r.open -= v; continue; }
    r.open += v;
    if (i.status === "blocked") { r.blocked += v; continue; }
    if (i.due_date < day) r.overdue += v;
    else if (diffDays(day, i.due_date) <= 7) r.due_soon += v;
    if (!r.next_due || i.due_date < r.next_due) r.next_due = i.due_date;
  }
  for (const w of waiting) if (w.value > 0) at(w.supplier).not_invoiced += w.value;
  const list = [...rows.values()].map((r) => ({ ...r, open: round(r.open), overdue: round(r.overdue), due_soon: round(r.due_soon), blocked: round(r.blocked), not_invoiced: round(r.not_invoiced) })).sort((a, b) => b.open + b.not_invoiced - a.open - a.not_invoiced);
  return { invoices, carrier_bills: [], carrier_bank: { lines: [], unmatched_cash: [], periods: [], reversible_cash: [], locked_lines: [], timing: [], unmatched_supplier_cash: [] }, to_invoice: waiting, payables: list, contracts: contractRows(ds, lines), returns: returnRows(ds),
    blocked: invoices.filter((i) => i.status === "blocked").length, open_value: round(sum(list, (r) => r.open)), overdue_value: round(sum(list, (r) => r.overdue)), not_invoiced_value: round(sum(list, (r) => r.not_invoiced)) };
}

// ------------------------------------------------------------------------------------------------ spend
/** Where the money goes: invoiced, ordered and still open, and what the plan will buy; and which products hang on one supplier. */
function spendOf(ds: Dataset, plan: PlanResult, lines: Map<string, PurchaseLine>, invoices: S["SupplierInvoiceView"][], vendors: View["vendors"]): S["SpendView"] {
  const round = moneyRounder(currencyOf(ds)), onTime = new Map(vendors.map((v) => [v.supplier, v.on_time])), who = new Map<string, { spent: number; committed: number; planned: number; products: Set<string> }>(), what = new Map<string, { spent: number; committed: number; planned: number }>();
  const add = (kind: "spent" | "committed" | "planned", supplier: string, location: string | undefined, product: string, v: number) => {
    const s = who.get(supplier) ?? { spent: 0, committed: 0, planned: 0, products: new Set<string>() }, key = `${location}\u0001${product}`, p = what.get(key) ?? { spent: 0, committed: 0, planned: 0 };
    s[kind] += v; s.products.add(product); who.set(supplier, s);
    if (location) { p[kind] += v; what.set(key, p); }
  };
  for (const i of invoices) if (i.status !== "cancelled") for (const l of i.lines) add("spent", i.supplier, lines.get(l.order)?.location, l.product, (isCredit(i.kind) ? -1 : 1) * l.amount * i.fx_rate);
  for (const l of lines.values()) if (!l.closed && l.open > EPS && l.supplier) add("committed", l.supplier, l.location, l.product, toCompanyCurrency(ds, l.open * (l.price ?? 0), l.currency));
  for (const o of plan.orders) { const s = o.kind === "buy" ? (ds.purchasing_sources ?? []).find((x) => x.id === o.source_id)?.supplier ?? o.origin : null; if (s) add("planned", s, o.location, o.product, o.total_cost); }

  const sources = new Map<string, Source[]>(), sole = new Map<string, number>();
  for (const s of ds.purchasing_sources ?? []) if (!s.blocked) { const k = `${s.location}\u0001${s.product}`; sources.set(k, [...(sources.get(k) ?? []), s]); }
  const sourcing = [...sources].map(([k, list]): S["ProductSourcing"] => {
    const [location, product] = k.split("\u0001"), suppliers = [...new Set(list.map((s) => s.supplier))], v = what.get(k) ?? { spent: 0, committed: 0, planned: 0 }, single = suppliers.length === 1;
    if (single) sole.set(suppliers[0], (sole.get(suppliers[0]) ?? 0) + 1);
    return { location, product, sources: suppliers.length, suppliers, spent: round(v.spent), committed: round(v.committed), planned: round(v.planned), total: round(v.spent + v.committed + v.planned), single,
      lead_time_days: Math.min(...list.map((s) => s.lead_time_days ?? 7)), on_time: single ? onTime.get(suppliers[0]) ?? null : null };
  }).sort((a, b) => b.total - a.total);
  const rows = [...who].map(([supplier, s]) => ({ supplier, spent: round(s.spent), committed: round(s.committed), planned: round(s.planned), total: round(s.spent + s.committed + s.planned), products: s.products.size, sole_for: sole.get(supplier) ?? 0, on_time: onTime.get(supplier) ?? null }))
    .sort((a, b) => b.total - a.total);
  const total = round(sum(rows, (r) => r.total)), singles = sourcing.filter((r) => r.single);
  let before = 0;
  const suppliers = rows.map((r): S["SupplierSpend"] => { const at = total > 0 ? before / total : 1; before += r.total; return { ...r, share: total > 0 ? share(r.total / total) : 0, abc: at < 0.8 ? "A" : at < 0.95 ? "B" : "C" }; });
  const since = invoices.filter((i) => i.status !== "cancelled").map((i) => i.date).sort()[0] ?? today(ds);
  return { currency: currencyOf(ds), since, total, spent: round(sum(rows, (r) => r.spent)), committed: round(sum(rows, (r) => r.committed)), planned: round(sum(rows, (r) => r.planned)), top_supplier: suppliers[0]?.supplier ?? null, top_share: suppliers[0]?.share ?? 0,
    single_products: singles.length, products: sourcing.length, single_share: total > 0 ? share(sum(singles, (r) => r.total) / total) : 0, suppliers, sourcing, notes: [] };
}

export function runPurchasing(ds: Dataset): View {
  const plan = runPlan(ds, true), round = moneyRounder(currencyOf(ds)), lines = purchaseLines(ds), requisitions = requisitionRows(ds, plan), orders = orderRows(ds, lines), vendors = vendorRows(ds, [...lines.values()]), payables = payablesOf(ds, lines);
  const open = orders.filter((o) => o.lines.some((l) => l.open > EPS)), now = requisitions.filter((r) => r.due_now);
  return {
    ok: plan.ok, as_of: today(ds), currency: plan.currency, approval_limit: ds.purchasing?.approval_limit ?? null,
    totals: { requisitions: requisitions.length, due_now: now.length, due_now_value: round(sum(now, (r) => r.value)), late_to_order: requisitions.filter((r) => r.late).length, open_orders: open.length,
      open_value: round(sum(open, (o) => toCompanyCurrency(ds, o.open_value, o.currency))), awaiting_approval: orders.filter((o) => o.status === "awaiting approval").length, to_send: orders.filter((o) => o.status === "to send").length,
      confirmations_overdue: orders.filter((o) => o.attention.some((a) => a.startsWith("confirmation overdue"))).length, late_lines: sum(orders, (o) => o.lines.filter((l) => l.open > EPS && l.days_late > 0).length), blocked_invoices: payables.blocked,
      payables_overdue: payables.overdue_value, to_invoice: payables.to_invoice.filter((w) => w.qty > 0).length },
    requisitions, orders, vendors, payables, spend: spendOf(ds, plan, lines, payables.invoices, vendors), firming_sha256: plan.firming_sha256,
  };
}
