import { useEffect, useMemo, useState } from "react";
import { api, type VariantConfigClientResult, type VariantsViewClient } from "../api/client";
import type { Dataset } from "../api/types";
import { Badge, Empty, Panel, StageHeader, StatTile } from "../components/ui";
import { day, exactMoney, money, qty } from "../lib/format";
import { go } from "../lib/router";
import { store, useReadOnly } from "../state/store";

export function Variants({ ds }: { ds: Dataset }) {
  const ro = useReadOnly();
  const [view, setView] = useState<VariantsViewClient | null>(null);
  const [modelId, setModelId] = useState("");
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [orderQty, setOrderQty] = useState(25);
  const [customer, setCustomer] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [note, setNote] = useState("");
  const [cfg, setCfg] = useState<VariantConfigClientResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setErr(null);
    api
      .variants(ds)
      .then((v) => {
        if (!alive) return;
        setView(v);
        if (v.models[0]) {
          const picked = v.models.find((m) => m.id === modelId) ?? v.models[0];
          setModelId(picked.id);
          setSelections((prev) => {
            const nextSel: Record<string, string> = {};
            for (const g of picked.option_groups) {
              nextSel[g.id] = prev[g.id] && g.choices.some((c) => c.id === prev[g.id]) ? prev[g.id] : g.choices[0]?.id ?? "";
            }
            return nextSel;
          });
        }
        if (v.customers[0]) {
          setCustomer((prev) => (prev && v.customers.some((c) => c.id === prev) ? prev : v.customers[0].id));
        }
      })
      .catch((e) => alive && setErr(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [ds]);

  const activeModel = useMemo(
    () => (view?.models ?? []).find((m) => m.id === modelId) ?? view?.models[0] ?? null,
    [view, modelId],
  );

  // Recompute Super-BOM explosion, ATP stock check & margin whenever options or qty change
  useEffect(() => {
    if (!activeModel) return;
    let alive = true;
    api
      .configureVariant(ds, activeModel.id, selections, orderQty)
      .then((res) => {
        if (alive) setCfg(res);
      })
      .catch((e) => alive && setErr(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [ds, activeModel?.id, JSON.stringify(selections), orderQty]);

  const handleModelChange = (nextId: string) => {
    setModelId(nextId);
    const m = view?.models.find((x) => x.id === nextId);
    if (m) {
      const nextSel: Record<string, string> = {};
      for (const g of m.option_groups) nextSel[g.id] = g.choices[0]?.id ?? "";
      setSelections(nextSel);
    }
  };

  const handleBookOrder = async () => {
    if (!activeModel || !customer || orderQty <= 0) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const out = await api.commitVariantOrder(ds, {
        model_id: activeModel.id,
        selections,
        qty: orderQty,
        customer,
        due_date: dueDate || null,
        note: note.trim(),
      });
      if (!out.ok) {
        setErr(out.message);
      } else {
        store.replace(out.dataset, ds);
        setView(out.view);
        setMsg(out.message);
        setNote("");
        void store.planAll();
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cur = view?.currency || ds.settings?.currency || "INR";

  return (
    <div data-testid="variants-studio">
      <StageHeader
        title="Configurable Variants & Super-BOM (ATO/CTO)"
        kicker="Configure customer-specific product builds with live Super-BOM explosion, component stock ATP, exact margin pricing, and 1-click MTO sales order booking."
        right={
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn sm" onClick={() => go("plan")}>
              Open Supply Plan
            </button>
            <button type="button" className="btn sm" onClick={() => go("selling")}>
              Customer Orders
            </button>
          </div>
        }
      />

      <div className="content stack" style={{ gap: 16 }}>
        {msg && (
          <div className="banner ok" role="status" data-testid="variants-status">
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

        {/* Top Live Pricing & Promise KPIs */}
        <div className="grid-auto">
          <StatTile
            label="Configured SKU"
            value={<span className="mono" style={{ fontSize: 16, letterSpacing: "-0.01em" }}>{cfg?.variant_sku || "—"}</span>}
            meter={{ pct: cfg ? Math.min(100, cfg.bom_lines.length * 14 + 25) : 10, tone: "blue" }}
            delta={cfg ? `${qty(cfg.qty)} units · ${cfg.plant_location}` : "Select options below"}
          />
          <StatTile
            label="Quoted Unit Price"
            value={cfg ? exactMoney(cfg.unit_price, cur) : "—"}
            meter={{ pct: cfg ? Math.min(100, Math.max(20, (cfg.unit_price / Math.max(1, cfg.unit_cost * 2)) * 100)) : 0, tone: "violet" }}
            delta={cfg ? `Order value ${money(cfg.total_price, cur)}` : ""}
          />
          <StatTile
            label="Gross Margin"
            value={cfg ? `${cfg.gross_margin_pct.toFixed(1)}%` : "—"}
            meter={{ pct: cfg ? Math.min(100, Math.max(5, cfg.gross_margin_pct * 1.5)) : 0, tone: cfg && cfg.gross_margin_pct >= 25 ? "emerald" : "amber" }}
            delta={cfg ? `Unit cost ${exactMoney(cfg.unit_cost, cur)}` : ""}
            deltaTone={cfg && cfg.gross_margin_pct >= 25 ? "good" : "warn"}
          />
          <StatTile
            label="Earliest Promise"
            value={cfg ? day(cfg.promised_date) : "—"}
            meter={{
              pct: cfg && cfg.bom_lines.length > 0 ? ((cfg.bom_lines.length - cfg.short_components) / cfg.bom_lines.length) * 100 : 100,
              tone: cfg && cfg.all_components_ready ? "emerald" : "coral",
            }}
            delta={
              cfg
                ? cfg.all_components_ready
                  ? `All ${cfg.bom_lines.length} parts ready (${cfg.lead_time_days}d)`
                  : `${cfg.short_components} part(s) short · +5d buffer`
                : ""
            }
            deltaTone={cfg && cfg.all_components_ready ? "good" : "warn"}
          />
        </div>

        {!activeModel ? (
          <Panel>
            <Empty title="No configurable product models available">
              <p className="muted">Add at least one finished product and production BOM in Setup to configure ATO/CTO variants.</p>
            </Empty>
          </Panel>
        ) : (
          <div className="var-split">
            {/* Left: Option Configurator & Order Booking */}
            <Panel
              title="1. Configure Product Options"
              actions={
                <select
                  className="input sm"
                  value={activeModel.id}
                  onChange={(e) => handleModelChange(e.target.value)}
                  data-testid="variants-model-select"
                >
                  {(view?.models ?? []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.base_product_name} ({m.plant_name})
                    </option>
                  ))}
                </select>
              }
            >
              <div className="stack" style={{ gap: 16 }}>
                <p className="muted" style={{ fontSize: 13, margin: 0 }}>{activeModel.description}</p>

                {activeModel.option_groups.map((grp) => (
                  <div key={grp.id}>
                    <div className="faint" style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: 8 }}>
                      {grp.label}
                    </div>
                    <div className="var-choice-grid">
                      {grp.choices.map((ch) => {
                        const selected = (selections[grp.id] || grp.choices[0]?.id) === ch.id;
                        return (
                          <button
                            key={ch.id}
                            type="button"
                            className={`var-choice ${selected ? "selected" : ""}`}
                            onClick={() => setSelections((prev) => ({ ...prev, [grp.id]: ch.id }))}
                            data-testid={`var-opt-${grp.id}-${ch.id}`}
                          >
                            <div className="row" style={{ justifyContent: "space-between", alignItems: "baseline", gap: 8, width: "100%" }}>
                              <strong style={{ fontSize: 13 }}>{ch.label}</strong>
                              <span className="mono" style={{ fontSize: 12, whiteSpace: "nowrap", flexShrink: 0 }}>
                                {ch.price_delta > 0 ? `+${exactMoney(ch.price_delta, cur)}` : "Included"}
                              </span>
                            </div>
                            <div className="faint" style={{ fontSize: 12, marginTop: 3, textAlign: "left" }}>
                              {ch.description}
                              {ch.lead_time_delta_days > 0 ? ` · +${ch.lead_time_delta_days}d LT` : ""}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}

                {/* Order Booking Strip */}
                <div className="qm-decision-box">
                  <div className="qm-form-grid">
                    <label className="msme-field">
                      <span>Customer</span>
                      <select
                        className="input sm"
                        value={customer}
                        onChange={(e) => setCustomer(e.target.value)}
                        data-testid="variants-customer-select"
                      >
                        {(view?.customers ?? []).map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="msme-field">
                      <span>Order Quantity</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        className="input sm mono"
                        value={orderQty}
                        onChange={(e) => setOrderQty(Math.max(1, Number(e.target.value) || 1))}
                        data-testid="variants-qty-input"
                      />
                    </label>
                    <label className="msme-field">
                      <span>Requested Due Date (optional)</span>
                      <input
                        type="date"
                        className="input sm mono"
                        value={dueDate}
                        onChange={(e) => setDueDate(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="row" style={{ marginTop: 12, gap: 10, alignItems: "center" }}>
                    <input
                      className="input sm"
                      style={{ flex: 1 }}
                      placeholder="Customer PO reference or special spec note"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy || ro || !customer || !cfg?.ok}
                      onClick={() => void handleBookOrder()}
                      data-testid="variants-book-btn"
                    >
                      {busy ? "Booking…" : "Book Configured MTO Sales Order"}
                    </button>
                  </div>
                </div>
              </div>
            </Panel>

            {/* Right: Exploded Super-BOM + Component Stock ATP */}
            <div className="stack" style={{ gap: 16 }}>
              <Panel
                title="2. Live Exploded Super-BOM & Component ATP"
                actions={
                  cfg && (
                    <Badge sev={cfg.all_components_ready ? "ok" : "warning"}>
                      {cfg.all_components_ready ? "All parts in stock" : `${cfg.short_components} short`}
                    </Badge>
                  )
                }
              >
                {!cfg || cfg.bom_lines.length === 0 ? (
                  <p className="muted">No BOM components linked to this base product yet. Booking still creates the MTO variant SKU and sales order.</p>
                ) : (
                  <div className="table-wrap">
                    <table className="t">
                      <thead>
                        <tr>
                          <th>Component</th>
                          <th className="num">Per Unit</th>
                          <th className="num">Required</th>
                          <th className="num">On Hand</th>
                          <th className="num">Shortage</th>
                          <th>ATP</th>
                        </tr>
                      </thead>
                      <tbody>
                        {cfg.bom_lines.map((ln) => (
                          <tr key={ln.product}>
                            <td>
                              <strong>{ln.product_name}</strong>
                              <div className="faint" style={{ fontSize: 11 }}>
                                {ln.product} · {ln.source === "variant_option" ? "Option add-on" : "Base BOM"}
                              </div>
                            </td>
                            <td className="num mono">{qty(ln.qty_per_unit)}</td>
                            <td className="num mono"><strong>{qty(ln.required_qty)}</strong></td>
                            <td className="num mono">{qty(ln.on_hand)}</td>
                            <td className="num mono">{ln.shortage_qty > 0 ? qty(ln.shortage_qty) : "—"}</td>
                            <td>
                              <Badge sev={ln.status === "ready" ? "ok" : "warning"}>
                                {ln.status === "ready" ? "Ready" : "Buy needed"}
                              </Badge>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>

              <Panel title="Booked Configured Variant Orders (MTO)" actions={<span className="faint" style={{ fontSize: 12 }}>{view?.booked_variants.length ?? 0} order(s)</span>}>
                {!view || view.booked_variants.length === 0 ? (
                  <Empty title="No configured MTO orders booked yet">
                    <p className="muted">Select options on the left and click <b>Book Configured MTO Sales Order</b> to materialize the variant SKU, Super-BOM, and sales order.</p>
                  </Empty>
                ) : (
                  <div className="table-wrap">
                    <table className="t">
                      <thead>
                        <tr>
                          <th>Order</th>
                          <th>Configured Variant SKU</th>
                          <th className="num">Qty</th>
                          <th className="num">Unit Price</th>
                          <th>Due</th>
                        </tr>
                      </thead>
                      <tbody>
                        {view.booked_variants.map((o) => (
                          <tr key={o.order_id}>
                            <td className="mono"><strong>{o.order_id}</strong></td>
                            <td>
                              <div><strong>{o.product_name}</strong></div>
                              <div className="faint mono" style={{ fontSize: 11 }}>{o.product}</div>
                            </td>
                            <td className="num mono">{qty(o.qty)}</td>
                            <td className="num mono">{exactMoney(o.price, cur)}</td>
                            <td className="mono">{day(o.due_date)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
