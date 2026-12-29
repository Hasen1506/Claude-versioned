/**
 * Pure MSME "Business OS" Digest & Document Helpers (Section 1 & Section 2).
 * Decoupled from React UI so every calculation is deterministic and unit-tested.
 */
import { coveredOnTime } from "./covered";
import { localToday } from "./today";
import type {
  Dataset,
  TowerResult,
  InvoiceView,
  PlanResult,
  PurchasingView,
  SalesView,
} from "../api/types";
import { addDays } from "./firm";
import { exactMoney, hasMoney } from "./format";

export interface MsmeBuyItem {
  id: string;
  productId: string;
  productName: string;
  locationName: string;
  supplierName: string;
  qty: number;
  uom: string;
  orderDate: string;
  dueDate: string;
  value: number;
  late: boolean;
}

export interface MsmeMakeItem {
  id: string;
  productId: string;
  productName: string;
  plantName: string;
  qty: number;
  uom: string;
  startDate: string;
  dueDate: string;
  late: boolean;
}

export interface MsmeBillingItem {
  id: string;
  kind: "to_ship" | "to_invoice" | "overdue" | "unpaid" | "to_pay_out";
  customerId: string;
  customerName: string;
  summary: string;
  /** null: no price is entered */
  amount: number | null;
  dueDate: string;
  urgent: boolean;
}

export interface MsmeExcessItem {
  label: string;
  value: number;
}

export interface MsmeDigest {
  currency: string;
  companyName: string;
  ordersOnTimePct: number | null;
  openOrdersCount: number;
  cashReceivable: number;
  cashOverdue: number;
  /** Null until Buying has been calculated. */
  buysCount: number | null;
  buysValue: number | null;
  slowStockValue: number | null;
  buysThisWeek: MsmeBuyItem[];
  makesThisWeek: MsmeMakeItem[];
  billingQueue: MsmeBillingItem[];
  excessStock: MsmeExcessItem[];
}

export interface CompanyBankDetails {
  bankName: string;
  accountNo: string;
  ifsc: string;
  upiId: string;
  footerNote: string;
}

const BANK_KEY_PREFIX = "scp.bank_prefs.v1:";

const bankKey = (companyName: string, whose: string) => BANK_KEY_PREFIX + (whose ? `${whose}:` : "") + (companyName || "default").toLowerCase();

export const clearBankDetails = (userId?: string): void => {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(BANK_KEY_PREFIX)) continue;
      const rest = k.slice(BANK_KEY_PREFIX.length);
      if (!userId) {
        keys.push(k);
        continue;
      }
      // Match `${userId}:...`, `${companyId}:${userId}:...`, or unnamespaced legacy keys (no colon).
      const parts = rest.split(":");
      if (parts.length === 1 || parts[0] === userId || (parts.length >= 3 && parts[1] === userId)) {
        keys.push(k);
      }
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* ignore storage errors */
  }
};

/** The bank details printed on invoices, kept in this browser. `whose`: the company on the server and the person signed in
 *  ("" for a company of this browser), so the next person here does not get another's account number. */
export function loadBankDetails(companyName: string, whose = ""): CompanyBankDetails {
  try {
    let raw = localStorage.getItem(bankKey(companyName, whose));
    if (!raw && whose && !whose.includes(":")) {   // a person's own copy of a company on the server: what they entered there
      const suffix = `:${whose}:${(companyName || "default").toLowerCase()}`;
      const same = new Set<string | null>();
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(BANK_KEY_PREFIX) && k.endsWith(suffix)) same.add(localStorage.getItem(k));
      }
      if (same.size === 1) raw = [...same][0];
    }
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CompanyBankDetails>;
      return {
        bankName: parsed.bankName ?? "",
        accountNo: parsed.accountNo ?? "",
        ifsc: parsed.ifsc ?? "",
        upiId: parsed.upiId ?? "",
        footerNote: parsed.footerNote ?? "Thank you for your business.",
      };
    }
  } catch {
    /* ignore storage errors */
  }
  return { bankName: "", accountNo: "", ifsc: "", upiId: "", footerNote: "Thank you for your business." };
}

