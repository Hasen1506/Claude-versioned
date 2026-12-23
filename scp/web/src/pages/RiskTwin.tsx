import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { RiskConfig, RiskResult } from "../../../../server/engine/riskTypes";
import type { Dataset } from "../api/types";
import { CardTable, Panel, StatTile } from "../components/ui";
import { useWidth } from "../components/charts";
import { money, pct, plural, qty } from "../lib/format";
import { Loc, Prod } from "../lib/names";

type Chances = Omit<RiskConfig, "seed">;
const NORMAL: Chances = {
  trials: 100, demand_cv: 0.15, demand_correlation: 0.5, supplier_late_prob: 0.1, supplier_late_days: 7,
  lane_late_prob: 0.1, lane_late_days: 4, machine_loss_prob: 0.1, machine_loss: 0.2,
};
const PRESETS: { id: string; label: string; chances: Chances }[] = [
  { id: "normal", label: "Ordinary year", chances: NORMAL },
  { id: "suppliers", label: "Suppliers in trouble", chances: { ...NORMAL, supplier_late_prob: 0.4, supplier_late_days: 14, lane_late_prob: 0.3, lane_late_days: 10 } },
  { id: "peak", label: "Peak and breakdowns", chances: { ...NORMAL, demand_cv: 0.3, demand_correlation: 0.8, machine_loss_prob: 0.35, machine_loss: 0.35 } },
];

function Histogram({ res }: { res: RiskResult }) {
  const [box, W] = useWidth<SVGSVGElement>(520);
  const H = 190, left = 36, right = 12, top = 24, bottom = 30, w = W - left - right, h = H - top - bottom;
  const bins = res.histogram, most = Math.max(1, ...bins.map((b) => b.count)), lo = bins[0]!.lo, hi = bins[bins.length - 1]!.hi;
  if (hi - lo < 1e-6) return <p className="muted" style={{ margin: 0 }}>Every run delivered {pct(lo)} on time.</p>;
  const x = (v: number) => left + ((v - lo) / (hi - lo)) * w;
  const now = res.baseline.on_time, inside = now >= lo && now <= hi;
  return (
    <svg ref={box} viewBox={`0 0 ${W} ${H}`} className="chart" style={{ width: "100%", height: "auto" }} role="img"
      aria-label={`How many of the ${res.trials} runs delivered which share on time, from ${pct(lo)} to ${pct(hi)}`}>
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line x1={left} x2={W - right} y1={top + h * (1 - f)} y2={top + h * (1 - f)} className="gridline" />
          {(f !== 0.5 || most > 3) && <text x={left - 6} y={top + h * (1 - f) + 4} textAnchor="end" style={{ fontSize: 12, fill: "var(--text-2)" }}>{Math.round(most * f)}</text>}
        </g>
      ))}
      {bins.map((b, i) => (
        <rect key={i} x={x(b.lo) + 1} y={top + h - (b.count / most) * h} width={w / bins.length - 2} height={(b.count / most) * h} fill="var(--series-1)">
          <title>{`${pct(b.lo)} to ${pct(b.hi)}: ${plural(b.count, "run")}`}</title>
        </rect>
      ))}
      {[0, 0.5, 1].map((f) => (
        <text key={f} x={left + w * f} y={H - 10} textAnchor={f === 0 ? "start" : f === 1 ? "end" : "middle"} style={{ fontSize: 12, fill: "var(--text-2)" }}>{pct(lo + (hi - lo) * f)}</text>
      ))}
      {inside && <>
        <line x1={x(now)} x2={x(now)} y1={top - 6} y2={top + h} stroke="var(--text)" strokeWidth={1.5} strokeDasharray="3 2" />
        <text x={x(now)} y={12} textAnchor={x(now) > W - 90 ? "end" : x(now) < 90 ? "start" : "middle"} style={{ fontSize: 12, fontWeight: 600, fill: "var(--text)" }}>Plan now</text>
      </>}
    </svg>
  );
}

