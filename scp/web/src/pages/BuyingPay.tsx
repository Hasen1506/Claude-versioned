// Phase N on the Buying page: supplier invoices checked against the order and the goods received, what is owed to
// whom, returns to suppliers and contracts. Every step is an engine action (/api/purchasing/act).
import { useMemo, useState } from "react";
import { api } from "../api/client";
import type { Dataset, PayablesView, PoAction, PoActionInput, PoActionResponse, PurchasingView, StockType, SupplierInvoiceView, TransportActionResponse } from "../api/types";
import { moneyRounder } from "../../../../server/engine/money";
import { buyingRate, taxOf } from "../../../../server/engine/prices";
import { farFrom, rateDoubt } from "../../../../server/engine/rates";
import { confirmAction } from "../components/ConfirmDialog";
import { Kept } from "../components/SaveStatus";
import { Badge, CardTable, Edits, Empty, Panel, Reading, StatTile, PickRow } from "../components/ui";
import { day, exactMoney, hasMoney, moneyDigits, qty, unitMoney } from "../lib/format";
import { Loc, Msg, Prod, namesOf } from "../lib/names";
import { go, href } from "../lib/router";
import { useSettlement, useSupplierInvoicePosting } from "../state/settlement";
import { store } from "../state/store";
import { CarrierBillEvents } from "./CarrierBillEvents";
import { CarrierBankWorklist } from "./CarrierBankWorklist";
import { carrierPostingAccounts } from "./CarrierBankAccounts";
import { SupplierBankWorklist } from "./SupplierBankWorklist";

type Sev = "error" | "warning" | "info" | "ok";
const INV_SEV: Record<string, Sev> = {
  blocked: "error", released: "info", "to pay": "info", paid: "ok", cancelled: "warning", "credit open": "info", credited: "ok",
  "refund due": "warning", refunded: "ok",
};
/** Credit memos and subsequent credits are owed to us; invoices and subsequent debits by us (N132). */
const isCredit = (kind: string) => kind === "credit_memo" || kind === "subsequent_credit";
const KIND: Record<string, string> = {
  invoice: "Invoice", credit_memo: "Credit memo", subsequent_debit: "Subsequent debit", subsequent_credit: "Subsequent credit",
};
const RET_SEV: Record<string, Sev> = { "to credit": "warning", credited: "ok", "replacement due": "info", replaced: "ok" };
const CON_SEV: Record<string, Sev> = { active: "ok", "not started": "info", expired: "warning", "used up": "warning" };

/** Run a purchasing step on the company, then list buying and plan again. */
export async function applyPurchasing<T extends { dataset: Dataset }>(preview: (dataset: Dataset) => Promise<T>): Promise<T> {
  const before = await store.savedWorkingCopy();
  const out = await preview(before.dataset);
  store.assertWorking(before, true);
  store.replace(out.dataset, before.dataset);
  await Promise.all([store.run("purchasing"), store.run("plan")]);
  return out;
}

export function poAct(action: PoAction, po: string, extra: PoActionInput = {}) {
  return applyPurchasing((dataset) => api.poAction(dataset, action, po, extra));
}

export function usePoAction(invoice?: string, afterEntry?: () => void) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const settlement = useSettlement("purchasing", invoice);
  const invoicePosting = useSupplierInvoicePosting(!!invoice || !!afterEntry, invoice);
  const execute = async (operation: () => Promise<Pick<PoActionResponse, "report">>, after?: () => void) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const out = await operation();
      setMsg(out.report.message);
      after?.();
      return out;
    } catch (e) {
      setErr(String(e).replace(/^Error:\s*/, ""));
      return null;
    } finally {
      setBusy(false);
    }
  };
  const refreshPosting = async (post: ReturnType<typeof settlement.retry>) => {
    const reply = await post;
    await Promise.allSettled([store.run("purchasing"), store.run("plan")]);
    return reply.result as Pick<PoActionResponse, "report">;
  };
  const run = (action: PoAction, po: string, extra: PoActionInput = {}, after?: () => void) => execute(async () => {
    if (action === "pay_invoice" && settlement.live)
      return refreshPosting(settlement.post(extra.date, extra.amount ?? null, extra.reference, undefined, undefined,
        extra.bank_account ?? undefined));
    const { company, dataset } = store.get();
    if (dataset && company?.live && moneyDigits(dataset.settings.currency) !== 2
        && ((action === "enter_invoice" && afterEntry) || ((action === "cancel_invoice" || action === "reverse_invoice_payment") && invoice))) {
      const { date, ...extraParameters } = extra;
      const posting_date = date ?? dataset.settings.planning_start;
      return refreshPosting(invoicePosting.post({ action, posting_date, parameters: { po, ...extraParameters } }));
    }
    return poAct(action, po, extra);
  }, after);
  const retryPayment = (after?: () => void) => execute(() => refreshPosting(settlement.retry()), after);
  const banners = <>
    {msg && <div className="banner info" role="status"><Kept>Done</Kept><span><Msg text={msg} /></span><span className="spacer" />
      <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setMsg(null)}>✕</button></div>}
    {invoicePosting.pending && <div className="banner warning" role="alert"><Badge sev="warning">Unconfirmed</Badge>
      <span>{err || "Retry the original instruction to check or finish the posting."}</span><span className="spacer" />
      <button className="btn accent" disabled={busy} onClick={() => execute(() => refreshPosting(invoicePosting.retry()), afterEntry)}>
        {invoicePosting.retryLabel}</button></div>}
    {err && !invoicePosting.pending && <div className="banner error" role="alert"><Badge sev="error">{settlement.pending ? "Unconfirmed" : "Not done"}</Badge><span>{err}</span><span className="spacer" />
      <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setErr(null)}>✕</button></div>}
  </>;
  return { busy, run, banners, retryPayment, live: settlement.live,
    paymentPending: settlement.pending, invoicePending: invoicePosting.pending };
}

function roundedMinorProduct(left: number, right: number, digits: number): bigint {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return 0n;
  const parts = (n: number) => {
    const [significand, exponent = "0"] = String(Math.abs(n)).split("e");
    const [whole, fraction = ""] = significand.split(".");
    return { amount: BigInt(whole + fraction), power: Number(exponent) - fraction.length };
  };
  const a = parts(left), b = parts(right);
  const product = a.amount * b.amount;
  const power = a.power + b.power + digits;
  const divisor = 10n ** BigInt(Math.max(-power, 0));
  const magnitude = power >= 0 ? product * 10n ** BigInt(power) : (2n * product + divisor) / (2n * divisor);
  return (left < 0) !== (right < 0) ? -magnitude : magnitude;
}