export function saveBankDetails(companyName: string, details: CompanyBankDetails, whose = ""): void {
  try {
    localStorage.setItem(bankKey(companyName, whose), JSON.stringify(details));
  } catch {
    /* ignore storage errors */
  }
}

/** Compute the complete plain-English MSME daily action digest from live plan, sales, buying & finance results. */
export function buildMsmeDigest(
  ds: Dataset,
  plan: PlanResult | null,
  sales: SalesView | null,
  buying: PurchasingView | null,
  tower: TowerResult | null,
): MsmeDigest {
  const currency = ds.settings?.currency || "INR";
  const companyName = ds.settings?.company_name || "Your Company";
  const start = ds.settings?.planning_start || localToday();
  const weekCutoff = addDays(start, 10);

  const locMap = new Map((ds.locations ?? []).map((l) => [l.id, l.name || l.id]));
  const prodMap = new Map((ds.products ?? []).map((p) => [p.id, p]));

  const orderPrice = new Map((ds.demand ?? []).filter((d) => d.id).map((d) => [d.id, d.price]));
  /** What the customer pays for one: the order's own price, else the product's; null when neither is entered. */
  const priceOf = (order: string, prodId: string) => orderPrice.get(order) ?? (prodMap.get(prodId)?.price || null);
  const worth = (qty: number, price: number | null | undefined) => (price == null ? null : Math.round(qty * price * 100) / 100);

  // 1. Purchases to place this week: Buying's own list, count and value, so the two screens always agree
  const buysThisWeek: MsmeBuyItem[] = (buying?.requisitions ?? []).filter((r) => r.due_now).map((r) => ({
    id: r.id,
    productId: r.product,
    productName: prodMap.get(r.product)?.name || r.product,
    locationName: locMap.get(r.location) || r.location,
    supplierName: r.supplier ? (locMap.get(r.supplier) || r.supplier) : "Pick supplier",
    qty: r.qty,
    uom: prodMap.get(r.product)?.base_uom || "EA",
    orderDate: r.order_date,
    dueDate: r.due_date,
    value: r.value,
    late: r.order_date < start,
  }));
  buysThisWeek.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || b.value - a.value);

  // 2. Production runs that start this week
  const makesThisWeek: MsmeMakeItem[] = (plan?.ok ? plan.orders : [])
    .filter((o) => o.kind === "make" && o.start_date < addDays(start, 7))
    .map((o) => ({
      id: o.id,
      productId: o.product,
      productName: prodMap.get(o.product)?.name || o.product,
      plantName: locMap.get(o.location) || o.location,
      qty: o.qty,
      uom: prodMap.get(o.product)?.base_uom || "EA",
      startDate: o.start_date,
      dueDate: o.due_date,
      late: o.start_in_past,
    }));
  makesThisWeek.sort((a, b) => a.startDate.localeCompare(b.startDate));

  // 3. Customer Orders & Billing Queue
  const billingQueue: MsmeBillingItem[] = [];
  let cashReceivable = 0;
  let cashOverdue = 0;
  let openOrdersCount = 0;

  if (sales) {
    openOrdersCount = sales.orders.filter((o) => !["invoiced", "cancelled"].includes(o.status)).length;

    for (const inv of sales.invoices) {
      if (inv.status === "cancelled" || inv.open <= 0.01) continue;
      if (inv.kind === "credit_note") {   // we owe the customer: nothing to collect
        billingQueue.push({
          id: inv.id,
          kind: "to_pay_out",
          customerId: inv.customer,
          customerName: locMap.get(inv.customer) || inv.customer,
          summary: `Credit note ${inv.id}: you owe this to the customer`,
          amount: Math.round(-inv.open * 100) / 100,
          dueDate: inv.due_date,
          urgent: false,
        });
        continue;
      }
      cashReceivable += inv.open;
      const isOverdue = inv.status === "overdue" || inv.due_date < start;
      if (isOverdue) cashOverdue += inv.open;
      billingQueue.push({
        id: inv.id,
        kind: isOverdue ? "overdue" : "unpaid",
        customerId: inv.customer,
        customerName: locMap.get(inv.customer) || inv.customer,
        summary: isOverdue ? `Invoice ${inv.id} is overdue` : `Invoice ${inv.id} awaiting payment`,
        amount: Math.round(inv.open * 100) / 100,
        dueDate: inv.due_date,
        urgent: isOverdue,
      });
    }

    for (const tb of sales.to_bill) {
      const val = worth(tb.qty, tb.price);
      billingQueue.push({
        id: `bill-${tb.order}-${tb.product}`,
        kind: "to_invoice",
        customerId: tb.customer,
        customerName: locMap.get(tb.customer) || tb.customer,
        summary: `Shipped ${tb.qty} × ${prodMap.get(tb.product)?.name || tb.product} — ready to invoice`,
        amount: val,
        dueDate: start,
        urgent: true,
      });
    }

    for (const td of sales.to_deliver.slice(0, 6)) {
      const val = worth(td.qty, priceOf(td.order, td.product));
      billingQueue.push({
        id: `ship-${td.order}-${td.product}-${td.ship_from ?? ""}`,
        kind: "to_ship",
        customerId: td.customer,
        customerName: locMap.get(td.customer) || td.customer,
        summary: `Ship ${td.qty} × ${prodMap.get(td.product)?.name || td.product} (Order ${td.order})`,
        amount: val,
        dueDate: td.ship_date,
        urgent: td.ship_date <= weekCutoff,
      });
    }
  } else {
    openOrdersCount = (ds.demand ?? []).filter((d) => d.kind === "sales_order").length;
  }

  billingQueue.sort((a, b) => Number(b.urgent) - Number(a.urgent) || (b.amount ?? 0) - (a.amount ?? 0));

  // 4. Stock nothing needs, or far more than is needed: the engine's measure, under Performance
  const excess = tower?.kpis?.find((k) => k.id === "excess_obsolete");
  const excessStock: MsmeExcessItem[] = (excess?.breakdown ?? []).map((r) => ({ label: r.label, value: r.value ?? 0 })).filter((r) => r.value > 0);

  const covered = plan?.ok ? coveredOnTime(plan.kpis) : null;
  const ordersOnTimePct = covered === null ? null : Math.round(covered * 1000) / 10;
  return {
    currency,
    companyName,
    ordersOnTimePct,
    openOrdersCount,
    cashReceivable: Math.round(cashReceivable * 100) / 100,
    cashOverdue: Math.round(cashOverdue * 100) / 100,
    buysCount: buying ? buying.totals.due_now : null,
    buysValue: buying ? buying.totals.due_now_value : null,
    slowStockValue: excess ? excess.numerator ?? null : null,
    buysThisWeek,
    makesThisWeek,
    billingQueue: billingQueue.slice(0, 12),
    excessStock: excessStock.slice(0, 8),
  };
}

