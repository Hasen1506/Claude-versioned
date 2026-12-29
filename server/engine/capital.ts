// Working capital from dated records: stock, goods sold, receivables and payables as they stood at the start of a day.
// Each measure needs MIN_DAYS of records; with less it has no value. Nothing here is estimated from payment terms.
import { addDays, bookedRate, diffDays } from "./core.ts";
import { reversedMoves } from "./execution.ts";
import { moneyRounder } from "./money.ts";
import { taxParts } from "./prices.ts";
import { reversalTarget, signedQty } from "./reversals.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { nodeKey, nodeProd } from "./plan/model.ts";
import type { Dataset } from "../types.ts";

const EPS = 1e-9;
export const MIN_DAYS = 28;
export const TREND_WEEKS = 12;
export const BUCKETS = ["not yet due", "1–30 days overdue", "31–60 days overdue", "over 60 days overdue"];
export const CREDIT = "credit to settle";
type Pair = [number, number];
type Move = NonNullable<Dataset["movements"]>[number];
type CustomerInvoice = NonNullable<Dataset["invoices"]>[number];
type SupplierInvoice = NonNullable<Dataset["supplier_invoices"]>[number];

export const netQty = (m: Move) => (m.reversal_of ? -m.qty : m.qty);

export function invoiceTotal(i: CustomerInvoice, currency = "INR"): number {
  const inv = i as CustomerInvoice & { currency?: string | null; tax_split?: string | null };
  const round = moneyRounder(inv.currency || currency);
  const lines = i.lines ?? [];
  const parts = taxParts(lines.map((l) => ({ amount: l.qty * l.price, rate: l.tax_rate ?? i.tax_rate ?? 0 })), inv.tax_split, round);
  const net = round(lines.reduce((s, l) => s + l.qty * l.price, 0));
  const tax = round(parts.reduce((s, p) => s + p.amount, 0));
  return round(net + tax);
}
export const supplierInvoiceTotal = (i: SupplierInvoice) =>
  (i.lines ?? []).reduce((s, l) => s + l.qty * l.price, 0) + (i.delivery_costs ?? 0) + (i.tax ?? 0);
const paidBefore = (payments: { date: string; amount: number; discount?: number }[] | undefined, day: string) =>
  (payments ?? []).filter((p) => p.date < day).reduce((s, p) => s + p.amount + (p.discount ?? 0), 0);
const isCredit = (i: SupplierInvoice) => i.kind === "credit_memo" || i.kind === "subsequent_credit";

const row = (m: Map<string, Pair>, k: string): Pair => {
  let v = m.get(k);
  if (!v) m.set(k, (v = [0, 0]));
  return v;
};
const earliest = (days: string[]) => days.reduce<string | null>((a, d) => (a === null || d < a ? d : a), null);
const ageBucket = (asOf: string, due: string) => {
  const late = diffDays(due, asOf);
  return late <= 0 ? BUCKETS[0] : late <= 30 ? BUCKETS[1] : late <= 60 ? BUCKETS[2] : BUCKETS[3];
};

/** Days of the most recent billing that `owed` takes up, counted back from the day before `asOf`; a day without billing
 *  counts whole. Null when the billing runs out first. */
export function countBack(owed: number, billedOn: Map<string, number>, asOf: string): number | null {
  if (owed <= EPS) return 0;
  const daysDesc = [...billedOn.keys()].filter((d) => d < asOf).sort((a, b) => b.localeCompare(a));
  if (!daysDesc.length) return null;
  let left = owed;
  for (const d of daysDesc) {
    const b = billedOn.get(d) ?? 0;
    const days = diffDays(d, asOf) - 1;
    if (b > EPS && left <= b + EPS) return days + left / b;
    left -= b;
  }
  return null;
}