function Slider({ label, value, shown, max, step = 1, onChange }: {
  label: string; value: number; shown: string; max: number; step?: number; onChange: (v: number) => void;
}) {
  return (
    <label className="risk-slider">
      <span className="row between small"><span>{label}</span><b className="mono">{shown}</b></span>
      <input type="range" min={0} max={max} step={step} value={value} aria-valuetext={shown} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

/** How well the plan holds when things go wrong: the plan run again many times on data changed by chance. */
export function RiskTwin({ ds }: { ds: Dataset }) {
  const [chances, setChances] = useState<Chances>(NORMAL);
  const [res, setRes] = useState<RiskResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const asked = useRef(0);

  const run = async (use: Chances) => {
    const mine = ++asked.current;
    setBusy(true);
    setErr(null);
    try {
      const out = await api.riskSimulate(ds, use);
      if (mine === asked.current) setRes(out);
    } catch (e) {
      if (mine === asked.current) { setErr(e instanceof Error ? e.message : String(e)); setRes(null); }
    } finally {
      if (mine === asked.current) setBusy(false);
    }
  };
  // the answer belongs to the data it was worked out from
  useEffect(() => { void run(chances); return () => { asked.current++; }; }, [ds]);

  const set = (part: Partial<Chances>) => setChances((c) => ({ ...c, ...part }));
  const same = (a: Chances, b: Chances) => (Object.keys(a) as (keyof Chances)[]).every((k) => k === "trials" || a[k] === b[k]);
  const stale = res !== null && (!same(chances, { ...chances, ...res.config }) || chances.trials !== res.config.trials);
  const cur = res?.currency ?? ds.settings.currency;
  const shown = res?.products.slice(0, 12) ?? [];
  const most = Math.max(1e-9, ...(res?.causes ?? []).map((c) => c.on_time_loss));

  return (
    <div className="stack" data-testid="risk-test">
      <Panel title="What could go wrong" actions={
        <span className="seg wrap" role="group" aria-label="Ready-made chances">
          {PRESETS.map((p) => (
            <button key={p.id} type="button" className={same(chances, p.chances) ? "on" : ""} aria-pressed={same(chances, p.chances)} disabled={busy}
              onClick={() => { const c = { ...p.chances, trials: chances.trials }; setChances(c); void run(c); }}>{p.label}</button>
          ))}
        </span>
      }>
        <p className="small muted" style={{ marginTop: 0, maxWidth: "80ch" }}>
          Each run changes your data by chance and makes a full new plan, as if you learned of the trouble on day one and replanned.
          The chances below are assumptions: set them to what you see in your business. Orders keep their quantity; only the forecast varies.
        </p>
        <div className="risk-slider-grid">
          <Slider label="Forecast is off by" value={Math.round(chances.demand_cv * 100)} shown={`± ${Math.round(chances.demand_cv * 100)}%`} max={60} onChange={(v) => set({ demand_cv: v / 100 })} />
          <Slider label="Products rise and fall together" value={Math.round(chances.demand_correlation * 100)} shown={`${Math.round(chances.demand_correlation * 100)}%`} max={100} step={5} onChange={(v) => set({ demand_correlation: v / 100 })} />
          <Slider label="Chance a supplier is late" value={Math.round(chances.supplier_late_prob * 100)} shown={`${Math.round(chances.supplier_late_prob * 100)}%`} max={80} onChange={(v) => set({ supplier_late_prob: v / 100 })} />
          <Slider label="How late" value={chances.supplier_late_days} shown={plural(chances.supplier_late_days, "day")} max={45} onChange={(v) => set({ supplier_late_days: v })} />
          <Slider label="Chance a route is slow" value={Math.round(chances.lane_late_prob * 100)} shown={`${Math.round(chances.lane_late_prob * 100)}%`} max={80} onChange={(v) => set({ lane_late_prob: v / 100 })} />
          <Slider label="How slow" value={chances.lane_late_days} shown={plural(chances.lane_late_days, "day")} max={30} onChange={(v) => set({ lane_late_days: v })} />
          <Slider label="Chance a machine loses hours" value={Math.round(chances.machine_loss_prob * 100)} shown={`${Math.round(chances.machine_loss_prob * 100)}%`} max={80} onChange={(v) => set({ machine_loss_prob: v / 100 })} />
          <Slider label="Hours it loses" value={Math.round(chances.machine_loss * 100)} shown={`${Math.round(chances.machine_loss * 100)}%`} max={90} onChange={(v) => set({ machine_loss: v / 100 })} />
          <div className="row" style={{ gap: 8, alignItems: "end", flexWrap: "wrap" }}>
            <label className="field" style={{ flex: "1 0 84px" }}>
              <span className="label">Runs</span>
              <select className="input" value={chances.trials} onChange={(e) => set({ trials: Number(e.target.value) })}>
                {[50, 100, 250, 500].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <button type="button" className="btn primary" onClick={() => run(chances)} disabled={busy}>{busy ? "Planning…" : "Run the test"}</button>
          </div>
        </div>
      </Panel>

      {err && <div className="banner error" role="alert">{err}</div>}
      {!res && busy && <Panel><p className="muted" role="status" style={{ margin: 0 }}>Planning your company {chances.trials} times. This takes a few seconds.</p></Panel>}

      {res && <div className="stack" aria-busy={busy} style={busy || stale ? { opacity: 0.6 } : undefined}>
        {stale && !busy && <div className="banner info" role="status">These results are for the earlier chances. Run the test again.</div>}
        {res.trials < res.config.trials && <div className="banner warning">Stopped after {res.trials} of {res.config.trials} runs: planning this company takes longer than the time allowed.</div>}
        {!res.has_forecast && <div className="banner info">Your data has no forecast, so “forecast is off” changes nothing.</div>}
        {!res.machines_limit && (ds.resources ?? []).length > 0 && <div className="banner info">Your plan is not limited to machine hours, so lost hours only make each order take longer here; they do not hold up the next one. You can switch the limit on in Settings.</div>}
        <div className="grid-auto">
          <StatTile label="On time, middle run" value={pct(res.on_time.p50)} sub={<>Plan now {pct(res.baseline.on_time)}</>} />
          <StatTile label="On time, bad run" value={pct(res.on_time.p5)} sub="1 run in 20 is worse than this" />
          <StatTile label="Late sales, bad run" value={money(res.late_value.p95, cur)} sub={<>Plan now {money(res.baseline.late_value, cur)}</>} />
          <StatTile label="Runs below 95%" value={pct(res.below_95, 0)} sub={<>Below 90%: {pct(res.below_90, 0)}</>} />
        </div>
        {res.unpriced.length > 0 && <p className="small muted" style={{ margin: 0 }}>{plural(res.unpriced.length, "product")} without a selling price {res.unpriced.length === 1 ? "is" : "are"} not in the money figures.</p>}

        <div className="grid-2">
          <Panel title={`Share delivered on time in ${plural(res.trials, "run")}`}><Histogram res={res} /></Panel>
          <Panel title="Which risk costs most">
            <p className="small muted" style={{ marginTop: 0 }}>Each risk switched on alone: points of on-time delivery lost on average.</p>
            <div className="risk-causes">
              {res.causes.map((c) => (
                <div key={c.id}>
                  <div className="row between"><b>{c.label}</b><b className="num">{c.on_time_loss >= 0.0005 ? `${(c.on_time_loss * 100).toFixed(1)} pts` : c.late_value > 0 ? "Under 0.1 pts" : "No effect"}</b></div>
                  <div className="bar-track" aria-hidden="true"><div className="bar-fill" style={{ width: `${Math.max(0, c.on_time_loss / most) * 100}%` }} /></div>
                  <div className="small muted">{c.note}{c.late_value > 0 ? `; ${money(c.late_value, cur)} more late` : ""}</div>
                </div>
              ))}
            </div>
          </Panel>
        </div>

        <Panel title="Products most exposed" flush>
          <div className="table-wrap">
            <CardTable label="Products most exposed">
              <thead><tr>
                <th>Product</th><th>Location</th><th className="num">Demand</th><th className="num">Late now</th>
                <th className="num">Runs that get worse</th><th className="num">Late on average</th><th className="num">Value late</th><th className="num">Bad run</th>
              </tr></thead>
              <tbody>{shown.map((p) => (
                <tr key={`${p.location}|${p.product}`}>
                  <td><b><Prod id={p.product} /></b></td><td><Loc id={p.location} /></td>
                  <td className="num">{qty(p.demand)}</td><td className="num">{qty(p.late_now)}</td>
                  <td className="num">{pct(p.worse_prob, 0)}</td><td className="num">{qty(p.late_units)}</td>
                  <td className="num">{p.late_value === null ? "No price" : money(p.late_value, cur)}</td>
                  <td className="num">{p.late_value_p95 === null ? "No price" : money(p.late_value_p95, cur)}</td>
                </tr>
              ))}</tbody>
            </CardTable>
          </div>
          {res.products.length > shown.length && <p className="small muted" style={{ padding: "0 16px 12px", margin: 0 }}>The {shown.length} most exposed of {res.products.length}.</p>}
        </Panel>
      </div>}
    </div>
  );
}