// ---- supplier invoices --------------------------------------------------------------------------------------
export function Invoices({ res, ds, sel, po }: { res: PurchasingView; ds: Dataset; sel?: string; po?: string }) {
  const pay = res.payables!;
  const nm = namesOf(ds);
  const waiting = pay.to_invoice.filter((g) => g.qty > 0);
  const [pick, setPick] = useState<Set<string> | null>(null);
  const chosen = pick ?? new Set(waiting.filter((g) => !po || g.po === po || g.order === po).map((g) => g.order));
  const picked = waiting.filter((g) => chosen.has(g.order));
  const suppliers = new Set(picked.map((g) => g.supplier));
  const [edit, setEdit] = useState<Record<string, { qty: string; price: string }>>({});
  const [ref, setRef] = useState("");
  const [on, setOn] = useState("");
  const [tax, setTax] = useState("");
  const [freight, setFreight] = useState("");
  const [fx, setFx] = useState("");
  const clearInvoice = () => { setPick(null); setEdit({}); setRef(""); setTax(""); setFreight(""); setFx(""); };
  const { busy, run, banners, invoicePending } = usePoAction(undefined, clearInvoice);
  const line = (o: string) => edit[o] ?? { qty: "", price: "" };
  const net = picked.reduce((a, g) => a + Number(line(g.order).qty || g.qty) * Number(line(g.order).price || g.price || 0), 0)
    + Number(freight || 0);
  const supplier = suppliers.size === 1 ? [...suppliers][0] : null;
  const vendor = (ds.vendors ?? []).find((v) => v.supplier === supplier);
  const netOf = (g: (typeof picked)[number]) => Number(line(g.order).qty || g.qty) * Number(line(g.order).price || g.price || 0);
  // the invoice is in the supplier's currency: the lines' own when they share one
  const curs = new Set(picked.map((g) => g.currency ?? res.currency));
  const billCur = curs.size === 1 ? [...curs][0] : res.currency;
  const round = moneyRounder(billCur);
  const taxDue = taxOf([...picked.map((g) => ({ amount: netOf(g), rate: buyingRate(ds, supplier, g.product) })),
    { amount: Number(freight || 0), rate: buyingRate(ds, supplier, null) }], round);   // as the server books it
  const toggle = (o: string) => { const n = new Set(chosen); if (n.has(o)) n.delete(o); else n.add(o); setPick(n); };
  // a quantity or price typed on a line bills that line
  const type = (o: string, v: Partial<{ qty: string; price: string }>) => {
    setEdit({ ...edit, [o]: { ...line(o), ...v } });
    if (!chosen.has(o)) setPick(new Set([...chosen, o]));
  };
  const foreign = billCur !== res.currency;
  const precision = moneyDigits(res.currency);
  const domestic = precision !== 2;
  const postingDate = on || (domestic ? picked.reduce((latest, g) =>
    g.last_receipt && g.last_receipt > latest ? g.last_receipt : latest,
    ds.settings.planning_start) : ds.settings.planning_start);
  const minorOf = (g: (typeof picked)[number]) => roundedMinorProduct(Number(line(g.order).qty || g.qty), Number(line(g.order).price || g.price || 0), precision);
  const netMinor = domestic ? picked.reduce((sum, g) => sum + minorOf(g), 0n) : 0n;
  const minorAt = new Map<number, bigint>();
  if (domestic) for (const g of picked) {
    const rate = buyingRate(ds, supplier, g.product);
    minorAt.set(rate, (minorAt.get(rate) ?? 0n) + minorOf(g));
  }
  const safeNet = Number.isSafeInteger(Number(netMinor));
  const safeTax = [...minorAt].every(([, n]) => Number.isSafeInteger(Number(n)));
  const taxMinor = domestic ? (tax === "" ? [...minorAt].reduce((sum, [rate, n]) => sum + roundedMinorProduct(Number(n), rate, 0), 0n)
    : roundedMinorProduct(Number(tax), 1, precision)) : 0n;
  const totalMinor = Number(netMinor + taxMinor);
  const invoiceTotal = domestic
    ? safeNet && safeTax && Number.isSafeInteger(totalMinor) ? totalMinor / 10 ** precision : null
    : round(net + (tax === "" ? taxDue : Number(tax)));
  const enter = async () => (!foreign || await rateRight(ds, billCur, fx)) && run("enter_invoice", "", {
    supplier, date: postingDate, reference: ref, tax: tax === "" ? null : Number(tax), delivery_costs: Number(freight || 0),
    ...(foreign && fx !== "" ? { fx_rate: Number(fx), rate_checked: true } : {}),
    lines: picked.map((g) => ({ id: g.order, order: g.order, final: false, qty: Number(line(g.order).qty || g.qty),
      price: line(g.order).price === "" ? null : Number(line(g.order).price) })),
  }, clearInvoice);
  const cur = pay.invoices.find((i) => i.id === sel);
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="We owe" value={exactMoney(pay.open_value, res.currency)} sub="open invoices less credit memos" tone="hl" />
        <StatTile label="Overdue" value={exactMoney(pay.overdue_value, res.currency)} />
        <StatTile label="Blocked for payment" value={qty(pay.blocked)} sub="price or quantity differs" />
        <StatTile label="Received, not invoiced" value={exactMoney(pay.not_invoiced_value, res.currency)} sub="goods in, no bill yet" />
      </div>
      {banners}
      <Panel flush title="Received, not invoiced yet" actions={waiting.length > 0 && <>
        <label className="row small">Their invoice no. <input className="input" style={{ width: 130 }} value={ref} aria-label="Their invoice number"
          onChange={(e) => setRef(e.target.value)} /></label>
        <label className="row small">Dated <input type="date" className="input" style={{ width: 150 }} value={postingDate} aria-label="Invoice date"
          onChange={(e) => setOn(e.target.value)} /></label>
        {!domestic && <label className="row small" title="Freight and other delivery costs on the invoice that the order did not plan">Delivery costs <input className="input num"
          style={{ width: 90 }} type="number" min={0} step="any" aria-label="Delivery costs" placeholder="0" value={freight}
          onChange={(e) => setFreight(e.target.value)} /></label>}
        {foreign && <RateField currency={billCur} home={res.currency} ds={ds} value={fx} onChange={setFx} label="Exchange rate of the invoice" />}
        <label className="row small">Tax <input className="input num" style={{ width: 90 }} type="number" min={0} step="any" aria-label="Tax charged"
          placeholder={String(domestic ? Number(taxMinor) / 10 ** precision : taxDue)} value={tax} onChange={(e) => setTax(e.target.value)} /></label>
        <Edits><button className="btn accent" disabled={busy || invoicePending || !picked.length || suppliers.size !== 1} onClick={enter}
          title={suppliers.size > 1 ? "One invoice is from one supplier: tick lines of one supplier" : undefined}>
          {busy ? "Checking…" : invoiceTotal == null ? "Enter the invoice" : `Enter the invoice (${exactMoney(invoiceTotal, billCur)})`}</button></Edits>
      </>}>
        {waiting.length === 0 ? <Empty title="Nothing waiting for an invoice">Every goods receipt is invoiced. A supplier's credit memo for goods sent back is entered on Returns.</Empty> : (
          <div className="table-wrap" style={{ maxHeight: 360 }}>
            <CardTable>
              <thead><tr><th aria-label="Invoice" /><th>Order line</th><th>Supplier</th><th>Product</th><th className="num">Received</th>
                <th className="num">Invoiced</th><th className="num">Billed now</th><th className="num">Order price</th><th className="num">Price billed</th><th>Last in</th></tr></thead>
              <tbody>
                {waiting.map((g) => (
                  <tr key={g.order} className={chosen.has(g.order) ? "selected" : ""}>
                    <td><input type="checkbox" checked={chosen.has(g.order)} onChange={() => toggle(g.order)} aria-label={`Invoice ${g.order}`} /></td>
                    <td><b>{g.order}</b>{g.po && <div className="faint small"><a href={href("buying", "orders", g.po)}>{g.po}</a></div>}</td>
                    <td><Loc id={g.supplier} /></td><td><Prod id={g.product} /></td>
                    <td className="num">{qty(g.received)}</td><td className="num">{g.invoiced ? qty(g.invoiced) : ""}</td>
                    <td className="num"><input className="input num" style={{ width: 80 }} type="number" min={0} aria-label={`Billed quantity ${g.order}`}
                      placeholder={String(g.qty)} value={line(g.order).qty} onChange={(e) => type(g.order, { qty: e.target.value })} /></td>
                    <td className="num">{g.price != null ? unitMoney(g.price, g.currency) : "—"}</td>
                    <td className="num">{domestic ? unitMoney(g.price, g.currency) : <input className="input num" style={{ width: 80 }} type="number" min={0} step="any" aria-label={`Billed price ${g.order}`}
                      placeholder={g.price != null ? String(g.price) : ""} value={line(g.order).price}
                      onChange={(e) => type(g.order, { price: e.target.value })} />}</td>
                    <td>{g.last_receipt ? day(g.last_receipt) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </CardTable>
          </div>
        )}
      </Panel>
      <Panel flush title="Supplier invoices">
        {pay.invoices.length === 0 ? <Empty title="No supplier invoices yet">Enter one from the goods received above.</Empty> : (
          <div className="table-wrap" style={{ maxHeight: 360 }}>
            <CardTable>
              <thead><tr><th>Invoice</th><th>Supplier</th><th>Their no.</th><th>Dated</th><th>Due</th><th className="num">Total</th>
                <th className="num">Open</th><th>Status</th></tr></thead>
              <tbody>
                {pay.invoices.map((i) => (
                  <PickRow key={i.id} selected={i.id === sel} onPick={() => go("buying", "invoices", i.id)}>
                    <td><b>{i.id}</b>{i.kind !== "invoice" && <div className="faint small">{KIND[i.kind].toLowerCase()}{i.return_id ? ` for ${i.return_id}` : ""}</div>}</td>
                    <td><Loc id={i.supplier} /></td><td>{i.reference || "—"}</td><td>{day(i.date)}</td>
                    <td>{!isCredit(i.kind) ? day(i.due_date) : "—"}{i.days_overdue > 0 && <Badge sev="error">{i.days_overdue} d overdue</Badge>}</td>
                    <td className="num">{exactMoney(isCredit(i.kind) ? -i.total : i.total, i.currency)}</td>
                    <td className="num">{hasMoney(i.open, i.currency) ? exactMoney(isCredit(i.kind) ? -i.open : i.open, i.currency) : ""}</td>
                    <td><Badge sev={INV_SEV[i.status]}>{i.status}</Badge></td>
                  </PickRow>
                ))}
              </tbody>
            </CardTable>
          </div>
        )}
      </Panel>
      {cur && <div data-detail><InvoiceDetail key={cur.id} inv={cur} ds={ds} /></div>}
      {domestic ? <p className="small muted">Invoice the unbilled goods already received on the invoice date at the saved purchase order price.</p>
        : <Reading formula={<>Each line is checked when entered: the quantity against what arrived and is not yet invoiced, the price against the order's
        (more than {Math.round((ds.purchasing?.price_tolerance ?? 0.05) * 1000) / 10} % and {exactMoney(ds.purchasing?.amount_tolerance ?? 0, res.currency)} over blocks it).</>}
        soWhat={<>A quantity block lifts by itself once the goods arrive; a price block waits until someone releases the invoice. {nm.loc(supplier ?? "")
          ? `${nm.loc(supplier!)} is paid on ${vendor?.payment_terms ? "its payment terms" : `${vendor?.payment_terms_days ?? 30} days`}.` : ""}</>} />}
    </div>
  );
}

/** A typed rate that is far from the ones known is asked about before it is booked. */
async function rateRight(ds: Dataset, currency: string, typed: string, billed?: number | null): Promise<boolean> {
  const rate = Number(typed), known = typed === "" ? null : farFrom(rate, [billed, ds.settings.fx_rates?.[currency]]);
  return !known || confirmAction({ title: "Is this exchange rate right?", message: `${rateDoubt(rate, known, currency, ds.settings.currency)} Check the decimal point.`, confirmLabel: `Yes, book it at ${rate}`, cancelLabel: "Change it" });
}

/** The rate a foreign document is booked at: today's from the settings unless another is typed. */
function RateField({ currency, home, ds, value, onChange, label }: {
  currency: string; home: string; ds: Dataset; value: string; onChange: (v: string) => void; label: string;
}) {
  const known = ds.settings.fx_rates?.[currency];
  return <label className="row small" title={`Left empty, it is booked at the rate in the settings${known ? "" : ", and there is none yet"}`}>
    {home} for 1 {currency} <input className="input num" style={{ width: 90 }} type="number" min={0} step="any" aria-label={label}
      placeholder={known ? String(known) : "needed"} value={value} onChange={(e) => onChange(e.target.value)} /></label>;
}

function InvoiceDetail({ inv, ds }: { inv: SupplierInvoiceView; ds: Dataset }) {
  const today = ds.settings.planning_start;
  const [on, setOn] = useState(today);
  const digits = moneyDigits(ds.settings.currency);
  const domestic = digits !== 2;
  const latest = inv.payments.at(-1)?.date ?? inv.date;
  const paymentDate = domestic && on < latest ? latest : on;
  const [cancelOn, setCancelOn] = useState(inv.date > today ? inv.date : today);
  const cancellationDate = domestic && cancelOn && cancelOn < latest ? latest : cancelOn;
  const reversed = new Set(inv.payments.map((p) => p.reverses));
  const active = inv.payments.flatMap((p, i) => !p.reverses && !reversed.has(i + 1) ? [i + 1] : []);
  const inTime = !isCredit(inv.kind) && !!inv.discount_date && paymentDate <= inv.discount_date && !active.length && inv.discount > 0;
  const factor = 10 ** digits;
  const openMinor = Math.round(inv.open * factor);
  const discountMinor = inTime ? Math.min(Number(roundedMinorProduct(inv.total, inv.discount, digits)), Math.max(0, openMinor - 1)) : 0;
  const round = moneyRounder(inv.currency || ds.settings.currency);
  const discount = domestic ? discountMinor / factor : inTime ? round(inv.total * inv.discount) : 0;
  const due = domestic ? (openMinor - discountMinor) / factor : round(inv.open - discount);
  const [amount, setAmount] = useState("");
  const [ref, setRef] = useState("");
  const [account, setAccount] = useState("");
  const [reverseNumber, setReverseNumber] = useState(0);
  const [reverseOn, setReverseOn] = useState("");
  const [reason, setReason] = useState("");
  const [returnAccount, setReturnAccount] = useState("");
  const [returnRef, setReturnRef] = useState("");
  const reversalDate = reverseOn || (latest > today ? latest : today);
  const accounts = domestic ? carrierPostingAccounts(ds, "", paymentDate) : [];
  const selectedAccount = accounts.some((row) => row.id === account) ? account : accounts.length === 1 ? accounts[0].id : "";
  const originalAccount = inv.payments[reverseNumber - 1]?.bank_account;
  const returnAccounts = domestic ? carrierPostingAccounts(ds, "", reversalDate) : [];
  const selectedReturnAccount = originalAccount || (returnAccounts.some((row) => row.id === returnAccount) ? returnAccount
    : returnAccounts.length === 1 ? returnAccounts[0].id : "");
  const { busy, run, banners, retryPayment, paymentPending, invoicePending, live } = usePoAction(inv.id);
  const [fx, setFx] = useState("");
  const foreign = inv.currency !== ds.settings.currency;
  const clearPayment = () => { setAmount(""); setRef(""); setFx(""); };
  const pending = busy || paymentPending || invoicePending;
  const blocked = inv.status === "blocked";
  const open = hasMoney(inv.open, inv.currency) && inv.status !== "cancelled";
  return (
    <Panel title={<h3>{KIND[inv.kind]} {inv.id} <span className="muted">from {namesOf(ds).loc(inv.supplier)}</span>{" "}
      <Badge sev={INV_SEV[inv.status]}>{inv.status}</Badge></h3>}
      actions={<Edits>
        {blocked && <button className="btn accent" disabled={busy} onClick={() => run("release_invoice", inv.id, { date: today })}>Release for payment</button>}
        {inv.status !== "cancelled" && active.length === 0 && <>
          {domestic && <label className="row small">Cancellation date <input className="input" type="date" value={cancellationDate} min={latest}
            onChange={(e) => setCancelOn(e.target.value)} /></label>}
          <button className="btn ghost" disabled={pending || (domestic && !cancellationDate)}
            onClick={() => run("cancel_invoice", inv.id, domestic ? { date: cancellationDate } : {})}>Cancel it</button>
        </>}
      </Edits>}>
      <div className="row wrap small muted" style={{ gap: 16, marginBottom: 10 }}>
        {inv.reference && <span>Their no. {inv.reference}</span>}<span>Dated {day(inv.date)}</span>
        {!isCredit(inv.kind) && <span>Due {day(inv.due_date)}</span>}
        {inv.discount_date && <span>{Math.round(inv.discount * 1000) / 10} % off if paid by {day(inv.discount_date)}</span>}
        <span>Net {exactMoney(inv.net, inv.currency)}{inv.delivery_costs ? ` (of which delivery costs ${exactMoney(inv.delivery_costs, inv.currency)})` : ""} · tax {exactMoney(inv.tax, inv.currency)} · total {exactMoney(inv.total, inv.currency)}</span>
        {foreign && <span>Booked at {inv.fx_rate} {ds.settings.currency} to 1 {inv.currency}: {exactMoney(inv.total * inv.fx_rate, ds.settings.currency)}</span>}
        {inv.released_on && <span>Released {day(inv.released_on)}{inv.released_by ? ` by ${inv.released_by}` : ""}</span>}
      </div>
      {inv.still.length > 0 && <div className="banner warning" style={{ marginBottom: 10 }}><div><b>Blocked for payment:</b>
        {inv.still.map((b) => <div key={b}>• {namesOf(ds).text(b)}</div>)}</div></div>}
      {inv.blocks.length > 0 && !inv.still.length && inv.status !== "cancelled" && <p className="small muted">Blocked when entered ({inv.blocks.map((b) => b.split(": ")[0]).join(", ")}):
        {inv.released_on ? " released." : " the goods have arrived since, so it can be paid."}</p>}
      {banners}
      <div className="table-wrap">
        <CardTable>
          <thead><tr><th>Order line</th><th>Product</th><th className="num">Qty</th><th className="num">Price</th><th className="num">Order price</th>
            <th className="num">Received</th><th className="num">Invoiced</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {inv.lines.map((l) => (
              <tr key={l.order}>
                <td><b>{l.order}</b></td><td><Prod id={l.product} /></td><td className="num">{qty(l.qty)}</td>
                <td className="num">{unitMoney(l.price, inv.currency)}</td>
                <td className="num">{l.order_price != null ? unitMoney(l.order_price, inv.currency) : "—"}
                  {l.order_price != null && l.price > l.order_price + 1e-9 && <Badge sev="warning">+{Math.round((l.price / l.order_price - 1) * 1000) / 10} %</Badge>}</td>
                <td className="num">{qty(l.received)}</td><td className="num">{qty(l.invoiced)}</td>
                <td className="num">{exactMoney(l.amount, inv.currency)}</td>
              </tr>
            ))}
          </tbody>
        </CardTable>
      </div>
      {inv.payments.length > 0 && <ul className="small">{inv.payments.map((p, i) => <li key={i}>
        {p.reverses ? `Reversal of payment ${p.reverses} · ` : `Payment ${i + 1} · `}
        {exactMoney(p.amount, inv.currency)} on {day(p.date)}{foreign && p.fx_rate ? ` at ${p.fx_rate}` : ""}{p.discount ? ` (discount ${exactMoney(p.discount, inv.currency)})` : ""}
        {p.reference ? ` · ${p.reference}` : ""}{p.bank_account ? ` · ${p.bank_account}` : ""}{p.reason ? ` · ${p.reason}` : ""}</li>)}</ul>}
      {domestic && !!ds.carrier_bank_accounts?.length && <a href={href("buying", "owed")}>Supplier bank reconciliation</a>}
      {paymentPending && <Edits><button className="btn accent" disabled={busy} onClick={() => retryPayment(clearPayment)}>Retry payment</button></Edits>}
      {domestic && open && !live && <p className="small muted">Open a signed-in company to record a supplier payment.</p>}
      {(!domestic || live) && open && !blocked && <Edits><div className="row wrap" style={{ gap: 10, marginTop: 10 }}>
        <label className="row small">{isCredit(inv.kind) ? "Refund received on" : "Paid on"} <input type="date" className="input" value={paymentDate}
          min={domestic ? latest : undefined} aria-label="Paid on"
          onChange={(e) => setOn(e.target.value || today)} /></label>
        <label className="row small">Amount <input className="input num" style={{ width: 110 }} type="number" min={domestic ? 1 / factor : 0}
          step={domestic ? 1 / factor : "any"} aria-label="Amount paid"
          placeholder={String(due)} value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
        <label className="row small">Bank reference <input className="input" style={{ width: 120 }} value={ref} aria-label="Bank reference"
          maxLength={domestic ? 64 : undefined} onChange={(e) => setRef(e.target.value)} /></label>
        {foreign && <RateField currency={inv.currency} home={ds.settings.currency} ds={ds} value={fx} onChange={setFx} label="Exchange rate the bank used" />}
        {accounts.length > 0 && <label className="row small">Payment bank account <select className="input" value={selectedAccount}
          onChange={(e) => setAccount(e.target.value)}><option value="">Choose an account</option>
          {accounts.map((row) => <option key={row.id}>{row.id}</option>)}</select></label>}
        <button className="btn accent" disabled={pending || (domestic && (!ref.trim() || (!!accounts.length && !selectedAccount)))}
          onClick={async () => (!foreign || await rateRight(ds, inv.currency, fx, inv.fx_rate)) && run("pay_invoice", inv.id, { date: paymentDate, amount: amount === "" ? null : Number(amount), reference: ref,
            ...(foreign && fx !== "" ? { fx_rate: Number(fx), rate_checked: true } : {}), ...(selectedAccount ? { bank_account: selectedAccount } : {}) },
            clearPayment)}>{isCredit(inv.kind) ? "Refund received" : domestic ? `Record payment (${exactMoney(amount === "" ? due : Number(amount), inv.currency)})`
              : `Pay ${exactMoney(amount === "" ? due : Number(amount), inv.currency)}`}</button>
        {discount > 0 && <span className="small faint">in time for the cash discount of {exactMoney(discount, inv.currency)}</span>}
      </div></Edits>}
      {(!domestic || live) && active.length > 0 && <Edits><div className="row wrap" style={{ gap: 10 }}>
        <label className="row small">Payment to reverse <select className="input" value={reverseNumber} onChange={(e) => setReverseNumber(Number(e.target.value))}>
          <option value={0}>Choose a payment</option>
          {active.map((number) => <option key={number} value={number}>{[number, exactMoney(inv.payments[number - 1].amount, inv.currency), inv.payments[number - 1].reference].filter(Boolean).join(" · ")}</option>)}
        </select></label>
        <label className="row small">Reversal date <input className="input" type="date" min={latest} value={reversalDate}
          onChange={(e) => setReverseOn(e.target.value)} /></label>
        <label className="row small">Reversal reason <input className="input" value={reason} maxLength={200}
          onChange={(e) => setReason(e.target.value)} /></label>
        {!!reverseNumber && !originalAccount && returnAccounts.length > 0 && <label className="row small">Return bank account <select
          className="input" value={selectedReturnAccount} onChange={(e) => setReturnAccount(e.target.value)}><option value="">Choose an account</option>
          {returnAccounts.map((row) => <option key={row.id}>{row.id}</option>)}</select></label>}
        {!!reverseNumber && selectedReturnAccount && <label className="row small">Bank return reference <input className="input"
          maxLength={64} value={returnRef} onChange={(e) => setReturnRef(e.target.value)} /></label>}
        <button className="btn ghost" disabled={pending || !active.includes(reverseNumber) || !reason.trim() || reversalDate < latest
          || (!!returnAccounts.length && !selectedReturnAccount) || (!!selectedReturnAccount && !returnRef.trim())}
          onClick={() => run("reverse_invoice_payment", inv.id, { date: reversalDate, payment_number: reverseNumber, note: reason,
            ...(selectedReturnAccount ? { bank_account: selectedReturnAccount, reference: returnRef } : {}) },
            () => { setReverseNumber(0); setReason(""); setReturnRef(""); })}>Reverse payment</button>
      </div></Edits>}
      {!domestic && inv.kind === "invoice" && inv.status !== "cancelled" && <PriceCorrection inv={inv} ds={ds} />}
    </Panel>
  );
}

/** A subsequent debit or credit (N132): the supplier puts the price of goods already invoiced right, without a quantity. */
function PriceCorrection({ inv, ds }: { inv: SupplierInvoiceView; ds: Dataset }) {
  const [order, setOrder] = useState(inv.lines[0]?.order ?? "");
  const [kind, setKind] = useState<"subsequent_debit" | "subsequent_credit">("subsequent_debit");
  const [diff, setDiff] = useState("");
  const [n, setN] = useState("");
  const [ref, setRef] = useState("");
  const { busy, run, banners } = usePoAction();
  const ln = inv.lines.find((l) => l.order === order);
  const amount = moneyRounder(inv.currency || ds.settings.currency)(Number(diff || 0) * Number(n || ln?.invoiced || 0));
  return (
    <Edits><details style={{ marginTop: 12 }}>
      <summary className="small">Price put right later (subsequent debit or credit)</summary>
      <div className="row wrap" style={{ gap: 10, marginTop: 8 }}>
        <label className="row small">Line <select className="input" value={order} aria-label="Line corrected" onChange={(e) => setOrder(e.target.value)}>
          {inv.lines.map((l) => <option key={l.order} value={l.order}>{l.order} · {namesOf(ds).prod(l.product)}</option>)}</select></label>
        <label className="row small">The supplier <select className="input" value={kind} aria-label="Charge or credit"
          onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="subsequent_debit">charges more</option><option value="subsequent_credit">credits us</option></select></label>
        <label className="row small">per unit <input className="input num" style={{ width: 90 }} type="number" min={0} step="any" aria-label="Difference per unit"
          value={diff} onChange={(e) => setDiff(e.target.value)} /></label>
        <label className="row small">on <input className="input num" style={{ width: 80 }} type="number" min={0} aria-label="Units corrected"
          placeholder={String(ln?.invoiced ?? "")} value={n} onChange={(e) => setN(e.target.value)} /> units</label>
        <label className="row small">Their no. <input className="input" style={{ width: 110 }} value={ref} aria-label="Their debit or credit note number"
          onChange={(e) => setRef(e.target.value)} /></label>
        <button className="btn" disabled={busy || !(Number(diff) > 0)} onClick={() => run("enter_invoice", "", {
          kind, supplier: inv.supplier, reference: ref, date: ds.settings.planning_start,
          lines: [{ id: order, order, final: false, price: Number(diff), qty: n === "" ? null : Number(n) }],
        }, () => { setDiff(""); setN(""); setRef(""); })}>Enter the {kind === "subsequent_debit" ? "debit" : "credit"}{amount ? ` (${exactMoney(amount, inv.currency)} before tax)` : ""}</button>
      </div>
      {banners}
    </details></Edits>
  );
}

// ---- what we owe --------------------------------------------------------------------------------------------
export function Owed({ res, ds }: { res: PurchasingView; ds: Dataset }) {
  const pay = res.payables!;
  const companies = new Set(pay.payables.map((r) => r.company)).size;
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="We owe" value={exactMoney(pay.open_value, res.currency)} tone="hl" />
        <StatTile label="Overdue" value={exactMoney(pay.overdue_value, res.currency)} />
        <StatTile label="Due within 7 days" value={exactMoney(pay.payables.reduce((a, r) => a + r.due_soon, 0), res.currency)} />
        <StatTile label="Received, not invoiced" value={exactMoney(pay.not_invoiced_value, res.currency)} sub="to accrue at month end" />
      </div>
      <Panel flush title="What we owe suppliers and carriers">
        {pay.payables.length === 0 ? <Empty title="Nothing owed">No open invoices or goods waiting to be invoiced.</Empty> : (
          <div className="table-wrap">
            <CardTable>
              <thead><tr><th>Payee</th><th>Terms</th><th className="num">Open</th><th className="num">Overdue</th><th className="num">Due in 7 days</th>
                <th className="num">Blocked</th><th className="num">Received, not invoiced</th><th>Next due</th></tr></thead>
              <tbody>
                {pay.payables.map((r) => (
                  <tr key={`${r.kind}:${r.company}:${r.supplier}`}>
                    <td><b>{r.name}</b><div className="faint small">{r.supplier}{r.company && companies > 1 ? ` · ${r.company}` : ""}</div></td><td className="small">{r.terms}</td>
                    <td className="num">{exactMoney(r.open, res.currency)}</td>
                    <td className="num">{r.overdue ? <b style={{ color: "var(--critical-text)" }}>{exactMoney(r.overdue, res.currency)}</b> : ""}</td>
                    <td className="num">{r.due_soon ? exactMoney(r.due_soon, res.currency) : ""}</td>
                    <td className="num">{r.blocked ? exactMoney(r.blocked, res.currency) : ""}</td>
                    <td className="num">{r.not_invoiced ? exactMoney(r.not_invoiced, res.currency) : ""}</td>
                    <td>{r.next_due ? day(r.next_due) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </CardTable>
          </div>
        )}
      </Panel>
      {!!pay.carrier_bills?.length && <Panel flush title="Carrier bills">
        <div className="table-wrap"><CardTable label="Carrier bills">
          <thead><tr><th>Voucher</th><th>Carrier</th><th>Paying company</th><th>Bill date</th><th>Due</th>
            <th className="num">Billed</th><th className="num">Open</th><th>Status</th><th aria-label="Payment" /></tr></thead>
          <tbody>{pay.carrier_bills.map((bill) => <CarrierBillRow key={`${bill.order}:${bill.voucher}`}
            bill={bill} currency={res.currency} ds={ds} />)}</tbody>
        </CardTable></div>
      </Panel>}
      {pay.carrier_bank && <>
        {moneyDigits(res.currency) === 2 && <CarrierBankWorklist bank={pay.carrier_bank} currency={res.currency} ds={ds} />}
        <SupplierBankWorklist bank={pay.carrier_bank} invoices={pay.invoices} currency={res.currency} ds={ds} />
      </>}
      <Reading formula="Open: invoices not yet paid, less credit memos not yet refunded. Received, not invoiced: goods in at the order price with no invoice for them yet."
        soWhat={<>Pay what is due on <a href={href("buying", "invoices")}>Supplier invoices</a>; a supplier's payment terms are on their <a href={href("data", "vendors")}>purchasing data</a>.
          {ds.vendors?.length ? "" : " No supplier has purchasing data yet, so every invoice is due 30 days after its date."}</>} />
    </div>
  );
}

function CarrierBillRow({ bill, currency, ds }: {
  bill: PayablesView["carrier_bills"][number]; currency: string; ds: Dataset;
}) {
  const planningStart = ds.settings.planning_start;
  const settlement = useSettlement("transportPayment", bill.voucher, bill.order);
  const [on, setOn] = useState(planningStart > bill.date ? planningStart : bill.date);
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [account, setAccount] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ message: string; error: boolean }>();
  const paid = amount === "" ? bill.open : Number(amount);
  const accounts = carrierPostingAccounts(ds, bill.company, on);
  const postingAccount = accounts.find((entry) => entry.id === account)?.id;
  const record = async (retry: boolean) => {
    setBusy(true); setStatus(undefined);
    try {
      const reply = settlement.live
        ? ((await (retry ? settlement.retry() : settlement.post(on, paid, reference, undefined, undefined, postingAccount))).result as Pick<TransportActionResponse, "report">)
        : await applyPurchasing((dataset) => api.transportAct(dataset, "pay_bill", {
          order: bill.order, voucher: bill.voucher, date: on, amount: paid, reference: reference.trim(), bank_account: postingAccount,
        }));
      if (settlement.live) await Promise.allSettled([store.run("purchasing"), store.run("plan")]);
      setStatus({ message: reply.report.message, error: false });
      setAmount(""); setReference("");
    } catch (error) {
      setStatus({ message: String(error).replace(/^Error:\s*/, ""), error: true });
    } finally {
      setBusy(false);
    }
  };
  return <tr>
    <td><b>{bill.voucher}</b><div className="faint small">{bill.reference}</div></td>
    <td>{bill.name}</td><td>{bill.company || "Main company"}</td><td>{day(bill.date)}</td><td>{day(bill.due_on)}</td>
    <td className="num">{exactMoney(bill.amount, currency)}</td><td className="num">{exactMoney(bill.open, currency)}</td>
    <td><Badge sev={INV_SEV[bill.status]}>{bill.status}</Badge>
      {bill.credit_reference && <div className="faint small">{bill.credit_reference}</div>}</td>
    <td>
      {!!bill.payments.length && <details><summary>Payments ({bill.payments.length})</summary>
        <ul>{bill.payments.map((p) => <li key={p.reference}>{day(p.date)} · {p.reference} · {exactMoney(p.amount, currency)}
          {p.bank_account && ` · ${p.bank_account}`}</li>)}</ul>
      </details>}
      <Edits>{settlement.pending ? <button className="btn sm accent" disabled={busy}
        aria-label={`Retry carrier payment ${bill.voucher}`} onClick={() => record(true)}>Retry payment</button>
        : bill.open > 0 && bill.carrier && <details><summary>Record payment</summary>
          <div className="row wrap" style={{ gap: 6 }}>
            <input className="input" type="date" min={bill.date} value={on} aria-label={`Payment date ${bill.voucher}`}
              onChange={(e) => setOn(e.target.value)} />
            <input className="input num" type="number" min="0.01" max={bill.open} step="0.01" value={amount}
              placeholder={String(bill.open)} style={{ width: 100 }} aria-label={`Payment amount ${bill.voucher}`}
              onChange={(e) => setAmount(e.target.value)} />
            <input className="input" maxLength={64} value={reference} placeholder="Bank reference" aria-label={`Bank reference ${bill.voucher}`}
              onChange={(e) => setReference(e.target.value)} />
            {!!accounts.length && <label>Bank account <select className="input" value={postingAccount ?? ""} aria-label={`Payment account ${bill.voucher}`}
              onChange={(e) => setAccount(e.target.value)}>
              <option value="">Choose</option>{accounts.map((entry) => <option key={entry.id} value={entry.id}>{entry.id}</option>)}
            </select></label>}
            <button className="btn sm accent" disabled={busy || !on || on < bill.date || !(paid > 0 && paid <= bill.open)
              || !reference.trim() || (!!accounts.length && !postingAccount)}
              aria-label={`Record payment ${bill.voucher}`} onClick={() => record(false)}>Record {exactMoney(paid, currency)}</button>
          </div>
        </details>}
      </Edits>
      {status && <div className={`small ${status.error ? "tone-error" : ""}`} role={status.error ? "alert" : "status"}>{status.message}</div>}
      <CarrierBillEvents bill={bill} currency={currency} ds={ds} />
    </td>
  </tr>;
}

const later = (a: string, b: string) => (a > b ? a : b);

// ---- returns to suppliers -----------------------------------------------------------------------------------
export function Returns({ res, ds }: { res: PurchasingView; ds: Dataset }) {
  const pay = res.payables!;
  const lines = useMemo(() => res.orders.flatMap((p) => p.lines.filter((l) => l.received - 1e-6 > 0)
    .map((l) => ({ ...l, supplier: p.supplier ?? "", po: p.id }))), [res.orders]);
  const [order, setOrder] = useState("");
  const [n, setN] = useState("");
  const [reason, setReason] = useState("");
  const [where, setWhere] = useState<StockType>("blocked");
  const [replace, setReplace] = useState(false);
  const [on, setOn] = useState(ds.settings.planning_start), [dates, setDates] = useState<Record<string, string>>({});
  const [refs, setRefs] = useState<Record<string, string>>({});
  const { busy, run, banners } = usePoAction();
  const sel = lines.find((l) => l.id === order);
  const send = () => run("return_goods", "", { lines: [{ id: order, qty: Number(n || 0), final: false }], note: reason, stock_type: where, replace,
    date: on }, () => { setN(""); setReason(""); });
  return (
    <div className="stack">
      {banners}
      <Panel title="Send goods back to the supplier" actions={<Edits><button className="btn accent" disabled={busy || !order || !on || !(Number(n) > 0)} onClick={send}>Send them back</button></Edits>}>
        {lines.length === 0 ? <Empty title="Nothing received yet">Goods received on a purchase order can be sent back from here.</Empty> : (
          <div className="row wrap" style={{ gap: 12, alignItems: "flex-end" }}>
            <label className="field"><span className="label">Order line</span><select className="input" style={{ maxWidth: 340 }} aria-label="Order line sent back" value={order} onChange={(e) => setOrder(e.target.value)}>
              <option value="">Choose…</option>
              {lines.map((l) => <option key={l.id} value={l.id}>{l.id} · {namesOf(ds).prod(l.product)} · {qty(l.received)} received</option>)}
            </select></label>
            <label className="field"><span className="label">Quantity</span><input className="input num" style={{ width: 90 }} type="number" min={0} aria-label="Quantity sent back" value={n}
              placeholder={sel ? String(sel.received) : ""} onChange={(e) => setN(e.target.value)} /></label>
            <label className="field"><span className="label">From</span><select className="input" aria-label="Stock it leaves" value={where} onChange={(e) => setWhere(e.target.value as StockType)}>
              <option value="blocked">blocked stock</option><option value="quality">quality inspection</option><option value="unrestricted">unrestricted stock</option>
            </select></label>
            <label className="field"><span className="label">Sent on</span><input className="input" type="date" style={{ width: 150 }} aria-label="Sent back on" value={on} onChange={(e) => setOn(e.target.value)} /></label>
            <label className="field"><span className="label">Why</span><input className="input" style={{ width: 180 }} aria-label="Why it goes back" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
            <label className="row small"><input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> The supplier replaces them</label>
          </div>
        )}
        <p className="small faint" style={{ marginTop: 8 }}>Credited goods reduce the order line and wait for the supplier's credit memo; replaced goods leave the line open for the new ones.</p>
      </Panel>
      <Panel flush title="Returns">
        {pay.returns.length === 0 ? <Empty title="No returns">Nothing has gone back to a supplier.</Empty> : (
          <div className="table-wrap">
            <CardTable>
              <thead><tr><th>Return</th><th>Supplier</th><th>Order line</th><th>Product</th><th className="num">Qty</th><th>Sent</th><th>Why</th><th>Status</th><th aria-label="Credit memo" /></tr></thead>
              <tbody>
                {pay.returns.map((r) => (
                  <tr key={r.id}>
                    <td><b>{r.id}</b></td><td><Loc id={r.supplier} /></td><td>{r.order}</td><td><Prod id={r.product} /></td>
                    <td className="num">{qty(r.qty)}</td><td>{day(r.date)}</td><td className="small">{r.reason}</td>
                    <td><Badge sev={RET_SEV[r.status]}>{r.status}</Badge>{r.credit_memo && <div className="faint small">{r.credit_memo}</div>}</td>
                    <td>{r.status === "to credit" && <Edits><span className="row" style={{ gap: 6 }}>
                      <input className="input" style={{ width: 150 }} placeholder="Their credit no." aria-label={`Credit memo number for ${r.id}`}
                        value={refs[r.id] ?? ""} onChange={(e) => setRefs({ ...refs, [r.id]: e.target.value })} />
                      <input className="input" type="date" style={{ width: 150 }} aria-label={`Credit memo date for ${r.id}`} min={r.date}
                        value={dates[r.id] ?? later(r.date, ds.settings.planning_start)} onChange={(e) => setDates({ ...dates, [r.id]: e.target.value })} />
                      <button className="btn sm" disabled={busy || dates[r.id] === ""} onClick={() => run("enter_invoice", "", { return_id: r.id, reference: refs[r.id] ?? "",
                        date: dates[r.id] ?? later(r.date, ds.settings.planning_start) })}>Credit memo in</button></span></Edits>}</td>
                  </tr>
                ))}
              </tbody>
            </CardTable>
          </div>
        )}
      </Panel>
    </div>
  );
}

// ---- contracts ----------------------------------------------------------------------------------------------
export function Contracts({ res }: { res: PurchasingView; ds: Dataset }) {
  const list = res.payables!.contracts;
  return (
    <div className="stack">
      <Panel flush title="Contracts with suppliers" actions={<a className="btn sm" href={href("data", "contracts")}>Add or edit contracts</a>}>
        {list.length === 0 ? <Empty title="No contracts">A contract fixes a supplier's prices for a period; orders made while it is valid take its price.
          <div style={{ marginTop: 8 }}><a className="btn sm accent" href={href("data", "contracts")}>Add a contract</a></div></Empty> : (
          <div className="table-wrap">
            <CardTable>
              <thead><tr><th>Contract</th><th>Supplier</th><th>Valid</th><th>Product</th><th className="num">Price</th><th className="num">Agreed</th>
                <th className="num">Ordered</th><th className="num">Left</th><th>Status</th></tr></thead>
              <tbody>
                {list.flatMap((k) => k.lines.map((l) => (
                  <tr key={`${k.id}/${l.product}`}>
                    <td><b>{k.id}</b>{k.supplier_reference && <div className="faint small">their no. {k.supplier_reference}</div>}
                      {k.attention.map((a) => <div key={a} className="small" style={{ color: "var(--warning-text)" }}>{a}</div>)}</td>
                    <td><Loc id={k.supplier} />{k.location && <div className="faint small">to <Loc id={k.location} /></div>}</td>
                    <td className="small">{day(k.valid_from)} – {day(k.valid_to)}</td>
                    <td><Prod id={l.product} /></td><td className="num">{unitMoney(l.price, k.currency)}</td>
                    <td className="num">{l.target_qty != null ? qty(l.target_qty) : "—"}</td><td className="num">{qty(l.ordered)}</td>
                    <td className="num">{l.left != null ? qty(l.left) : "—"}</td>
                    <td><Badge sev={CON_SEV[k.status]}>{k.status}</Badge>
                      {k.target_value != null && <div className="faint small">{exactMoney(k.ordered_value, k.currency)} of {exactMoney(k.target_value, k.currency)}</div>}</td>
                  </tr>
                )))}
              </tbody>
            </CardTable>
          </div>
        )}
      </Panel>
      <Reading formula="Ordered: on purchase order lines that name the contract, open and closed."
        soWhat="A new purchase order for a contract's product takes the contract's price while it is valid, the lowest when several apply, and the line names the contract." />
    </div>
  );
}