/** Format a clean, ready-to-send WhatsApp message for an invoice (zero jargon, includes UPI if configured). */
export function buildWhatsAppInvoiceMessage(
  inv: InvoiceView,
  ds: Dataset,
  bank?: CompanyBankDetails,
): string {
  const company = ds.settings?.company_name || "Our Company";
  const cur = ds.settings?.currency || "INR";
  const loc = (ds.locations ?? []).find((l) => l.id === inv.customer);
  const custName = loc?.name || inv.customer;
  const lines = [
    `Hello ${custName},`,
    `Here are the details for Invoice ${inv.id} from ${company}:`,
    `• Invoice Date: ${inv.date}`,
    `• Due Date: ${inv.due_date}`,
    `• Total Amount: ${exactMoney(inv.total, cur)}`,
    hasMoney(inv.open, cur) ? `• Balance Due: ${exactMoney(inv.open, cur)}` : `• Status: Paid`,
  ];
  if (bank?.upiId) lines.push(`• Pay via UPI: ${bank.upiId}`);
  if (bank?.bankName && bank?.accountNo) {
    lines.push(`• Bank Transfer: ${bank.bankName} · A/C ${bank.accountNo}${bank.ifsc ? ` · IFSC ${bank.ifsc}` : ""}`);
  }
  lines.push(`Please quote ${inv.id} with your payment. Thank you!`);
  return lines.join("\n");
}