export interface Capital {
  as_of: string;
  need: number;
  stockNow: number; stockAverage: number; stockByType: Map<string, Pair>;
  cogs: number; cogsDays: number; sales: number; unvalued: number;
  owedByCustomers: number; billed: number; billedDays: number; invoices: number;
  byCustomer: Map<string, Pair>; dsoOf: (customer: string) => number | null; receivableAge: Map<string, Pair>;
  owedToSuppliers: number; bought: number; boughtDays: number; supplierInvoices: number;
  bySupplier: Map<string, Pair>; payableAge: Map<string, Pair>;
  turns: number | null; dio: number | null; dso: number | null; dsoAverage: number | null; dpo: number | null; ccc: number | null;
}

/** `onHand` is the stock on the planning start; the journal rolls it back (or forward) to `asOf`. `unitValue` is the plan's. */
export function capitalAt(ds: Dataset, unitValue: Map<string, number>, onHand: Map<string, number>, asOf: string, window: number): Capital {
  const start = ds.settings.planning_start;
  const companyCurrency = ds.settings?.currency ?? "INR";
  const roundCompany = moneyRounder(companyCurrency);
  const since = addDays(asOf, -window);
  const need = Math.min(MIN_DAYS, window);
  const span = (first: string | null) => (first === null ? 0 : Math.max(0, diffDays(first > since ? first : since, asOf)));
  const types = new Map((ds.products ?? []).map((p) => [p.id, String(p.type)]));
  const typeOf = (product: string) => types.get(product) ?? "unknown";

  // An opening balance says what was already there, not that it arrived that day, so it is not rolled.
  const stock = new Map(onHand);
  const moves = (ds.movements ?? []).filter((m) => m.type !== "opening" && stock.has(nodeKey(m.location, m.product)));
  for (const m of moves) {
    const k = nodeKey(m.location, m.product);
    if (asOf <= start) {
      if (m.date >= asOf && m.date < start) stock.set(k, stock.get(k)! - signedQty(m));
    } else if (m.date >= start && m.date < asOf) {
      stock.set(k, stock.get(k)! + signedQty(m));
    }
  }

  const back = reversedMoves(ds), sold = (ds.movements ?? []).filter((m) => m.type === "sale" && m.date < asOf && !back.has(m.id) && !reversalTarget(m));
  const cogsDays = span(earliest(sold.map((m) => m.date)));
  const stockByType = new Map<string, Pair>();
  let cogs = 0, sales = 0, unvalued = 0;
  for (const m of sold) {
    if (m.date < since) continue;
    const v = unitValue.get(nodeKey(m.location, m.product)) ?? 0;
    if (v <= EPS) unvalued += 1;
    cogs += netQty(m) * v;
    row(stockByType, typeOf(m.product))[1] += netQty(m) * v;
    sales += 1;
  }

  // Average over the days: what moved on day n was not yet in the stock of the n days before it.
  const w0 = addDays(asOf, -cogsDays);
  const notYet = new Map<string, number>();
  if (cogsDays > 0) {
    for (const m of moves) {
      if (m.date < w0 || m.date >= asOf) continue;
      const k = nodeKey(m.location, m.product);
      notYet.set(k, (notYet.get(k) ?? 0) + (signedQty(m) * diffDays(w0, m.date)) / cogsDays);
    }
  }
  let stockNow = 0, stockAverage = 0;
  for (const [k, q] of stock) {
    const v = unitValue.get(k) ?? 0;
    const avg = Math.max(0, q - (notYet.get(k) ?? 0)) * v;
    stockNow += Math.max(0, q) * v;
    stockAverage += avg;
    row(stockByType, typeOf(nodeProd(k)))[0] += avg;
  }

  const bills = (ds.invoices ?? []).filter((i) => !i.cancelled && i.date < asOf);
  const billedDays = span(earliest(bills.map((i) => i.date)));
  const byCustomer = new Map<string, Pair>();
  const receivableAge = new Map<string, Pair>();
  const billedOn = new Map<string, number>();
  const customerDays = new Map<string, Map<string, number>>();
  let owedByCustomers = 0, billed = 0, invoices = 0;
  for (const i of bills) {
    const sign = i.kind === "credit_note" ? -1 : 1;
    const inv = i as CustomerInvoice & { currency?: string | null; fx_rate?: number | null };
    const rate = bookedRate(ds, inv);
    const total = roundCompany(invoiceTotal(i, inv.currency || companyCurrency) * rate);
    const paid = roundCompany(paidBefore(i.payments, asOf) * rate);
    const left = Math.max(0, roundCompany(total - paid));
    owedByCustomers += sign * left;
    row(byCustomer, i.customer)[0] += sign * left;
    billedOn.set(i.date, (billedOn.get(i.date) ?? 0) + sign * total);
    const own = customerDays.get(i.customer) ?? customerDays.set(i.customer, new Map()).get(i.customer)!;
    own.set(i.date, (own.get(i.date) ?? 0) + sign * total);
    if (left > 0.005) {
      const r = row(receivableAge, sign < 0 ? CREDIT : ageBucket(asOf, i.due_date));
      r[0] += sign * left;
      r[1] += 1;
    }
    if (i.date >= since) {
      billed += sign * total;
      row(byCustomer, i.customer)[1] += sign * total;
      invoices += 1;
    }
  }
  owedByCustomers = Math.max(0, owedByCustomers);

  const costs = (ds.supplier_invoices ?? []).filter((i) => !i.cancelled && i.date < asOf);
  const boughtDays = span(earliest(costs.map((i) => i.date)));
  const bySupplier = new Map<string, Pair>();
  const payableAge = new Map<string, Pair>();
  let owedToSuppliers = 0, bought = 0, supplierInvoices = 0;
  for (const i of costs) {
    const sign = isCredit(i) ? -1 : 1;
    const rate = bookedRate(ds, i), total = supplierInvoiceTotal(i) * rate;
    const left = Math.max(0, total - paidBefore(i.payments, asOf) * rate);
    owedToSuppliers += sign * left;
    row(bySupplier, i.supplier)[0] += sign * left;
    if (left > 0.005) {
      const r = row(payableAge, sign < 0 ? CREDIT : ageBucket(asOf, i.due_date));
      r[0] += sign * left;
      r[1] += 1;
    }
    if (i.date >= since) {
      bought += sign * total;
      row(bySupplier, i.supplier)[1] += sign * total;
      supplierInvoices += 1;
    }
  }
  owedToSuppliers = Math.max(0, owedToSuppliers);

  const cogsOk = cogsDays >= need && cogs > EPS;
  const billedOk = billedDays >= need && billed > EPS;
  const boughtOk = boughtDays >= need && bought > EPS;
  const dio = cogsOk ? (stockAverage / cogs) * cogsDays : null;
  const turns = cogsOk && stockAverage > EPS ? ((cogs / cogsDays) * 365) / stockAverage : null;
  const dsoAverage = billedOk ? (owedByCustomers / billed) * billedDays : null;
  const dso = billedOk ? (countBack(owedByCustomers, billedOn, asOf) ?? dsoAverage) : null;
  const dpo = boughtOk ? (owedToSuppliers / bought) * boughtDays : null;
  return {
    as_of: asOf, need, stockNow, stockAverage, stockByType, cogs, cogsDays, sales, unvalued,
    owedByCustomers, billed, billedDays, invoices, byCustomer, receivableAge,
    dsoOf: (c) => {
      const v = byCustomer.get(c) ?? [0, 0];
      return countBack(Math.max(0, v[0]), customerDays.get(c) ?? new Map(), asOf)
        ?? (v[1] > EPS ? (v[0] / v[1]) * billedDays : null);
    },
    owedToSuppliers, bought, boughtDays, supplierInvoices, bySupplier, payableAge,
    turns, dio, dso, dsoAverage, dpo, ccc: dio === null || dso === null || dpo === null ? null : dio + dso - dpo,
  };
}

/** Each stocking place's stock on the planning start; customers hold none of ours. */
export function stockOnStart(ds: Dataset, nodes: { location: string; product: string; on_hand: number }[]): Map<string, number> {
  const data = canonicalPlanInput(ds);
  return new Map(nodes.filter((n) => data.locationById.get(n.location)?.type !== "customer")
    .map((n) => [nodeKey(n.location, n.product), n.on_hand]));
}
