import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { Dataset, FixEdit, FixResult, Kpi, TowerResult, WorkItem, WorkItemEntry } from "../api/types";
import {
  Badge, Edits, Empty, Panel, Provenance, Reading, SectionBand, SolverIO, StageHeader, StaleMark, StatTile, Tabs, type Severity, RunButton,
} from "../components/ui";
import { BucketChart } from "../components/charts";
import { codeLabel } from "../lib/situations";
import { day, money, pct, plural, qty, unitMoney } from "../lib/format";
import { Msg, namesOf } from "../lib/names";
import { go, href } from "../lib/router";
import { buildKpiCausalTrace } from "../lib/impact";
import {
  buildKpiHistory30d,
  evaluateSevenDayTrend,
  type KpiHistoryPoint,
  type SevenDayTrendSummary,
} from "../lib/towerTrends";
import { SchemaForm, type Obj } from "../schema/SchemaForm";
import { isStale, store, useReadOnly, useStore } from "../state/store";
import { Ask } from "./Ask";
import { TowerPlaybooks } from "./TowerPlaybooks";

type View = "kpis" | "inbox" | "playbooks" | "worklist" | "ask" | "quality" | "settings";

// The §18.2 set, grouped the way a weekly review reads it.
const GROUPS: { title: string; ids: string[] }[] = [
  { title: "Demand", ids: ["forecast_accuracy", "forecast_bias"] },
  { title: "Customer service", ids: ["confirmation_rate", "otif_confirmed", "otif_requested", "perfect_order", "fill_rate", "order_cycle_time"] },
  { title: "Supply & production", ids: ["supplier_reliability", "schedule_adherence"] },
  { title: "Inventory", ids: ["days_of_supply", "excess_obsolete"] },
  { title: "Working capital", ids: ["inventory_turns", "dio", "dso", "dpo", "cash_to_cash"] },
  { title: "Planning process & cost", ids: ["plan_stability", "exception_ageing", "cost_to_serve"] },
];

const STATUS_SEV: Record<string, Severity | undefined> = { good: "ok", warning: "warning", critical: "error" };
const STATUS_LABEL: Record<string, string> = { good: "On target", warning: "Near target", critical: "Off target", none: "No data" };
/** Why a measure has no grade: nothing to measure yet, no target set, or a measure that is neither better high nor low. */
function gradeLabel(k: Pick<Kpi, "status" | "value" | "target" | "direction">): string {
  if (k.status !== "none") return STATUS_LABEL[k.status];
  if (k.value === null || k.value === undefined) return "No data";
  return k.direction === "none" ? "For reading" : "No target";
}
const ITEM_SEV: Record<string, Severity> = { error: "error", warning: "warning", info: "info" };

function fmtKpi(k: Pick<Kpi, "unit">, v: number | null | undefined, cur: string): string {
  if (v === null || v === undefined) return "—";
  if (k.unit === "ratio") return pct(v, 1);
  if (k.unit === "days") return `${qty(v)} d`;
  if (k.unit === "times") return `${v.toFixed(1)}×`;
  if (k.unit === "money_per_unit") return unitMoney(v, cur);
  return money(v, cur);
}

function targetText(k: Kpi, cur: string): string {
  if (k.target === null || k.direction === "none") return "no target";
  const t = fmtKpi(k, k.target, cur);
  return k.direction === "up" ? `target ≥ ${t}` : k.direction === "down" ? `target ≤ ${t}` : `target within ±${t}`;
}

function towerAnswer(res: TowerResult) {
  const graded = res.kpis.filter((k) => k.status !== "none");
  const off = res.kpis.filter((k) => k.status === "critical");
  const live = res.worklist.filter((w) => w.status === "open" || w.status === "acknowledged");
  const late = live.filter((w) => w.breached).length;
  return <>{graded.length ? <>{graded.length - off.length} of {plural(graded.length, "graded measure")} {graded.length - off.length === 1 ? "is" : "are"} on or near target
    {off.length ? <>; off target: {off.slice(0, 3).map((k) => k.name).join(", ")}{off.length > 3 ? ` and ${off.length - 3} more` : ""}.</> : "."}</> : "No measure has data yet."}
    {" "}{live.length ? <>{plural(live.length, "problem")} {live.length === 1 ? "is" : "are"} open{late ? <>, {late} past {late === 1 ? "its" : "their"} time limit</> : null}.</> : <>No problems are open.</>}</>;
}

