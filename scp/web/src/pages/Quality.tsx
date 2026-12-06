import { useEffect, useMemo, useState } from "react";
import { api, type QmCharacteristicClient, type QmLotClient, type QmViewClient } from "../api/client";
import type { Dataset } from "../api/types";
import { Badge, Empty, Panel, StageHeader, StatTile } from "../components/ui";
import { day, money, qty } from "../lib/format";
import { store, useReadOnly } from "../state/store";

const DEFECT_OPTIONS = [
  { code: "", label: "None / Standard Pass" },
  { code: "DIM-OOT", label: "DIM-OOT · Dimension out of tolerance" },
  { code: "VIS-DMG", label: "VIS-DMG · Visual surface / cosmetic defect" },
  { code: "PKG-SEAL", label: "PKG-SEAL · Packaging / sealing failure" },
  { code: "MAT-CONTAM", label: "MAT-CONTAM · Material contamination / grade mismatch" },
  { code: "FUNC-FAIL", label: "FUNC-FAIL · Functional / test failure" },
  { code: "DOC-COA", label: "DOC-COA · Missing COA / compliance certificate" },
];

const ORIGIN_LABEL: Record<QmLotClient["origin"], string> = {
  purchase_receipt: "Supplier Receipt",
  production_receipt: "Shop-Floor Output",
  stock_audit: "In-Stock QA Audit",
  customer_return: "Customer Return",
};

