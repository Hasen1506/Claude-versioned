import { bookedRate, toCompanyCurrency } from "./core.ts";
import { Refused } from "../refused.ts";
import { hsnOf, splitBetween, supplyPlace } from "./gst.ts";
import { moneyRounder } from "./money.ts";
import { invoicedOn, invoiceLines, isCredit, supplierInvoiceTotals } from "./purchases.ts";
import { buildSalesView, invoiceTotals } from "./selling.ts";
import { ACCOUNT, bookedOn, stockLedger, type Posting } from "./stockbooks.ts";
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

/** The books. With a period, the vouchers and the debit and credit columns are those of the period; balances, and what the
 *  parties owe, are as they stood at its end. The checks compare the documents as they are now, so they always read every voucher. */
export function buildAccountingView(ds: Dataset, from?: string, to?: string): AccountingView {
  if (from && to && from > to) throw new Refused(`The period starts on ${from}, after it ends on ${to}.`, 422);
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

  // 1. The stock ledger: opening stock, goods movements and what supplier invoices change in the cost of goods
  const ledger = stockLedger(ds, "group"), wipByOrder = new Map<string, { order: string; product: string; location: string; issued: number; received: number }>();
  const both = (account: string, amount: number, extra?: Parameters<typeof makeLine>[3]) => makeLine(account, Math.max(0, amount), Math.max(0, -amount), extra);
  const opening = ledger.opening.filter((b) => b.value > 0).map((b) => makeLine("1400", b.value, 0, { location: b.location, product: b.product }));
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
    const { net, tax, total } = invoiceTotals(inv, currency);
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
      if (inv.cancelled) takeBack(inv.cancelled_on!, inv.kind === "credit_note" ? "sales_invoice" : "credit_note", inv.id);
    }
    const paidAs = paymentNumbers(inv.id, inv.payments ?? []);
    for (const [n, p] of (inv.payments ?? []).entries()) {
      const off = round2(p.discount ?? 0), amt = round2(p.amount + off);
      if (amt <= 0.005) continue;
      if (inv.kind === "credit_note") {
        addVoucher(p.date, "customer_payment", paidAs[n], `Paid out to ${inv.customer} on ${inv.id}`, [
          makeLine("1200", amt, 0, { party: inv.customer }),
          makeLine("1100", 0, amt, { party: inv.customer }),
        ]);
        continue;
      }
      addVoucher(p.date, "customer_payment", paidAs[n], `Receipt from ${inv.customer} on ${inv.id}`, [
        makeLine("1100", p.amount, 0, { party: inv.customer }),
        ...(off > 0 ? [makeLine("4100", off, 0, { party: inv.customer })] : []),   // cash discount: less was earned
        makeLine("1200", 0, amt, { party: inv.customer }),
      ]);
    }
  }

  // 3. Supplier invoices and payments: what was owed for the goods becomes a payable, with the tax to claim back
  for (const si of ds.supplier_invoices ?? []) {
    if (si.cancelled && !si.cancelled_on) continue;
    const cur = si.currency || currency, credit = isCredit(si.kind), sign = credit ? -1 : 1, rate = bookedRate(ds, { currency: cur, fx_rate: si.fx_rate }), own = (n: number) => round2(n * rate), party = { party: si.supplier };
    const goodsOf = (back: boolean) => ledger.postings.filter((p) => !p.movement && p.doc === si.id && !!p.reverses === back).flatMap((p) => [...(p.amount ? [both("1400", p.amount, { ...party, location: p.location, product: p.product })] : []), ...p.rest.map((r) => both(r.account, r.amount, { ...party, location: p.location, product: p.product }))]);
    const goods = goodsOf(false), tax = sign * own(si.tax ?? 0), owed = round2(goods.reduce((s, l) => s + l.debit - l.credit, 0) + tax);
    addVoucher(bookedOn(si), credit ? "supplier_credit" : "supplier_invoice", si.id, `${si.kind === "invoice" ? "Supplier invoice" : credit ? "Supplier credit" : "Supplier debit"} ${si.id} (${si.supplier})${bookedOn(si) === si.date ? "" : `, dated ${si.date}`}`, [...goods, both("1250", tax, party), both("2100", -owed, party)]);
    if (si.cancelled) addVoucher(si.cancelled_on!, credit ? "supplier_invoice" : "supplier_credit", `${si.id}-CANCELLED`, `${si.id} cancelled (${si.supplier})`, [...goodsOf(true), both("1250", -tax, party), both("2100", owed, party)]);
    const paidAs = paymentNumbers(si.id, si.payments ?? []);
    for (const [n, p] of (si.payments ?? []).entries()) {   // a refund, or a payment taken back, is the same turned round
      const owed = sign * own(p.amount), off = sign * own(p.discount ?? 0), cash = p.fx_rate ? sign * round2(p.amount * bookedRate(ds, { currency: cur, fx_rate: p.fx_rate })) : owed;
      addVoucher(p.date, "supplier_payment", paidAs[n], `${p.reverses ? "Payment taken back from" : credit ? "Refund from" : "Payment to"} ${si.supplier} on ${si.id}`, [both("2100", round2(owed + off), party), both("1100", -cash, party), both("5230", -off, party), both("5250", round2(cash - owed), party)]);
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
    .filter(([, b]) => Math.abs(b.debit) + Math.abs(b.credit) + Math.abs(b.before) > 0.005)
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
        balance: round2(b.before + b.debit - b.credit),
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
      balance: round2(p.before + p.debit - p.credit),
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

  const balanceOf = (account: string) => round2(balMap.get(account)?.all ?? 0);
  const check = (what: string, journal: number, other: number, words: string) => {
    const expected = round2(other), ok = Math.abs(journal - expected) <= 0.05 + 0.005 * vouchers.length;
    return { company, what, journal: round2(journal), expected, ok, why: ok ? `The account agrees with ${words}.` : `The account stands at ${round2(journal)}, but ${words} ${words.startsWith("the open") ? "are" : "is"} ${expected}.` };
  };
  // what is here and not billed, less what is billed or paid for and not here: goods to be replaced are owed to us until they come
  const lines = invoiceLines(ds), billed = invoicedOn(ds).net, awaited = [...lines.values()].filter((l) => l.posted || billed.has(l.id)).reduce((s, l) => {
    const qty = l.received - (billed.get(l.id) ?? 0), booked = ledger.openFor(l.id);   // at what it came in for: the order's price and the rate may have changed since
    return s + (Math.abs(booked.qty - qty) <= 1e-6 ? booked.value : booked.qty ? qty * (booked.value / booked.qty) : round2(toCompanyCurrency(ds, qty * (l.price ?? 0), l.currency)));
  }, 0);
  const owing = (ds.supplier_invoices ?? []).filter((i) => !i.cancelled).reduce((s, i) => s + (isCredit(i.kind) ? -1 : 1) * supplierInvoiceTotals(i, i.currency || currency).open * bookedRate(ds, i), 0);

  return {
    as_of: start,
    period_start: from || minDate,
    period_end: to || maxDate,
    currency,
    companies: [{ id: company, name: company, tally_name: ds.finance?.tally_company?.trim() || company, vouchers: shown.length, profit }],
    accounts: CHART_OF_ACCOUNTS,
    balances,
    parties,
    vouchers: shown,
    voucher_count: shown.length,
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
      check("Stock", balanceOf("1400"), [...ledger.stock.values()].reduce((s, b) => s + b.value, 0), "the value of the stock at every place"),
      check("Goods received, not invoiced", -balanceOf(ACCOUNT.received), awaited, "what is received and not billed yet, at the price it was booked at"),
      check("Suppliers", -balanceOf("2100"), owing, "the open amounts of the supplier invoices"),
    ],
    production_wip: productionWip,
    notes: [],
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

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
export function exportAccountingTallyXml(ds: Dataset, start?: string, end?: string): S["AccountingExport"] {
  const view = buildAccountingView(ds, start, end);
  const company = view.companies[0]?.tally_name || "Company", currency = ds.settings?.currency ?? "INR";
  const ledgers = (ds.finance?.ledgers ?? {}) as Record<string, string>;
  const places = new Map((ds.locations ?? []).map((l) => [l.id, l])), us = { tax_id: ds.settings?.company_tax_id, region: ds.settings?.company_region }, invoices = new Map((ds.invoices ?? []).map((i) => [i.id, i]));
  const accName = (code: string) => ledgers[code]?.trim() || view.accounts.find((a) => a.code === code)?.name || code;
  // only what a customer owes or a supplier is owed stands on a ledger of its own; two parties of one name keep their ids apart
  const nameOf = (party: string) => {
    const name = places.get(party)?.name?.trim() || party;
    return (ds.locations ?? []).filter((l) => l.name?.trim() === name).length > 1 || view.accounts.some((a) => accName(a.code) === name) ? `${name} (${party})` : name;
  };
  const isParty = (l: S["JournalLine"]) => (l.account === "1200" || l.account === "2100") && !!l.party.trim();
  /** The tax on a sale by the ledgers a GST return is made from. */
  const linesOf = (v: S["Voucher"]): { ledger: string; debit: number; credit: number }[] => v.lines.flatMap((l) => {
    if (isParty(l)) return [{ ledger: nameOf(l.party.trim()), debit: l.debit, credit: l.credit }];
    const inv = l.account === "2200" ? invoices.get(v.document.replace(/-CANCELLED$/, "")) : undefined, split = inv && (inv.tax_split || (/^\d\d$/.test(supplyPlace(us.tax_id, us.region)) ? splitBetween(us, places.get(inv.customer)) : null));
    if (!inv || !split) return [{ ledger: accName(l.account), debit: l.debit, credit: l.credit }];
    const by = new Map<string, number>();
    for (const p of invoiceTotals({ ...inv, tax_split: split }, currency).parts) by.set(p.name, round2((by.get(p.name) ?? 0) + p.amount));
    return [...by].map(([name, amount]) => ({ ledger: ledgers[name]?.trim() || `Output ${name}`, debit: l.debit > 0 ? amount : 0, credit: l.debit > 0 ? 0 : amount }));
  });
  // Tally takes a second voucher of one number for the first sent again: a document's later vouchers (its reversal, a second
  // payment of one reference) carry a number of their own. Counted over the whole journal, so a period's file has the same numbers.
  const whole = start || end ? buildAccountingView(ds).vouchers : view.vouchers, key = (n: string) => n.trim().toUpperCase();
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
      const isDebit = ln.debit > 0.004;
      // Tally Prime convention: Debit = ISDEEMEDPOSITIVE Yes & negative AMOUNT; Credit = No & positive AMOUNT
      const amt = isDebit ? -Math.abs(ln.debit) : Math.abs(ln.credit);
      return `          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escXml(ln.ledger)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isDebit ? "Yes" : "No"}</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt.toFixed(2)}</AMOUNT>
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
  const us = { tax_id: ds.settings?.company_tax_id, region: ds.settings?.company_region };
  const rows = [
    "gstin,customer_name,invoice_no,invoice_date,invoice_type,place_of_supply,tax_split,taxable_value,cgst,sgst,igst,invoice_total,status",
  ];
  // cancelled in the period it was made in, it was never a supply; cancelled after it, it stays there and is taken back in the period of the cancelling
  const within = (day: string) => (!start || day >= start) && (!end || day <= end), rowsOf = (ds.invoices ?? []).flatMap((inv) => {
    const made = within(inv.date), undone = inv.cancelled && (!inv.cancelled_on || within(inv.cancelled_on));
    return made === !!undone ? [] : [{ inv, undone: !!undone }];
  }).filter(({ inv }) => !inv.cancelled || inv.cancelled_on);
  for (const { inv, undone } of rowsOf) {
    const loc = locMap.get(inv.customer);
    const split = inv.tax_split || splitBetween(us, loc);
    const sign = (inv.kind === "credit_note") !== undone ? -1 : 1;
    const t = invoiceTotals({ ...inv, tax_split: split }, ds.settings?.currency ?? "INR"), of = (name: string) => round2(t.parts.filter((x) => x.name === name).reduce((a, x) => a + x.amount, 0));
    const taxable = t.net, cgst = of("CGST"), sgst = of("SGST"), igst = of("IGST"), total = t.total;
    const viewRow = sv.invoices.find((x) => x.id === inv.id);
    rows.push(
      [
        csvText(loc?.tax_id || ""),
        csvText(loc?.name || inv.customer),
        csvText(inv.id),
        undone ? inv.cancelled_on : inv.date,
        undone || inv.kind === "credit_note" ? "CDNR" : loc?.tax_id ? "B2B" : "B2C",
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

/** The unit codes the e-invoice portal takes for the units people type; anything else is sent as "others". */
const UNIT_CODE: Record<string, string> = {
  EA: "NOS", NOS: "NOS", NO: "NOS", PC: "PCS", PCS: "PCS", UNIT: "UNT", UNITS: "UNT", KG: "KGS", KGS: "KGS", G: "GMS", GM: "GMS", T: "MTS", TON: "TON", MT: "MTS", L: "LTR", LTR: "LTR",
  ML: "MLT", M: "MTR", MTR: "MTR", BOX: "BOX", BTL: "BTL", BAG: "BAG", ROLL: "ROL", SET: "SET", PAIR: "PRS", DOZ: "DOZ", CTN: "CTN", PKT: "PAC", PACK: "PAC", DRM: "DRM",
};
const GSTIN = /^\d{2}[A-Z0-9]{13}$/;
const pinOf = (address?: string | null) => Number(/(?<!\d)[1-9]\d{2} ?\d{3}(?!\d)/.exec(address ?? "")?.[0].replace(" ", "") ?? 0);

/** The GST e-invoice file (NIC schema 1.1) for the invoices to registered customers. Every legal field comes from the
 *  company's own data: with one missing there is no file, and the answer names what to fill in. */
export function exportEinvoiceJson(ds: Dataset, start?: string, end?: string): S["AccountingExport"] {
  const currency = ds.settings?.currency ?? "INR", s = ds.settings;
  const place = new Map((ds.locations ?? []).map((l) => [l.id, l])), product = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const invs = (ds.invoices ?? []).filter((inv) => !inv.cancelled && (!start || inv.date >= start) && (!end || inv.date <= end) && place.get(inv.customer)?.tax_id?.trim());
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
    const split = us.slice(0, 2) === them.slice(0, 2) ? "cgst_sgst" as const : "igst" as const;
    const total = invoiceTotals({ ...inv, tax_split: split }, currency), of = (name: string) => round2(total.parts.filter((x) => x.name === name).reduce((a, x) => a + x.amount, 0));
    const ItemList = inv.lines.map((l, i) => {
      const p = product.get(l.product), amount = round2(l.qty * l.price), rate = l.tax_rate ?? inv.tax_rate ?? 0, tax = round2(amount * rate), half = split === "cgst_sgst" ? round2(tax / 2) : 0;
      return {
        SlNo: String(i + 1), PrdDesc: p?.name || l.product, IsServc: "N", HsnCd: hsnOf(p), Qty: l.qty, Unit: UNIT_CODE[(p?.base_uom ?? "").trim().toUpperCase()] ?? "OTH",
        UnitPrice: l.price, TotAmt: amount, Discount: 0, AssAmt: amount, GstRt: round2(rate * 100),
        IgstAmt: split === "igst" ? tax : 0, CgstAmt: half, SgstAmt: split === "cgst_sgst" ? round2(tax - half) : 0, TotItemVal: round2(amount + tax),
      };
    });
    return {
      Version: "1.1",
      TranDtls: { TaxSch: "GST", SupTyp: "B2B", RegRev: "N", IgstOnIntra: "N" },
      DocDtls: { Typ: inv.kind === "credit_note" ? "CRN" : "INV", No: inv.id, Dt: date(inv.date) },
      SellerDtls: party(us, s!.company_name!, s!.company_address!, s!.company_region),
      BuyerDtls: { ...party(them, c.name || c.id, c.address!, c.region), Pos: them.slice(0, 2) },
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