export function Tower({ route }: { route: string[] }) {
  const run = useStore((s) => s.runs.tower);
  const res = run.data;
  const ds = useStore((s) => s.dataset)!;
  const stale = useStore((s) => isStale(s, "tower"));
  const view = ((route[1] as View) || "kpis") as View;
  const cur = ds.settings.currency;

  const head = (
    <StageHeader title="Performance" kicker="Are you hitting your targets? And a follow-up list of every problem, with who owns it and how long it has been open."
      how={<>A standard set of supply-chain measures (as in SAP's S/4HANA planning guide, §18.2), each with its definition, where
        its numbers come from and its target. The follow-up list gathers exceptions from every page, gives each an owner by rule,
        and ages it on the planning clock against a time limit; it is kept across recalculations. Data problems have their own view.</>}
      answer={res && towerAnswer(res)}
      right={<>
      {res && <Provenance kind="derived" at={run.at} stale={stale} />}
      <RunButton running={run.running} has={!!res} onClick={() => store.run("tower")} /></>} />
  );
  const body = (children: React.ReactNode) => <div>{head}<div className="content">{children}</div></div>;
  const live = res?.worklist.filter((w) => w.status === "open" || w.status === "acknowledged") ?? [];
  // one list of problems seen two ways: ranked by the money leaving it costs, or followed up by owner and age
  const nav = (
    <Tabs<View> value={view === "worklist" ? "inbox" : view} onChange={(v) => go("tower", v)} tabs={[
      { id: "kpis", label: "KPIs", count: res?.kpis.length },
      { id: "inbox", label: "Problems", count: res ? live.length : undefined },
      { id: "playbooks", label: "Self-healing playbooks" },
      { id: "ask", label: "Ask the plan" },
      { id: "quality", label: "Data quality", count: res?.data_quality.reduce((a, r) => a + r.count, 0) },
      { id: "settings", label: "Owners, SLA & targets" },
    ]} />
  );
  const lens = (
    <div className="seg" role="radiogroup" aria-label="Show the problems" style={{ marginBottom: 14 }}>
      {([["inbox", "Ranked by money at risk"], ["worklist", "By owner and age"]] as const).map(([id, label]) => (
        <button key={id} role="radio" aria-checked={view === id} className={view === id ? "on" : ""}
          onClick={() => go("tower", id)}>{label}</button>
      ))}
    </div>
  );
  if (view === "settings") return body(<>{nav}<Settings ds={ds} /></>);
  if (view === "ask") return body(<>{nav}<Ask ds={ds} /></>);
  if (run.error) return body(<div className="banner error"><Badge sev="error">Could not refresh the performance dashboard</Badge>{run.error}</div>);
  if (!res) {
    return body(<>
      <SolverIO answers="Are we forecasting, serving, buying, making and stocking well — against target — and which exceptions are open, whose they are and for how long."
        from="The accuracy and closed-order logs (Execution), promises, the supply plan and its exceptions, the finance overlay, earlier base versions and the worklist history."
        feeds="The weekly performance review and each planner's day: every exception links back to the stage that resolves it." />
      <div style={{ height: 14 }} />
      <Panel><Empty title="Performance dashboard not refreshed yet">
        <p>Refreshing plans supply, checks promises and records today's exceptions against {day(ds.settings.planning_start)} (the planning clock).</p>
      </Empty></Panel></>);
  }
  return body(<>
    {stale && <StaleMark what="performance dashboard" onRerun={() => store.run("tower")} busy={run.running} />}
    {nav}
    {view === "kpis" && <Kpis res={res} cur={cur} sel={route[2]} />}
    {(view === "inbox" || view === "worklist") && lens}
    {view === "inbox" && <Inbox res={res} ds={ds} cur={cur} />}
    {view === "playbooks" && <TowerPlaybooks ds={ds} cur={cur} />}
    {view === "worklist" && <Worklist res={res} ds={ds} rev={run.revision ?? 0} />}
    {view === "quality" && <Quality res={res} />}
  </>);
}

// ------------------------------------------------------------------------------------------------
function KpiSparkline7d({ trend, kpi }: { trend: SevenDayTrendSummary; kpi: Kpi }) {
  const pts = trend.points7d;
  if (pts.length < 2) return null;
  const W = 74;
  const H = 22;
  const PAD = 3;
  const vals = pts.map((p) => p.value);
  const all = kpi.target !== null && kpi.direction !== "none" ? [...vals, kpi.target] : vals;
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (hi - lo < 1e-6) {
    lo -= 1;
    hi += 1;
  }
  const px = (i: number) => PAD + (i / (pts.length - 1)) * (W - PAD * 2);
  const py = (v: number) => H - PAD - ((v - lo) / (hi - lo)) * (H - PAD * 2);
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${px(i).toFixed(1)},${py(p.value).toFixed(1)}`).join(" ");
  const stroke =
    trend.direction === "toward"
      ? "var(--good)"
      : trend.direction === "away"
      ? "var(--critical)"
      : "var(--text-3)";
  const last = pts[pts.length - 1];
  const showTarget =
    kpi.target !== null && kpi.direction !== "none" && kpi.target >= lo && kpi.target <= hi;

  return (
    <div className={`kpi-spark-row dir-${trend.direction}`} data-testid={`kpi-spark-${kpi.id}`}>
      <svg className="kpi-spark-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
        {showTarget && (
          <line
            x1={PAD}
            x2={W - PAD}
            y1={py(kpi.target!).toFixed(1)}
            y2={py(kpi.target!).toFixed(1)}
            stroke="var(--text-3)"
            strokeWidth={1}
            strokeDasharray="2 2"
            opacity={0.7}
          />
        )}
        <path d={d} fill="none" stroke={stroke} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
        <circle cx={px(pts.length - 1)} cy={py(last.value)} r={2.3} fill={stroke} />
      </svg>
      <span className={`kpi-spark-pill dir-${trend.direction}`} title={`7-day trend: ${trend.deltaLabel} (${trend.shortLabel})`}>
        {trend.direction === "toward" ? "↗" : trend.direction === "away" ? "↘" : "→"}{" "}
        {trend.direction === "toward"
          ? "Toward target"
          : trend.direction === "away"
          ? "Away"
          : "Steady"}{" "}
        <span className="mono">{trend.deltaLabel}</span>
      </span>
    </div>
  );
}

function KpiThirtyDayChart({
  kpis,
  selected,
  onSelect,
  history,
  trend,
  cur,
}: {
  kpis: Kpi[];
  selected: Kpi;
  onSelect: (id: string) => void;
  history: KpiHistoryPoint[];
  trend: SevenDayTrendSummary | null;
  cur: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const measurable = kpis.filter((k) => k.value !== null && k.value !== undefined);
  if (!history.length) return null;

  const W = 760;
  const H = 200;
  const ML = 56;
  const MR = 18;
  const MT = 16;
  const MB = 26;
  const PW = W - ML - MR;
  const PH = H - MT - MB;

  const vals = history.map((p) => p.value);
  const withTarget =
    selected.target !== null && selected.direction !== "none" ? [...vals, selected.target] : vals;
  let lo = Math.min(...withTarget);
  let hi = Math.max(...withTarget);
  const pad = Math.max((hi - lo) * 0.14, selected.unit === "ratio" ? 0.02 : 0.5);
  lo = selected.id === "forecast_bias" ? lo - pad : Math.max(0, lo - pad);
  hi = selected.unit === "ratio" && selected.id !== "forecast_bias" ? Math.min(1.02, hi + pad) : hi + pad;
  if (hi - lo < 1e-6) hi = lo + 1;

  const xAt = (i: number) => ML + (i / Math.max(1, history.length - 1)) * PW;
  const yAt = (v: number) => MT + PH - ((v - lo) / (hi - lo)) * PH;

  const linePath = history
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(p.value).toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${xAt(history.length - 1).toFixed(1)},${(MT + PH).toFixed(1)} L${xAt(0).toFixed(1)},${(MT + PH).toFixed(1)} Z`;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => lo + f * (hi - lo));
  const xTickIdxs = [0, 7, 14, 21, history.length - 1];
  const activeIdx = hoverIdx ?? history.length - 1;
  const activePt = history[activeIdx];
  const lineColor =
    trend?.direction === "away"
      ? "var(--critical)"
      : trend?.direction === "toward"
      ? "var(--good)"
      : "var(--series-1)";

  const fmtDelta30 = (d: number) => {
    const sign = d > 0 ? "+" : d < 0 ? "−" : "";
    const abs = Math.abs(d);
    if (selected.unit === "ratio") return `${sign}${(abs * 100).toFixed(1)} pp`;
    if (selected.unit === "days") return `${sign}${abs.toFixed(1)} d`;
    if (selected.unit === "times") return `${sign}${abs.toFixed(2)}×`;
    return `${sign}${abs.toFixed(abs < 10 ? 2 : 0)}`;
  };

  return (
    <Panel
      title={
        <div className="row wrap" style={{ gap: 8 }}>
          <span>30-day historical performance trend</span>
          <Badge sev={STATUS_SEV[selected.status]}>{gradeLabel(selected)}</Badge>
          {trend && (
            <span className={`kpi-spark-pill dir-${trend.direction}`}>
              {trend.direction === "toward" ? "↗" : trend.direction === "away" ? "↘" : "→"} {trend.shortLabel} ({trend.deltaLabel})
            </span>
          )}
        </div>
      }
      actions={
        <div className="row wrap" style={{ gap: 6 }}>
          <label className="small faint" htmlFor="tower-30d-kpi">Measure</label>
          <select
            id="tower-30d-kpi"
            className="select select-inline"
            value={selected.id}
            onChange={(e) => onSelect(e.target.value)}
            data-testid="tower-30d-select"
          >
            {measurable.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name} ({fmtKpi(k, k.value, cur)})
              </option>
            ))}
          </select>
        </div>
      }
    >
      <div className="tower-trend-wrap" data-testid="tower-30d-chart">
        <div className="tower-trend-meta">
          <div className="tower-trend-stat">
            <span className="faint small">{activeIdx === history.length - 1 ? "Current" : activePt.label}</span>
            <strong className="mono">{fmtKpi(selected, activePt.value, cur)}</strong>
          </div>
          <div className="tower-trend-stat">
            <span className="faint small">30-day change</span>
            <strong className="mono">{trend ? fmtDelta30(trend.delta30d) : "—"}</strong>
          </div>
          <div className="tower-trend-stat">
            <span className="faint small">7-day change</span>
            <strong className="mono">{trend ? trend.deltaLabel : "—"}</strong>
          </div>
          <div className="tower-trend-stat">
            <span className="faint small">30-day range</span>
            <strong className="mono">
              {trend ? `${fmtKpi(selected, trend.min30d, cur)} – ${fmtKpi(selected, trend.max30d, cur)}` : "—"}
            </strong>
          </div>
          <div className="tower-trend-stat">
            <span className="faint small">Target</span>
            <strong className="mono">{targetText(selected, cur)}</strong>
          </div>
        </div>

        <svg
          className="tower-trend-svg"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`30-day historical trend for ${selected.name}`}
          onMouseLeave={() => setHoverIdx(null)}
        >
          {yTicks.map((tv, i) => (
            <g key={i}>
              <line x1={ML} x2={W - MR} y1={yAt(tv)} y2={yAt(tv)} className="gridline" />
              <text x={ML - 8} y={yAt(tv) + 3.5} textAnchor="end" className="tower-axis-txt">
                {fmtKpi(selected, tv, cur)}
              </text>
            </g>
          ))}
          {selected.target !== null && selected.direction !== "none" && (
            <g>
              <line
                x1={ML}
                x2={W - MR}
                y1={yAt(selected.target)}
                y2={yAt(selected.target)}
                stroke="var(--ink)"
                strokeWidth={1.25}
                strokeDasharray="5 4"
                opacity={0.75}
              />
              <text x={W - MR - 4} y={yAt(selected.target) - 5} textAnchor="end" className="tower-target-txt">
                Target {fmtKpi(selected, selected.target, cur)}
              </text>
            </g>
          )}
          <path d={areaPath} fill={lineColor} opacity={0.11} />
          <path d={linePath} fill="none" stroke={lineColor} strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />

          {/* Last 7 planning days highlight band */}
          <rect
            x={xAt(Math.max(0, history.length - 7))}
            y={MT}
            width={xAt(history.length - 1) - xAt(Math.max(0, history.length - 7))}
            height={PH}
            fill={lineColor}
            opacity={0.06}
            pointerEvents="none"
          />

          {/* Active hover crosshair & point */}
          <line x1={xAt(activeIdx)} x2={xAt(activeIdx)} y1={MT} y2={MT + PH} stroke="var(--text-3)" strokeDasharray="2 2" />
          <circle cx={xAt(activeIdx)} cy={yAt(activePt.value)} r={4.5} fill={lineColor} stroke="var(--surface)" strokeWidth={2} />

          {/* Interactive hit zones for each day */}
          {history.map((p, i) => {
            const stepW = PW / Math.max(1, history.length - 1);
            return (
              <rect
                key={p.date}
                x={xAt(i) - stepW / 2}
                y={MT}
                width={stepW}
                height={PH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(i)}
                style={{ cursor: "crosshair" }}
              >
                <title>{`${p.label}: ${fmtKpi(selected, p.value, cur)}`}</title>
              </rect>
            );
          })}

          {xTickIdxs.map((idx) => (
            <text key={idx} x={xAt(idx)} y={H - 6} textAnchor={idx === 0 ? "start" : idx === history.length - 1 ? "end" : "middle"} className="tower-axis-txt">
              {history[idx]?.label}
            </text>
          ))}
        </svg>
      </div>
    </Panel>
  );
}

