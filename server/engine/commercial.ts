import { bookedRate, toCompanyCurrency } from "./core.ts";
import { Refused } from "../refused.ts";
import { hsnOf, splitBetween, supplyPlace } from "./gst.ts";
import { moneyRounder, currencyDigits } from "./money.ts";
import { invoicedOn, invoiceLines, isCredit, supplierInvoiceTotals } from "./purchases.ts";
import { buildSalesView, invoiceTotals } from "./selling.ts";
import { ACCOUNT, bookedOn, entityOfLocation, stockLedger, type Posting } from "./stockbooks.ts";
import type { AccountingView, Dataset, S } from "../types.ts";

/** The books: a journal voucher for everything that happened, the trial balance, and the files an accountant takes away. */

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
  { code: "5230", name: "Supplier Cash Discounts", group: "Expenses", nature: "expense", ledger: "general" },
  { code: "5240", name: "Goods In and Out Without an Order", group: "Expenses", nature: "expense", ledger: "general" },
  { code: "5250", name: "Exchange Gain or Loss", group: "Expenses", nature: "expense", ledger: "general" },
];

/** A number for each payment of a document: the bank's reference, or which payment it is. Two of one reference are still two. */
function paymentNumbers(doc: string, payments: { reference?: string | null }[]): string[] {
  const named = new Set(payments.map((p) => (p.reference ?? "").trim().toUpperCase())), used = new Set<string>();
  return payments.map((p, i) => {
    const own = (p.reference ?? "").trim();
    let ref = own || String(i + 1);
    for (let n = own ? 2 : i + 1; used.has(ref.toUpperCase()) || (ref !== own && named.has(ref.toUpperCase())); n++) ref = own ? `${own}/${n}` : `${i + 1}/${n}`;
    used.add(ref.toUpperCase());
    return `${doc}:${ref}`;
  });
}

/** Resolve a legal-entity export filter against the main company name/Tally name or `ds.entities`. Refuses unknown names. */
function resolveEntityFilter(ds: Dataset, companyFilter?: string): { id: string | null; name: string; tallyName: string } {
  const mainName = ds.settings?.company_name ?? "Company";
  const mainTally = ds.finance?.tally_company?.trim() || mainName;
  const q = (companyFilter ?? "").trim();
  if (!q) return { id: null, name: mainName, tallyName: mainTally };
  const ql = q.toLowerCase();
  if (ql === mainName.trim().toLowerCase() || ql === mainTally.toLowerCase()) {
    return { id: null, name: mainName, tallyName: mainTally };
  }
  const ent = (ds.entities ?? []).find((e) => e.id.trim().toLowerCase() === ql || (e.name ?? "").trim().toLowerCase() === ql);
  if (!ent) throw new Refused(`Unknown company "${q}".`, 422);
  return { id: ent.id, name: ent.name || ent.id, tallyName: ent.name || ent.id };
}

/** The books. With a period, the vouchers and the debit and credit columns are those of the period; balances, and what the
 *  parties owe, are as they stood at its end. The checks compare the documents as they are now, so they always read every voucher. */
