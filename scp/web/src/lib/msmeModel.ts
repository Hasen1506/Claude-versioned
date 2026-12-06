/**
 * Pure MSME "Business OS" Digest & Document Helpers (Section 1 & Section 2).
 * Decoupled from React UI so every calculation is deterministic and unit-tested.
 */
import type {
  Dataset,
  FinanceResult,
  InvoiceView,
  PlanResult,
  PurchasingView,
  SalesView,
} from "../api/types";

export interface MsmeBuyItem {
  id: string;
  productId: string;
  productName: string;
  locationName: string;
  supplierName: string;
  qty: number;
  uom: string;
  dueDate: string;
  estValue: number;
  urgent: boolean;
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
  kind: "to_ship" | "to_invoice" | "overdue" | "unpaid";
  customerId: string;
  customerName: string;
  summary: string;
  amount: number;
  dueDate: string;
  urgent: boolean;
}

export interface MsmeExcessItem {
  productId: string;
  productName: string;
  locationName: string;
  onHand: number;
  weeklyDemand: number;
  weeksOfCover: number;
  tiedUpCash: number;
}

export interface MsmeDigest {
  currency: string;
  companyName: string;
  ordersOnTimePct: number | null;
  lateOrdersCount: number;
  openOrdersCount: number;
  cashReceivable: number;
  cashOverdue: number;
  urgentBuysCount: number;
  urgentBuysValue: number;
  makesThisWeekCount: number;
  cashTrappedInExcess: number;
  peakMachineLoadPct: number | null;
  bottleneckMachine: string | null;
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

export function loadBankDetails(companyName: string): CompanyBankDetails {
  try {
    const raw = localStorage.getItem(BANK_KEY_PREFIX + (companyName || "default").toLowerCase());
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

export function saveBankDetails(companyName: string, details: CompanyBankDetails): void {
  try {
    localStorage.setItem(BANK_KEY_PREFIX + (companyName || "default").toLowerCase(), JSON.stringify(details));
  } catch {
    /* ignore storage errors */
  }
}

function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Compute the complete plain-English MSME daily action digest from live plan, sales, buying & finance results. */
export function buildMsmeDigest(
  ds: Dataset,
  plan: PlanResult | null,
  sales: SalesView | null,
  buying: PurchasingView | null,
  _finance: FinanceResult | null,
): MsmeDigest {
  const currency = ds.settings?.currency || "INR";
  const companyName = ds.settings?.company_name || "Your Company";
  const start = ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const weekCutoff = addDaysIso(start, 10);
  const twoWeekCutoff = addDaysIso(start, 14);

  const locMap = new Map((ds.locations ?? []).map((l) => [l.id, l.name || l.id]));
  const prodMap = new Map((ds.products ?? []).map((p) => [p.id, p]));

  const priceOf = (prodId: string): number => {
    const p = prodMap.get(prodId);
    if (!p) return 0;
    return Number(p.standard_cost ?? 0) || Number(p.price ?? 0) || 0;
  };

  // 1. Urgent purchases from planned purchase orders + purchasing requisitions
  const buysThisWeek: MsmeBuyItem[] = [];
  const seenBuy = new Set<string>();
  if (buying?.requisitions?.length) {
    for (const r of buying.requisitions) {
      if (r.due_date > twoWeekCutoff && buysThisWeek.length >= 10) continue;
      const key = `${r.product}|${r.location}|${r.due_date}`;
      if (seenBuy.has(key)) continue;
      seenBuy.add(key);
      const prod = prodMap.get(r.product);
      const unitPrice = r.price ?? priceOf(r.product);
      buysThisWeek.push({
        id: r.id,
        productId: r.product,
        productName: prod?.name || r.product,
        locationName: locMap.get(r.location) || r.location,
        supplierName: r.supplier ? (locMap.get(r.supplier) || r.supplier) : "Pick supplier",
        qty: r.qty,
        uom: prod?.base_uom || "EA",
        dueDate: r.due_date,
        estValue: Math.round(r.qty * unitPrice * 100) / 100,
        urgent: r.due_date <= weekCutoff,
      });
    }
  } else if (plan?.ok) {
    for (const o of plan.orders) {
      if (o.kind !== "buy") continue;
      if (o.due_date > twoWeekCutoff && buysThisWeek.length >= 10) continue;
      const prod = prodMap.get(o.product);
      const unitPrice = priceOf(o.product);
      buysThisWeek.push({
        id: o.id,
        productId: o.product,
        productName: prod?.name || o.product,
        locationName: locMap.get(o.location) || o.location,
        supplierName: o.origin ? (locMap.get(o.origin) || o.origin) : "Pick supplier",
        qty: o.qty,
        uom: prod?.base_uom || "EA",
        dueDate: o.due_date,
        estValue: Math.round(o.qty * unitPrice * 100) / 100,
        urgent: o.due_date <= weekCutoff,
      });
    }
  }
  buysThisWeek.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || b.estValue - a.estValue);

  // 2. Production runs to make
  const makesThisWeek: MsmeMakeItem[] = [];
  if (plan?.ok) {
    for (const o of plan.orders) {
      if (o.kind !== "make") continue;
      if (o.due_date > twoWeekCutoff && makesThisWeek.length >= 10) continue;
      const prod = prodMap.get(o.product);
      makesThisWeek.push({
        id: o.id,
        productId: o.product,
        productName: prod?.name || o.product,
        plantName: locMap.get(o.location) || o.location,
        qty: o.qty,
        uom: prod?.base_uom || "EA",
        startDate: o.start_date,
        dueDate: o.due_date,
        late: o.due_date < start || o.start_date < start,
      });
    }
  }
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
      const val = Math.round(tb.qty * (tb.price ?? 0) * 100) / 100;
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
      const val = Math.round(td.qty * (priceOf(td.product) || 0) * 100) / 100;
      billingQueue.push({
        id: `ship-${td.order}-${td.product}`,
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

  billingQueue.sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.amount - a.amount);

  // 4. Slow / Excess Stock tying up cash (> 8 weeks of cover)
  const weeklyDemandByKey = new Map<string, number>();
  const horizonWeeks = Math.max(1, (ds.settings?.horizon_days ?? 84) / 7);
  for (const d of ds.demand ?? []) {
    const key = `${d.location}|${d.product}`;
    weeklyDemandByKey.set(key, (weeklyDemandByKey.get(key) ?? 0) + (d.qty || 0) / horizonWeeks);
  }
  const prodWeeklyDemand = new Map<string, number>();
  for (const [k, v] of weeklyDemandByKey.entries()) {
    const pid = k.split("|")[1];
    prodWeeklyDemand.set(pid, (prodWeeklyDemand.get(pid) ?? 0) + v);
  }

  const excessStock: MsmeExcessItem[] = [];
  for (const lp of ds.location_products ?? []) {
    const onHand = lp.on_hand ?? 0;
    if (onHand <= 0) continue;
    const wk = weeklyDemandByKey.get(`${lp.location}|${lp.product}`) || prodWeeklyDemand.get(lp.product) || 0;
    const woc = wk > 0.01 ? onHand / wk : 52;
    if (woc >= 8) {
      const unitCost = lp.unit_cost ?? priceOf(lp.product);
      const excessQty = Math.max(0, onHand - wk * 6);
      const cash = Math.round(excessQty * unitCost * 100) / 100;
      if (cash > 0) {
        excessStock.push({
          productId: lp.product,
          productName: prodMap.get(lp.product)?.name || lp.product,
          locationName: locMap.get(lp.location) || lp.location,
          onHand,
          weeklyDemand: Math.round(wk * 10) / 10,
          weeksOfCover: Math.min(99, Math.round(woc * 10) / 10),
          tiedUpCash: cash,
        });
      }
    }
  }
  excessStock.sort((a, b) => b.tiedUpCash - a.tiedUpCash);

  // 5. Machine load bottleneck
  let peakMachineLoadPct: number | null = null;
  let bottleneckMachine: string | null = null;
  if (plan?.ok && plan.resources?.length) {
    for (const r of plan.resources) {
      const peak = Math.max(0, ...(r.buckets ?? []).map((b) => b.utilization ?? 0));
      const pctVal = Math.round(peak * 100);
      if (peakMachineLoadPct === null || pctVal > peakMachineLoadPct) {
        peakMachineLoadPct = pctVal;
        bottleneckMachine = r.resource;
      }
    }
  }

  const ordersOnTimePct = plan?.ok ? Math.round((plan.kpis.on_time_fill_rate ?? 1) * 1000) / 10 : null;
  const lateOrdersCount = plan?.ok
    ? plan.exceptions.filter((e) => e.severity === "error" || /LATE|SHORT|DELAY/i.test(e.code)).length
    : 0;

  return {
    currency,
    companyName,
    ordersOnTimePct,
    lateOrdersCount,
    openOrdersCount,
    cashReceivable: Math.round(cashReceivable * 100) / 100,
    cashOverdue: Math.round(cashOverdue * 100) / 100,
    urgentBuysCount: buysThisWeek.filter((b) => b.urgent).length || buysThisWeek.length,
    urgentBuysValue: Math.round(buysThisWeek.reduce((s, b) => s + b.estValue, 0) * 100) / 100,
    makesThisWeekCount: makesThisWeek.length,
    cashTrappedInExcess: Math.round(excessStock.reduce((s, e) => s + e.tiedUpCash, 0) * 100) / 100,
    peakMachineLoadPct,
    bottleneckMachine,
    buysThisWeek: buysThisWeek.slice(0, 12),
    makesThisWeek: makesThisWeek.slice(0, 12),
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
    `• Total Amount: ${cur} ${inv.total.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    inv.open > 0.01 ? `• Balance Due: ${cur} ${inv.open.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `• Status: Paid`,
  ];
  if (bank?.upiId) lines.push(`• Pay via UPI: ${bank.upiId}`);
  if (bank?.bankName && bank?.accountNo) {
    lines.push(`• Bank Transfer: ${bank.bankName} · A/C ${bank.accountNo}${bank.ifsc ? ` · IFSC ${bank.ifsc}` : ""}`);
  }
  lines.push(`Please quote ${inv.id} with your payment. Thank you!`);
  return lines.join("\n");
}