function Kpis({ res, cur, sel }: { res: TowerResult; cur: string; sel?: string }) {
  const ds = useStore((s) => s.dataset);
  const runs = useStore((s) => s.runs);
  const by = Object.fromEntries(res.kpis.map((k) => [k.id, k]));
  const cur_ = by[sel ?? ""] ?? res.kpis.find((k) => k.status === "critical") ?? res.kpis[0];
  const count = (s: string) => res.kpis.filter((k) => k.status === s).length;
  const detailRef = useRef<HTMLDivElement>(null);

  const historyById = useMemo(() => {
    const map: Record<string, KpiHistoryPoint[]> = {};
    const runBag = {
      plan: runs.plan.data,
      forecast: runs.forecast.data,
      finance: runs.finance.data,
      promise: runs.promise.data,
      schedule: runs.schedule.data,
    };
    for (const k of res.kpis) {
      map[k.id] = buildKpiHistory30d(k, res.as_of, ds, runBag);
    }
    return map;
  }, [res, ds, runs.plan.data, runs.forecast.data, runs.finance.data, runs.promise.data, runs.schedule.data]);

  const trendById = useMemo(() => {
    const map: Record<string, SevenDayTrendSummary | null> = {};
    for (const k of res.kpis) {
      map[k.id] = evaluateSevenDayTrend(historyById[k.id] ?? [], k);
    }
    return map;
  }, [res.kpis, historyById]);

  const pickKpi = (id: string) => {
    go("tower", "kpis", id);
    requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
  };
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="On target" value={count("good")} sub={`of ${res.kpis.length} measures`} />
        <StatTile label="Near target" value={count("warning")} />
        <StatTile label="Off target" value={count("critical")} tone={count("critical") ? "hl" : undefined} />
        <StatTile label="Not graded" value={count("none")} sub="no data yet, no target, or read only" />
        <StatTile label="Measured up to" value={day(res.as_of)} sub="the planning start" />
      </div>
      {cur_ && (
        <KpiThirtyDayChart
          kpis={res.kpis}
          selected={cur_}
          onSelect={(id) => go("tower", "kpis", id)}
          history={historyById[cur_.id] ?? []}
          trend={trendById[cur_.id] ?? null}
          cur={cur}
        />
      )}
      {GROUPS.map((g) => (
        <div key={g.title}>
          <SectionBand title={g.title} />
          <div className="kpi-grid">
            {g.ids.filter((id) => by[id]).map((id) => {
              const k = by[id];
              const tr = trendById[id];
              return (
                <button key={id} className={`kpi-card ${k.status} ${cur_?.id === id ? "on" : ""}`} onClick={() => pickKpi(id)}
                  aria-pressed={cur_?.id === id} aria-label={`${k.name}: ${fmtKpi(k, k.value, cur)}, ${gradeLabel(k)}`}>
                  <span className="kpi-name">{k.name}</span>
                  <span className="kpi-value">{fmtKpi(k, k.value, cur)}</span>
                  {tr && <KpiSparkline7d trend={tr} kpi={k} />}
                  <span className="kpi-foot">
                    {STATUS_SEV[k.status] ? <Badge sev={STATUS_SEV[k.status]}>{gradeLabel(k)}</Badge> : <span className="faint">{gradeLabel(k)}</span>}
                    <span className="faint">{targetText(k, cur)}</span>
                  </span>
                  <span className="kpi-n faint">{(k.value === null || k.value === undefined) && k.note.startsWith("Not enough data")
                    ? "not enough data" : k.n ? `${qty(k.n)} ${k.n === 1 ? "observation" : "observations"}` : k.note ? "—" : ""}</span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
      {cur_ && <div ref={detailRef}><KpiDetail k={cur_} cur={cur} /></div>}
    </div>
  );
}

function KpiDetail({ k, cur }: { k: Kpi; cur: string }) {
  const runs = useStore((s) => s.runs);
  const trace = useMemo(() => buildKpiCausalTrace(k.id, runs), [k.id, runs]);
  const max = Math.max(1e-9, ...k.breakdown.map((r) => Math.abs(r.value ?? 0)), k.unit === "ratio" ? 1 : 0);
  const ratio = k.unit === "ratio";
  return (
    <>
      <SectionBand title={k.name} right={<span className="faint small">{targetText(k, cur)}</span>} />
      <Panel
        title="Why is this here? — Causal trace"
        actions={
          <div className="row wrap" style={{ gap: 6 }}>
            {trace.actions.map((a) => (
              <a key={a.label} className="btn sm" href={a.href}>{a.label} →</a>
            ))}
          </div>
        }
      >
        <div className="causal-panel" data-testid="kpi-causal-trace">
          <p className="causal-summary">{trace.summary}</p>
          {trace.causes.length > 0 && (
            <div className="causal-list">
              {trace.causes.map((c, idx) => (
                <a key={`${c.label}-${idx}`} href={c.href} className="causal-row">
                  <Badge sev={c.severity}>{c.severity === "error" ? "Driver" : c.severity === "warning" ? "Risk" : "Note"}</Badge>
                  <span className="causal-label">{c.label}</span>
                  <span className="causal-detail faint small">{c.detail}</span>
                  <span className="causal-go small">Inspect →</span>
                </a>
              ))}
            </div>
          )}
        </div>
      </Panel>
      <div className="grid-2" style={{ alignItems: "start", marginTop: 12 }}>
        <div className="stack">
          <Reading formula={k.definition} soWhat={<>Source: {k.source}.{k.note && <> {k.note}</>}</>} />
          {k.value !== null && ratio && <div className="faint small">{qty(k.numerator)} of {qty(k.denominator)} ({k.id === "forecast_bias" ? "Σ forecast − Σ actual over Σ actual" : "numerator over denominator"})</div>}
        </div>
        <Panel flush title={k.breakdown_by ? `By ${k.breakdown_by}` : "Breakdown"}>
          {k.breakdown.length === 0 ? <p className="faint small" style={{ padding: 12 }}>Nothing to break down yet.</p> : (
            <div className="table-wrap" style={{ maxHeight: 360 }}>
              <table className="t">
                <thead><tr><th>{k.breakdown_by || "Item"}</th><th className="num">Value</th><th style={{ width: "40%" }} /><th className="num">n / base</th></tr></thead>
                <tbody>
                  {k.breakdown.map((r) => {
                    const bad = k.target !== null && r.value !== null && (
                      (k.direction === "up" && r.value < k.target) || (k.direction === "down" && r.value > k.target)
                      || (k.direction === "zero" && Math.abs(r.value) > k.target));
                    return (
                      <tr key={r.label}>
                        <td title={r.label}><Msg text={r.label} /></td>
                        <td className={`num ${bad ? "neg" : ""}`}>{k.id === "excess_obsolete" ? money(r.value, cur) : fmtKpi(k, r.value, cur)}</td>
                        <td>
                          <div className="bar-track" style={{ position: "relative" }}>
                            <div className="bar-fill" style={{ width: `${(Math.abs(r.value ?? 0) / max) * 100}%`, background: bad ? "var(--critical)" : "var(--series-1)" }} />
                            {ratio && k.target !== null && k.direction === "up" && <span className="bar-target" style={{ left: `${(k.target / max) * 100}%` }} />}
                          </div>
                        </td>
                        <td className="num faint">{k.id === "excess_obsolete" ? "" : `${qty(r.numerator)} / ${qty(r.denominator)}`}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
      {(k.trend.length > 0 || k.ageing.length > 0) && <div className="grid-2" style={{ alignItems: "start", marginTop: 14 }}>
        {k.trend.length > 0 && <Panel title="The last weeks" actions={<span className="faint small">each week's end, from the records before it</span>}>
          {k.trend.some((p) => p.value !== null) ? <>
            <BucketChart labels={k.trend.map((p) => day(p.as_of))} height={200} format={(v) => fmtKpi(k, v, cur)}
              series={[{ name: k.name, color: "var(--series-1)", kind: "line", values: k.trend.map((p) => p.value ?? null) }]} />
            <div className="table-wrap" style={{ maxHeight: 180 }}>
              <table className="t" aria-label={`${k.name} week by week`}>
                <thead><tr><th>Week ending</th><th className="num">{k.name}</th></tr></thead>
                <tbody>{[...k.trend].reverse().map((p) => <tr key={p.as_of}><td>{day(p.as_of)}</td>
                  <td className="num">{p.value === null ? <span className="faint">not enough data</span> : fmtKpi(k, p.value, cur)}</td></tr>)}</tbody>
              </table>
            </div>
          </> : <p className="faint small">Not enough data in any of the last weeks yet.</p>}
        </Panel>}
        {k.ageing.length > 0 && <Panel flush title={k.id === "dso" ? "What customers owe, by days past due" : "What we owe, by days past due"}>
          <table className="t" aria-label={k.id === "dso" ? "Receivables ageing" : "Payables ageing"}>
            <thead><tr><th>Due</th><th className="num">Open</th><th className="num">Documents</th></tr></thead>
            <tbody>{k.ageing.map((r) => <tr key={r.label}><td>{r.label}</td>
              <td className={`num ${/over 60|31–60/.test(r.label) ? "neg" : ""}`}>{money(r.value, cur)}</td><td className="num faint">{qty(r.numerator)}</td></tr>)}</tbody>
          </table>
        </Panel>}
      </div>}
    </>
  );
}

// ------------------------------------------------------------------------------------------------
const CAT_LINK: Record<string, string[]> = {
  coverage: ["plan", "exceptions"], capacity: ["plan", "capacity"], inventory: ["inventory"], orders: ["execution", "orders"],
  delivery: ["promise"], demand: ["execution", "accuracy"], payables: ["buying", "invoices"], receivables: ["selling", "bill"],
};
const AGE_BINS: { label: string; lo: number; hi: number }[] = [
  { label: "0–1 d", lo: 0, hi: 1 }, { label: "2–3 d", lo: 2, hi: 3 }, { label: "4–7 d", lo: 4, hi: 7 },
  { label: "8–14 d", lo: 8, hi: 14 }, { label: "15+ d", lo: 15, hi: Infinity },
];

/** Roadmap F: the exceptions still to handle, ranked by the money at risk if they are left (engine: tower/money.py),
 *  optionally grouped by product or customer, each with one suggested action and what it protects and costs. */
type Group = "none" | "product" | "customer";
function Inbox({ res, ds, cur }: { res: TowerResult; ds: Dataset; cur: string }) {
  const [group, setGroup] = useState<Group>("none");
  const [tries, setTries] = useState<Record<string, { busy: boolean; res?: FixResult; error?: string }>>({});
  const ro = useReadOnly();
  const nm = namesOf(ds);
  // the action tried on a copy of the plan: nothing changes until the planner keeps it
  const tryFix = (key: string) => {
    setTries((m) => ({ ...m, [key]: { busy: true } }));
    api.towerFix(ds, key).then((res) => setTries((m) => ({ ...m, [key]: { busy: false, res } })))
      .catch((e) => setTries((m) => ({ ...m, [key]: { busy: false, error: e instanceof Error ? e.message : String(e) } })));
  };
  const keepFix = (key: string, edits: FixEdit[]) => {
    keepEdits(edits);
    setTries((m) => { const { [key]: _, ...rest } = m; return rest; });
    void store.run("tower");
  };
  const ranked = useMemo(() => {
    const byId = new Map(res.worklist.map((w) => [w.id, w]));
    return res.inbox.map((id) => byId.get(id)).filter((w): w is WorkItem => !!w);
  }, [res]);
  const groups = useMemo(() => {
    const keyOf = (w: WorkItem) => group === "product" ? (w.product ?? "") : group === "customer" ? (w.customer ?? "") : "";
    const m = new Map<string, WorkItem[]>();
    for (const w of ranked) { const k = keyOf(w); m.set(k, [...(m.get(k) ?? []), w]); }
    return [...m.entries()].map(([k, ws]) => ({ k, ws, total: ws.reduce((a, w) => a + w.money_at_risk, 0) }))
      .sort((a, b) => b.total - a.total || a.k.localeCompare(b.k));
  }, [ranked, group]);
  const label = (k: string) => k ? (group === "product" ? nm.prod(k) : nm.loc(k)) : group === "product" ? "No product" : "No customer";
  if (!ranked.length) return <Panel><Empty title="Nothing to handle">No exception is open or being worked.</Empty></Panel>;
  const top3 = ranked.slice(0, 3).reduce((a, w) => a + w.money_at_risk, 0);
  let rank = 0;
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="Money at risk" value={money(res.money_at_risk, cur)} sub={`across ${plural(ranked.length, "open exception")}`} tone="hl" />
        <StatTile label="Top 3" value={money(top3, cur)} sub={`${pct(res.money_at_risk ? top3 / res.money_at_risk : 0, 0)} of it`} />
      </div>
      <div className="row wrap" style={{ gap: 8 }}>
        <label className="row" style={{ gap: 6 }}><span className="small muted">Group by</span>
          <select className="input" aria-label="Group by" value={group} onChange={(e) => setGroup(e.target.value as Group)}>
            <option value="none">Nothing (one ranked list)</option>
            <option value="product">Product</option>
            <option value="customer">Customer</option>
          </select></label>
        <span className="small faint">Ranked by what leaving it costs; how each amount is worked out is under it.</span>
      </div>
      {groups.map((g) => (
        <Panel key={g.k || "-"} title={group === "none" ? undefined : `${label(g.k)} · ${money(g.total, cur)} at risk`}>
          <table className="tbl" data-total={g.total} aria-label={group === "none" ? "Exception inbox" : `Exceptions for ${label(g.k)}`}>
            <thead><tr><th>#</th><th className="num">At risk</th><th>Exception</th><th>Where</th><th>Do this</th></tr></thead>
            <tbody>
              {g.ws.map((w) => {
                rank += 1;
                const a = w.action;
                const tried = tries[w.key];
                return <Fragment key={w.id}><tr data-testid="inbox-row">
                  <td className="faint">{rank}</td>
                  <td className="num mono" data-amount={w.money_at_risk}><b>{money(w.money_at_risk, cur)}</b></td>
                  <td><div><Badge sev={ITEM_SEV[w.severity]}>{codeLabel(w.code)}</Badge> <Msg text={w.message} /></div>
                    <div className="small faint">{w.money_basis}</div></td>
                  <td className="small">{[w.product && nm.prod(w.product), w.location && nm.loc(w.location), w.resource && nm.res(w.resource),
                    w.customer && w.customer !== w.location ? nm.loc(w.customer) : null].filter(Boolean).join(" · ")}</td>
                  <td>{a ? <div className="stack" style={{ gap: 2 }}>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <a className="btn sm" href={a.href || "#/tower/worklist"}>{a.label}</a>
                      {a.one_click && <button className="btn sm primary" aria-label={`Try it: ${a.label}`}
                        disabled={tries[w.key]?.busy} onClick={() => tryFix(w.key)}>{tries[w.key]?.busy ? "Trying…" : "Try it"}</button>}
                    </div>
                    <span className="small faint">protects {money(a.protects ?? 0, cur)}{a.costs !== null && a.costs !== undefined ? ` · costs ${money(a.costs, cur)}` : ""}</span>
                    {!a.one_click && a.why_not && <details className="small faint"><summary>Not in one click: why?</summary>{a.why_not}</details>}
                  </div> : <span className="faint small">—</span>}</td>
                </tr>
                {tried && (tried.res || tried.error) && <tr className="fix-row"><td colSpan={5}>
                  {tried.error ? <div className="banner error" role="alert">{tried.error}</div>
                    : <FixOutcome f={tried.res!} cur={cur} ro={ro} onKeep={() => keepFix(w.key, tried.res!.edits)}
                      onLeave={() => setTries((m) => { const { [w.key]: _, ...rest } = m; return rest; })} />}
                </td></tr>}
                </Fragment>;
              })}
            </tbody>
          </table>
        </Panel>
      ))}
    </div>
  );
}

/** A tried fix or playbook kept: its edits applied to the working copy as one atomic change (one undo step). */
export function keepEdits(edits: FixEdit[]) {
  store.update((d) => {
    for (const e of edits) {
      if (e.collection === "settings") {
        if (d.settings) {
          (d.settings as unknown as Record<string, unknown>)[e.field] = e.value as unknown;
        }
        continue;
      }
      if (e.collection === "lanes") {
        const ln = (d.lanes ?? []).find((x) => x.id === e.id);
        if (ln) {
          const m = ln.modes?.find((x) => x.default) ?? ln.modes?.[0];
          if (m && (e.field === "transit_days" || e.field === "modes.0.transit_days")) {
            m.transit_days = Number(e.value);
          } else if (m && (e.field === "cost_per_unit" || e.field === "modes.0.cost_per_unit")) {
            m.cost_per_unit = Number(e.value);
          } else if (m && (e.field === "mode" || e.field === "modes.0.mode")) {
            m.mode = String(e.value) as typeof m.mode;
          } else {
            (ln as unknown as Record<string, unknown>)[e.field] = e.value as unknown;
          }
        }
        continue;
      }
      if (e.collection === "location_products") {
        const [loc, prod] = e.id.split("|");
        const list = (d.location_products ??= []);
        let row = list.find((lp) => lp.location === loc && lp.product === prod);
        if (!row && loc && prod) {
          row = {
            location: loc,
            product: prod,
            on_hand: 0,
          } as unknown as NonNullable<Dataset["location_products"]>[number];
          list.push(row);
        }
        if (row) {
          if (e.field === "safety_stock.qty") {
            row.safety_stock = {
              method: "fixed",
              review_period_days: 0,
              distribution: "normal",
              ...(row.safety_stock ?? {}),
              qty: Number(e.value),
            } as typeof row.safety_stock;
          } else {
            (row as unknown as Record<string, unknown>)[e.field] = e.value as unknown;
          }
        }
        continue;
      }
      const rows = (d as unknown as Record<string, Array<Record<string, unknown>>>)[e.collection];
      const row = rows?.find((r) => r.id === e.id);
      if (row) row[e.field] = e.value as unknown;
    }
  });
}

/** What the tried action does to the money at risk, planned again on a copy: before → after, the edits, what it clears
 *  and brings. Keeping it applies the edits as one change (one undo step). */
export function FixOutcome({ f, cur, ro, onKeep, onLeave }: { f: FixResult; cur: string; ro: boolean; onKeep: () => void; onLeave: () => void }) {
  const delta = f.after_total - f.before_total;
  const gone = f.after_item === null || f.after_item === undefined;
  return <div className="stack" style={{ gap: 8 }} role="region" aria-label="What this change does">
    <div className="small muted">Tried on a copy of the plan, planned again: <b>{f.label}</b></div>
    <div className="grid-auto">
      <StatTile label="All problems" value={`${money(f.before_total, cur)} → ${money(f.after_total, cur)}`}
        sub={delta < -0.005 ? `${money(-delta, cur)} less` : delta > 0.005 ? `${money(delta, cur)} more` : "no change"} tone={delta < -0.005 ? "hl" : undefined} />
      <StatTile label="This problem" value={`${money(f.before_item, cur)} → ${gone ? "gone" : money(f.after_item!, cur)}`}
        sub={f.costs !== null && f.costs !== undefined ? `the action costs ${money(f.costs, cur)}` : undefined} />
    </div>
    <ul className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label="The change">
      {f.edits.map((e, i) => <li key={i}><Msg text={e.note} /></li>)}
    </ul>
    {f.cleared.length > 0 && <div className="small">Also clears: {f.cleared.slice(0, 4).map((c, i) => <span key={i}>{i ? "; " : ""}<Msg text={c} /></span>)}{f.cleared.length > 4 ? ` and ${f.cleared.length - 4} more` : ""}</div>}
    {f.opened.length > 0 && <div className="small">Brings: {f.opened.slice(0, 4).map((c, i) => <span key={i}>{i ? "; " : ""}<Msg text={c} /></span>)}{f.opened.length > 4 ? ` and ${f.opened.length - 4} more` : ""}</div>}
    {f.note && <div className="small faint"><Msg text={f.note} /></div>}
    <div className="row wrap" style={{ gap: 8 }}>
      {!ro && f.plan_ok && <button className="btn sm primary" onClick={onKeep}>Keep this change</button>}
      <button className="btn sm" onClick={onLeave}>Leave it</button>
      {ro && <span className="small faint">You can look but not change this company.</span>}
    </div>
  </div>;
}

function Worklist({ res, ds, rev }: { res: TowerResult; ds: Dataset; rev: number }) {
  const [cat, setCat] = useState<string>("all");
  const [owner, setOwner] = useState<string>("all");
  const [status, setStatus] = useState<string>("live");
  const [lateOnly, setLateOnly] = useState(false);
  const [selId, setSelId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const items = res.worklist;
  const nm = namesOf(ds);
  const live = items.filter((w) => w.status === "open" || w.status === "acknowledged");
  const cats = [...new Set(items.map((w) => w.category))].sort();
  const owners = [...new Set([...items.map((w) => w.owner), ...(ds.tower?.owners ?? []).map((o) => o.owner), ds.tower?.default_owner ?? "Unassigned"])].sort();
  const shown = items.filter((w) => (cat === "all" || w.category === cat) && (owner === "all" || w.owner === owner)
    && (status === "all" || (status === "live" ? w.status === "open" || w.status === "acknowledged" : w.status === status))
    && (!lateOnly || w.breached));
  const sel = items.find((w) => w.id === selId) ?? null;

  // one change at a time, each applied to the worklist as it stands when its answer comes: an owner typed and "Seen"
  // clicked straight after are two changes, and the later answer must not put back the list the earlier one started from
  const queue = useRef<Promise<void>>(Promise.resolve());
  const patch = (w: WorkItem, p: Parameters<typeof api.towerItem>[1]) => {
    setErr(null);
    queue.current = queue.current.then(async () => {
      try {
        const u = await api.towerItem(w.id, { ...p, sla_days: (ds.tower?.sla_days ?? {}) as Record<string, number> });
        const cur = store.get().runs.tower;
        const now = cur.data ?? res;
        store.put("tower", { ...now, worklist: now.worklist.map((x) => (x.id === u.id ? { ...u, age_days: x.age_days, breached: x.breached } : x)) },
          cur.data && cur.revision !== null ? cur.revision : rev);
      } catch (e) {
        setErr(String(e));
      }
    });
    return queue.current;
  };

  const byOwner = useMemo(() => {
    const m = new Map<string, { n: number; late: number }>();
    for (const w of live) {
      const x = m.get(w.owner) ?? { n: 0, late: 0 };
      x.n += 1;
      if (w.breached) x.late += 1;
      m.set(w.owner, x);
    }
    return [...m.entries()].sort((a, b) => b[1].n - a[1].n);
  }, [live]);

  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="Open" value={live.filter((w) => w.status === "open").length} sub="not yet picked up" tone="ink" />
        <StatTile label="Acknowledged" value={live.filter((w) => w.status === "acknowledged").length} sub="being worked" />
        <StatTile label="Past SLA" value={live.filter((w) => w.breached).length} tone={live.some((w) => w.breached) ? "hl" : undefined} />
        <StatTile label="Cleared this run" value={res.cleared.length} sub="no longer detected" />
        <StatTile label="Reopened" value={live.filter((w) => w.reopened > 0).length} sub="came back after clearing" />
      </div>
      {err && <div className="banner error"><Badge sev="error">Update failed</Badge>{err}</div>}
      <div className="grid-2" style={{ alignItems: "start" }}>
        <Panel title="Age of open exceptions (planning days)">
          <div className="bar-list">
            {AGE_BINS.map((b) => {
              const n = live.filter((w) => w.age_days >= b.lo && w.age_days <= b.hi).length;
              return (
                <div key={b.label} className="bar-row">
                  <span>{b.label}</span>
                  <div className="bar-track"><div className="bar-fill" style={{ width: `${(n / Math.max(1, live.length)) * 100}%` }} /></div>
                  <span className="num">{n}</span>
                </div>
              );
            })}
          </div>
        </Panel>
        <Panel flush title="By owner">
          <div className="table-wrap" style={{ maxHeight: 220 }}>
            <table className="t">
              <thead><tr><th>Owner</th><th className="num">Open</th><th className="num">Past SLA</th></tr></thead>
              <tbody>
                {byOwner.map(([o, x]) => (
                  <tr key={o} className="clickable" onClick={() => setOwner(o)}>
                    <td>{o}</td><td className="num">{x.n}</td><td className={`num ${x.late ? "neg" : ""}`}>{x.late}</td>
                  </tr>
                ))}
                {byOwner.length === 0 && <tr><td colSpan={3} className="faint">Nothing open.</td></tr>}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
      <div className="row filters" style={{ gap: 10, flexWrap: "wrap" }}>
        <label className="small">Category <select className="select" aria-label="Category" value={cat} onChange={(e) => setCat(e.target.value)} style={{ width: 150 }}>
          <option value="all">All</option>{cats.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label className="small">Owner <select className="select" aria-label="Owner filter" value={owner} onChange={(e) => setOwner(e.target.value)} style={{ width: 210 }}>
          <option value="all">All</option>{owners.map((o) => <option key={o}>{o}</option>)}</select></label>
        <label className="small">Status <select className="select" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} style={{ width: 200 }}>
          <option value="live">Open + acknowledged</option><option value="open">Open</option><option value="acknowledged">Acknowledged</option>
          <option value="resolved">Resolved</option><option value="all">All</option></select></label>
        <label className="small row" style={{ gap: 6 }}><input type="checkbox" checked={lateOnly} onChange={(e) => setLateOnly(e.target.checked)} />Past SLA only</label>
        <span className="spacer" /><span className="faint small" title="Resolved exceptions stay on the worklist; the Status filter hides them unless it is All">
          {/* QA: "18 of 19" beside counters that total 18 read as a missing exception; the rest are hidden by the filters */}
          {shown.length} shown{items.length - shown.length > 0
            ? ` · ${items.length - shown.length} hidden by the filters (${items.filter((w) => w.status === "resolved").length} resolved)`
            : ""}</span>
      </div>
      <datalist id="tower-owners">{owners.map((o) => <option key={o} value={o} />)}</datalist>
      <Panel flush>
        <div className="table-wrap" style={{ maxHeight: 620 }}>
          <table className="t">
            <thead><tr><th>Sev</th><th>Category</th><th>Exception</th><th>Where</th><th>Owner</th><th style={{ width: 150 }}>Age / SLA</th>
              <th>Status</th><th>First seen</th><th /></tr></thead>
            <tbody>
              {shown.map((w) => (
                <tr key={w.id} className={`${sel?.id === w.id ? "selected" : ""} ${w.status === "resolved" ? "dim" : ""}`}>
                  <td><Badge sev={ITEM_SEV[w.severity]} /></td>
                  <td><a href={href(...(CAT_LINK[w.category] ?? ["plan"]))}>{w.category}</a></td>
                  <td><b>{codeLabel(w.code)}</b> <span className="mono faint small">{w.code}</span><div className="small clamp2"><Msg text={w.message} /></div></td>
                  <td className="small">{[w.location && nm.loc(w.location), w.product && nm.prod(w.product)].filter(Boolean).join(" · ") || (w.resource && nm.res(w.resource))}{w.order_id && <div className="faint">{w.order_id}</div>}</td>
                  <td><Edits>
                    <input className="input" list="tower-owners" aria-label={`Owner of ${w.code} ${w.location ?? ""} ${w.product ?? ""}`.trim()} defaultValue={w.owner}
                      key={`${w.id}-${w.owner}`} style={{ height: 28, minWidth: 230 }}
                      onBlur={(e) => { if (e.target.value.trim() !== w.owner) void patch(w, { owner: e.target.value }); }}
                      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
                    {w.owner_source !== "manual" && <div className="faint small">by {w.owner_source === "rule" ? "rule" : "default"}</div>}
                  </Edits></td>
                  <td>
                    <div className="age-bar" title={w.sla_days !== null ? `${w.age_days} of ${w.sla_days} days` : `${w.age_days} days`}>
                      <span style={{ width: `${Math.min(100, (w.age_days / Math.max(1, w.sla_days ?? w.age_days)) * 100)}%` }} className={w.breached ? "late" : ""} />
                    </div>
                    <span className={`small ${w.breached ? "neg-text" : "faint"}`}>{w.age_days} d{w.sla_days !== null ? ` / ${w.sla_days} d` : ""}{w.breached ? " · past SLA" : ""}</span>
                  </td>
                  <td className="nowrap">
                    <span className="small">{w.status}</span>
                    <Edits><div className="row" style={{ gap: 4, marginTop: 3 }}>
                      {w.status === "open" && <button className="btn sm" onClick={() => patch(w, { status: "acknowledged" })} aria-label={`Acknowledge ${w.code} ${w.location ?? ""} ${w.product ?? ""}`.trim()}>Seen</button>}
                      {w.status !== "resolved" && <button className="btn sm" onClick={() => patch(w, { status: "resolved" })} aria-label={`Resolve ${w.code} ${w.location ?? ""} ${w.product ?? ""}`.trim()}>Resolve</button>}
                      {w.status === "resolved" && <button className="btn sm ghost" onClick={() => patch(w, { status: "open" })}>Reopen</button>}
                    </div></Edits>
                  </td>
                  <td className="small nowrap">{day(w.first_seen)}{w.reopened > 0 && <div className="faint">reopened ×{w.reopened}</div>}</td>
                  <td><button className="btn sm ghost" onClick={() => setSelId(sel?.id === w.id ? null : w.id)} aria-label={`Details of ${w.code}`}>{sel?.id === w.id ? "Close" : "Details"}</button></td>
                </tr>
              ))}
              {shown.length === 0 && <tr><td colSpan={9} className="faint" style={{ padding: 16 }}>No exceptions match these filters.</td></tr>}
            </tbody>
          </table>
        </div>
      </Panel>
      {sel && <ItemDetail w={sel} onNote={(note) => patch(sel, { note })} />}
      {res.cleared.length > 0 && (
        <Panel flush title={`Cleared by this refresh (${res.cleared.length})`}>
          <div className="table-wrap" style={{ maxHeight: 240 }}>
            <table className="t">
              <thead><tr><th>Exception</th><th>Where</th><th>Owner</th><th className="num">Was open</th></tr></thead>
              <tbody>{res.cleared.map((w) => (
                <tr key={w.id}><td><b>{codeLabel(w.code)}</b> <span className="mono faint small">{w.code}</span> <span className="small"><Msg text={w.message} /></span></td>
                  <td className="small">{[w.location, w.product].filter(Boolean).join(" · ") || w.resource}</td><td>{w.owner}</td><td className="num">{w.age_days} d</td></tr>
              ))}</tbody>
            </table>
          </div>
        </Panel>
      )}
      <Reading formula="age = planning start − first seen (planning days, so it follows the roll-forward); past SLA when age > the category's SLA. An exception not detected by a refresh is cleared; if it comes back it reopens with a fresh age."
        soWhat="Owners come from the first matching rule unless someone assigns the item by hand; a hand assignment sticks across refreshes. Resolving an item still detected keeps it resolved for today — it reopens at the next planning date if the cause is still there." />
    </div>
  );
}

function ItemDetail({ w, onNote }: { w: WorkItem; onNote: (note: string) => void }) {
  const [hist, setHist] = useState<WorkItemEntry[] | null>(null);
  const [note, setNote] = useState(w.note);
  useEffect(() => {
    setNote(w.note);
    api.towerHistory(w.id).then(setHist).catch(() => setHist([]));
  }, [w.id, w.note, w.status, w.owner]);
  return (
    <div className="grid-2" style={{ alignItems: "start" }}>
      <Panel title={`${codeLabel(w.code)} · ${[w.location, w.product].filter(Boolean).join(" · ") || w.resource || ""}`}>
        <p style={{ marginTop: 0 }}><Msg text={w.message} /></p>
        <div className="small faint" style={{ marginBottom: 8 }}>
          {w.date && <>Date {day(w.date)} · </>}{w.qty !== null && <>qty {qty(w.qty)} · </>}first seen {day(w.first_seen)} · last seen {day(w.last_seen)}
        </div>
        <label className="small" htmlFor="wl-note">Note</label>
        <textarea id="wl-note" className="input" style={{ height: 70, padding: 8 }} value={note} onChange={(e) => setNote(e.target.value)} />
        <div className="row" style={{ marginTop: 8 }}><button className="btn" disabled={note === w.note} onClick={() => onNote(note)}>Save note</button></div>
      </Panel>
      <Panel flush title="History">
        <div className="table-wrap" style={{ maxHeight: 240 }}>
          <table className="t">
            <thead><tr><th>Planning date</th><th>Action</th><th>Detail</th></tr></thead>
            <tbody>{(hist ?? []).map((h, i) => <tr key={i}><td className="nowrap">{day(h.at)}</td><td>{h.action}</td><td className="small">{h.detail}</td></tr>)}</tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function Quality({ res }: { res: TowerResult }) {
  const total = res.data_quality.reduce((a, r) => a + r.count, 0);
  return (
    <div className="stack">
      <div className="banner info">
        <Badge sev="info">Kept apart</Badge>
        <span>Master-data defects go to data owners, not into planner worklists (S/4 guide §8.6).</span>
        <a className="btn sm primary" href={href("setup", "hygiene")} style={{ marginLeft: "auto" }}>
          Open Master Data Hygiene & Auto-Repair
        </a>
      </div>
      {total === 0 ? <Panel><Empty title="No data-quality findings"><p>Every readiness check passes.</p></Empty></Panel> : (
        <Panel flush title={`${total} findings by rule`}>
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Sev</th><th>Rule</th><th>What</th><th className="num">Count</th><th>Examples</th></tr></thead>
              <tbody>{res.data_quality.map((r) => (
                <tr key={r.code}>
                  <td><Badge sev={r.severity === "error" ? "error" : r.severity === "warning" ? "warning" : "info"} /></td>
                  <td><a className="mono small" href={href("readiness")}>{r.code}</a></td><td>{r.title}</td>
                  <td className="num">{r.count}</td><td className="small faint">{r.examples.join(" · ")}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </Panel>
      )}
    </div>
  );
}

function Settings({ ds }: { ds: Dataset }) {
  return (
    <div className="grid-2" style={{ alignItems: "start" }}>
      <Panel title="Owners, SLA and KPI targets">
        <SchemaForm defName="TowerSettings" value={(ds.tower ?? {}) as unknown as Obj}
          onChange={(next) => store.update((d) => { d.tower = next as unknown as Dataset["tower"]; })} />
      </Panel>
      <Reading formula="Owner rules are tried in order; the first whose categories, locations, products and families all match (empty = any) owns the exception. Categories: coverage, capacity, inventory, orders, delivery, demand, payables, receivables."
        soWhat="Targets are graded with a band: within 5 points of a ratio target (or 25 % of another) is ‘near target’. KPIs with no data are not graded." />
    </div>
  );
}
