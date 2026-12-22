// Phase 3 — Next-Gen Demand Intelligence Workbench:
//   3.1 Short-Term Demand Sensing (exponential decay blending of open customer orders + recent velocity)
//   3.2 Multi-Driver Causal Elasticity & Cannibalization (log-log OLS, intra-family cannibalization & halo, external causal driver)
//   3.3 N-Level Hierarchical Forecasting with Exact WLS-MinT Reconciliation
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { Dataset } from "../api/types";
import { Badge, Edits, Panel, Reading, StatTile } from "../components/ui";
import { day, money, pct, qty } from "../lib/format";
import { Loc, Prod, useNames } from "../lib/names";
import { store, useStore } from "../state/store";

type SubMode = "sensing" | "causal" | "hierarchy";
type HierarchyLevelKey = "total" | "region" | "channel" | "location" | "family" | "sku";

interface SensedBucket {
  week_index: number;
  start_date: string;
  weight: number;
  baseline_qty: number;
  open_orders_qty: number;
  sensed_qty: number;
  delta_qty: number;
  delta_pct: number;
}

interface SensedSeriesRow {
  location: string;
  product: string;
  baseline_horizon_qty: number;
  sensed_horizon_qty: number;
  open_orders_qty: number;
  recent_velocity_ratio: number;
  delta_qty: number;
  delta_pct: number;
  signal: "surge" | "softening" | "on_track";
  buckets: SensedBucket[];
}

interface DemandSensingResult {
  ok: boolean;
  horizon_weeks: number;
  alpha: number;
  decay: number;
  elapsed_ms: number;
  decay_weights: { week: number; weight: number }[];
  totals: {
    baseline_qty: number;
    sensed_qty: number;
    open_orders_qty: number;
    delta_qty: number;
    delta_pct: number;
    surging_series: number;
    softening_series: number;
  };
  weekly_totals: SensedBucket[];
  series: SensedSeriesRow[];
  overrides_payload: { location: string; product: string; date: string; qty: number; note: string }[];
}

interface SkuElasticityRow {
  product: string;
  name: string;
  family: string;
  base_price: number;
  unit_cost: number;
  baseline_qty: number;
  price_elasticity: number;
  r_squared: number | null;
  estimation_method: "ols_log_log" | "assumed";
  cross_effect_type: "promo_target" | "cannibalized" | "halo" | "neutral";
  cross_effect_rate: number;
  simulated_qty: number;
  own_volume_delta: number;
  cross_volume_delta: number;
  external_volume_delta: number;
  revenue_delta: number;
  margin_delta: number;
}

interface CausalIntelligenceResult {
  ok: boolean;
  currency: string;
  elapsed_ms: number;
  promo_product: string;
  promo_family: string;
  config: {
    price_change_pct: number;
    promo_discount_pct: number;
    external_shock_pct: number;
    external_driver_name: string;
  };
  totals: {
    baseline_qty: number;
    simulated_qty: number;
    own_volume_delta: number;
    cannibalization_units: number;
    halo_units: number;
    net_volume_delta: number;
    revenue_delta: number;
    margin_delta: number;
  };
  external_driver: {
    name: string;
    beta_elasticity: number;
    r_squared: number | null;
    fitted: boolean;
    shock_pct: number;
    estimated_volume_impact_pct: number;
  };
  skus: SkuElasticityRow[];
}

interface HierarchyNodeRow {
  id: string;
  parent_id: string | null;
  level: HierarchyLevelKey;
  depth: number;
  label: string;
  leaf_count: number;
  base_qty: number;
  bottom_up_qty: number;
  top_down_qty: number;
  mint_qty: number;
  mint_adjustment_pct: number;
  variance_weight: number;
}

interface HierarchicalForecastResult {
  ok: boolean;
  elapsed_ms: number;
  levels: HierarchyLevelKey[];
  node_count: number;
  leaf_count: number;
  max_coherence_error: number;
  reconciliation_shift_pct: number;
  summary: {
    base_total: number;
    bottom_up_total: number;
    mint_total: number;
  };
  nodes: HierarchyNodeRow[];
}

const HIERARCHY_PRESETS: { id: string; label: string; levels: HierarchyLevelKey[] }[] = [
  {
    id: "full6",
    label: "6-Level Full (Total → Region → Channel → Location → Family → SKU)",
    levels: ["total", "region", "channel", "location", "family", "sku"],
  },
  {
    id: "geo4",
    label: "4-Level Geo (Total → Region → Family → SKU)",
    levels: ["total", "region", "family", "sku"],
  },
  {
    id: "chan4",
    label: "4-Level Channel (Total → Channel → Family → SKU)",
    levels: ["total", "channel", "family", "sku"],
  },
];

