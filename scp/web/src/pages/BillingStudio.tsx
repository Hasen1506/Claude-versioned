/**
 * Section 2 — Production-Grade Billing & Document Studio
 * - 1-click Quick GST Invoice creator (auto CGST+SGST intra-state vs IGST inter-state)
 * - Live printable HTML / PDF document preview (Tax Invoices, Order Confirmations, Purchase Orders)
 * - Saved Company Bank / A/C / IFSC / UPI ID printed automatically on every Tax Invoice
 * - Ready-to-copy WhatsApp invoice message & plain-text email (zero window.open/alert popups)
 * - 1-click Tally Prime <ENVELOPE> XML export & GSTR-1 B2B/B2C Sales Register CSV export
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { Dataset, SalesActionInput } from "../api/types";
import { Badge, Empty, Panel, StageHeader } from "../components/ui";
import { day, exactMoney, money } from "../lib/format";
import {
  buildWhatsAppInvoiceMessage,
  loadBankDetails,
  saveBankDetails,
  type CompanyBankDetails,
} from "../lib/msmeModel";
import { poDocument, poEmail } from "../lib/podoc";
import { go } from "../lib/router";
import { confirmationDocument, customerEmail, invoiceDocument, lineRate, taxParts, taxSplit } from "../lib/sodoc";
import { download } from "../lib/tabular";
import { store, useFreshResult, useStore } from "../state/store";

type StudioTab = "documents" | "create";
type DocKind = "invoice" | "order" | "po";

interface DraftLine {
  product: string;
  qty: number;
  price: number;
}

export function BillingStudio({ ds }: { ds: Dataset }) {
  useFreshResult("sales");
  useFreshResult("purchasing");

  const sales = useStore((s) => s.runs.sales.data);
  const buying = useStore((s) => s.runs.purchasing.data);

  const cur = ds.settings.currency || "INR";
  const companyName = ds.settings.company_name || "Our Company";
  const customers = useMemo(
    () => (ds.locations ?? []).filter((l) => l.type === "customer"),
    [ds.locations],
  );
  const finishedProducts = useMemo(() => {
    const fgs = (ds.products ?? []).filter((p) => p.type === "FG" || (p.price ?? 0) > 0);
    return fgs.length > 0 ? fgs : (ds.products ?? []);
  }, [ds.products]);

  const [tab, setTab] = useState<StudioTab>("documents");
  const [docKind, setDocKind] = useState<DocKind>("invoice");
  const [selectedId, setSelectedId] = useState<string>("");

  // Bank / UPI settings persisted per company
  const [bankOpen, setBankOpen] = useState(false);
  const [bank, setBank] = useState<CompanyBankDetails>(() => loadBankDetails(companyName));
  useEffect(() => {
    setBank(loadBankDetails(companyName));
  }, [companyName]);

  const updateBank = (patch: Partial<CompanyBankDetails>) => {
    const next = { ...bank, ...patch };
    setBank(next);
    saveBankDetails(companyName, next);
  };

  // Quick GST Invoice form state
  const [custId, setCustId] = useState<string>(() => customers[0]?.id ?? "");
  const [invDate, setInvDate] = useState<string>(() => ds.settings.planning_start || new Date().toISOString().slice(0, 10));
  const [invNote, setInvNote] = useState<string>("");
  const [lines, setLines] = useState<DraftLine[]>(() => {
    const first = finishedProducts[0];
    return first
      ? [{ product: first.id, qty: 10, price: Number(first.price ?? first.standard_cost ?? 500) }]
      : [];
  });

  useEffect(() => {
    if (!custId && customers[0]) setCustId(customers[0].id);
  }, [custId, customers]);

  useEffect(() => {
    if (lines.length === 0 && finishedProducts[0]) {
      setLines([{
        product: finishedProducts[0].id,
        qty: 10,
        price: Number(finishedProducts[0].price ?? finishedProducts[0].standard_cost ?? 500),
      }]);
    }
  }, [finishedProducts, lines.length]);

  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [shareBox, setShareBox] = useState<{ title: string; text: string } | null>(null);
  const previewRef = useRef<HTMLIFrameElement>(null);

  // Build lists for Documents tab
  const invoices = sales?.invoices ?? [];
  const orders = sales?.orders ?? [];
  const pos = buying?.orders ?? [];

  // Auto-select first available document when switching kind or when list updates
  useEffect(() => {
    if (docKind === "invoice") {
      if (!invoices.some((i) => i.id === selectedId)) setSelectedId(invoices[0]?.id ?? "");
    } else if (docKind === "order") {
      if (!orders.some((o) => o.id === selectedId)) setSelectedId(orders[0]?.id ?? "");
    } else {
      if (!pos.some((p) => p.id === selectedId)) setSelectedId(pos[0]?.id ?? "");
    }
  }, [docKind, invoices, orders, pos, selectedId]);

  const selectedRawInv = useMemo(
    () => (docKind === "invoice" ? (ds.invoices ?? []).find((x) => x.id === selectedId) ?? null : null),
    [docKind, ds.invoices, selectedId],
  );
  const selectedInvView = useMemo(
    () => (docKind === "invoice" ? invoices.find((x) => x.id === selectedId) ?? null : null),
    [docKind, invoices, selectedId],
  );
  const selectedOrder = useMemo(
    () => (docKind === "order" ? orders.find((x) => x.id === selectedId) ?? null : null),
    [docKind, orders, selectedId],
  );
  const selectedPo = useMemo(
    () => (docKind === "po" ? pos.find((x) => x.id === selectedId) ?? null : null),
    [docKind, pos, selectedId],
  );

  // Live HTML document preview
  const previewHtml = useMemo(() => {
    if (docKind === "invoice" && selectedRawInv) {
      return invoiceDocument(selectedRawInv, ds, bank);
    }
    if (docKind === "order" && selectedOrder) {
      return confirmationDocument(selectedOrder, ds);
    }
    if (docKind === "po" && selectedPo) {
      return poDocument(selectedPo, ds);
    }
    return "";
  }, [docKind, selectedRawInv, selectedOrder, selectedPo, ds, bank]);

  // Live GST calculation for the Quick Invoice creator
  const draftCalc = useMemo(() => {
    const split = custId ? taxSplit(ds, custId) : "cgst_sgst";
    const priced = lines
      .filter((l) => l.product && l.qty > 0)
      .map((l) => ({
        amount: Math.round(l.qty * l.price * 100) / 100,
        rate: custId ? lineRate(ds, custId, l.product) : (ds.sales?.tax_rate ?? 0.18),
      }));
    const net = priced.reduce((s, x) => s + x.amount, 0);
    const parts = taxParts(priced, split || (cur === "INR" ? "cgst_sgst" : ""));
    const tax = parts.reduce((s, x) => s + x.amount, 0);
    return { split: split || (cur === "INR" ? "cgst_sgst" : ""), net, parts, tax, total: net + tax };
  }, [lines, custId, ds, cur]);

  const handleCreateInvoice = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const validLines = lines.filter((l) => l.product && l.qty > 0);
    if (!custId || validLines.length === 0) {
      setErrMsg("Pick a customer and at least one product line with quantity > 0.");
      return;
    }
    setBusy(true);
    setErrMsg(null);
    setStatusMsg(null);
    try {
      const before = store.get().dataset!;
      const payload = {
        customer: custId,
        date: invDate,
        note: invNote,
        lines: validLines.map((l) => ({ product: l.product, qty: l.qty, price: l.price })),
      } as unknown as SalesActionInput;
      const out = await api.salesAct(before, "create_invoices", payload);
      store.replace(out.dataset, before);
      await store.run("sales");
      const createdId = out.report.documents?.[0] || out.dataset.invoices?.[out.dataset.invoices.length - 1]?.id || "";
      setStatusMsg(out.report.message || `Created GST Invoice ${createdId}.`);
      setInvNote("");
      setDocKind("invoice");
      if (createdId) setSelectedId(createdId);
      setTab("documents");
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRecordPayment = async () => {
    if (!selectedInvView || selectedInvView.open <= 0.01) return;
    setBusy(true);
    setErrMsg(null);
    setStatusMsg(null);
    try {
      const before = store.get().dataset!;
      const out = await api.salesAct(before, "pay", {
        id: selectedInvView.id,
        amount: selectedInvView.open,
        date: ds.settings.planning_start || new Date().toISOString().slice(0, 10),
        reference: "UPI / NEFT Received",
      });
      store.replace(out.dataset, before);
      await store.run("sales");
      setStatusMsg(`Recorded full payment for ${selectedInvView.id}.`);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handlePrintPdf = () => {
    if (!previewHtml) return;
    try {
      previewRef.current?.contentWindow?.focus();
      previewRef.current?.contentWindow?.print();
    } catch {
      download(`${selectedId || "document"}.html`, previewHtml, "text/html");
    }
  };

  const handleDownloadHtml = () => {
    if (!previewHtml) return;
    download(`${selectedId || "document"}.html`, previewHtml, "text/html");
    setStatusMsg(`Downloaded ${selectedId || "document"}.html — open in any browser to save or print as PDF.`);
  };

  const handleShareWhatsApp = async () => {
    if (docKind === "invoice" && selectedInvView) {
      const msg = buildWhatsAppInvoiceMessage(selectedInvView, ds, bank);
      setShareBox({ title: `WhatsApp message for ${selectedInvView.id}`, text: msg });
      try {
        await navigator.clipboard.writeText(msg);
        setStatusMsg("Copied WhatsApp message to clipboard — paste straight into WhatsApp.");
      } catch {
        setStatusMsg("WhatsApp message prepared below — select and copy to send.");
      }
    } else if (docKind === "order" && selectedOrder) {
      const mail = customerEmail(
        ds,
        selectedOrder.customer,
        `Order confirmation ${selectedOrder.id}`,
        `Thank you for your order ${selectedOrder.id}.`,
        selectedOrder.lines.map((l) => `• ${l.product}: ${l.qty} units, promised ${l.promised ?? l.date}`),
        [`Total before tax: ${exactMoney(selectedOrder.value ?? 0, cur)}`],
      );
      setShareBox({ title: `Message for Order ${selectedOrder.id}`, text: mail.body });
    } else if (docKind === "po" && selectedPo) {
      const mail = poEmail(selectedPo, ds);
      setShareBox({ title: `Supplier Email / WhatsApp for ${selectedPo.id}`, text: `${mail.subject}\n\n${mail.body}` });
    }
  };

  const handleExportAccounting = async (format: "tally" | "gstr1" | "einvoice" | "csv") => {
    setBusy(true);
    setErrMsg(null);
    setStatusMsg(null);
    try {
      const out = await api.accountingExport(ds, format);
      const mime = format === "tally" ? "application/xml" : format === "einvoice" ? "application/json" : "text/csv";
      download(out.name, out.text, mime);
      setStatusMsg(
        format === "tally"
          ? `Downloaded Tally Prime XML (${out.name}). Import via Gateway of Tally → Import → Vouchers.`
          : format === "gstr1"
            ? `Downloaded GSTR-1 GST Sales Register (${out.name}).`
            : format === "einvoice"
              ? `Downloaded GST E-Invoice IRP v1.1 JSON (${out.name}) ready for NIC / GSP upload.`
              : `Downloaded Accounting Journal (${out.name}).`,
      );
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const locName = (id: string) => (ds.locations ?? []).find((l) => l.id === id)?.name || id;

  return (
    <div data-testid="billing-studio">
      <StageHeader
        title="Billing & Document Studio"
        kicker="Issue GST invoices in one click, print PDFs with your Bank & UPI details, share via WhatsApp, and export Tally Prime XML, GSTR-1, or GST E-Invoice JSON."
        right={
          <div className="row wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className={`btn sm ${tab === "create" ? "primary" : ""}`}
              onClick={() => setTab(tab === "create" ? "documents" : "create")}
              data-testid="billing-toggle-create"
            >
              {tab === "create" ? "← Back to Documents" : "+ Quick GST Invoice"}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => void handleExportAccounting("tally")}
              data-testid="billing-export-tally"
            >
              Tally Prime XML
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => void handleExportAccounting("gstr1")}
              data-testid="billing-export-gstr1"
            >
              GSTR-1 CSV
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => void handleExportAccounting("einvoice")}
              data-testid="billing-export-einvoice"
            >
              E-Invoice JSON
            </button>
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => setBankOpen((v) => !v)}
              data-testid="billing-bank-toggle"
            >
              {bankOpen ? "Hide Bank / UPI" : "Bank & UPI Details"}
            </button>
          </div>
        }
      />

      <div className="content stack" style={{ gap: 14 }}>
        {statusMsg && (
          <div className="banner ok" role="status" data-testid="billing-status">
            <span>{statusMsg}</span>
            <span className="spacer" />
            <button type="button" className="btn sm ghost" onClick={() => setStatusMsg(null)}>✕</button>
          </div>
        )}
        {errMsg && (
          <div className="banner error" role="alert">
            <span>{errMsg}</span>
            <span className="spacer" />
            <button type="button" className="btn sm ghost" onClick={() => setErrMsg(null)}>✕</button>
          </div>
        )}

        {/* Collapsible Bank & UPI Settings Bar */}
        {bankOpen && (
          <Panel title="Company Bank & UPI Payment Details (printed on Tax Invoices & WhatsApp)">
            <div className="msme-bank-grid">
              <label className="msme-field">
                <span>Bank name</span>
                <input
                  className="input sm"
                  placeholder="e.g. HDFC Bank — Pune Main"
                  value={bank.bankName}
                  onChange={(e) => updateBank({ bankName: e.target.value })}
                  data-testid="bank-name-input"
                />
              </label>
              <label className="msme-field">
                <span>Account number</span>
                <input
                  className="input sm mono"
                  placeholder="e.g. 50200012345678"
                  value={bank.accountNo}
                  onChange={(e) => updateBank({ accountNo: e.target.value })}
                />
              </label>
              <label className="msme-field">
                <span>IFSC code</span>
                <input
                  className="input sm mono"
                  placeholder="e.g. HDFC0000142"
                  value={bank.ifsc}
                  onChange={(e) => updateBank({ ifsc: e.target.value.toUpperCase() })}
                />
              </label>
              <label className="msme-field">
                <span>UPI ID (for instant QR/WhatsApp pay)</span>
                <input
                  className="input sm mono"
                  placeholder="e.g. accounts@okhdfcbank"
                  value={bank.upiId}
                  onChange={(e) => updateBank({ upiId: e.target.value })}
                  data-testid="bank-upi-input"
                />
              </label>
              <label className="msme-field" style={{ gridColumn: "1 / -1" }}>
                <span>Invoice footer note</span>
                <input
                  className="input sm"
                  placeholder="Subject to local jurisdiction. Thank you for your business."
                  value={bank.footerNote}
                  onChange={(e) => updateBank({ footerNote: e.target.value })}
                />
              </label>
            </div>
          </Panel>
        )}

        {/* MODE 1: Quick GST Invoice Creator */}
        {tab === "create" ? (
          <Panel title="Create Quick GST Tax Invoice">
            {customers.length === 0 || finishedProducts.length === 0 ? (
              <Empty title="Add a customer and product first">
                <p>Use the 10-Minute Setup Wizard to add your customers and products before billing.</p>
                <button type="button" className="btn sm primary" onClick={() => go("msme", "onboarding")}>
                  Open 10-Min Setup
                </button>
              </Empty>
            ) : (
              <form className="stack" style={{ gap: 14 }} onSubmit={(e) => void handleCreateInvoice(e)}>
                <div className="msme-bank-grid">
                  <label className="msme-field">
                    <span>Bill to customer</span>
                    <select
                      className="select"
                      value={custId}
                      onChange={(e) => setCustId(e.target.value)}
                      data-testid="quick-inv-customer"
                    >
                      {customers.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name || c.id}{c.region ? ` (${c.region})` : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="msme-field">
                    <span>Invoice date</span>
                    <input
                      className="input"
                      type="date"
                      value={invDate}
                      onChange={(e) => setInvDate(e.target.value)}
                    />
                  </label>
                  <label className="msme-field">
                    <span>Reference / PO note (optional)</span>
                    <input
                      className="input"
                      placeholder="e.g. Customer PO #402"
                      value={invNote}
                      onChange={(e) => setInvNote(e.target.value)}
                    />
                  </label>
                </div>

                <div className="table-wrap">
                  <table className="t" aria-label="Invoice line items">
                    <thead>
                      <tr>
                        <th>Product</th>
                        <th className="num" style={{ width: 110 }}>Qty</th>
                        <th className="num" style={{ width: 140 }}>Unit price ({cur})</th>
                        <th className="num" style={{ width: 140 }}>Line total</th>
                        <th style={{ width: 48 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {lines.map((line, idx) => (
                        <tr key={idx}>
                          <td>
                            <select
                              className="select"
                              value={line.product}
                              onChange={(e) => {
                                const pid = e.target.value;
                                const p = finishedProducts.find((x) => x.id === pid);
                                const next = [...lines];
                                next[idx] = {
                                  ...line,
                                  product: pid,
                                  price: Number(p?.price ?? p?.standard_cost ?? line.price),
                                };
                                setLines(next);
                              }}
                            >
                              {finishedProducts.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name || p.id} ({p.id})
                                </option>
                              ))}
                            </select>
                          </td>
                          <td className="num">
                            <input
                              className="input sm num"
                              type="number"
                              min={1}
                              step="any"
                              value={line.qty}
                              onChange={(e) => {
                                const next = [...lines];
                                next[idx] = { ...line, qty: Math.max(0, Number(e.target.value) || 0) };
                                setLines(next);
                              }}
                            />
                          </td>
                          <td className="num">
                            <input
                              className="input sm num"
                              type="number"
                              min={0}
                              step="any"
                              value={line.price}
                              onChange={(e) => {
                                const next = [...lines];
                                next[idx] = { ...line, price: Math.max(0, Number(e.target.value) || 0) };
                                setLines(next);
                              }}
                            />
                          </td>
                          <td className="num mono">{exactMoney(line.qty * line.price, cur)}</td>
                          <td>
                            {lines.length > 1 && (
                              <button
                                type="button"
                                className="btn sm ghost"
                                aria-label="Remove line"
                                onClick={() => setLines(lines.filter((_, i) => i !== idx))}
                              >
                                ✕
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: 16 }}>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      const p = finishedProducts[lines.length % finishedProducts.length] ?? finishedProducts[0];
                      setLines([
                        ...lines,
                        { product: p.id, qty: 10, price: Number(p.price ?? p.standard_cost ?? 500) },
                      ]);
                    }}
                  >
                    + Add product line
                  </button>

                  <div className="msme-inv-totals">
                    <div className="msme-inv-tot-row">
                      <span>Taxable subtotal</span>
                      <span className="mono">{exactMoney(draftCalc.net, cur)}</span>
                    </div>
                    {draftCalc.parts.map((tp, i) => (
                      <div key={i} className="msme-inv-tot-row muted small">
                        <span>
                          {tp.name} ({Math.round(tp.rate * 1000) / 10}%)
                        </span>
                        <span className="mono">{exactMoney(tp.amount, cur)}</span>
                      </div>
                    ))}
                    <div className="msme-inv-tot-row grand">
                      <span>Grand total</span>
                      <span className="mono">{exactMoney(draftCalc.total, cur)}</span>
                    </div>
                    <div className="faint small">
                      Tax mode:{" "}
                      {draftCalc.split === "cgst_sgst"
                        ? "Intra-state (CGST + SGST)"
                        : draftCalc.split === "igst"
                          ? "Inter-state (IGST)"
                          : "Standard tax"}
                    </div>
                    <button
                      type="submit"
                      className="btn primary"
                      disabled={busy}
                      data-testid="quick-inv-submit"
                    >
                      {busy ? "Issuing invoice…" : "Issue GST Invoice & Preview PDF"}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </Panel>
        ) : (
          /* MODE 2: Split Document Register + Live Printable Preview */
          <div className="msme-studio-split">
            {/* Left Document Selector */}
            <Panel
              flush
              title="Documents"
              actions={
                <div className="ml-filter-seg" role="tablist" aria-label="Document type">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={docKind === "invoice"}
                    className={`ml-filter-btn ${docKind === "invoice" ? "on" : ""}`}
                    onClick={() => setDocKind("invoice")}
                  >
                    Invoices ({invoices.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={docKind === "order"}
                    className={`ml-filter-btn ${docKind === "order" ? "on" : ""}`}
                    onClick={() => setDocKind("order")}
                  >
                    Orders ({orders.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={docKind === "po"}
                    className={`ml-filter-btn ${docKind === "po" ? "on" : ""}`}
                    onClick={() => setDocKind("po")}
                  >
                    POs ({pos.length})
                  </button>
                </div>
              }
            >
              <div className="msme-doc-list">
                {docKind === "invoice" && (
                  invoices.length === 0 ? (
                    <div className="pad stack" style={{ gap: 8 }}>
                      <div className="muted small">No invoices issued yet.</div>
                      <button
                        type="button"
                        className="btn sm primary"
                        onClick={() => setTab("create")}
                      >
                        + Create your first GST Invoice
                      </button>
                    </div>
                  ) : (
                    invoices.map((inv) => (
                      <button
                        key={inv.id}
                        type="button"
                        className={`msme-doc-row ${selectedId === inv.id ? "sel" : ""}`}
                        onClick={() => {
                          setSelectedId(inv.id);
                          setShareBox(null);
                        }}
                      >
                        <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                          <b>{inv.id}</b>
                          <span className="mono">{money(inv.total, cur)}</span>
                        </div>
                        <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                          <span className="small muted">{locName(inv.customer)}</span>
                          <Badge sev={inv.status === "paid" ? "ok" : inv.status === "overdue" ? "error" : "info"}>
                            {inv.status}
                          </Badge>
                        </div>
                      </button>
                    ))
                  )
                )}

                {docKind === "order" && (
                  orders.length === 0 ? (
                    <div className="pad muted small">No customer orders yet.</div>
                  ) : (
                    orders.map((o) => (
                      <button
                        key={o.id}
                        type="button"
                        className={`msme-doc-row ${selectedId === o.id ? "sel" : ""}`}
                        onClick={() => {
                          setSelectedId(o.id);
                          setShareBox(null);
                        }}
                      >
                        <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                          <b>{o.id}</b>
                          <span className="mono">{money(o.value ?? 0, cur)}</span>
                        </div>
                        <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                          <span className="small muted">{locName(o.customer)}</span>
                          <span className="faint small">{day(o.order_date)}</span>
                        </div>
                      </button>
                    ))
                  )
                )}

                {docKind === "po" && (
                  pos.length === 0 ? (
                    <div className="pad muted small">No purchase orders created yet.</div>
                  ) : (
                    pos.map((po) => (
                      <button
                        key={po.id}
                        type="button"
                        className={`msme-doc-row ${selectedId === po.id ? "sel" : ""}`}
                        onClick={() => {
                          setSelectedId(po.id);
                          setShareBox(null);
                        }}
                      >
                        <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                          <b>{po.id}</b>
                          <span className="mono">{money(po.value, po.currency)}</span>
                        </div>
                        <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                          <span className="small muted">{po.supplier ? locName(po.supplier) : "Supplier"}</span>
                          <span className="faint small">{po.status}</span>
                        </div>
                      </button>
                    ))
                  )
                )}
              </div>
            </Panel>

            {/* Right Live Print / PDF Preview */}
            <Panel
              title={selectedId ? `Live Preview · ${selectedId}` : "Document Preview"}
              actions={
                previewHtml ? (
                  <div className="row wrap" style={{ gap: 6 }}>
                    {docKind === "invoice" && selectedInvView && selectedInvView.open > 0.01 && (
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={busy}
                        onClick={() => void handleRecordPayment()}
                        data-testid="billing-mark-paid"
                      >
                        Mark Paid ({money(selectedInvView.open, cur)})
                      </button>
                    )}
                    <button type="button" className="btn sm" onClick={handlePrintPdf}>
                      Print / Save PDF
                    </button>
                    <button type="button" className="btn sm" onClick={() => void handleShareWhatsApp()}>
                      WhatsApp / Email Text
                    </button>
                    <button type="button" className="btn sm ghost" onClick={handleDownloadHtml}>
                      Download HTML
                    </button>
                  </div>
                ) : null
              }
            >
              {shareBox && (
                <div className="msme-share-box">
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                    <b className="small">{shareBox.title}</b>
                    <button type="button" className="btn sm ghost" onClick={() => setShareBox(null)}>
                      Close
                    </button>
                  </div>
                  <textarea
                    className="input mono small"
                    rows={6}
                    readOnly
                    value={shareBox.text}
                    onFocus={(e) => e.target.select()}
                    style={{ width: "100%" }}
                  />
                </div>
              )}

              {previewHtml ? (
                <iframe
                  ref={previewRef}
                  title={`Document preview ${selectedId}`}
                  className="msme-doc-frame"
                  srcDoc={previewHtml}
                  data-testid="billing-preview-iframe"
                />
              ) : (
                <Empty title="Select or create a document">
                  <p>Pick an invoice, order confirmation, or purchase order on the left — or click <b>+ Quick GST Invoice</b> above.</p>
                </Empty>
              )}
            </Panel>
          </div>
        )}
      </div>
    </div>
  );
}
