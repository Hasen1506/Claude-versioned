import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { Dataset } from "../api/types";
import { Badge, Panel, StatTile } from "../components/ui";
import { money, pct, qty } from "../lib/format";
import { Loc, Prod } from "../lib/names";

interface RiskDistribution {
  mean: number;
  p10: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
}

interface RiskHistBin {
  lo: number;
  hi: number;
  label: string;
  count: number;
  pct: number;
}

interface RiskSkuExposure {
  product: string;
  location: string;
  baseline_demand: number;
  stockout_prob: number;
  expected_lost_units: number;
  expected_lost_revenue: number;
  p95_lost_revenue: number;
}

interface RiskDriver {
  id: string;
  label: string;
  correlation: number;
  share_pct: number;
  note: string;
}

interface RiskSimResult {
  ok: boolean;
  currency: string;
  trials: number;
  seed: number;
  elapsed_ms: number;
  baseline: {
    demand_units: number;
    fill_rate: number;
    revenue: number;
    total_cost: number;
    margin: number;
  };
  fill_rate: RiskDistribution;
  revenue: RiskDistribution;
  total_cost: RiskDistribution;
  margin: RiskDistribution;
  lost_units: RiskDistribution;
  var_95_revenue: number;
  cvar_95_revenue: number;
  var_95_margin: number;
  cvar_95_margin: number;
  prob_fill_below_95: number;
  prob_fill_below_90: number;
  prob_negative_margin: number;
  fill_histogram: RiskHistBin[];
  margin_histogram: RiskHistBin[];
  sku_exposures: RiskSkuExposure[];
  drivers: RiskDriver[];
}

interface RiskCfg {
  trials: number;
  demand_cv: number;
  demand_correlation: number;
  supplier_disruption_prob: number;
  lead_time_cv: number;
  lane_delay_prob: number;
  lane_delay_days: number;
  capacity_outage_prob: number;
  capacity_loss_pct: number;
}

const PRESETS: { id: string; label: string; cfg: RiskCfg }[] = [
  {
    id: "baseline",
    label: "Normal volatility",
    cfg: {
      trials: 250,
      demand_cv: 0.14,
      demand_correlation: 0.5,
      supplier_disruption_prob: 0.12,
      lead_time_cv: 0.22,
      lane_delay_prob: 0.1,
      lane_delay_days: 5,
      capacity_outage_prob: 0.08,
      capacity_loss_pct: 0.18,
    },
  },
  {
    id: "monsoon",
    label: "Port & monsoon storm",
    cfg: {
      trials: 300,
      demand_cv: 0.18,
      demand_correlation: 0.65,
      supplier_disruption_prob: 0.35,
      lead_time_cv: 0.4,
      lane_delay_prob: 0.45,
      lane_delay_days: 12,
      capacity_outage_prob: 0.15,
      capacity_loss_pct: 0.25,
    },
  },
  {
    id: "crunch",
    label: "Demand surge + plant crunch",
    cfg: {
      trials: 300,
      demand_cv: 0.3,
      demand_correlation: 0.8,
      supplier_disruption_prob: 0.25,
      lead_time_cv: 0.3,
      lane_delay_prob: 0.18,
      lane_delay_days: 7,
      capacity_outage_prob: 0.35,
      capacity_loss_pct: 0.35,
    },
  },
];

function HistogramSvg({
  bins,
  p50,
  tailVal,
  tailLabel,
  color,
  tailColor,
}: {
  bins: RiskHistBin[];
  p50: number;
  tailVal: number;
  tailLabel: string;
  color: string;
  tailColor: string;
}) {
  if (bins.length === 0) return null;
  const W = 520;
  const H = 185;
  const PAD_L = 36;
  const PAD_R = 12;
  const PAD_T = 22;
  const PAD_B = 30;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const maxCount = Math.max(1, ...bins.map((b) => b.count));
  const minX = bins[0].lo;
  const maxX = bins[bins.length - 1].hi;
  const spanX = Math.max(1e-9, maxX - minX);
  const toX = (v: number) => PAD_L + Math.max(0, Math.min(1, (v - minX) / spanX)) * plotW;
  const bw = Math.max(8, plotW / bins.length - 4);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" style={{ width: "100%", height: "auto" }} role="img" aria-label="Monte Carlo distribution histogram">
      {[0, 0.5, 1].map((f) => {
        const y = PAD_T + plotH * (1 - f);
        return (
          <g key={f}>
            <line x1={PAD_L} x2={W - PAD_R} y1={y} y2={y} className="gridline" />
            <text x={PAD_L - 6} y={y + 3} textAnchor="end" className="mono" style={{ fontSize: 10, fill: "var(--text-3)" }}>
              {Math.round(maxCount * f)}
            </text>
          </g>
        );
      })}
      {bins.map((b, i) => {
        const bh = (b.count / maxCount) * plotH;
        const bx = PAD_L + (i * plotW) / bins.length + 2;
        const by = PAD_T + plotH - bh;
        const isTail = b.hi <= tailVal;
        return (
          <g key={i}>
            <rect x={bx} y={by} width={bw} height={Math.max(1, bh)} fill={isTail ? tailColor : color} opacity={isTail ? 0.85 : 0.78} rx={1} />
            {(i === 0 || i === Math.floor(bins.length / 2) || i === bins.length - 1) && (
              <text x={bx + bw / 2} y={H - 10} textAnchor="middle" className="mono" style={{ fontSize: 10, fill: "var(--text-2)" }}>
                {b.label}
              </text>
            )}
          </g>
        );
      })}
      {/* P50 median line */}
      <line x1={toX(p50)} x2={toX(p50)} y1={PAD_T - 4} y2={PAD_T + plotH} stroke="var(--ink)" strokeWidth={1.6} strokeDasharray="3 2" />
      <text x={Math.min(W - 44, Math.max(PAD_L + 4, toX(p50) + 4))} y={PAD_T + 8} style={{ fontSize: 10, fontWeight: 700, fill: "var(--ink)" }}>
        P50
      </text>
      {/* Tail VaR line */}
      <line x1={toX(tailVal)} x2={toX(tailVal)} y1={PAD_T - 4} y2={PAD_T + plotH} stroke={tailColor} strokeWidth={1.6} />
      <text x={Math.min(W - 56, Math.max(PAD_L + 4, toX(tailVal) + 4))} y={PAD_T + 19} style={{ fontSize: 10, fontWeight: 700, fill: tailColor }}>
        {tailLabel}
      </text>
    </svg>
  );
}