const signedQty = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${qty(Math.abs(Math.round(n)))}`;
const signedPct = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(1)}%`;

function parseDriverCsv(text: string): { date: string; value: number }[] {
  const out: { date: string; value: number }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/[,\t;]/).map((s) => s.trim());
    if (parts.length < 2) continue;
    const d = parts[0];
    const v = Number(parts[1]);
    if (/^\d{4}-\d{2}-\d{2}/.test(d) && Number.isFinite(v) && v > 0) {
      out.push({ date: d.slice(0, 10), value: v });
    }
  }
  return out;
}

export function DemandIntelligence({ ds }: { ds: Dataset }) {
  const [mode, setMode] = useState<SubMode>("sensing");

  return (
    <div className="stack" data-testid="demand-intelligence-root">
      <div className="row wrap" style={{ gap: 8, alignItems: "center", justifyContent: "space-between" }}>
        <div className="row wrap" role="tablist" aria-label="Demand intelligence engines" style={{ gap: 6 }}>
          <button
            role="tab"
            aria-selected={mode === "sensing"}
            className={`btn sm ${mode === "sensing" ? "primary" : ""}`}
            onClick={() => setMode("sensing")}
            data-testid="intel-tab-sensing"
          >
            Short-term demand sensing
          </button>
          <button
            role="tab"
            aria-selected={mode === "causal"}
            className={`btn sm ${mode === "causal" ? "primary" : ""}`}
            onClick={() => setMode("causal")}
            data-testid="intel-tab-causal"
          >
            Elasticity &amp; cannibalization
          </button>
          <button
            role="tab"
            aria-selected={mode === "hierarchy"}
            className={`btn sm ${mode === "hierarchy" ? "primary" : ""}`}
            onClick={() => setMode("hierarchy")}
            data-testid="intel-tab-hierarchy"
          >
            N-level hierarchy (WLS-MinT)
          </button>
        </div>
        <span className="faint small">
          Near-term order sensing · Causal cross-SKU economics · Optimal hierarchical coherence
        </span>
      </div>

      {mode === "sensing" && <SensingWorkbench ds={ds} />}
      {mode === "causal" && <CausalWorkbench ds={ds} />}
      {mode === "hierarchy" && <HierarchyWorkbench ds={ds} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3.1 Short-Term Demand Sensing Workbench
// ---------------------------------------------------------------------------
function SensingWorkbench({ ds }: { ds: Dataset }) {
  const me = useStore((s) => s.session?.user.email ?? "");
  const [horizonWeeks, setHorizonWeeks] = useState(4);
  const [alpha, setAlpha] = useState(0.65);
  const [decay, setDecay] = useState(0.45);
  const [data, setData] = useState<DemandSensingResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [appliedMsg, setAppliedMsg] = useState<string | null>(null);

  const run = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = (await api.demandSensing(ds, {
        horizon_weeks: horizonWeeks,
        alpha,
        decay,
      })) as DemandSensingResult;
      setData(res);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }, [ds, horizonWeeks, alpha, decay]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      void run();
    }, 80);
    return () => window.clearTimeout(t);
  }, [run]);

  const applyOverrides = () => {
    if (!data?.overrides_payload.length) return;
    const items = data.overrides_payload;
    store.update((d) => {
      const existing = d.overrides ?? [];
      const keys = new Set(items.map((x) => `${x.location}|${x.product}|${x.date}`));
      const kept = existing.filter((o) => !keys.has(`${o.location}|${o.product}|${o.date}`));
      for (const item of items) {
        kept.push({
          location: item.location,
          product: item.product,
          date: item.date,
          qty: item.qty,
          change: null,
          reason: item.note,
          author: me || "demand-sensing",
        });
      }
      d.overrides = kept;
    });
    void store.run("forecast");
    setAppliedMsg(
      `Applied ${items.length} sensed near-term overrides across ${horizonWeeks} weeks and refreshed the statistical forecast (Undo reverts).`,
    );
  };

  return (
    <div className="stack" data-testid="demand-sensing-view">
      <Panel
        title="Near-term sensing calibration"
        actions={
          <div className="row" style={{ gap: 8, alignItems: "center" }}>
            {data && <span className="faint small">{data.elapsed_ms} ms</span>}
            <Edits>
              <button
                className="btn primary sm"
                onClick={applyOverrides}
                disabled={busy || !data?.overrides_payload.length}
                data-testid="apply-sensing-btn"
              >
                Apply sensed weeks to demand plan ({data?.overrides_payload.length ?? 0})
              </button>
            </Edits>
          </div>
        }
      >
        <div className="risk-slider-grid" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
          <label className="small">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
              <span>Sensing horizon</span>
              <b>{horizonWeeks} weeks</b>
            </div>
            <input
              type="range"
              min={2}
              max={6}
              step={1}
              value={horizonWeeks}
              onChange={(e) => setHorizonWeeks(Number(e.target.value))}
              style={{ width: "100%" }}
              aria-label="Sensing horizon weeks"
            />
          </label>
          <label className="small">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
              <span>Week-1 sensing weight (α)</span>
              <b>{Math.round(alpha * 100)}%</b>
            </div>
            <input
              type="range"
              min={0.15}
              max={0.9}
              step={0.05}
              value={alpha}
              onChange={(e) => setAlpha(Number(e.target.value))}
              style={{ width: "100%" }}
              aria-label="Week-1 sensing weight alpha"
            />
          </label>
          <label className="small">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
              <span>Exponential decay rate (λ)</span>
              <b>{decay.toFixed(2)}</b>
            </div>
            <input
              type="range"
              min={0.1}
              max={1.0}
              step={0.05}
              value={decay}
              onChange={(e) => setDecay(Number(e.target.value))}
              style={{ width: "100%" }}
              aria-label="Exponential decay rate lambda"
            />
          </label>
        </div>
        {data && (
          <div className="row wrap" style={{ gap: 8, marginTop: 10 }}>
            <span className="faint small">Decay weights w(h) = α·e⁻λ⁽ʰ⁻¹⁾:</span>
            {data.decay_weights.map((dw) => (
              <Badge key={dw.week} sev="info">
                W{dw.week}: {Math.round(dw.weight * 100)}%
              </Badge>
            ))}
          </div>
        )}
      </Panel>

      {appliedMsg && (
        <div className="banner info" role="status" data-testid="sensing-applied-banner">
          <Badge sev="ok">Applied</Badge>
          <span>{appliedMsg}</span>
          <span className="spacer" />
          <button className="btn sm ghost" onClick={() => setAppliedMsg(null)} aria-label="Dismiss notice">
            ✕
          </button>
        </div>
      )}

      {err && (
        <div className="banner error">
          <Badge sev="error">Sensing failed</Badge>
          {err}
        </div>
      )}

      {data && (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 10 }}>
            <StatTile
              label={`Baseline (${data.horizon_weeks}w)`}
              value={qty(data.totals.baseline_qty)}
              sub="statistical horizon units"
            />
            <StatTile
              label={`Sensed (${data.horizon_weeks}w)`}
              value={qty(data.totals.sensed_qty)}
              sub={`${signedQty(data.totals.delta_qty)} (${signedPct(data.totals.delta_pct)})`}
            />
            <StatTile
              label="Firm open orders"
              value={qty(data.totals.open_orders_qty)}
              sub="hard floor enforced"
            />
            <StatTile
              label="Series moving"
              value={data.totals.surging_series + data.totals.softening_series}
              sub={`${data.totals.surging_series} surge · ${data.totals.softening_series} softening`}
            />
          </div>

          <Panel title="Weekly sensed demand vs statistical baseline & open order book">
            <SensingBarChart buckets={data.weekly_totals} />
          </Panel>

          <Panel flush title={`Series sensing signals (${data.series.length})`}>
            <div className="table-wrap" style={{ maxHeight: 380 }}>
              <table className="t nowrap">
                <thead>
                  <tr>
                    <th>Location</th>
                    <th>Product</th>
                    <th className="num">Baseline ({data.horizon_weeks}w)</th>
                    <th className="num">Open orders</th>
                    <th className="num">Recent velocity</th>
                    <th className="num">Sensed ({data.horizon_weeks}w)</th>
                    <th className="num">Delta</th>
                    <th>Signal</th>
                  </tr>
                </thead>
                <tbody>
                  {data.series.slice(0, 60).map((r) => (
                    <tr key={`${r.location}|${r.product}`}>
                      <td>
                        <Loc id={r.location} />
                      </td>
                      <td>
                        <b>
                          <Prod id={r.product} />
                        </b>
                      </td>
                      <td className="num">{qty(r.baseline_horizon_qty)}</td>
                      <td className="num">{qty(r.open_orders_qty)}</td>
                      <td className="num">{r.recent_velocity_ratio.toFixed(2)}×</td>
                      <td className="num">
                        <b>{qty(r.sensed_horizon_qty)}</b>
                      </td>
                      <td className="num">
                        {signedQty(r.delta_qty)} ({signedPct(r.delta_pct)})
                      </td>
                      <td>
                        <Badge
                          sev={
                            r.signal === "surge" ? "warning" : r.signal === "softening" ? "info" : "ok"
                          }
                        >
                          {r.signal === "surge"
                            ? "Surge"
                            : r.signal === "softening"
                              ? "Softening"
                              : "On track"}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                  {data.series.length === 0 && (
                    <tr>
                      <td colSpan={8} className="faint">
                        No forecast series available yet. Run the statistical forecast or load sales history first.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </Panel>

          <Reading
            formula="Sensed(h) = max(OpenOrders(h), (1 − w(h))·Baseline(h) + w(h)·Signal(h)), where w(h) = α·exp(−λ·(h−1))."
            soWhat="Near-term weeks react rapidly to live order-book pace and 3-week velocity shifts while outer weeks smoothly return to the seasonal statistical baseline."
          />
        </>
      )}
    </div>
  );
}

function SensingBarChart({ buckets }: { buckets: SensedBucket[] }) {
  if (!buckets.length) return <div className="faint small">No weekly buckets available.</div>;
  const maxVal = Math.max(
    1,
    ...buckets.flatMap((b) => [b.baseline_qty, b.sensed_qty, b.open_orders_qty]),
  );
  const W = 720;
  const H = 220;
  const padL = 52;
  const padR = 16;
  const padT = 18;
  const padB = 46;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const groupW = innerW / buckets.length;
  const barW = Math.min(26, Math.max(10, (groupW - 22) / 3));

  const yOf = (v: number) => padT + innerH - (v / maxVal) * innerH;
  const hOf = (v: number) => Math.max(2, (v / maxVal) * innerH);

  return (
    <div>
      <div className="row wrap" style={{ gap: 14, marginBottom: 8 }}>
        <span className="small row" style={{ gap: 6, alignItems: "center" }}>
          <span style={{ width: 10, height: 10, borderRadius: 2, background: "var(--text-3)", display: "inline-block" }} />
          Baseline statistical
        </span>
        <span className="small row" style={{ gap: 6, alignItems: "center" }}>
          <span style={{ width: 10, height: 10, borderRadius: 2, background: "var(--series-1)", display: "inline-block" }} />
          Sensed demand
        </span>
        <span className="small row" style={{ gap: 6, alignItems: "center" }}>
          <span style={{ width: 10, height: 10, borderRadius: 2, background: "var(--series-2)", display: "inline-block" }} />
          Firm open orders
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", maxHeight: 240, display: "block" }}>
        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const y = padT + innerH * (1 - t);
          return (
            <g key={t}>
              <line x1={padL} x2={W - padR} y1={y} y2={y} stroke="var(--border)" strokeDasharray={t > 0 ? "3 3" : undefined} />
              <text x={padL - 8} y={y + 3} textAnchor="end" fontSize="12" fill="var(--text-3)">
                {qty(Math.round(maxVal * t))}
              </text>
            </g>
          );
        })}
        {buckets.map((b, i) => {
          const cx = padL + groupW * i + groupW / 2;
          const x1 = cx - barW * 1.5 - 2;
          const x2 = cx - barW * 0.5;
          const x3 = cx + barW * 0.5 + 2;
          return (
            <g key={b.week_index}>
              <rect x={x1} y={yOf(b.baseline_qty)} width={barW} height={hOf(b.baseline_qty)} rx={2} fill="var(--text-3)" opacity={0.55}>
                <title>{`W${b.week_index} Baseline: ${qty(b.baseline_qty)}`}</title>
              </rect>
              <rect x={x2} y={yOf(b.sensed_qty)} width={barW} height={hOf(b.sensed_qty)} rx={2} fill="var(--series-1)">
                <title>{`W${b.week_index} Sensed: ${qty(b.sensed_qty)} (${signedPct(b.delta_pct)})`}</title>
              </rect>
              <rect x={x3} y={yOf(b.open_orders_qty)} width={barW} height={hOf(b.open_orders_qty)} rx={2} fill="var(--series-2)">
                <title>{`W${b.week_index} Open orders: ${qty(b.open_orders_qty)}`}</title>
              </rect>
              <text x={cx} y={H - 24} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--text)">
                W{b.week_index} · {day(b.start_date)}
              </text>
              <text x={cx} y={H - 10} textAnchor="middle" fontSize="12" fill="var(--text-3)">
                w={Math.round(b.weight * 100)}% · {signedPct(b.delta_pct)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3.2 Multi-Driver Causal Elasticity & Cannibalization Workbench
// ---------------------------------------------------------------------------
function CausalWorkbench({ ds }: { ds: Dataset }) {
  const nm = useNames();
  const fgProducts = useMemo(() => {
    const fg = (ds.products ?? []).filter((p) => (p.type ?? "FG") === "FG");
    return fg.length ? fg : ds.products ?? [];
  }, [ds.products]);

  const [promoProduct, setPromoProduct] = useState<string>(fgProducts[0]?.id ?? "");
  const [priceChangePct, setPriceChangePct] = useState<number>(0);
  const [promoDiscountPct, setPromoDiscountPct] = useState<number>(15);
  const [externalShockPct, setExternalShockPct] = useState<number>(0);
  const [driverName, setDriverName] = useState("Regional Retail Footfall & Weather Index");
  const [driverCsv, setDriverCsv] = useState("");
  const [showDriverInput, setShowDriverInput] = useState(false);

  const [data, setData] = useState<CausalIntelligenceResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (fgProducts.length && !fgProducts.some((p) => p.id === promoProduct)) {
      setPromoProduct(fgProducts[0].id);
    }
  }, [fgProducts, promoProduct]);

  const run = useCallback(async () => {
    setErr(null);
    try {
      const parsedSeries = parseDriverCsv(driverCsv);
      const res = (await api.demandCausal(ds, {
        promo_product: promoProduct || null,
        price_change_pct: priceChangePct,
        promo_discount_pct: promoDiscountPct,
        external_shock_pct: externalShockPct,
        external_driver_name: driverName,
        ...(parsedSeries.length >= 4 ? { external_series: parsedSeries } : {}),
      })) as CausalIntelligenceResult;
      setData(res);
    } catch (e) {
      setErr(String(e));
    }
  }, [ds, promoProduct, priceChangePct, promoDiscountPct, externalShockPct, driverName, driverCsv]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      void run();
    }, 80);
    return () => window.clearTimeout(t);
  }, [run]);

  const loadSampleDriver = () => {
    const byDate = new Map<string, number>();
    for (const h of ds.history ?? []) {
      byDate.set(h.date, (byDate.get(h.date) ?? 0) + Math.max(0, h.qty ?? 0));
    }
    const dates = [...byDate.keys()].sort().slice(-16);
    const vals = dates.map((d) => byDate.get(d) ?? 100);
    const mean = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
    const sampleLines = dates.map((d, i) => {
      const norm = mean > 0 ? (vals[i] / mean) * 100 : 100;
      // Add realistic external-index variance while preserving true seasonal macro correlation
      const noise = ((i % 3) - 1) * 4.5 + Math.sin(i * 1.3) * 3.2;
      const idxVal = Math.max(60, Math.round((norm * 0.85 + 15 + noise) * 10) / 10);
      return `${d},${idxVal}`;
    });
    setDriverName("Monsoon & Festive Footfall Index");
    setDriverCsv(sampleLines.join("\n"));
    setExternalShockPct(12);
    setShowDriverInput(true);
  };

  const cur = data?.currency ?? ds.settings?.currency ?? "USD";

  return (
    <div className="stack" data-testid="demand-causal-view">
      <Panel
        title="Pricing, promotion & external causal simulator"
        actions={
          <div className="row" style={{ gap: 6 }}>
            <button className="btn sm" onClick={loadSampleDriver} data-testid="load-driver-preset-btn">
              Load Monsoon &amp; Festive Index
            </button>
            <button
              className="btn sm ghost"
              onClick={() => setShowDriverInput((v) => !v)}
            >
              {showDriverInput ? "Hide driver CSV" : "Custom driver CSV"}
            </button>
          </div>
        }
      >
        <div
          className="risk-slider-grid"
          style={{ gridTemplateColumns: "repeat(4, minmax(0, 1fr))", alignItems: "end" }}
        >
          <label className="small">
            <div style={{ marginBottom: 4 }}>Promo target SKU</div>
            <select
              className="input"
              value={promoProduct}
              onChange={(e) => setPromoProduct(e.target.value)}
              aria-label="Promo target SKU"
              style={{ width: "100%" }}
            >
              {fgProducts.map((p) => (
                <option key={p.id} value={p.id}>
                  {nm.prod(p.id)} ({p.family || "General"})
                </option>
              ))}
            </select>
          </label>
          <label className="small">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
              <span>Portfolio price Δ</span>
              <b>{signedPct(priceChangePct)}</b>
            </div>
            <input
              type="range"
              min={-20}
              max={20}
              step={1}
              value={priceChangePct}
              onChange={(e) => setPriceChangePct(Number(e.target.value))}
              style={{ width: "100%" }}
              aria-label="Portfolio price change percent"
            />
          </label>
          <label className="small">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
              <span>Target promo discount</span>
              <b>{promoDiscountPct}%</b>
            </div>
            <input
              type="range"
              min={0}
              max={30}
              step={1}
              value={promoDiscountPct}
              onChange={(e) => setPromoDiscountPct(Number(e.target.value))}
              style={{ width: "100%" }}
              aria-label="Target promo discount percent"
            />
          </label>
          <label className="small">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
              <span>External driver shock</span>
              <b>{signedPct(externalShockPct)}</b>
            </div>
            <input
              type="range"
              min={-25}
              max={25}
              step={1}
              value={externalShockPct}
              onChange={(e) => setExternalShockPct(Number(e.target.value))}
              style={{ width: "100%" }}
              aria-label="External causal driver shock percent"
            />
          </label>
        </div>

        {showDriverInput && (
          <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
            <div className="grid-2" style={{ gap: 10 }}>
              <label className="small">
                <div style={{ marginBottom: 4 }}>External causal driver name</div>
                <input
                  className="input"
                  value={driverName}
                  onChange={(e) => setDriverName(e.target.value)}
                  style={{ width: "100%" }}
                />
              </label>
              <label className="small">
                <div style={{ marginBottom: 4 }}>
                  External index series (<code>YYYY-MM-DD,value</code> rows for log-log OLS fit)
                </div>
                <textarea
                  className="input"
                  rows={3}
                  value={driverCsv}
                  onChange={(e) => setDriverCsv(e.target.value)}
                  placeholder="2026-01-05,104.2&#10;2026-01-12,112.8"
                  style={{ width: "100%", fontFamily: "var(--mono)" }}
                />
              </label>
            </div>
          </div>
        )}

        {data && (
          <div className="row wrap" style={{ gap: 10, marginTop: 10, alignItems: "center" }}>
            <Badge sev="info">External driver: {data.external_driver.name}</Badge>
            <span className="faint small">
              {data.external_driver.fitted
                ? <>Fitted β = <b>{data.external_driver.beta_elasticity.toFixed(2)}</b> · R² = <b>{data.external_driver.r_squared?.toFixed(2)}</b></>
                : <>Assumed β = <b>{data.external_driver.beta_elasticity.toFixed(2)}</b> (give an index series to fit it)</>}
              {" "}· Volume impact:{" "}
              <b>{signedPct(data.external_driver.estimated_volume_impact_pct)}</b>
            </span>
          </div>
        )}
      </Panel>

      {err && (
        <div className="banner error">
          <Badge sev="error">Causal simulation failed</Badge>
          {err}
        </div>
      )}

      {data && (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 10 }}>
            <StatTile
              label="Net volume Δ"
              value={signedQty(data.totals.net_volume_delta)}
              sub={`to ${qty(data.totals.simulated_qty)} units`}
            />
            <StatTile
              label="Cannibalization / Halo"
              value={`−${qty(data.totals.cannibalization_units)} / +${qty(data.totals.halo_units)}`}
              sub={`family: ${data.promo_family}`}
            />
            <StatTile
              label="Revenue Δ"
              value={`${data.totals.revenue_delta >= 0 ? "+" : "−"}${money(Math.abs(data.totals.revenue_delta), cur)}`}
              sub="net of price & discount"
            />
            <StatTile
              label="Gross margin Δ"
              value={`${data.totals.margin_delta >= 0 ? "+" : "−"}${money(Math.abs(data.totals.margin_delta), cur)}`}
              sub={data.totals.margin_delta >= 0 ? "margin accretive" : "margin dilutive"}
            />
          </div>

          <Panel flush title={`SKU price elasticity & cross-effect matrix (${data.skus.length} SKUs)`}>
            <div className="table-wrap" style={{ maxHeight: 400 }}>
              <table className="t nowrap">
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Family</th>
                    <th className="num">Base price</th>
                    <th className="num">Elasticity ε</th>
                    <th>Estimation</th>
                    <th>Cross effect</th>
                    <th className="num">Base qty</th>
                    <th className="num">Sim qty</th>
                    <th className="num">Rev Δ</th>
                    <th className="num">Margin Δ</th>
                  </tr>
                </thead>
                <tbody>
                  {data.skus.map((s) => (
                    <tr key={s.product} className={s.cross_effect_type === "promo_target" ? "selected" : ""}>
                      <td>
                        <b>{s.name}</b>
                        <div className="faint small">{s.product}</div>
                      </td>
                      <td>{s.family}</td>
                      <td className="num">{money(s.base_price, cur)}</td>
                      <td className="num">
                        <b>{s.price_elasticity.toFixed(2)}</b>
                        {s.r_squared !== null && <span className="faint small"> (R² {s.r_squared.toFixed(2)})</span>}
                      </td>
                      <td>
                        <Badge sev={s.estimation_method === "ols_log_log" ? "ok" : "info"}>
                          {s.estimation_method === "ols_log_log" ? "OLS log-log" : "Assumed, not fitted"}
                        </Badge>
                      </td>
                      <td>
                        <Badge
                          sev={
                            s.cross_effect_type === "promo_target"
                              ? "ok"
                              : s.cross_effect_type === "cannibalized"
                                ? "warning"
                                : s.cross_effect_type === "halo"
                                  ? "info"
                                  : undefined
                          }
                        >
                          {s.cross_effect_type === "promo_target"
                            ? "Promo target"
                            : s.cross_effect_type === "cannibalized"
                              ? `Cannibalized (${(s.cross_effect_rate * 100).toFixed(1)}%)`
                              : s.cross_effect_type === "halo"
                                ? `Halo (+${(s.cross_effect_rate * 100).toFixed(1)}%)`
                                : "Neutral"}
                        </Badge>
                      </td>
                      <td className="num">{qty(s.baseline_qty)}</td>
                      <td className="num">
                        <b>{qty(s.simulated_qty)}</b>
                      </td>
                      <td className="num">
                        {s.revenue_delta >= 0 ? "+" : "−"}
                        {money(Math.abs(s.revenue_delta), cur)}
                      </td>
                      <td
                        className="num"
                        style={{ color: s.margin_delta >= 0 ? "var(--good-text)" : "var(--critical-text)", fontWeight: 600 }}
                      >
                        {s.margin_delta >= 0 ? "+" : "−"}
                        {money(Math.abs(s.margin_delta), cur)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Reading
            formula="ln(Q) = α + ε·ln(P) + β·ln(X_ext); Promo lift = (1 − d)^ε − 1; intra-family siblings absorb substitution cannibalization while complementary families capture basket halo."
            soWhat="Promotions that look volume-positive can still be margin-dilutive once discount erosion and same-family sibling cannibalization are priced together."
          />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3.3 N-Level Hierarchical Forecasting with Exact WLS-MinT Reconciliation
// ---------------------------------------------------------------------------
function HierarchyWorkbench({ ds }: { ds: Dataset }) {
  const [presetId, setPresetId] = useState<string>("full6");
  const [levelFilter, setLevelFilter] = useState<string>("all");
  const [data, setData] = useState<HierarchicalForecastResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const preset = HIERARCHY_PRESETS.find((p) => p.id === presetId) ?? HIERARCHY_PRESETS[0];

  const run = useCallback(async () => {
    setErr(null);
    try {
      const res = (await api.demandHierarchy(ds, { levels: preset.levels })) as HierarchicalForecastResult;
      setData(res);
    } catch (e) {
      setErr(String(e));
    }
  }, [ds, preset]);

  useEffect(() => {
    void run();
  }, [run]);

  const visibleNodes = useMemo(() => {
    if (!data) return [];
    if (levelFilter === "all") return data.nodes;
    return data.nodes.filter((n) => n.level === levelFilter);
  }, [data, levelFilter]);

  return (
    <div className="stack" data-testid="demand-hierarchy-view">
      <Panel
        title="N-level hierarchy topology & WLS-MinT solver"
        actions={data && <span className="faint small">Solved in {data.elapsed_ms} ms</span>}
      >
        <div className="row wrap" style={{ gap: 8 }}>
          {HIERARCHY_PRESETS.map((p) => (
            <button
              key={p.id}
              className={`btn sm ${presetId === p.id ? "primary" : ""}`}
              onClick={() => {
                setPresetId(p.id);
                setLevelFilter("all");
              }}
              data-testid={`hierarchy-preset-${p.id}`}
            >
              {p.label}
            </button>
          ))}
        </div>
        {data && (
          <div className="row wrap" style={{ gap: 6, marginTop: 10, alignItems: "center" }}>
            <span className="faint small">Filter level:</span>
            <button
              className={`btn sm ${levelFilter === "all" ? "primary" : "ghost"}`}
              onClick={() => setLevelFilter("all")}
            >
              All ({data.node_count})
            </button>
            {data.levels.map((lvl) => {
              const cnt = data.nodes.filter((n) => n.level === lvl).length;
              return (
                <button
                  key={lvl}
                  className={`btn sm ${levelFilter === lvl ? "primary" : "ghost"}`}
                  onClick={() => setLevelFilter(lvl)}
                >
                  {lvl.toUpperCase()} ({cnt})
                </button>
              );
            })}
          </div>
        )}
      </Panel>

      {err && (
        <div className="banner error">
          <Badge sev="error">Reconciliation failed</Badge>
          {err}
        </div>
      )}

      {data && (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 10 }}>
            <StatTile
              label="Hierarchy depth"
              value={`${data.levels.length} levels`}
              sub={`${data.node_count} nodes · ${data.leaf_count} leaves`}
            />
            <StatTile
              label="WLS-MinT reconciled total"
              value={qty(data.summary.mint_total)}
              sub={`base ${qty(data.summary.base_total)} · BU ${qty(data.summary.bottom_up_total)}`}
            />
            <StatTile
              label="Max coherence error"
              value={data.max_coherence_error.toFixed(6)}
              sub={data.max_coherence_error < 1e-6 ? "Exact parent = Σ(children)" : "Check tolerance"}
            />
            <StatTile
              label="Change from bottom-up"
              value={pct(data.reconciliation_shift_pct / 100, 1)}
              sub="total after reconciling"
            />
          </div>

          <Panel
            flush
            title={`Reconciled hierarchy tree (${visibleNodes.length} nodes)`}
            actions={
              <Badge sev={data.max_coherence_error < 1e-6 ? "ok" : "warning"}>
                {data.max_coherence_error < 1e-6 ? "Coherent across all N levels" : "Tolerance warning"}
              </Badge>
            }
          >
            <div className="table-wrap" style={{ maxHeight: 430 }}>
              <table className="t nowrap">
                <thead>
                  <tr>
                    <th>Hierarchy node</th>
                    <th>Level</th>
                    <th className="num">Leaves</th>
                    <th className="num">Base (indep.)</th>
                    <th className="num">Bottom-up</th>
                    <th className="num">Top-down</th>
                    <th className="num">WLS-MinT</th>
                    <th className="num">Δ vs Base</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleNodes.slice(0, 140).map((nd) => (
                    <tr key={nd.id} className={nd.depth === 0 ? "emph" : ""}>
                      <td>
                        <span
                          style={{
                            paddingLeft: levelFilter === "all" ? nd.depth * 18 : 0,
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                          }}
                        >
                          {levelFilter === "all" && nd.depth > 0 && (
                            <span className="faint" aria-hidden="true">
                              └
                            </span>
                          )}
                          <b>{nd.label}</b>
                        </span>
                      </td>
                      <td>
                        <Badge sev={nd.depth === 0 ? "ok" : nd.level === "sku" ? undefined : "info"}>
                          {nd.level}
                        </Badge>
                      </td>
                      <td className="num faint">{nd.leaf_count}</td>
                      <td className="num">{qty(Math.round(nd.base_qty))}</td>
                      <td className="num">{qty(Math.round(nd.bottom_up_qty))}</td>
                      <td className="num">{qty(Math.round(nd.top_down_qty))}</td>
                      <td className="num">
                        <b>{qty(Math.round(nd.mint_qty))}</b>
                      </td>
                      <td className="num">{signedPct(nd.mint_adjustment_pct)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Reading
            formula="ỹ = S · (Sᵀ W⁻¹ S)⁻¹ Sᵀ W⁻¹ ŷ, solved via Gaussian elimination with partial pivoting over variance-scaled weights W = diag(σᵢ²)."
            soWhat="Unlike naive Bottom-Up (noisy leaves) or Top-Down (loses SKU detail), WLS-MinT optimally pools low-variance aggregate signals with granular SKU signals while guaranteeing zero arithmetic discrepancy at every level."
          />
        </>
      )}
    </div>
  );
}
