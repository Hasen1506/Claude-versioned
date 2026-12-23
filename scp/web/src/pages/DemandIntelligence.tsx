// Near-term demand from open orders, the price and promotion test, and forecasts that add up over every level.
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { PriceTestResult } from "../../../../server/engine/priceTestTypes";
import type { Dataset } from "../api/types";
import { Badge, CardTable, Edits, Panel, Reading, StatTile } from "../components/ui";
import { day, money, pct, plural, qty } from "../lib/format";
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
            Next weeks from open orders
          </button>
          <button
            role="tab"
            aria-selected={mode === "causal"}
            className={`btn sm ${mode === "causal" ? "primary" : ""}`}
            onClick={() => setMode("causal")}
            data-testid="intel-tab-causal"
          >
            Price and promotion
          </button>
          <button
            role="tab"
            aria-selected={mode === "hierarchy"}
            className={`btn sm ${mode === "hierarchy" ? "primary" : ""}`}
            onClick={() => setMode("hierarchy")}
            data-testid="intel-tab-hierarchy"
          >
            Totals that add up
          </button>
        </div>
      </div>

      {mode === "sensing" && <SensingWorkbench ds={ds} />}
      {mode === "causal" && <PriceTest ds={ds} />}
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

/** What a price change or a promotion would do to the open forecast. */
function PriceTest({ ds }: { ds: Dataset }) {
  const nm = useNames(), cur = ds.settings.currency;
  const [promo, setPromo] = useState(""), [price, setPrice] = useState(0), [discount, setDiscount] = useState(15), [other, setOther] = useState(0);
  const [assumed, setAssumed] = useState(1.5), [name, setName] = useState(""), [csv, setCsv] = useState(""), [open, setOpen] = useState(false);
  const [data, setData] = useState<PriceTestResult | null>(null), [err, setErr] = useState<string | null>(null);
  const series = useMemo(() => parseDriverCsv(csv), [csv]);

  useEffect(() => {
    let live = true;
    const t = window.setTimeout(() => {
      api.priceTest(ds, {
        promo_product: promo || null, price_change_pct: price, promo_discount_pct: discount, other_change_pct: other,
        assumed_response: assumed, other_name: name, ...(series.length ? { series } : {}),
      }).then((r) => { if (live) { setData(r); setErr(null); } }, (e) => { if (live) { setErr(e instanceof Error ? e.message : String(e)); setData(null); } });
    }, 150);
    return () => { live = false; window.clearTimeout(t); };
  }, [ds, promo, price, discount, other, assumed, name, series]);

  const change = (v: number | null) => (v === null ? "Not known" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${money(Math.abs(v), cur)}`);
  const t = data?.totals;
  const slider = (label: string, value: number, shown: string, min: number, max: number, set: (v: number) => void, step = 1) => (
    <label className="risk-slider">
      <span className="row between small"><span>{label}</span><b className="mono">{shown}</b></span>
      <input type="range" min={min} max={max} step={step} value={value} aria-valuetext={shown} onChange={(e) => set(Number(e.target.value))} />
    </label>
  );
  const sideText = (r: PriceTestResult["rows"][number]) => ({
    promoted: "On promotion", other_family: "Another family: not looked at", not_measured: "Too few past promotions to tell",
    no_effect: "No effect seen in past promotions", measured: `${signedPct(r.side_rate * 100)} in past promotions`,
  })[r.side];

  return (
    <div className="stack" data-testid="price-test">
      <Panel title="Change a price or run a promotion">
        <div className="risk-slider-grid">
          <label className="field">
            <span className="label">Product on promotion</span>
            <select className="input" value={data?.promo_product ?? promo} onChange={(e) => setPromo(e.target.value)}>
              {data ? data.rows.map((r) => <option key={r.product} value={r.product}>{r.name}</option>) : <option value="">…</option>}
            </select>
          </label>
          {slider("Promotion discount", discount, `${discount}%`, 0, 60, setDiscount)}
          {slider("Change of all prices", price, signedPct(price), -30, 30, setPrice)}
          {slider(series.length ? `Change of ${name.trim() || "your series"}` : "Demand change from something else", other, signedPct(other), -40, 40, setOther)}
          {slider("If sales history shows no price effect, 1% cheaper sells", assumed, `${assumed.toFixed(1)}% more`, 0, 4, setAssumed, 0.1)}
          <button type="button" className="btn sm" style={{ justifySelf: "start" }} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Close the outside series" : "Add an outside series"}</button>
        </div>
        {open && <div className="grid-2" style={{ marginTop: 14 }}>
          <label className="field"><span className="label">What it is</span>
            <input className="input" value={name} maxLength={80} placeholder="Rainfall, visitors, a price index" onChange={(e) => setName(e.target.value)} /></label>
          <label className="field"><span className="label">Date and value, one per line, on the dates of your sales history</span>
            <textarea className="input mono" rows={4} value={csv} placeholder={"2026-01-05,104.2\n2026-01-12,112.8"} onChange={(e) => setCsv(e.target.value)} /></label>
        </div>}
        {data?.other && <p className="small" role="status" style={{ marginBottom: 0 }}>{data.other.significant
          ? <>Over {plural(data.other.points, "date")}, sales moved {data.other.response.toFixed(2)}% for each 1% of {data.other.name}, which explains {pct(data.other.fit, 0)} of the movement. Effect here: {signedPct(data.other_effect_pct)}.</>
          : data.other.points < 8 ? <>Only {plural(data.other.points, "date")} match{data.other.points === 1 ? "es" : ""} your sales history; 8 are needed to measure an effect. None is counted.</>
            : <>Sales show no clear link with {data.other.name} over {data.other.points} dates, so no effect is counted.</>}</p>}
      </Panel>

      {err && <div className="banner error" role="alert">{err}</div>}
      {data && t && <>
        <div className={`banner ${t.measured_qty < t.qty ? "warning" : "info"}`}>{t.measured_qty >= t.qty ? "The price effect of every product is measured from your sales history."
          : t.measured_qty <= 0 ? "This is an estimate. Your sales history shows no price effect for any product, so the result rests on the assumption you set above. Sales history with the price of each sale lets the app measure it."
            : `This is partly an estimate: for ${pct(1 - t.measured_qty / t.qty, 0)} of the units the price effect is the assumption you set above.`}</div>
        <div className="grid-auto">
          <StatTile label="Units" value={signedQty(t.new_qty - t.qty)} sub={`${qty(t.qty)} to ${qty(t.new_qty)} in the open forecast`} />
          <StatTile label="Sales value" value={change(t.revenue_change)} sub={t.without_price ? `${plural(t.without_price, "product")} without a price left out` : "At the changed prices"} />
          <StatTile label="Margin" value={change(t.margin_change)} sub={t.without_price + t.without_cost ? `${plural(t.without_price + t.without_cost, "product")} without a price or cost left out` : "After the cost of the units"} />
          {discount > 0 && <StatTile label="Promotion pays for itself at" value={data.break_even_pct === null ? "Never" : `${signedPct(data.break_even_pct)} units`}
            sub={data.break_even_pct === null ? "The lower price does not cover the cost, or one of them is not known" : "Not an estimate: worked out from price and cost"} />}
        </div>
        <Panel flush title="By product">
          <div className="table-wrap">
            <CardTable label="Effect by product">
              <thead><tr><th>Product</th><th className="num">Price</th><th className="num">1% cheaper sells</th><th>Effect of the promotion</th><th className="num">Units now</th><th className="num">Units then</th><th className="num">Sales value</th><th className="num">Margin</th></tr></thead>
              <tbody>{data.rows.map((r) => (
                <tr key={r.product}>
                  <td><b>{nm.prod(r.product)}</b></td>
                  <td className="num">{r.price === null ? "No price" : money(r.price, cur)}</td>
                  <td className="num">{(-r.response).toFixed(1)}% more<div className="small muted">{r.response_basis === "measured" ? `measured on ${r.points} sales` : "assumed"}</div></td>
                  <td>{sideText(r)}</td>
                  <td className="num">{qty(r.qty)}</td><td className="num"><b>{qty(r.new_qty)}</b></td>
                  <td className="num">{change(r.revenue_change)}</td><td className="num">{change(r.margin_change)}</td>
                </tr>
              ))}</tbody>
            </CardTable>
          </div>
        </Panel>
        <p className="small muted" style={{ margin: 0 }}>Only the open part of the forecast changes. Orders already taken keep their price and quantity. Nothing is saved; enter a promotion under Promotions to plan it.</p>
      </>}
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