export function Quality({ ds, embedded = false }: { ds: Dataset; embedded?: boolean }) {
  const ro = useReadOnly();
  const [view, setView] = useState<QmViewClient | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [filter, setFilter] = useState<"open" | "closed" | "all">("open");

  // Create new lot form
  const [newOpen, setNewOpen] = useState(false);
  const locations = useMemo(
    () => (ds.locations ?? []).filter((l) => l.type !== "customer" && l.type !== "supplier"),
    [ds.locations],
  );
  const products = useMemo(() => ds.products ?? [], [ds.products]);
  const [newLoc, setNewLoc] = useState(() => locations[0]?.id ?? "");
  const [newProd, setNewProd] = useState(() => products[0]?.id ?? "");
  const [newQty, setNewQty] = useState(25);
  const [newOrigin, setNewOrigin] = useState<QmLotClient["origin"]>("production_receipt");
  const [newRef, setNewRef] = useState("");
  const [newInspector, setNewInspector] = useState("QA Lead");
  const [newNote, setNewNote] = useState("");

  // Selected lot for Usage Decision
  const [selectedId, setSelectedId] = useState<string>("");
  const [passQty, setPassQty] = useState(0);
  const [reworkQty, setReworkQty] = useState(0);
  const [scrapQty, setScrapQty] = useState(0);
  const [returnQty, setReturnQty] = useState(0);
  const [defectCode, setDefectCode] = useState("");
  const [inspector, setInspector] = useState("QA Lead");
  const [decisionNote, setDecisionNote] = useState("");
  const [chars, setChars] = useState<QmCharacteristicClient[]>([]);

  const load = async (target: Dataset = ds) => {
    setLoading(true);
    setErr(null);
    try {
      const out = await api.quality(target);
      setView(out);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(ds);
  }, [ds]);

  useEffect(() => {
    if (!newLoc && locations[0]) setNewLoc(locations[0].id);
    if (!newProd && products[0]) setNewProd(products[0].id);
  }, [locations, products, newLoc, newProd]);

  const shownLots = useMemo(() => {
    const all = view?.lots ?? [];
    if (filter === "open") return all.filter((l) => l.status !== "closed");
    if (filter === "closed") return all.filter((l) => l.status === "closed");
    return all;
  }, [view, filter]);

  const selectedLot = useMemo(
    () => (view?.lots ?? []).find((l) => l.id === selectedId) ?? shownLots[0] ?? null,
    [view, selectedId, shownLots],
  );

  useEffect(() => {
    if (!selectedLot) return;
    if (selectedLot.id !== selectedId) setSelectedId(selectedLot.id);
    setPassQty(selectedLot.remaining_qty);
    setReworkQty(0);
    setScrapQty(0);
    setReturnQty(0);
    setDefectCode(selectedLot.defect_code || "");
    setInspector(selectedLot.inspector || "QA Lead");
    setDecisionNote("");
    setChars(selectedLot.characteristics.map((c) => ({ ...c })));
  }, [selectedLot?.id, selectedLot?.remaining_qty]);

  const handleCreateLot = async () => {
    if (!newLoc || !newProd || newQty <= 0) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const out = await api.qualityAct(ds, "create_lot", {
        location: newLoc,
        product: newProd,
        qty: newQty,
        origin: newOrigin,
        order_ref: newRef.trim() || null,
        inspector: inspector.trim() || newInspector,
        note: newNote.trim(),
        add_stock: newOrigin === "purchase_receipt" || newOrigin === "production_receipt",
      });
      if (!out.ok) {
        setErr(out.message);
      } else {
        store.replace(out.dataset, ds);
        setView(out.view);
        if (out.lot) setSelectedId(out.lot.id);
        setMsg(out.message);
        setNewOpen(false);
        setNewRef("");
        setNewNote("");
        setFilter("open");
        void store.run("actuals");
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRecordDecision = async () => {
    if (!selectedLot) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const out = await api.qualityAct(ds, "decide", {
        lot_id: selectedLot.id,
        pass_qty: passQty,
        rework_qty: reworkQty,
        scrap_qty: scrapQty,
        return_qty: returnQty,
        defect_code: defectCode || undefined,
        inspector: inspector.trim() || "QA Lead",
        note: decisionNote.trim(),
        characteristics: chars,
      });
      if (!out.ok) {
        setErr(out.message);
      } else {
        store.replace(out.dataset, ds);
        setView(out.view);
        setMsg(out.message);
        if (out.view.kpis.open_lots === 0 && filter === "open") {
          setFilter("all");
        }
        void store.run("actuals");
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleInspect = async (productId: string, enabled: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      const out = await api.qualityAct(ds, "toggle_product", { product: productId, enabled });
      if (out.ok) {
        store.replace(out.dataset, ds);
        setView(out.view);
        setMsg(out.message);
      } else {
        setErr(out.message);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cur = view?.currency || ds.settings?.currency || "INR";
  const decisionSum = Math.round((passQty + reworkQty + scrapQty + returnQty) * 1000) / 1000;
  const overLimit = selectedLot ? decisionSum > selectedLot.remaining_qty + 1e-4 : false;

  const content = (
    <div className="stack" style={{ gap: 16 }} data-testid="qm-studio">
      {msg && (
        <div className="banner ok" role="status" data-testid="qm-status">
          <span>{msg}</span>
          <span className="spacer" />
          <button type="button" className="btn sm ghost" onClick={() => setMsg(null)}>✕</button>
        </div>
      )}
      {err && (
        <div className="banner error" role="alert">
          <span>{err}</span>
          <span className="spacer" />
          <button type="button" className="btn sm ghost" onClick={() => setErr(null)}>✕</button>
        </div>
      )}

      {/* 4 KPI Strip */}
      <div className="grid-auto">
        <StatTile
          label="Open Inspection Lots"
          value={view ? qty(view.kpis.open_lots) : "—"}
          meter={{ pct: view ? Math.min(100, view.kpis.open_lots * 18 + (view.kpis.open_lots > 0 ? 15 : 4)) : 0, tone: view && view.kpis.open_lots > 0 ? "amber" : "emerald" }}
          delta={view ? `${qty(view.kpis.units_in_qa)} units held in QA` : "Loading…"}
          deltaTone={view && view.kpis.open_lots > 0 ? "warn" : "good"}
        />
        <StatTile
          label="Stock Value in QA"
          value={view ? money(view.kpis.qa_value, cur) : "—"}
          meter={{ pct: view && view.kpis.qa_value > 0 ? 48 : 8, tone: "blue" }}
          delta="Excluded from ATP until passed"
        />
        <StatTile
          label="First-Pass Yield"
          value={view && view.kpis.first_pass_yield_pct !== null ? `${view.kpis.first_pass_yield_pct.toFixed(1)}%` : "—"}
          meter={{ pct: view?.kpis.first_pass_yield_pct ?? 95, tone: (view?.kpis.first_pass_yield_pct ?? 95) >= 92 ? "emerald" : "amber" }}
          delta={view ? `${qty(view.kpis.total_inspected_units)} units decided` : ""}
          deltaTone={(view?.kpis.first_pass_yield_pct ?? 95) >= 92 ? "good" : "warn"}
        />
        <StatTile
          label="Rework & Scrap"
          value={view ? `${qty(view.kpis.blocked_rework_units)} rwk` : "—"}
          meter={{ pct: view?.kpis.scrap_rate_pct != null ? Math.min(100, view.kpis.scrap_rate_pct * 5 + 10) : 6, tone: (view?.kpis.scrap_rate_pct ?? 0) > 3 ? "coral" : "emerald" }}
          delta={view && view.kpis.scrap_rate_pct !== null ? `Scrap rate ${view.kpis.scrap_rate_pct.toFixed(1)}%` : "No scrap recorded"}
          deltaTone={(view?.kpis.scrap_rate_pct ?? 0) > 3 ? "bad" : "good"}
        />
      </div>

      {/* Inline Create Inspection Lot Panel */}
      {newOpen && (
        <Panel title="Create QM Inspection Lot" actions={<button type="button" className="btn sm ghost" onClick={() => setNewOpen(false)}>Close</button>}>
          <div className="qm-form-grid">
            <label className="msme-field">
              <span>Plant / Warehouse</span>
              <select className="input sm" value={newLoc} onChange={(e) => setNewLoc(e.target.value)} data-testid="qm-new-loc">
                {locations.map((l) => (
                  <option key={l.id} value={l.id}>{l.name || l.id}</option>
                ))}
              </select>
            </label>
            <label className="msme-field">
              <span>Product / Material</span>
              <select className="input sm" value={newProd} onChange={(e) => setNewProd(e.target.value)} data-testid="qm-new-prod">
                {products.map((p) => (
                  <option key={p.id} value={p.id}>{p.name || p.id} ({p.id})</option>
                ))}
              </select>
            </label>
            <label className="msme-field">
              <span>Inspection Quantity</span>
              <input
                type="number"
                min={1}
                step={1}
                className="input sm mono"
                value={newQty}
                onChange={(e) => setNewQty(Math.max(1, Number(e.target.value) || 0))}
                data-testid="qm-new-qty"
              />
            </label>
            <label className="msme-field">
              <span>Inspection Origin</span>
              <select className="input sm" value={newOrigin} onChange={(e) => setNewOrigin(e.target.value as QmLotClient["origin"])}>
                <option value="production_receipt">Shop-Floor Production Receipt</option>
                <option value="purchase_receipt">Incoming Supplier Receipt</option>
                <option value="stock_audit">In-Stock Quality Audit Hold</option>
                <option value="customer_return">Customer Return (RMA)</option>
              </select>
            </label>
            <label className="msme-field">
              <span>Order / Batch Reference</span>
              <input className="input sm" placeholder="e.g. WO-0012 or PO-0045" value={newRef} onChange={(e) => setNewRef(e.target.value)} />
            </label>
            <label className="msme-field">
              <span>Inspector</span>
              <input className="input sm" value={newInspector} onChange={(e) => setNewInspector(e.target.value)} />
            </label>
          </div>
          <div className="row" style={{ marginTop: 12, justifyContent: "space-between", gap: 10 }}>
            <input
              className="input sm"
              style={{ flex: 1 }}
              placeholder="Optional QA note (e.g. incoming sampling batch, check surface finish)"
              value={newNote}
              onChange={(e) => setNewNote(e.target.value)}
            />
            <button
              type="button"
              className="btn primary"
              disabled={busy || ro}
              onClick={() => void handleCreateLot()}
              data-testid="qm-create-submit"
            >
              {busy ? "Creating…" : "Create Inspection Lot"}
            </button>
          </div>
        </Panel>
      )}

      {/* Main 2-column Workbench: Lot Queue + Usage Decision Drawer */}
      <div className="qm-split">
        <Panel
          title="Inspection Lots"
          actions={
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className={`btn sm ${filter === "open" ? "primary" : "ghost"}`} onClick={() => setFilter("open")}>
                Open ({view?.kpis.open_lots ?? 0})
              </button>
              <button type="button" className={`btn sm ${filter === "closed" ? "primary" : "ghost"}`} onClick={() => setFilter("closed")}>
                Closed ({view?.kpis.closed_lots ?? 0})
              </button>
              <button type="button" className={`btn sm ${filter === "all" ? "primary" : "ghost"}`} onClick={() => setFilter("all")}>
                All ({view?.lots.length ?? 0})
              </button>
              {!ro && (
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => setNewOpen((v) => !v)}
                  data-testid="qm-new-lot-btn"
                >
                  + New Lot
                </button>
              )}
            </div>
          }
        >
          {loading && !view ? (
            <p className="muted">Loading quality inspection lots…</p>
          ) : shownLots.length === 0 ? (
            <Empty title={filter === "open" ? "No open inspection lots" : "No inspection lots recorded yet"}>
              <p className="muted">
                Create a manual QA lot with <b>+ New Lot</b>, or toggle <b>Inspect on Receipt</b> below so every incoming PO or production receipt automatically holds stock in QA.
              </p>
              {!ro && (
                <button type="button" className="btn primary" style={{ marginTop: 10 }} onClick={() => setNewOpen(true)}>
                  + Create First Inspection Lot
                </button>
              )}
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="t">
                <thead>
                  <tr>
                    <th>Lot</th>
                    <th>Product & Place</th>
                    <th>Origin</th>
                    <th className="num">Lot Qty</th>
                    <th className="num">Pending</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {shownLots.map((lot) => {
                    const active = selectedLot?.id === lot.id;
                    return (
                      <tr
                        key={lot.id}
                        className={`clickable ${active ? "selected" : ""}`}
                        onClick={() => setSelectedId(lot.id)}
                        data-testid={`qm-lot-row-${lot.id}`}
                      >
                        <td className="mono">
                          <strong>{lot.id}</strong>
                          <div className="faint" style={{ fontSize: 11 }}>{day(lot.created_on)}</div>
                        </td>
                        <td>
                          <div><strong>{lot.product_name}</strong></div>
                          <div className="faint" style={{ fontSize: 11 }}>{lot.location_name}{lot.order_ref ? ` · ${lot.order_ref}` : ""}</div>
                        </td>
                        <td style={{ fontSize: 12 }}>{ORIGIN_LABEL[lot.origin]}</td>
                        <td className="num mono">{qty(lot.lot_qty)}</td>
                        <td className="num mono"><strong>{qty(lot.remaining_qty)}</strong></td>
                        <td>
                          <Badge sev={lot.status === "closed" ? "ok" : lot.status === "partial" ? "warning" : "info"}>
                            {lot.status === "closed" ? "Decided" : lot.status === "partial" ? "Partial" : "In QA"}
                          </Badge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        {/* Right: Inspection Checklist & Usage Decision Workbench */}
        <Panel
          title={selectedLot ? `Usage Decision · ${selectedLot.id}` : "Usage Decision Workbench"}
          actions={selectedLot && (
            <Badge sev={selectedLot.status === "closed" ? "ok" : "warning"}>
              {selectedLot.status === "closed" ? "Closed" : `${qty(selectedLot.remaining_qty)} pending`}
            </Badge>
          )}
        >
          {!selectedLot ? (
            <Empty title="Select an inspection lot">
              <p className="muted">Choose a lot from the left table to inspect characteristics and record a Pass, Rework, Scrap, or Return-to-Vendor decision.</p>
            </Empty>
          ) : (
            <div className="stack" style={{ gap: 14 }}>
              <div className="qm-lot-summary">
                <div>
                  <div className="faint" style={{ fontSize: 11, textTransform: "uppercase" }}>Material</div>
                  <strong>{selectedLot.product_name}</strong>
                  <div className="faint" style={{ fontSize: 12 }}>{selectedLot.location_name} · Batch {selectedLot.batch || "—"}</div>
                </div>
                <div style={{ textAlign: "right" }}>
                  <div className="faint" style={{ fontSize: 11, textTransform: "uppercase" }}>QA Exposure</div>
                  <strong className="mono">{money(selectedLot.qa_value, cur)}</strong>
                  <div className="faint" style={{ fontSize: 12 }}>
                    Pass {qty(selectedLot.passed_qty)} · Rwk {qty(selectedLot.rework_qty)} · Scrap {qty(selectedLot.scrapped_qty)}
                  </div>
                </div>
              </div>

              {/* Structured Inspection Characteristics */}
              <div>
                <div className="faint" style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: 6 }}>
                  Inspection Characteristics
                </div>
                <div className="qm-char-list">
                  {chars.map((c, idx) => (
                    <div key={c.code} className="qm-char-row">
                      <div>
                        <div style={{ fontSize: 13, fontWeight: 500 }}>{c.name}</div>
                        <div className="faint" style={{ fontSize: 11 }}>{c.spec}</div>
                      </div>
                      <div className="row" style={{ gap: 4 }}>
                        {(["pass", "fail"] as const).map((st) => (
                          <button
                            key={st}
                            type="button"
                            disabled={selectedLot.status === "closed" || ro}
                            className={`btn sm ${c.result === st ? (st === "pass" ? "primary" : "danger") : "ghost"}`}
                            onClick={() =>
                              setChars((prev) => prev.map((x, i) => (i === idx ? { ...x, result: st } : x)))
                            }
                          >
                            {st === "pass" ? "Pass" : "Fail"}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Split Usage Decision Inputs */}
              {selectedLot.status !== "closed" && (
                <div className="qm-decision-box">
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                    <strong style={{ fontSize: 13 }}>Split Usage Decision (Pending: {qty(selectedLot.remaining_qty)})</strong>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="btn sm ghost"
                        onClick={() => { setPassQty(selectedLot.remaining_qty); setReworkQty(0); setScrapQty(0); setReturnQty(0); }}
                      >
                        Pass All
                      </button>
                      <button
                        type="button"
                        className="btn sm ghost"
                        onClick={() => { setPassQty(0); setReworkQty(selectedLot.remaining_qty); setScrapQty(0); setReturnQty(0); }}
                      >
                        Rework All
                      </button>
                    </div>
                  </div>
                  <div className="qm-split-inputs">
                    <label className="msme-field">
                      <span>Pass → Unrestricted</span>
                      <input
                        type="number"
                        min={0}
                        max={selectedLot.remaining_qty}
                        className="input sm mono"
                        value={passQty}
                        onChange={(e) => setPassQty(Math.max(0, Number(e.target.value) || 0))}
                        data-testid="qm-pass-qty"
                      />
                    </label>
                    <label className="msme-field">
                      <span>Rework → Spawn WO</span>
                      <input
                        type="number"
                        min={0}
                        max={selectedLot.remaining_qty}
                        className="input sm mono"
                        value={reworkQty}
                        onChange={(e) => setReworkQty(Math.max(0, Number(e.target.value) || 0))}
                        data-testid="qm-rework-qty"
                      />
                    </label>
                    <label className="msme-field">
                      <span>Scrap → Write-off</span>
                      <input
                        type="number"
                        min={0}
                        max={selectedLot.remaining_qty}
                        className="input sm mono"
                        value={scrapQty}
                        onChange={(e) => setScrapQty(Math.max(0, Number(e.target.value) || 0))}
                        data-testid="qm-scrap-qty"
                      />
                    </label>
                    <label className="msme-field">
                      <span>Return to Vendor</span>
                      <input
                        type="number"
                        min={0}
                        max={selectedLot.remaining_qty}
                        className="input sm mono"
                        value={returnQty}
                        onChange={(e) => setReturnQty(Math.max(0, Number(e.target.value) || 0))}
                        data-testid="qm-return-qty"
                      />
                    </label>
                  </div>
                  <div className="qm-split-inputs" style={{ marginTop: 10 }}>
                    <label className="msme-field" style={{ gridColumn: "span 2" }}>
                      <span>Defect Reason Code (when Rework / Scrap / Return &gt; 0)</span>
                      <select className="input sm" value={defectCode} onChange={(e) => setDefectCode(e.target.value)} data-testid="qm-defect-code">
                        {DEFECT_OPTIONS.map((d) => (
                          <option key={d.code} value={d.code}>{d.label}</option>
                        ))}
                      </select>
                    </label>
                    <label className="msme-field" style={{ gridColumn: "span 2" }}>
                      <span>Inspector / Sign-off Note</span>
                      <input className="input sm" placeholder="Inspector name or findings" value={decisionNote} onChange={(e) => setDecisionNote(e.target.value)} />
                    </label>
                  </div>
                  {overLimit && (
                    <p className="err" style={{ fontSize: 12, marginTop: 6 }}>
                      Total decided ({qty(decisionSum)}) exceeds pending lot quantity ({qty(selectedLot.remaining_qty)}).
                    </p>
                  )}
                  <div className="row" style={{ justifyContent: "space-between", alignItems: "center", marginTop: 12 }}>
                    <span className="faint" style={{ fontSize: 12 }}>
                      Total decided: <b className="mono">{qty(decisionSum)}</b> / {qty(selectedLot.remaining_qty)}
                    </span>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy || ro || decisionSum <= 0 || overLimit}
                      onClick={() => void handleRecordDecision()}
                      data-testid="qm-record-decision-btn"
                    >
                      {busy ? "Posting…" : "Post Usage Decision"}
                    </button>
                  </div>
                </div>
              )}

              {/* Decision Audit Trail */}
              {selectedLot.decisions.length > 0 && (
                <div>
                  <div className="faint" style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: 6 }}>
                    Usage Decision History
                  </div>
                  <div className="table-wrap">
                    <table className="t">
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Inspector</th>
                          <th className="num">Pass</th>
                          <th className="num">Rework</th>
                          <th className="num">Scrap</th>
                          <th>Ref / Defect</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedLot.decisions.map((d, i) => (
                          <tr key={i}>
                            <td className="mono">{day(d.date)}</td>
                            <td>{d.inspector}</td>
                            <td className="num mono">{qty(d.pass_qty)}</td>
                            <td className="num mono">{qty(d.rework_qty)}</td>
                            <td className="num mono">{qty(d.scrap_qty)}</td>
                            <td className="mono" style={{ fontSize: 12 }}>
                              {[d.rework_order_id, d.defect_code].filter(Boolean).join(" · ") || "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </Panel>
      </div>

      {/* Bottom Row: Auto-Inspect on Receipt Gate + Defect Pareto */}
      <div className="qm-split">
        <Panel title="Automatic Inspection Gate on Goods Receipt" actions={<span className="faint" style={{ fontSize: 12 }}>{view?.inspect_enabled_products.length ?? 0} SKU(s) gated</span>}>
          <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>
            When enabled, receiving a purchase order or shop-floor work order for that SKU automatically holds stock in Quality Inspection and opens a QM lot.
          </p>
          <div className="table-wrap" style={{ maxHeight: 240, overflowY: "auto" }}>
            <table className="t">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Type</th>
                  <th style={{ textAlign: "right" }}>Auto-Inspect on Receipt</th>
                </tr>
              </thead>
              <tbody>
                {products.slice(0, 14).map((p) => {
                  const enabled = Boolean(p.inspect_on_receipt);
                  return (
                    <tr key={p.id}>
                      <td>
                        <strong>{p.name || p.id}</strong>
                        <span className="faint mono" style={{ fontSize: 11, marginLeft: 6 }}>{p.id}</span>
                      </td>
                      <td className="faint" style={{ fontSize: 12 }}>{p.type}</td>
                      <td style={{ textAlign: "right" }}>
                        <button
                          type="button"
                          disabled={busy || ro}
                          className={`btn sm ${enabled ? "primary" : "ghost"}`}
                          onClick={() => void handleToggleInspect(p.id, !enabled)}
                        >
                          {enabled ? "Active" : "Off"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>

        <Panel title="Defect Pareto Breakdown">
          {!view || view.defect_pareto.length === 0 ? (
            <Empty title="Zero defects recorded">
              <p className="muted">Any rework, scrap, or vendor returns posted with a defect code appear here ranked by volume.</p>
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="t">
                <thead>
                  <tr>
                    <th>Defect Code</th>
                    <th className="num">Affected Units</th>
                    <th className="num">Lots</th>
                    <th className="num">Share</th>
                  </tr>
                </thead>
                <tbody>
                  {view.defect_pareto.map((d) => (
                    <tr key={d.code}>
                      <td className="mono"><strong>{d.code}</strong></td>
                      <td className="num mono">{qty(d.qty)}</td>
                      <td className="num mono">{d.lots}</td>
                      <td className="num mono">{d.share_pct.toFixed(1)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );

  if (embedded) return content;

  return (
    <div>
      <StageHeader
        title="Quality Management (QM)"
        kicker="Hold incoming supplier receipts and shop-floor completions in inspection lots, check quality specs, and post Pass, Rework, Scrap, or Return decisions."
        right={
          !ro && (
            <button type="button" className="btn sm primary" onClick={() => setNewOpen((v) => !v)}>
              + New Inspection Lot
            </button>
          )
        }
      />
      <div className="content">{content}</div>
    </div>
  );
}