export function buildAccountingView(ds: Dataset, from?: string, to?: string, companyFilter?: string): AccountingView {
  if (from && to && from > to) throw new Refused(`The period starts on ${from}, after it ends on ${to}.`, 422);
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency ?? "INR";
  const digits = currencyDigits(currency);
  const unit = 10 ** -digits;
  const half = unit / 2;
  const tol = digits === 0 ? 1 : 5 * unit;
  const round = moneyRounder(currency);
  const target = resolveEntityFilter(ds, companyFilter);
  const company = target.name;
  const locName = new Map((ds.locations ?? []).map((l) => [l.id, l.name || l.id]));
  const acctByCode = new Map(CHART_OF_ACCOUNTS.map((a) => [a.code, a]));
  const locMatchesEntity = (locId?: string | null) => !target.id || (!!locId && entityOfLocation(ds, locId) === target.id);
  const poLocById = new Map((ds.purchase_orders ?? []).map((p) => [p.id, p.location]));
  const recLocById = new Map([...(ds.receipts ?? []), ...(ds.closed_orders ?? [])].map((r) => [r.id, r.location]));
  const supplierInvMatchesEntity = (si: NonNullable<Dataset["supplier_invoices"]>[number]) => {
    if (!target.id) return true;
    return (si.lines ?? []).some((l) => {
      const loc = recLocById.get(l.order) ?? poLocById.get(l.order.replace(/-\d+$/, ""));
      return locMatchesEntity(loc);
    });
  };

  const vouchers: S["Voucher"][] = [];
  let vSeq = 1;
  let minDate = start;
  let maxDate = start;
  let sawCustomerCashDiscount = false;

  const addVoucher = (date: string, type: string, doc: string, narration: string, lines: S["JournalLine"][]) => {
    const clean = lines.filter((l) => Math.abs(l.debit) >= half || Math.abs(l.credit) >= half);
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
      currency_digits: digits,
    });
  };

  const makeLine = (
    account: string,
    debit: number,
    credit: number,
    extra?: { party?: string; location?: string; product?: string; production_order?: string; bank_account?: string | null },
  ): S["JournalLine"] => ({
    account,
    party: extra?.party ?? "",
    location: extra?.location ?? "",
    product: extra?.product ?? "",
    production_order: extra?.production_order ?? "",
    bank_account: extra?.bank_account ?? null,
    debit: round(debit),
    credit: round(credit),
  });

  // 1. The stock ledger: opening stock, goods movements and what supplier invoices change in the cost of goods
  const ledger = stockLedger(ds, "group"), wipByOrder = new Map<string, { order: string; product: string; location: string; issued: number; received: number }>();
  const both = (account: string, amount: number, extra?: Parameters<typeof makeLine>[3]) => makeLine(account, Math.max(0, amount), Math.max(0, -amount), extra);
  const opening = ledger.opening.filter((b) => b.value > 0 && locMatchesEntity(b.location)).map((b) => makeLine("1400", b.value, 0, { location: b.location, product: b.product }));
  const firstDay = ledger.postings.reduce((d, p) => (d && d <= p.date ? d : p.date), "") || start;   // the first posting's day: it stays when the plan moves on
  if (opening.length) addVoucher(firstDay, "opening", "OPEN-STOCK", "Opening stock valuation", [...opening, makeLine(ACCOUNT.opening, 0, opening.reduce((s, l) => s + l.debit, 0))]);
  const VOUCHER: Record<string, [string, (p: Posting) => string]> = {
    "goods receipt": ["goods_receipt", (p) => `${p.qty} ${p.product} received at ${p.location}`], "returned to supplier": ["supplier_return", (p) => `${-p.qty} ${p.product} sent back from ${p.location}`],
    "production receipt": ["production_receipt", (p) => `${p.qty} ${p.product} made at ${p.location}`], "returned by a customer": ["cogs", (p) => `${p.qty} ${p.product} came back to ${p.location}`],
    "transfer in": ["stock_transfer", (p) => `${p.qty} ${p.product} arrived at ${p.location}`], "transfer out": ["stock_transfer", (p) => `${-p.qty} ${p.product} left ${p.location}`],
    issue: ["production_issue", (p) => `${-p.qty} ${p.product} issued for ${p.reference || "production"}`], sale: ["cogs", (p) => `Cost of ${-p.qty} ${p.product} shipped from ${p.location}`],
    scrap: ["scrap", (p) => `${-p.qty} ${p.product} scrapped at ${p.location}`], opening: ["opening", (p) => `Opening stock of ${p.qty} ${p.product} at ${p.location}`],
    "count difference": ["count_adjustment", (p) => `Count of ${p.product} at ${p.location}: ${p.qty > 0 ? "+" : ""}${p.qty}`], returned: ["supplier_return", (p) => `${-p.qty} ${p.product} sent back from ${p.location}`],
    "job charge": ["goods_receipt", (p) => `Job work on ${p.qty} ${p.product} for ${p.reference}`], "third-party dispatch": ["cogs", (p) => `${p.qty} ${p.product} sent by the supplier straight to the customer`],
    revaluation: ["revaluation", (p) => `${p.product} at ${p.location} revalued: ${p.why}`],
  }, BOOKED = new Set(["job charge", "third-party dispatch", "revaluation"]);   // no stock moved
  const said = new Map<string, [string, string]>();
  for (const p of ledger.postings) {
    if (!p.movement && !BOOKED.has(p.what)) continue;
    if (!locMatchesEntity(p.location)) continue;
    const at = { location: p.location, product: p.product }, onWip = p.rest.find((r) => r.account === ACCOUNT.wip), first = p.reverses ? said.get(p.reverses) : undefined, kind = VOUCHER[p.what] ?? VOUCHER["count difference"];
    const [type, text]: [string, string] = first ? [first[0], `Reversal of: ${first[1]}`] : [kind[0], kind[1](p)];
    said.set(p.doc, [type, text]);
    if (onWip && p.reference) {
      const w = wipByOrder.get(p.reference) ?? { order: p.reference, product: p.product, location: p.location, issued: 0, received: 0 };
      if (onWip.amount > 0) w.issued += onWip.amount; else w.received -= onWip.amount;
      wipByOrder.set(p.reference, w);
    }
    addVoucher(p.date, type, p.doc, text, [...(p.amount ? [both("1400", p.amount, at)] : []), ...p.rest.map((r) => both(r.account, r.amount, r.account === ACCOUNT.wip ? { ...at, production_order: p.reference ?? "" } : at))]);
  }

  /** A cancelled document stays in the books of its own day, and the voucher just made for it is turned round on the day it was cancelled. */
  const takeBack = (date: string, type: string, doc: string) => {
    const was = vouchers.at(-1);
    if (was?.document === doc) addVoucher(date, type, `${doc}-CANCELLED`, `${doc} cancelled`, was.lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })));
  };

  // 2. Customer Invoices & Payments -> AR / Revenue / Tax / Bank
  for (const inv of ds.invoices ?? []) {
    if (inv.cancelled && !inv.cancelled_on) continue;
    if (target.id && inv.entity !== target.id) continue;
    const { net, tax, total } = invoiceTotals(inv, currency);
    if (total >= half) {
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
      if (inv.cancelled) takeBack(inv.cancelled_on!, inv.kind === "credit_note" ? "sales_invoice" : "credit_note", inv.id);
    }
    const paidAs = paymentNumbers(inv.id, inv.payments ?? []);
    for (const [n, p] of (inv.payments ?? []).entries()) {
      const off = round(p.discount ?? 0), amt = round(p.amount + off);
      if (amt < half) continue;
      if (inv.kind === "credit_note") {
        addVoucher(p.date, "customer_payment", paidAs[n], `Paid out to ${inv.customer} on ${inv.id}`, [
          makeLine("1200", amt, 0, { party: inv.customer }),
          makeLine("1100", 0, amt, { party: inv.customer }),
        ]);
        continue;
      }
      if (off > 0) sawCustomerCashDiscount = true;
      addVoucher(p.date, "customer_payment", paidAs[n], `Receipt from ${inv.customer} on ${inv.id}`, [
        makeLine("1100", p.amount, 0, { party: inv.customer }),
        ...(off > 0 ? [makeLine("4100", off, 0, { party: inv.customer })] : []),   // cash discount reduces revenue; output tax 2200 stays unchanged unless a GST s.15(3)(b) credit note is issued
        makeLine("1200", 0, amt, { party: inv.customer }),
      ]);
    }
  }

  // 3. Supplier invoices and payments: what was owed for the goods becomes a payable, with the tax to claim back
  for (const si of ds.supplier_invoices ?? []) {
    if (si.cancelled && !si.cancelled_on) continue;
    if (!supplierInvMatchesEntity(si)) continue;
    const cur = si.currency || currency, credit = isCredit(si.kind), sign = credit ? -1 : 1, rate = bookedRate(ds, { currency: cur, fx_rate: si.fx_rate }), own = (n: number) => round(n * rate), party = { party: si.supplier };
    const goodsOf = (back: boolean) => ledger.postings.filter((p) => !p.movement && p.doc === si.id && !!p.reverses === back).flatMap((p) => [...(p.amount ? [both("1400", p.amount, { ...party, location: p.location, product: p.product })] : []), ...p.rest.map((r) => both(r.account, r.amount, { ...party, location: p.location, product: p.product }))]);
    const goods = goodsOf(false), tax = sign * own(si.tax ?? 0), invOwed = round(goods.reduce((s, l) => s + l.debit - l.credit, 0) + tax);
    addVoucher(bookedOn(si), credit ? "supplier_credit" : "supplier_invoice", si.id, `${si.kind === "invoice" ? "Supplier invoice" : credit ? "Supplier credit" : "Supplier debit"} ${si.id} (${si.supplier})${bookedOn(si) === si.date ? "" : `, dated ${si.date}`}`, [...goods, both("1250", tax, party), both("2100", -invOwed, party)]);
    if (si.cancelled) addVoucher(si.cancelled_on!, credit ? "supplier_invoice" : "supplier_credit", `${si.id}-CANCELLED`, `${si.id} cancelled (${si.supplier})`, [...goodsOf(true), both("1250", -tax, party), both("2100", invOwed, party)]);
    const paidAs = paymentNumbers(si.id, si.payments ?? []);
    const docHalf = (10 ** -currencyDigits(cur)) / 2;
    const docTotal = supplierInvoiceTotals(si, cur).total;
    let docSettled = 0, apCleared = 0;
    const postedByPayment = new Map<number, { owed: number; off: number; cash: number }>();
    for (const [n, p] of (si.payments ?? []).entries()) {   // a refund, or a payment taken back, is the same turned round
      let owed: number, off: number, cash: number;
      if (p.reverses && postedByPayment.has(p.reverses)) {
        const prev = postedByPayment.get(p.reverses)!;
        owed = -prev.owed; off = -prev.off; cash = -prev.cash;
        docSettled += p.amount + (p.discount ?? 0);
      } else {
        off = sign * own(p.discount ?? 0);
        const rawOwed = sign * own(p.amount);
        docSettled += p.amount + (p.discount ?? 0);
        // Book any cumulative FX rounding residual on the final settling installment so AP 2100 clears to exactly 0.
        const settlesAll = !si.cancelled && !p.reverses && Math.abs(docTotal - docSettled) < docHalf;
        owed = settlesAll ? round(invOwed - apCleared - off) : rawOwed;
        cash = p.fx_rate ? sign * round(p.amount * bookedRate(ds, { currency: cur, fx_rate: p.fx_rate })) : rawOwed;
      }
      postedByPayment.set(n + 1, { owed, off, cash });
      apCleared = round(apCleared + owed + off);
      addVoucher(p.date, "supplier_payment", paidAs[n], `${p.reverses ? "Payment taken back from" : credit ? "Refund from" : "Payment to"} ${si.supplier} on ${si.id}`, [both("2100", round(owed + off), party), both("1100", -cash, { ...party, bank_account: p.bank_account ?? null }), both("5230", -off, party), both("5250", round(cash - owed), party)]);
    }
  }

  // Aggregate Trial Balance & Party Sub-Ledgers
  const inPeriod = (date: string) => (!from || date >= from) && (!to || date <= to), shown = vouchers.filter((v) => inPeriod(v.date));
  const balMap = new Map<string, { debit: number; credit: number; before: number; all: number }>();
  const partyMap = new Map<string, { account: string; party: string; debit: number; credit: number; before: number }>();
  let totalDebit = 0;
  let totalCredit = 0;

  for (const v of vouchers) {
    const now = inPeriod(v.date), later = !!to && v.date > to;
    for (const ln of v.lines) {
      totalDebit += ln.debit;
      totalCredit += ln.credit;
      const b = balMap.get(ln.account) ?? { debit: 0, credit: 0, before: 0, all: 0 };
      b.all += ln.debit - ln.credit;
      if (now) { b.debit += ln.debit; b.credit += ln.credit; } else if (!later) b.before += ln.debit - ln.credit;
      balMap.set(ln.account, b);
      if (later) continue;
      if (ln.party && (ln.account === "1200" || ln.account === "2100")) {
        const pk = `${ln.account}|${ln.party}`;
        const p = partyMap.get(pk) ?? { account: ln.account, party: ln.party, debit: 0, credit: 0, before: 0 };
        if (now) { p.debit += ln.debit; p.credit += ln.credit; } else p.before += ln.debit - ln.credit;
        partyMap.set(pk, p);
      }
    }
  }

  const balances: S["AccountBalance"][] = [...balMap.entries()]
    .filter(([, b]) => Math.abs(b.debit) + Math.abs(b.credit) + Math.abs(b.before) >= half)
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
        debit: round(b.debit),
        credit: round(b.credit),
        balance: round(b.before + b.debit - b.credit),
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
      debit: round(p.debit),
      credit: round(p.credit),
      balance: round(p.before + p.debit - p.credit),
    };
  });

  const rev = balances.filter((b) => b.nature === "income").reduce((s, b) => s + (b.credit - b.debit), 0);
  const exp = balances.filter((b) => b.nature === "expense").reduce((s, b) => s + (b.debit - b.credit), 0);
  const profit = round(rev - exp);
  const tbBalanced = Math.abs(totalDebit - totalCredit) <= tol;

  const productionWip: S["ProductionWip"][] = [...wipByOrder.values()].map((w) => {
    const settled = w.received >= w.issued - unit;
    const bal = round(Math.max(0, w.issued - w.received));
    return {
      order: w.order,
      location: w.location,
      product: w.product,
      company,
      completed_on: settled ? start : null,
      balance_minor: Math.round(bal * 10 ** digits),
      other_company_wip: false,
      settlement: settled ? "settled" : null,
    };
  });

  const balanceOf = (account: string) => round(balMap.get(account)?.all ?? 0);
  const check = (what: string, journal: number, other: number, words: string) => {
    const expected = round(other), ok = Math.abs(journal - expected) <= tol;
    return { company, what, journal: round(journal), expected, ok, why: ok ? `The account agrees with ${words}.` : `The account stands at ${round(journal)}, but ${words} ${words.startsWith("the open") ? "are" : "is"} ${expected}.` };
  };
  // what is here and not billed, less what is billed or paid for and not here: goods to be replaced are owed to us until they come
  const lines = invoiceLines(ds), billed = invoicedOn(ds).net, awaited = [...lines.values()].filter((l) => (l.posted || billed.has(l.id)) && locMatchesEntity(l.location)).reduce((s, l) => {
    const qty = l.received - (billed.get(l.id) ?? 0), booked = ledger.openFor(l.id);   // at what it came in for: the order's price and the rate may have changed since
    return s + (Math.abs(booked.qty - qty) <= 1e-6 ? booked.value : booked.qty ? qty * (booked.value / booked.qty) : round(toCompanyCurrency(ds, qty * (l.price ?? 0), l.currency)));
  }, 0);
  const owing = (ds.supplier_invoices ?? []).filter((i) => !i.cancelled && supplierInvMatchesEntity(i)).reduce((s, i) => s + (isCredit(i.kind) ? -1 : 1) * supplierInvoiceTotals(i, i.currency || currency).open * bookedRate(ds, i), 0);
  const notes: string[] = [];
  if (sawCustomerCashDiscount) {
    notes.push("Customer cash discounts debit Sales Revenue (4100) and leave Output Tax Payable (2200) unchanged; issue a GST credit note under s.15(3)(b) if tax is to be reversed.");
  }

  return {
    as_of: start,
    period_start: from || minDate,
    period_end: to || maxDate,
    currency,
    companies: [{ id: target.id ?? company, name: company, tally_name: target.tallyName, vouchers: shown.length, profit }],
    accounts: CHART_OF_ACCOUNTS,
    balances,
    parties,
    vouchers: shown,
    voucher_count: shown.length,
    checks: [
      {
        company,
        what: "Trial balance",
        journal: round(totalDebit),
        expected: round(totalCredit),
        ok: tbBalanced,
        why: tbBalanced
          ? `Balanced across all ${vouchers.length} voucher(s): debits equal credits (${round(totalDebit)}).`
          : `Out of balance: debits ${round(totalDebit)} vs credits ${round(totalCredit)}.`,
      },
      check("Stock", balanceOf("1400"), [...ledger.stock.values()].filter((b) => locMatchesEntity(b.location)).reduce((s, b) => s + b.value, 0), "the value of the stock at every place"),
      check("Goods received, not invoiced", -balanceOf(ACCOUNT.received), awaited, "what is received and not billed yet, at the price it was booked at"),
      check("Suppliers", -balanceOf("2100"), owing, "the open amounts of the supplier invoices"),
    ],
    production_wip: productionWip,
    notes,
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

/** The voucher type Tally files it under. Money in or out is told by the bank's side: a refund to a customer is a payment. */
function tallyVoucherType(v: S["Voucher"]): string {
  const type: Record<string, string> = { sales_invoice: "Sales", credit_note: "Credit Note", supplier_invoice: "Purchase", supplier_credit: "Debit Note" };
  if (type[v.type]) return type[v.type];
  const bank = v.lines.filter((l) => l.account === "1100").reduce((s, l) => s + l.debit - l.credit, 0);
  return v.type.endsWith("_payment") && bank ? (bank > 0 ? "Receipt" : "Payment") : "Journal";
}

/** Genuine Tally Prime ENVELOPE XML voucher import file with balanced debit/credit entries. */
export function exportAccountingTallyXml(
  ds: Dataset,
  start?: string,
  end?: string,
  companyFilter?: string,
  bankDetail = false,
): S["AccountingExport"] {
  const view = buildAccountingView(ds, start, end, companyFilter);
  const company = view.companies[0]?.tally_name || "Company", currency = ds.settings?.currency ?? "INR";
  const round = moneyRounder(currency), digits = currencyDigits(currency), half = (10 ** -digits) / 2;
  const ledgers = (ds.finance?.ledgers ?? {}) as Record<string, string>;
  const bankLedgers = (ds.finance?.tally_bank_ledgers ?? {}) as Record<string, string>;
  const places = new Map((ds.locations ?? []).map((l) => [l.id, l])), us = { tax_id: ds.settings?.company_tax_id, region: ds.settings?.company_region }, invoices = new Map((ds.invoices ?? []).map((i) => [i.id, i]));
  const accName = (code: string) => ledgers[code]?.trim() || view.accounts.find((a) => a.code === code)?.name || code;
  // only what a customer owes or a supplier is owed stands on a ledger of its own; two parties of one name keep their ids apart
  const nameOf = (party: string) => {
    const name = places.get(party)?.name?.trim() || party;
    return (ds.locations ?? []).filter((l) => l.name?.trim() === name).length > 1 || view.accounts.some((a) => accName(a.code) === name) ? `${name} (${party})` : name;
  };
  const isParty = (l: S["JournalLine"]) => (l.account === "1200" || l.account === "2100") && !!l.party.trim();
  /** The tax on a sale by the ledgers a GST return is made from. */
  const linesOf = (v: S["Voucher"]): { ledger: string; debit: number; credit: number; account: string; bank_account: string | null }[] => v.lines.flatMap((l) => {
    if (isParty(l)) return [{ ledger: nameOf(l.party.trim()), debit: l.debit, credit: l.credit, account: l.account, bank_account: null }];
    if (bankDetail && l.account === "1100" && l.bank_account) {
      const bankLedger = bankLedgers[l.bank_account]?.trim() || `${accName("1100")} - ${l.bank_account}`;
      return [{ ledger: bankLedger, debit: l.debit, credit: l.credit, account: l.account, bank_account: l.bank_account }];
    }
    const inv = l.account === "2200" ? invoices.get(v.document.replace(/-CANCELLED$/, "")) : undefined, split = inv && (inv.tax_split || (/^\d\d$/.test(supplyPlace(us.tax_id, us.region)) ? splitBetween(us, places.get(inv.customer)) : null));
    if (!inv || !split) return [{ ledger: accName(l.account), debit: l.debit, credit: l.credit, account: l.account, bank_account: l.bank_account ?? null }];
    const by = new Map<string, number>();
    for (const p of invoiceTotals({ ...inv, tax_split: split }, currency).parts) by.set(p.name, round((by.get(p.name) ?? 0) + p.amount));
    return [...by].map(([name, amount]) => ({ ledger: ledgers[name]?.trim() || `Output ${name}`, debit: l.debit > 0 ? amount : 0, credit: l.debit > 0 ? 0 : amount, account: l.account, bank_account: null }));
  });
  // Tally takes a second voucher of one number for the first sent again: a document's later vouchers (its reversal, a second
  // payment of one reference) carry a number of their own. Counted over the whole journal, so a period's file has the same numbers.
  const whole = start || end ? buildAccountingView(ds, undefined, undefined, companyFilter).vouchers : view.vouchers, key = (n: string) => n.trim().toUpperCase();
  const numbers = new Map<string, string>(), named = new Set(whole.map((v) => key(v.document))), used = new Set<string>();
  for (const v of whole) {
    const back = v.narration.startsWith("Reversal of: "), next = (n: number) => (n === 1 ? v.document : back && n === 2 ? `${v.document}/R` : `${v.document}/${n}`);
    let n = 1;
    while (used.has(key(next(n))) || (n > 1 && named.has(key(next(n))))) n++;
    used.add(key(next(n)));
    numbers.set(v.number, next(n));
  }
  const messages = view.vouchers.map((v) => {
    const vtype = tallyVoucherType(v), party = v.lines.find(isParty);
    const dt = tallyDate(v.date);
    const ledgerBlocks = linesOf(v).map((ln) => {
      const isDebit = ln.debit >= half;
      // Tally Prime convention: Debit = ISDEEMEDPOSITIVE Yes & negative AMOUNT; Credit = No & positive AMOUNT
      const amt = isDebit ? -Math.abs(ln.debit) : Math.abs(ln.credit);
      const bankXml = bankDetail && ln.account === "1100" ? `
            <BANKALLOCATIONS.LIST>
              <DATE>${dt}</DATE>
              <INSTRUMENTDATE>${dt}</INSTRUMENTDATE>
              <TRANSACTIONTYPE>Inter Bank Transfer</TRANSACTIONTYPE>
              <PAYMENTFAVOURING>${escXml(party ? nameOf(party.party.trim()) : company)}</PAYMENTFAVOURING>
              <INSTRUMENTNUMBER>${escXml(v.document)}</INSTRUMENTNUMBER>${ln.bank_account ? `
              <BANKNAME>${escXml(ln.bank_account)}</BANKNAME>` : ""}
              <AMOUNT>${amt.toFixed(digits)}</AMOUNT>
            </BANKALLOCATIONS.LIST>` : "";
      return `          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escXml(ln.ledger)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isDebit ? "Yes" : "No"}</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt.toFixed(digits)}</AMOUNT>${bankXml}
          </ALLLEDGERENTRIES.LIST>`;
    });
    return `        <TALLYMESSAGE xmlns:UDF="TallyUDF">
          <VOUCHER VCHTYPE="${escXml(vtype)}" ACTION="Create">
            <DATE>${dt}</DATE>
            <VOUCHERTYPENAME>${escXml(vtype)}</VOUCHERTYPENAME>
            <VOUCHERNUMBER>${escXml(numbers.get(v.number)!)}</VOUCHERNUMBER>${party ? `
            <PARTYLEDGERNAME>${escXml(nameOf(party.party.trim()))}</PARTYLEDGERNAME>` : ""}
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
    name: bankDetail ? `tally-vouchers-bank-detail-${view.as_of}.xml` : `tally-vouchers-${view.as_of}.xml`,
    text: xml,
  };
}

/** A name as a CSV cell: quoted, and never read by a spreadsheet as a formula. */
const csvText = (v: unknown) => `"${String(v ?? "").replace(/^(?=[=+\-@\t\r])/, "'").replaceAll('"', '""')}"`;

/** Indian GST GSTR-1 B2B Sales Invoice Register CSV with CGST/SGST vs IGST split. */
export function exportGstr1Csv(ds: Dataset, start?: string, end?: string, companyFilter?: string): S["AccountingExport"] {
  const target = resolveEntityFilter(ds, companyFilter);
  const currency = ds.settings?.currency ?? "INR";
  const round = moneyRounder(currency), digits = currencyDigits(currency);
  const sv = buildSalesView(ds);
  const locMap = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const us = { tax_id: ds.settings?.company_tax_id, region: ds.settings?.company_region };
  const rows = [
    "gstin,customer_name,invoice_no,invoice_date,invoice_type,place_of_supply,tax_split,taxable_value,cgst,sgst,igst,invoice_total,status",
  ];
  // cancelled in the period it was made in, it was never a supply; cancelled after it, it stays there and is taken back in the period of the cancelling
  const within = (day: string) => (!start || day >= start) && (!end || day <= end), rowsOf = (ds.invoices ?? []).flatMap((inv) => {
    if (target.id && inv.entity !== target.id) return [];
    const made = within(inv.date), undone = inv.cancelled && (!inv.cancelled_on || within(inv.cancelled_on));
    return made === !!undone ? [] : [{ inv, undone: !!undone }];
  }).filter(({ inv }) => !inv.cancelled || inv.cancelled_on);
  for (const { inv, undone } of rowsOf) {
    const loc = locMap.get(inv.customer);
    const gstin = (loc?.tax_id ?? "").trim();
    const split = inv.tax_split || splitBetween(us, loc);
    const sign = (inv.kind === "credit_note") !== undone ? -1 : 1;
    const t = invoiceTotals({ ...inv, tax_split: split }, currency), of = (name: string) => round(t.parts.filter((x) => x.name === name).reduce((a, x) => a + x.amount, 0));
    const taxable = t.net, cgst = of("CGST"), sgst = of("SGST"), igst = of("IGST"), total = t.total;
    const viewRow = sv.invoices.find((x) => x.id === inv.id);
    // CDNR is strictly for registered (GSTIN) recipients; unregistered (B2C) credit/cancel rows stay in B2CS.
    const invType = gstin ? (undone || inv.kind === "credit_note" ? "CDNR" : "B2B") : undone || inv.kind === "credit_note" ? "B2CS" : "B2C";
    rows.push(
      [
        csvText(gstin),
        csvText(loc?.name || inv.customer),
        csvText(inv.id),
        undone ? inv.cancelled_on : inv.date,
        invType,
        csvText(loc?.region || (/^\d\d/.test(gstin) ? gstin.slice(0, 2) : "")),   // unknown stays blank: never our own by guess
        split === "cgst_sgst" ? "Intra-state (CGST+SGST)" : "Inter-state (IGST)",
        (sign * taxable).toFixed(digits),
        (sign * cgst).toFixed(digits),
        (sign * sgst).toFixed(digits),
        (sign * igst).toFixed(digits),
        (sign * total).toFixed(digits),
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

export function exportAccountingCsv(
  ds: Dataset,
  start?: string,
  end?: string,
  companyFilter?: string,
  bankDetail = false,
): S["AccountingExport"] {
  const view = buildAccountingView(ds, undefined, undefined, companyFilter);
  const currency = ds.settings?.currency ?? "INR", digits = currencyDigits(currency);
  const bankLedgers = (ds.finance?.tally_bank_ledgers ?? {}) as Record<string, string>;
  const rows = [
    bankDetail
      ? "date,voucher,type,document,account,party,debit,credit,bank_account,bank_ledger,narration"
      : "date,voucher,type,document,account,party,debit,credit,narration",
  ];
  for (const v of view.vouchers) {
    if ((start && v.date < start) || (end && v.date > end)) continue;
    for (const ln of v.lines) {
      const bankCols = bankDetail
        ? [csvText(ln.bank_account ?? ""), csvText(ln.bank_account ? (bankLedgers[ln.bank_account]?.trim() || ln.bank_account) : "")]
        : [];
      rows.push(
        [
          v.date,
          v.number,
          v.type,
          csvText(v.document),
          ln.account,
          csvText(ln.party),
          ln.debit.toFixed(digits),
          ln.credit.toFixed(digits),
          ...bankCols,
          csvText(v.narration),
        ].join(","),
      );
    }
  }
  return {
    name: bankDetail ? `journal-bank-detail-${view.as_of}.csv` : `journal-${view.as_of}.csv`,
    text: rows.join("\n") + "\n",
  };
}

/** The unit codes the e-invoice portal takes for the units people type; anything else is sent as "others". */
const UNIT_CODE: Record<string, string> = {
  EA: "NOS", NOS: "NOS", NO: "NOS", PC: "PCS", PCS: "PCS", UNIT: "UNT", UNITS: "UNT", KG: "KGS", KGS: "KGS", G: "GMS", GM: "GMS", T: "MTS", TON: "TON", MT: "MTS", L: "LTR", LTR: "LTR",
  ML: "MLT", M: "MTR", MTR: "MTR", BOX: "BOX", BTL: "BTL", BAG: "BAG", ROLL: "ROL", SET: "SET", PAIR: "PRS", DOZ: "DOZ", CTN: "CTN", PKT: "PAC", PACK: "PAC", DRM: "DRM",
};
/** Whether two units are written differently and mean the same: Nos, Pcs, pieces and EA; Kg and Kgs. */
export function sameUnit(a: string, b: string): boolean {
  const each = new Set(["NOS", "PCS", "UNT", "PIECE", "PIECES", "NUMBERS", "EACH"]);
  const code = (u: string) => { const k = u.toUpperCase().replace(/[^\p{L}\d]/gu, "") || "EA", c = UNIT_CODE[k] ?? k; return each.has(c) ? "NOS" : c; };
  return code(a) === code(b);
}
const GSTIN = /^\d{2}[A-Z0-9]{13}$/;
const pinOf = (address?: string | null) => Number(/(?<!\d)[1-9]\d{2} ?\d{3}(?!\d)/.exec(address ?? "")?.[0].replace(" ", "") ?? 0);

/** Allocate an integer minor-unit target across line indices using largest fractional remainders so sums match exactly. */
function allocateMinor(idxs: number[], target: number, raw: number[], scale: number): Map<number, number> {
  const out = new Map<number, number>();
  if (!idxs.length) return out;
  const units = idxs.map((i) => Math.round(raw[i] * scale));
  let diff = Math.round(target * scale) - units.reduce((a, b) => a + b, 0);
  if (diff !== 0) {
    const step = diff > 0 ? 1 : -1;
    const order = idxs
      .map((i, k) => ({ k, i, frac: raw[i] * scale - units[k] }))
      .sort((a, b) => (step > 0 ? b.frac - a.frac : a.frac - b.frac) || b.i - a.i);
    for (let p = 0; diff !== 0; p = (p + 1) % order.length) {
      units[order[p].k] += step;
      diff -= step;
    }
  }
  idxs.forEach((i, k) => out.set(i, units[k] / scale));
  return out;
}

/** The GST e-invoice file (NIC schema 1.1) for the invoices to registered customers. Every legal field comes from the
 *  company's own data: with one missing there is no file, and the answer names what to fill in. */
export function exportEinvoiceJson(ds: Dataset, start?: string, end?: string, companyFilter?: string): S["AccountingExport"] {
  const target = resolveEntityFilter(ds, companyFilter);
  const currency = ds.settings?.currency ?? "INR", s = ds.settings;
  const round = moneyRounder(currency), digits = currencyDigits(currency), scale = 10 ** digits;
  const place = new Map((ds.locations ?? []).map((l) => [l.id, l])), product = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const invs = (ds.invoices ?? []).filter((inv) => {
    if (target.id && inv.entity !== target.id) return false;
    // Retain invoices cancelled strictly after period end so cross-period returns stay consistent with GSTR-1.
    const liveAtEnd = !inv.cancelled || (!!inv.cancelled_on && !!end && inv.cancelled_on > end);
    return liveAtEnd && (!start || inv.date >= start) && (!end || inv.date <= end) && !!place.get(inv.customer)?.tax_id?.trim();
  });
  if (!invs.length) throw new Refused("No e-invoice file was made: there is no invoice to a customer with a GSTIN. E-invoices are only for registered customers.", 422);

  const missing = new Set<string>(), need = (ok: unknown, what: string) => { if (!ok) missing.add(what); };
  const us = (s?.company_tax_id ?? "").trim().toUpperCase();
  need(GSTIN.test(us), us ? `a valid company GSTIN (now ${us})` : "the company's GSTIN");
  need(s?.company_name?.trim(), "the company's name");
  need(s?.company_address?.trim(), "the company's address");
  if (s?.company_address?.trim()) need(pinOf(s.company_address), "the PIN code in the company's address");
  for (const inv of invs) {
    const c = place.get(inv.customer)!, name = c.name || c.id;
    need(GSTIN.test(c.tax_id!.trim().toUpperCase()), `a valid GSTIN for ${name}`);
    need(c.address?.trim(), `the address of ${name}`);
    if (c.address?.trim()) need(pinOf(c.address), `the PIN code in the address of ${name}`);
    for (const l of inv.lines) need(hsnOf(product.get(l.product)), `the HSN code of ${product.get(l.product)?.name || l.product}`);
  }
  if (missing.size) throw new Refused(`No e-invoice file was made. Still needed: ${[...missing].join("; ")}.`, 422);

  const date = (iso: string) => iso.split("-").reverse().join("/");
  const party = (gstin: string, name: string, address: string, region?: string | null) =>
    ({ Gstin: gstin, LglNm: name, Addr1: address.replace(/\s*\n\s*/g, ", ").slice(0, 100), Loc: (region || address.split(/[\n,]/).at(-1)!.trim()).slice(0, 50), Pin: pinOf(address), Stcd: gstin.slice(0, 2) });
  const payload = invs.map((inv) => {
    const c = place.get(inv.customer)!, them = c.tax_id!.trim().toUpperCase();
    const split = inv.tax_split || splitBetween({ tax_id: us, region: s?.company_region }, { tax_id: them, region: c.region });
    const lineMeta = inv.lines.map((l) => {
      const rate = l.tax_rate ?? inv.tax_rate ?? 0;
      const amount = round(l.qty * l.price);
      return { l, rate, amount, exactTax: amount * rate };
    });
    // Derive ValDtls from the exact rounded line amounts through canonical invoiceTotals/taxParts so ItemList sums === ValDtls to 0.00.
    const normalizedInv = { ...inv, tax_split: split, lines: inv.lines.map((l, i) => ({ ...l, qty: 1, price: lineMeta[i].amount })) };
    const total = invoiceTotals(normalizedInv, currency), of = (name: string) => round(total.parts.filter((x) => x.name === name).reduce((a, x) => a + x.amount, 0));
    const byRate = new Map<number, number[]>();
    lineMeta.forEach((m, i) => {
      if (m.rate <= 0) return;
      const group = byRate.get(m.rate) ?? [];
      group.push(i);
      byRate.set(m.rate, group);
    });
    const cgstByIdx = new Map<number, number>(), sgstByIdx = new Map<number, number>(), igstByIdx = new Map<number, number>();
    const rawCgst = lineMeta.map((m) => m.exactTax / 2);
    const rawSgst = lineMeta.map((m) => m.exactTax / 2);
    const rawIgst = lineMeta.map((m) => m.exactTax);
    for (const [rate, idxs] of byRate) {
      if (split === "cgst_sgst") {
        const partCgst = total.parts.find((p) => p.name === "CGST" && Math.abs(p.rate - Math.round(rate * 0.5 * 1e6) / 1e6) < 1e-9)?.amount ?? 0;
        const partSgst = total.parts.find((p) => p.name === "SGST" && Math.abs(p.rate - Math.round(rate * 0.5 * 1e6) / 1e6) < 1e-9)?.amount ?? 0;
        for (const [i, v] of allocateMinor(idxs, partCgst, rawCgst, scale)) cgstByIdx.set(i, v);
        for (const [i, v] of allocateMinor(idxs, partSgst, rawSgst, scale)) sgstByIdx.set(i, v);
      } else {
        const partIgst = total.parts.find((p) => (p.name === "IGST" || p.name === "Tax") && Math.abs(p.rate - Math.round(rate * 1e6) / 1e6) < 1e-9)?.amount ?? 0;
        for (const [i, v] of allocateMinor(idxs, partIgst, rawIgst, scale)) igstByIdx.set(i, v);
      }
    }
    const ItemList = lineMeta.map(({ l, rate, amount }, i) => {
      const p = product.get(l.product);
      const cgst = cgstByIdx.get(i) ?? 0, sgst = sgstByIdx.get(i) ?? 0, igst = igstByIdx.get(i) ?? 0;
      const tax = round(cgst + sgst + igst);
      return {
        SlNo: String(i + 1), PrdDesc: p?.name || l.product, IsServc: "N", HsnCd: hsnOf(p), Qty: l.qty, Unit: UNIT_CODE[(p?.base_uom ?? "").trim().toUpperCase()] ?? "OTH",
        UnitPrice: l.price, TotAmt: amount, Discount: 0, AssAmt: amount, GstRt: round(rate * 100),
        IgstAmt: igst, CgstAmt: cgst, SgstAmt: sgst, TotItemVal: round(amount + tax),
      };
    });
    return {
      Version: "1.1",
      TranDtls: { TaxSch: "GST", SupTyp: "B2B", RegRev: "N", IgstOnIntra: "N" },
      DocDtls: { Typ: inv.kind === "credit_note" ? "CRN" : "INV", No: inv.id, Dt: date(inv.date) },
      SellerDtls: party(us, s!.company_name!, s!.company_address!, s!.company_region),
      BuyerDtls: { ...party(them, c.name || c.id, c.address!, c.region), Pos: supplyPlace(them) || them.slice(0, 2) },
      ItemList,
      ValDtls: { AssVal: total.net, CgstVal: of("CGST"), SgstVal: of("SGST"), IgstVal: of("IGST"), TotInvVal: total.total },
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
  companyFilter?: string,
): S["AccountingExport"] {
  const f = (format || "csv").toLowerCase();
  if (f === "csv") {
    return exportAccountingCsv(ds, start, end, companyFilter, false);
  }
  if (f === "tally_bank_detail") {
    return exportAccountingTallyXml(ds, start, end, companyFilter, true);
  }
  if (f === "tally" || f === "xml") {
    return exportAccountingTallyXml(ds, start, end, companyFilter, false);
  }
  if (f === "csv_bank_detail") {
    return exportAccountingCsv(ds, start, end, companyFilter, true);
  }
  if (f === "gstr1") {
    return exportGstr1Csv(ds, start, end, companyFilter);
  }
  if (f === "einvoice" || f === "json") {
    return exportEinvoiceJson(ds, start, end, companyFilter);
  }
  throw new Refused(`There is no export "${format}". Ask for csv, csv_bank_detail, tally, tally_bank_detail, gstr1 or einvoice.`, 422);
}