export function RiskTwin({ ds }: { ds: Dataset }) {
  const [cfg, setCfg] = useState<RiskCfg>(PRESETS[0].cfg);
  const [activePreset, setActivePreset] = useState<string>("baseline");
  const [res, setRes] = useState<RiskSimResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const runSim = async (overrideCfg?: RiskCfg) => {
    const useCfg = overrideCfg ?? cfg;
    setBusy(true);
    setErr(null);
    try {
      const out = (await api.riskSimulate(ds, useCfg as unknown as Record<string, unknown>)) as RiskSimResult;
      setRes(out);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    runSim(PRESETS[0].cfg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ds.settings.company_name]);

  const cur = res?.currency ?? ds.settings.currency;
  const applyPreset = (p: (typeof PRESETS)[number]) => {
    setActivePreset(p.id);
    setCfg(p.cfg);
    runSim(p.cfg);
  };

  return (
    <div className="stack" data-testid="risk-twin-view">
      <Panel
        title="Stochastic shock profile (Correlated Monte Carlo)"
        actions={
          <div className="row wrap" style={{ gap: 6 }}>
            {PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`btn sm ${activePreset === p.id ? "primary" : ""}`}
                onClick={() => applyPreset(p)}
                disabled={busy}
              >
                {p.label}
              </button>
            ))}
            <button
              type="button"
              className="btn sm primary"
              onClick={() => runSim()}
              disabled={busy}
              data-testid="run-risk-sim-btn"
            >
              {busy ? "Simulating…" : `Run ${cfg.trials}-trial simulation`}
            </button>
          </div>
        }
      >
        <div className="risk-slider-grid">
          <label className="risk-slider">
            <div className="row between small">
              <span>Demand volatility (CV)</span>
              <b className="mono">{Math.round(cfg.demand_cv * 100)}%</b>
            </div>
            <input
              type="range"
              min={0}
              max={45}
              step={1}
              value={Math.round(cfg.demand_cv * 100)}
              onChange={(e) => {
                setActivePreset("custom");
                setCfg((c) => ({ ...c, demand_cv: Number(e.target.value) / 100 }));
              }}
            />
          </label>
          <label className="risk-slider">
            <div className="row between small">
              <span>Cross-SKU correlation</span>
              <b className="mono">{Math.round(cfg.demand_correlation * 100)}%</b>
            </div>
            <input
              type="range"
              min={0}
              max={95}
              step={5}
              value={Math.round(cfg.demand_correlation * 100)}
              onChange={(e) => {
                setActivePreset("custom");
                setCfg((c) => ({ ...c, demand_correlation: Number(e.target.value) / 100 }));
              }}
            />
          </label>
          <label className="risk-slider">
            <div className="row between small">
              <span>Supplier disruption chance</span>
              <b className="mono">{Math.round(cfg.supplier_disruption_prob * 100)}%</b>
            </div>
            <input
              type="range"
              min={0}
              max={60}
              step={2}
              value={Math.round(cfg.supplier_disruption_prob * 100)}
              onChange={(e) => {
                setActivePreset("custom");
                setCfg((c) => ({ ...c, supplier_disruption_prob: Number(e.target.value) / 100 }));
              }}
            />
          </label>
          <label className="risk-slider">
            <div className="row between small">
              <span>Port / lane delay chance</span>
              <b className="mono">{Math.round(cfg.lane_delay_prob * 100)}% ({cfg.lane_delay_days} d)</b>
            </div>
            <input
              type="range"
              min={0}
              max={60}
              step={2}
              value={Math.round(cfg.lane_delay_prob * 100)}
              onChange={(e) => {
                setActivePreset("custom");
                setCfg((c) => ({ ...c, lane_delay_prob: Number(e.target.value) / 100 }));
              }}
            />
          </label>
          <label className="risk-slider">
            <div className="row between small">
              <span>Plant outage probability</span>
              <b className="mono">{Math.round(cfg.capacity_outage_prob * 100)}% (-{Math.round(cfg.capacity_loss_pct * 100)}%)</b>
            </div>
            <input
              type="range"
              min={0}
              max={50}
              step={2}
              value={Math.round(cfg.capacity_outage_prob * 100)}
              onChange={(e) => {
                setActivePreset("custom");
                setCfg((c) => ({ ...c, capacity_outage_prob: Number(e.target.value) / 100 }));
              }}
            />
          </label>
          <label className="risk-slider">
            <div className="row between small">
              <span>Monte Carlo trials</span>
              <b className="mono">{cfg.trials}</b>
            </div>
            <select
              className="input sm"
              value={cfg.trials}
              onChange={(e) => setCfg((c) => ({ ...c, trials: Number(e.target.value) }))}
            >
              <option value={100}>100 trials (fast)</option>
              <option value={250}>250 trials (balanced)</option>
              <option value={300}>300 trials (stress)</option>
              <option value={500}>500 trials (high precision)</option>
              <option value={1000}>1,000 trials (boardroom)</option>
            </select>
          </label>
        </div>
      </Panel>

      {err && <div className="banner error"><Badge sev="error">Simulation failed</Badge>{err}</div>}

      {res && (
        <>
          <div className="grid-auto" style={{ gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }} data-testid="risk-kpi-strip">
            <StatTile
              label="Median fill rate (P50)"
              value={pct(res.fill_rate.p50)}
              sub={`P10 downside ${pct(res.fill_rate.p10)} · P90 upside ${pct(res.fill_rate.p90)}`}
            />
            <StatTile
              label="Revenue-at-Risk (VaR 95%)"
              value={money(res.var_95_revenue, cur)}
              sub={`CVaR (worst 5% avg): ${money(res.cvar_95_revenue, cur)}`}
              tone={res.var_95_revenue > res.baseline.revenue * 0.08 ? "hl" : undefined}
            />
            <StatTile
              label="Margin-at-Risk (VaR 95%)"
              value={money(res.var_95_margin, cur)}
              sub={`Median margin ${money(res.margin.p50, cur)}`}
            />
            <StatTile
              label="SLA breach risk (OTIF < 95%)"
              value={pct(res.prob_fill_below_95, 0)}
              sub={`Severe (< 90%): ${pct(res.prob_fill_below_90, 0)} · ${res.trials} trials in ${res.elapsed_ms} ms`}
              tone={res.prob_fill_below_95 > 0.25 ? "hl" : undefined}
            />
          </div>

          <div className="grid-2">
            <Panel title="Fill-rate distribution (OTIF across trials)" actions={<span className="small faint mono">P10 {pct(res.fill_rate.p10)} · P50 {pct(res.fill_rate.p50)}</span>}>
              <HistogramSvg
                bins={res.fill_histogram}
                p50={res.fill_rate.p50}
                tailVal={res.fill_rate.p10}
                tailLabel="P10"
                color="var(--series-1)"
                tailColor="var(--critical)"
              />
            </Panel>
            <Panel title="Risk driver attribution (variance share)" actions={<span className="small faint">Pearson r vs lost revenue</span>}>
              <div className="bar-list">
                {res.drivers.map((d) => (
                  <div key={d.id} className="bar-row" style={{ gridTemplateColumns: "1fr 120px 64px" }}>
                    <div>
                      <div className="small"><b>{d.label}</b></div>
                      <div className="faint" style={{ fontSize: 11 }}>{d.note}</div>
                    </div>
                    <div className="bar-track">
                      <div className="bar-fill" style={{ width: `${Math.min(100, Math.max(4, d.share_pct))}%` }} />
                    </div>
                    <span className="num mono">{d.share_pct.toFixed(0)}%</span>
                  </div>
                ))}
              </div>
            </Panel>
          </div>

          <Panel title="SKU stockout probability & expected Revenue-at-Risk" flush>
            <div className="table-wrap">
              <table className="t">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Location</th>
                    <th className="num">Horizon demand</th>
                    <th className="num">Stockout prob.</th>
                    <th className="num">Exp. lost units</th>
                    <th className="num">Exp. lost revenue</th>
                    <th className="num">P95 lost revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {res.sku_exposures.map((s) => (
                    <tr key={`${s.location}|${s.product}`}>
                      <td><b><Prod id={s.product} /></b></td>
                      <td><Loc id={s.location} /></td>
                      <td className="num">{qty(s.baseline_demand)}</td>
                      <td className="num">
                        <Badge sev={s.stockout_prob >= 0.35 ? "error" : s.stockout_prob >= 0.15 ? "warning" : "ok"}>
                          {pct(s.stockout_prob, 0)}
                        </Badge>
                      </td>
                      <td className="num">{qty(s.expected_lost_units)}</td>
                      <td className="num">{money(s.expected_lost_revenue, cur)}</td>
                      <td className="num"><b>{money(s.p95_lost_revenue, cur)}</b></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </>
      )}
    </div>
  );
}
