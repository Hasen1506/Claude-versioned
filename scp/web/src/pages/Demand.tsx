// 03 · Demand planning (IBP Demand analogue): statistical forecast competition per series, cleansing,
// segmentation, events, NPI, consensus overrides, and release as forecast demand for supply planning.
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { Dataset, DemandEvent, ForecastModels, ForecastPoint, ForecastResult, ForecastSeries } from "../api/types";
import { BucketChart, type Mark, type Span } from "../components/charts";
import { HistoryCleanPanel } from "../components/HistoryCleanPanel";
import { ImportPanel } from "../components/Import";
import { PromoStudio } from "../components/PromoStudio";
import { DemandPlan } from "./DemandPlan";
import { DemandIntelligence } from "./DemandIntelligence";
import { ValueAddView } from "./DemandValueAdd";
import {
  Badge, cols, Edits, Empty, Panel, Provenance, Reading, RunButton, SectionBand, SolverIO, StageHeader, StaleMark, StatTile, Tabs, Term,
  MoreRows, ROW_LIMIT,
} from "../components/ui";
import { auditHistoryQuality } from "../lib/dataClean";
import { day, pct, plural, qty } from "../lib/format";
import { highEnd, overEvery } from "../lib/safe";
import { Loc, namesOf, Prod, useNames } from "../lib/names";
import { go, href } from "../lib/router";
import { SchemaForm, type Obj } from "../schema/SchemaForm";
import { isStale, store, useReadOnly, useStore } from "../state/store";

type View = "plan" | "overview" | "intelligence" | "series" | "consensus" | "value" | "settings";

const PATTERN_HELP: Record<string, string> = {
  smooth: "Regular demand, low size variation",
  erratic: "Regular timing, sizes vary a lot",
  intermittent: "Many zero periods, steady sizes",
  lumpy: "Many zero periods and variable sizes",
  none: "No history",
};

export function Demand({ route }: { route: string[] }) {
  const run = useStore((s) => s.runs.forecast);
  const fc = run.data;
  const stale = useStore((s) => isStale(s, "forecast"));
  const blocking = useStore((s) => s.validation?.blocking ?? false);
  const outdated = useStore((s) => (s.validation?.issues ?? []).some((i) => i.code === "FORECAST_INPUTS_CHANGED"));
  const ds = useStore((s) => s.dataset)!;
  const view = ((route[1] as View) || "plan") as View;
  const [released, setReleased] = useState<ReleaseInfo | null>(null);
  const [releaseErr, setReleaseErr] = useState<string | null>(null);
  const [releaseCancelled, setReleaseCancelled] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [autoRecalc, setAutoRecalc] = useState(true);
  const [releasing, setReleasing] = useState(false);
  const [tool, setTool] = useState<"none" | "upload" | "clean" | "promo">("none");
  const quality = useMemo(() => auditHistoryQuality(ds), [ds]);

  // the same rule the release follows: forecast of the released series inside the forecast window is replaced
  const releasePreview = useMemo(() => {
    const sum = (rows: { qty?: number }[]) => Math.round(rows.reduce((t, d) => t + Number(d.qty || 0), 0));
    const demand = ds.demand ?? [];
    const mto = new Set((ds.location_products ?? []).filter((lp) => lp.strategy === "MTO").map((lp) => `${lp.location}|${lp.product}`));
    const series = fc?.series ?? [];
    const released = new Set(series.filter((s) => !mto.has(s.key)).map((s) => s.key));
    const from = ds.settings?.planning_start ?? "";
    const to = series[0]?.forecast.at(-1)?.end ?? "";
    const forecasts = demand.filter((d) => d.kind === "forecast");
    const replaced = forecasts.filter((d) => {
      const key = `${d.location}|${d.product}`;
      const inWindow = d.date >= from && d.date <= to;
      if (released.has(key) || mto.has(key)) return Boolean(d.released) || inWindow;
      return Boolean(d.released);
    });
    const typed = replaced.filter((d) => !d.released);
    const currentPir = sum(forecasts);
    const added = Math.round(series.filter((s) => released.has(s.key)).reduce((t, s) => t + s.forecast.reduce((a, p) => a + p.released_qty, 0), 0));
    const nextPir = currentPir - sum(replaced) + added;
    const delta = nextPir - currentPir;
    return {
      currentPir,
      currentSo: sum(demand.filter((d) => d.kind === "sales_order")),
      nextPir,
      delta,
      deltaPct: currentPir > 0 ? delta / currentPir : null,
      seriesCount: released.size,
      skippedMto: series.length - released.size,
      typed: typed.map((d) => `${d.location}|${d.product}`),
      typedQty: sum(typed),
    };
  }, [ds.demand, ds.location_products, ds.settings, fc]);

  const confirmRelease = async () => {
    setReleasing(true);
    setReleaseErr(null);
    setReleaseCancelled(false);
    try {
      const r = await api.release(ds);
      store.replace(r.dataset, ds);
      setPreviewOpen(false);
      setReleased({ ...r.release, at: new Date().toLocaleTimeString("en-GB"), autoRecalc });
      if (autoRecalc) {
        void store.planAll();
      } else {
        void store.run("forecast");
      }
    } catch (e) {
      setReleaseErr(`Forecast release failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setReleasing(false);
    }
  };

  const head = (
    <StageHeader title="Demand forecast" kicker={view === "plan" ? "What customers will order, week by week: the demand the supply plan works to. Type it in, upload it, or forecast it from past sales."
      : "A forecast of what customers will order, from past sales. Review the numbers, then release them as PIRs when ready."}
      how={<>For each location and product the engine backtests a set of forecasting models on past sales and keeps the best
        (lowest <Term t="WAPE" />). History is first cleansed of promotions and outliers, and weeks out of stock are read as the demand they turned away; demand events lift the forecast, new products
        borrow a similar product's history, and consensus overrides adjust it. Releasing the forecast writes it into
        your demand data as PIR records (undoable with Ctrl+Z).</>}
      answer={view !== "plan" && fc?.ok && fc.series.length > 0 && fc.summary && <>Customers are expected to order {qty(Math.round(fc.summary.total_final))} units over the next {plural(fc.periods.length, fc.period)},
        across {plural(fc.summary.series, "product and place", "products and places")}{fc.summary.total_high > fc.summary.total_final + 0.5
          ? <>, up to {qty(Math.round(fc.summary.total_high))} at the high end ({highEnd(ds)}, which about one period in {overEvery(ds)} goes over)</> : null}.{fc.summary.wape !== null && <> Tested on past sales it misses by about {pct(fc.summary.wape, 0)}
        {fc.summary.bias !== null && Math.abs(fc.summary.bias) >= 0.05 ? <> and runs {fc.summary.bias > 0 ? "high" : "low"} by {pct(Math.abs(fc.summary.bias), 0)}</> : null}.</>}</>}
      right={view === "plan" ? (
        <button type="button" className="btn primary" onClick={() => go("demand", "overview")} data-testid="demand-goto-forecast-btn">
          Review Forecast &amp; Release PIRs →
        </button>
      ) : <>
      {fc && <Provenance kind="solved" at={run.at} stale={stale} />}
      <RunButton running={run.running} has={!!fc} onClick={() => store.run("forecast")} disabled={blocking} />
      <Edits><button className="btn primary" onClick={() => { setReleaseCancelled(false); setPreviewOpen(true); }} disabled={!fc || !fc.ok || !fc.series.length || stale || releasing || run.running}
        data-testid="release-pirs-btn"
        title={stale ? "Recalculate first: the data changed" : "Preview the volume change and release this consensus forecast as PIRs for MRP netting."}>
        {releasing ? "Releasing PIRs…" : "Release consensus as PIRs"}
      </button></Edits></>} />
  );
  const tabs = <Tabs<View> value={view} onChange={(v) => go("demand", v)} tabs={[
    { id: "plan", label: "Demand plan (PIRs & SO)" },
    { id: "overview", label: "Forecast" },
    { id: "intelligence", label: "Demand intelligence" },
    // REFRESH-01: the tabs stay while the forecast is being calculated (after a reload it is calculated again)
    ...(fc?.ok && fc.series.length ? [{ id: "series" as View, label: "Series workbench", count: fc.series.length }, { id: "consensus" as View, label: "Consensus grid" }]
      : run.running && (view === "series" || view === "consensus") ? [{ id: "series" as View, label: "Series workbench" }, { id: "consensus" as View, label: "Consensus grid" }] : []),
    { id: "value", label: "Value add" },
    { id: "settings", label: "Forecast settings" },
  ]} />;
  const notYet = <>
    {releaseCancelled && (
      <div className="banner info" role="status" data-testid="pir-cancel-notice">
        <span><b>PIR release cancelled</b> — your existing demand plan ({qty(releasePreview.currentPir)} forecast units) was kept unchanged.</span>
        <span className="spacer" />
        <button type="button" className="btn sm ghost" onClick={() => setReleaseCancelled(false)} aria-label="Dismiss">✕</button>
      </div>
    )}
    {outdated && !released && <div className="banner warning" role="status">
      <span><b>Not released as PIRs yet:</b> a demand event, new-product rule, override or forecast setting changed after the forecast was
        last released. Recalculate the forecast and press <i>Release consensus as PIRs</i>.</span>
      {view === "plan" && <><span className="spacer" /><button className="btn sm" onClick={() => go("demand", "overview")}>Open the forecast</button></>}
    </div>}
  </>;
  const dataBar = view === "overview" && (
    <div className="demand-data-bar" data-testid="demand-data-bar">
      <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
        <span className="small"><b>Sales history</b></span>
        <Badge sev={quality.totalRows === 0 ? "warning" : quality.healthScore >= 90 ? "ok" : quality.healthScore >= 70 ? "warning" : "error"}>
          {quality.totalRows === 0 ? "No history loaded" : `Health ${quality.healthScore}/100`}
        </Badge>
        {quality.totalRows > 0 && (
          <span className="faint small">
            {qty(quality.totalRows)} rows · {quality.seriesCount} series
            {quality.missingCount > 0 ? ` · ${quality.missingCount} missing` : ""}
            {quality.outlierCount > 0 ? ` · ${quality.outlierCount} outliers` : ""}
            {quality.stockoutCount > 0 ? ` · ${quality.stockoutCount} stockouts` : ""}
            {quality.duplicateCount > 0 ? ` · ${quality.duplicateCount} duplicates` : ""}
          </span>
        )}
      </div>
      <div className="row wrap" style={{ gap: 6 }}>
        <Edits>
          <button
            className={`btn sm ${tool === "promo" ? "primary" : ""}`}
            onClick={() => setTool((t) => (t === "promo" ? "none" : "promo"))}
            data-testid="demand-promo-studio-btn"
          >
            {tool === "promo" ? "Hide promo studio" : "+ Multi-store promo"}
          </button>
          <button
            className={`btn sm ${tool === "upload" ? "primary" : ""}`}
            onClick={() => setTool((t) => (t === "upload" ? "none" : "upload"))}
            data-testid="demand-upload-history-btn"
          >
            {tool === "upload" ? "Hide upload" : "Upload history"}
          </button>
          {quality.totalRows > 0 && (
            <button
              className={`btn sm ${tool === "clean" ? "primary" : ""}`}
              onClick={() => setTool((t) => (t === "clean" ? "none" : "clean"))}
              data-testid="demand-clean-history-btn"
            >
              {tool === "clean" ? "Hide cleaning" : "Clean history"}
            </button>
          )}
        </Edits>
      </div>
    </div>
  );
  const dataDrawer = view === "overview" && tool !== "none" && (
    <div style={{ marginBottom: 14 }}>
      {tool === "promo" && <PromoStudio ds={ds} fc={fc} onClose={() => setTool("none")} />}
      {tool === "upload" && <ImportPanel ds={ds} ckey="history" onClose={() => setTool("none")} />}
      {tool === "clean" && <HistoryCleanPanel ds={ds} onClose={() => setTool("none")} />}
    </div>
  );
  const releaseErrBanner = releaseErr && (
    <div className="banner error" role="alert">
      <span>{releaseErr}</span>
      <span className="spacer" />
      <button className="btn sm ghost" onClick={() => setReleaseErr(null)} aria-label="Dismiss">✕</button>
    </div>
  );
  const previewModal = previewOpen && (
    <div
      className="pir-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pir-modal-title"
      data-testid="pir-release-modal"
      onClick={() => { if (!releasing) { setPreviewOpen(false); setReleaseCancelled(true); } }}
    >
      <div className="pir-modal" onClick={(e) => e.stopPropagation()}>
        <div className="pir-modal-head">
          <div>
            <div className="small faint">Stage 2 → Stage 6 Handoff</div>
            <h3 id="pir-modal-title" style={{ margin: "2px 0 0" }}>Release Consensus Forecast as PIRs?</h3>
          </div>
          <button
            type="button"
            className="btn sm ghost"
            disabled={releasing}
            onClick={() => { setPreviewOpen(false); setReleaseCancelled(true); }}
            aria-label="Close dialog"
          >
            ✕
          </button>
        </div>
        <p className="small muted" style={{ margin: "0 0 12px" }}>
          This replaces the <b>forecast (PIR)</b> records of <b>{releasePreview.seriesCount}</b> series with your consensus forecast. Forecast
          typed for other products and places stays. Existing firm customer sales orders ({qty(releasePreview.currentSo)} units) stay untouched. You can undo anytime with <kbd>Ctrl+Z</kbd>.
        </p>
        <div className="pir-delta-grid">
          <div className="pir-delta-cell">
            <span className="faint small">Current PIR plan</span>
            <strong className="num">{qty(releasePreview.currentPir)} units</strong>
          </div>
          <div className="pir-delta-cell">
            <span className="faint small">New consensus PIRs</span>
            <strong className="num">{qty(releasePreview.nextPir)} units</strong>
          </div>
          <div className={`pir-delta-cell ${Math.abs(releasePreview.deltaPct ?? 0) >= 0.2 ? "is-warn" : ""}`}>
            <span className="faint small">Volume change</span>
            <strong className="num">
              {releasePreview.delta >= 0 ? "+" : ""}{qty(releasePreview.delta)}
              {releasePreview.deltaPct !== null && ` (${releasePreview.delta >= 0 ? "+" : ""}${Math.round(releasePreview.deltaPct * 100)}%)`}
            </strong>
          </div>
        </div>
        {Math.abs(releasePreview.deltaPct ?? 0) >= 0.25 && (
          <div className="banner warning" style={{ margin: "12px 0 0" }}>
            <span>
              <b>Large demand shift ({releasePreview.delta >= 0 ? "+" : ""}{Math.round((releasePreview.deltaPct ?? 0) * 100)}%):</b>{" "}
              releasing this will materially change MRP planned orders, machine load, and purchasing requirements.
            </span>
          </div>
        )}
        {releasePreview.typed.length > 0 && (
          <div className="banner warning" style={{ margin: "12px 0 0" }} data-testid="pir-typed-replaced">
            <span>
              <b>Typed forecast is replaced:</b> {qty(releasePreview.typedQty)} units typed for{" "}
              {[...new Set(releasePreview.typed)].map((k) => { const [l, p] = k.split("|"); return `${namesOf(ds).prod(p)} at ${namesOf(ds).loc(l)}`; }).join(", ")}.
              To keep a typed number, enter it as an override in the consensus grid instead.
            </span>
          </div>
        )}
        {releasePreview.skippedMto > 0 && (
          <p className="faint small" style={{ margin: "10px 0 0" }}>
            Note: {releasePreview.skippedMto} Make-to-Order (MTO) series will be skipped automatically so only customer orders drive them.
          </p>
        )}
        <label className="pir-recalc-check">
          <input
            type="checkbox"
            checked={autoRecalc}
            onChange={(e) => setAutoRecalc(e.target.checked)}
            data-testid="pir-auto-recalc-check"
          />
          <span>Automatically recalculate <b>Supply Plan (MRP)</b>, <b>Capacity</b> &amp; <b>Buying</b> right after release</span>
        </label>
        <div className="pir-modal-actions">
          <button
            type="button"
            className="btn"
            disabled={releasing}
            data-testid="pir-cancel-btn"
            onClick={() => { setPreviewOpen(false); setReleaseCancelled(true); }}
          >
            Cancel (keep current demand)
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={releasing}
            data-testid="pir-confirm-btn"
            onClick={confirmRelease}
          >
            {releasing ? "Releasing…" : autoRecalc ? "Release & Recalculate Plan" : "Release PIRs Only"}
          </button>
        </div>
      </div>
    </div>
  );
  const body = (children: React.ReactNode) => <div>{head}<div className="content">{tabs}{notYet}{releaseErrBanner}{dataBar}{dataDrawer}{children}</div>{previewModal}</div>;
  if (view === "plan") return body(<>{released && <ReleaseBanner info={released} ds={ds} onClose={() => setReleased(null)} />}<DemandPlan ds={ds} /></>);
  if (view === "intelligence") return body(<DemandIntelligence ds={ds} />);
  if (view === "value") return body(<ValueAddView ds={ds} />);

  if (run.error) return body(<div className="banner error"><Badge sev="error">Forecast failed</Badge>{run.error}</div>);
  if (!fc && run.running) return body(<div className="banner info" role="status">Calculating the forecast…</div>);
  if (!fc || (fc.ok && fc.series.length === 0)) {
    return body(<div className="stack">
      <SolverIO answers="How much each customer or location will want, per week or month, with a range and a reason for every number."
        from="Sales history, demand events, NPI rules, consensus overrides, forecast settings."
        feeds="Forecast demand (PIRs) for supply planning, and forecast-error σ for safety stock." />
      <Panel><Empty title={blocking ? "Fix blocking readiness issues first" : (ds.history?.length ?? 0) === 0 ? "No sales history yet" : "No forecast yet"}>
        {blocking ? <a className="btn" href={href("readiness")}>Open readiness</a>
          : (ds.history?.length ?? 0) === 0 ? <><p>A forecast needs past sales: one row per place, product, date and quantity sold. Upload a CSV or Excel sheet right here, or skip the forecast and <a href={href("demand", "plan")}>enter the demand plan directly</a>.</p>
            <button className="btn primary" onClick={() => setTool("upload")}>Upload sales history (CSV / Excel)</button></>
          : <p>Run the forecast to see every series' leaderboard, cleansed history, forecast range and consensus grid.</p>}
      </Empty></Panel>
      <ForecastSettingsPanel ds={ds} />
    </div>);
  }
  if (!fc.ok) return body(<div className="banner error"><Badge sev="error">Not forecast</Badge>The dataset has blocking readiness issues. <a href={href("readiness")}>Review them</a>.</div>);

  return body(<>
    {stale && <StaleMark what="forecast" onRerun={() => store.run("forecast")} busy={run.running} />}
    {released && <ReleaseBanner info={released} ds={ds} onClose={() => setReleased(null)} />}
    {view === "overview" && <Overview fc={fc} />}
    {view === "series" && <Workbench fc={fc} sel={route[2]} />}
    {view === "consensus" && <Consensus fc={fc} ds={ds} />}
    {view === "settings" && <div className="stack"><ForecastSettingsPanel ds={ds} /><FoundationPanel fc={fc} /></div>}
  </>);
}

// ------------------------------------------------------------------------------------------------
interface ReleaseInfo {
  records: number; series: number; replaced: number; at: string; autoRecalc?: boolean; dropped?: { location: string; product: string }[];
  made_to_order?: { location: string; product: string }[];
  typed_replaced?: { location: string; product: string; records: number; qty: number }[];
  cv_suggestions: { location: string; product: string; current: number | null; suggested: number }[];
}

function ReleaseBanner({ info, ds, onClose }: { info: ReleaseInfo; ds: Dataset; onClose: () => void }) {
  const nm = useNames();
  const gone = info.dropped ?? [];
  const mto = info.made_to_order ?? [];
  const typed = info.typed_replaced ?? [];
  const apply = () => store.update((d) => {
    for (const c of info.cv_suggestions) {
      const lp = d.location_products?.find((x) => x.location === c.location && x.product === c.product);
      if (lp?.safety_stock) lp.safety_stock.demand_cv = c.suggested;
    }
  });
  const applicable = info.cv_suggestions.filter((c) => ds.location_products?.some((x) => x.location === c.location && x.product === c.product));
  return (
    <div className="banner ok" data-testid="pir-released-banner">
      <Badge sev="ok">Released</Badge>
      <span>{info.records} forecast PIR records for {info.series} series written at {info.at} (replaced {info.replaced}).
        {gone.length > 0 && <> Removed older forecast for {gone.map((g) => `${nm.prod(g.product)} at ${nm.loc(g.location)}`).join(", ")}.</>}
        {typed.length > 0 && <> Replaced typed forecast: {typed.map((t) => `${qty(t.qty)} of ${nm.prod(t.product)} at ${nm.loc(t.location)}`).join(", ")}.</>}
        {mto.length > 0 && <> Skipped MTO: {mto.map((g) => `${nm.prod(g.product)} at ${nm.loc(g.location)}`).join(", ")}.</>}
        {" "}{info.autoRecalc ? "Recalculating Supply Plan, Capacity & Buying now." : "Supply plan is stale — click Plan everything or open Supply Plan."}</span>
      <span className="spacer" />
      {applicable.length > 0 && <Edits><button className="btn sm" onClick={apply}>Size safety stock from error ({applicable.length})</button></Edits>}
      <a className="btn sm primary" href={href("plan")} data-testid="pir-open-supply-plan">Open Supply Plan →</a>
      <button className="btn sm ghost" onClick={onClose} aria-label="Dismiss">✕</button>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function Overview({ fc }: { fc: ForecastResult }) {
  const s = fc.summary;
  const [cell, setCell] = useState<string | null>(null);
  const seriesPanelRef = useRef<HTMLDivElement>(null);
  const matrix = useMemo(() => {
    const m = new Map<string, number>();
    fc.series.forEach((x) => m.set(`${x.segment.abc}${x.segment.xyz}`, (m.get(`${x.segment.abc}${x.segment.xyz}`) ?? 0) + 1));
    return m;
  }, [fc]);
  const champions = Object.entries(s.champions).sort((a, b) => b[1] - a[1]);
  const maxC = Math.max(1, ...champions.map(([, v]) => v));
  const label = (id: string) => fc.series.find((x) => x.champion === id)?.champion_label ?? (id === "npi" ? "NPI curve" : id === "average" ? "Average (short history)" : id);
  const filtered = cell ? fc.series.filter((x) => `${x.segment.abc}${x.segment.xyz}` === cell) : fc.series;
  const pickCell = (k: string) => {
    const next = cell === k ? null : k;
    setCell(next);
    if (next) requestAnimationFrame(() => seriesPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
  };
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="Series" value={s.series} sub={`${fc.periods.length} ${fc.period}s ahead`} />
        <StatTile label="Backtest WAPE" value={pct(s.wape)} sub="volume-weighted, champions" />
        <StatTile label="Bias" value={pct(s.bias)} sub={s.bias !== null && s.bias > 0 ? "over-forecast" : "under-forecast"} />
        <StatTile label="Value added vs naïve" value={s.fva === null ? "—" : `${(s.fva * 100).toFixed(1)} pts`} sub="WAPE points saved" />
        <StatTile label="Forecast volume" value={qty(s.total_final)} sub="units in horizon (released)" />
      </div>
      <p className="small muted" style={{ margin: "0 2px" }}>
        {s.fva !== null && s.fva > 0
          ? <><b>Model lift:</b> Champion models beat a naïve baseline by <b>{(s.fva * 100).toFixed(1)} WAPE points</b> across rolling backtests.</>
          : s.fva === null
            ? <><b>Backtest note:</b> Add more history periods to measure model value-added against a naïve forecast.</>
            : <><b>Backtest note:</b> Statistical models did not beat a naïve baseline on this history — review outliers or apply consensus overrides.</>}
      </p>
      <div className="grid-2">
        <Panel title="ABC × XYZ segmentation">
          <div className="row" style={{ alignItems: "flex-start", gap: 18, flexWrap: "wrap" }}>
            <div className="matrix" style={{ gridTemplateColumns: "44px repeat(3, 64px)" }} role="grid" aria-label="ABC XYZ matrix">
              <div className="h" />{["X", "Y", "Z"].map((x) => <div key={x} className="h">{x}</div>)}
              {["A", "B", "C"].map((a) => (
                <Fragment key={a}>
                  <div className="h">{a}</div>
                  {["X", "Y", "Z"].map((x) => {
                    const k = `${a}${x}`;
                    const n = matrix.get(k) ?? 0;
                    return (
                      <div key={k} role="gridcell" onClick={() => n && pickCell(k)}
                        style={{ cursor: n ? "pointer" : "default", background: cell === k ? "var(--hl)" : n ? "var(--surface)" : "var(--surface-2)",
                          color: cell === k ? "var(--on-hl)" : n ? "var(--text)" : "var(--text-3)" }}>{n || "·"}</div>
                    );
                  })}
                </Fragment>
              ))}
            </div>
            <div className="small muted" style={{ maxWidth: 320 }}>
              <b>ABC</b> ranks series by revenue share (A = top 80 %). <b>XYZ</b> ranks by forecast-error CV (X &lt; 0.5 &lt; Y &lt; 1.0 &lt; Z).
              Together they set the suggested service level: AX items get 98 %, CZ items 90 %. <b>Click any cell to filter the table below ↓</b>
            </div>
          </div>
        </Panel>
        <Panel
          title="Champion models (19-model competition)"
          actions={
            <span className="faint small">
              {fc.series.filter((x) => {
                const c = x.leaderboard.find((m) => m.model === x.champion);
                return c?.family === "ml" || c?.family === "ensemble";
              }).length}/{fc.series.length} ML &amp; Ensemble wins
            </span>
          }
        >
          <div className="bar-list">
            {champions.map(([id, n]) => {
              const fam = fc.series.find((x) => x.champion === id)?.leaderboard.find((m) => m.model === id)?.family ?? "statistical";
              const famTag = fam === "ml" ? "ML" : fam === "ensemble" ? "Ensemble" : fam === "intermittent" ? "Intermittent" : "Stat";
              return (
                <div key={id} className="bar-row" style={{ gridTemplateColumns: "minmax(185px, 230px) 1fr 68px" }}>
                  <span className="small" title={label(id)} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", display: "flex", alignItems: "center", gap: 6 }}>
                    <span className={`ml-fam-tag fam-${famTag.toLowerCase()}`}>{famTag}</span>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{label(id)}</span>
                  </span>
                  <div className="bar-track"><div className="bar-fill" style={{ width: `${(n / maxC) * 100}%` }} /></div>
                  <span className="num small">{n} series</span>
                </div>
              );
            })}
          </div>
          <div className="small muted" style={{ marginTop: 8 }}>
            Competes <b>3 ML</b> (GBDT, Random Forest, Ridge Lag), <b>2 Ensembles</b> (CV-Stacked Meta, average of the smoothing models), <b>11 Statistical</b> (SARIMA, Theta, STL-ETS, HW Mult/Add, Holt, Causal, SES, MA, Naive), and <b>3 Intermittent</b> (Croston, SBA, TSB).
            {" "}Demand patterns: {Object.entries(s.patterns).map(([p, n]) => `${n} ${p}`).join(" · ")}.
          </div>
        </Panel>
      </div>
      <div ref={seriesPanelRef}>
        <Panel flush title={<h3>{cell ? `Series in ${cell} (${filtered.length})` : "All series"}</h3>} actions={cell && <button className="btn sm" onClick={() => setCell(null)}>Clear filter</button>}>
          <SeriesTable series={filtered} />
        </Panel>
      </div>
    </div>
  );
}

function FoundationPanel({ fc }: { fc: ForecastResult }) {
  const f = fc.foundation;
  const [models, setModels] = useState<ForecastModels | null>(null);
  useEffect(() => { api.forecastModels().then(setModels).catch(() => setModels(null)); }, []);
  const st = models?.foundation ?? f;
  return (
    <Panel title="Foundation model: Google TimesFM" actions={
      st.available ? <Badge sev="ok">Loaded</Badge> : st.enabled ? <Badge sev="warning">Enabled, not loaded</Badge> : <Badge>Off</Badge>}>
      <div className="small" style={{ maxWidth: 900 }}>
        <p style={{ marginTop: 0 }}>TimesFM is a pretrained time-series transformer that forecasts zero-shot. Here it is one more candidate in
          the competition, scored on the same backtest, so it only becomes a series' champion where it measurably beats the statistical
          models. It runs on the engine host, never in the browser.</p>
        <p className="muted" style={{ marginBottom: 0 }}><b>Status:</b> {st.detail.replace(/\.$/, "")}{st.license && <> · licence {st.license}</>}.
          {" "}TimesFM 2.5 weights are Apache-2.0; TimesFM 3.0 weights are non-commercial and refused by default.</p>
      </div>
    </Panel>
  );
}

function SeriesTable({ series }: { series: ForecastSeries[] }) {
  return (
    <div className="table-wrap" style={{ maxHeight: 460 }}>
      <table className="t nowrap">
        <thead><tr><th>Location</th><th>Product</th><th>ABC</th><th>XYZ</th><th>Pattern</th><th>Champion</th>
          <th className="num">WAPE</th><th className="num">Bias</th><th className="num">Value added</th><th className="num">Next 4 periods</th></tr></thead>
        <tbody>
          {series.slice(0, ROW_LIMIT).map((s) => {
            const champ = s.leaderboard.find((m) => m.model === s.champion);
            const next = s.forecast.slice(0, 4).reduce((a, p) => a + p.final, 0);
            return (
              <tr key={s.key} className="clickable" onClick={() => go("demand", "series", s.key)}>
                <td><Loc id={s.location} /></td><td><b><Prod id={s.product} /></b></td>
                <td><Badge>{s.segment.abc}</Badge></td><td><Badge>{s.segment.xyz}</Badge></td>
                <td title={PATTERN_HELP[s.segment.pattern]}>{s.segment.pattern}{s.segment.lifecycle !== "mature" && <> · <span className="faint">{s.segment.lifecycle}</span></>}</td>
                <td>{s.champion_label}</td>
                <td className="num">{pct(champ?.wape)}</td>
                <td className="num">{pct(champ?.bias)}</td>
                <td className="num">{s.fva === null ? "—" : `${(s.fva * 100).toFixed(1)} pts`}</td>
                <td className="num">{qty(next)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <MoreRows shown={ROW_LIMIT} total={series.length} what="series" how="Click a cell of the matrix to narrow it, or find one in the series workbench." />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function Workbench({ fc, sel }: { fc: ForecastResult; sel?: string }) {
  const [q, setQ] = useState("");
  const current = fc.series.find((s) => s.key === sel) ?? fc.series[0];
  const list = fc.series.filter((s) => !q || `${s.location} ${s.product}`.toLowerCase().includes(q.toLowerCase()));
  if (!current) return <Panel><Empty title="No series to forecast" /></Panel>;
  return (
    <div className="split series-workbench-split" style={cols("minmax(220px, 270px) minmax(0, 1fr)")}>
      <div className="series-sidebar">
        <Panel flush title={<input className="input" placeholder="Filter series…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter series" />}>
          <div className="table-wrap" style={{ maxHeight: "calc(100vh - 220px)" }}>
            <table className="t">
              <tbody>
                {list.slice(0, ROW_LIMIT).map((s) => (
                  <tr key={s.key} className={`clickable ${s.key === current.key ? "selected" : ""}`} onClick={() => go("demand", "series", s.key)}>
                    <td><b><Prod id={s.product} /></b><div className="faint small"><Loc id={s.location} /></div></td>
                    <td className="num"><Badge>{s.segment.abc}{s.segment.xyz}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <MoreRows shown={ROW_LIMIT} total={list.length} what="series" how="Type in the filter to find one." />
          </div>
        </Panel>
      </div>
      <SeriesDetail s={current} fc={fc} />
    </div>
  );
}

type SeriesSubTab = "periods" | "events" | "models" | "drivers";

function SeriesDetail({ s, fc: _fc }: { s: ForecastSeries; fc: ForecastResult }) {
  const intervalSetting = useStore((x) => x.dataset?.forecasting?.interval);
  const [subTab, setSubTab] = useState<SeriesSubTab>("periods");
  const [famFilter, setFamFilter] = useState<"all" | "ml" | "statistical" | "ensemble" | "intermittent">("all");
  const hist = s.history;
  const fut = s.forecast;
  const short = (l: string) => l.replace(/^W\d+ /, "");
  const labels = [...hist.map((h) => short(h.label)), ...fut.map((p) => short(p.label))];
  const H = hist.length;
  const pad = (a: (number | null)[], before: number, after: number) => [...Array(before).fill(null), ...a, ...Array(after).fill(null)];
  const backtest = new Map<string, number>();
  s.backtest.filter((b) => b.step === 1).forEach((b) => backtest.set(b.start, b.forecast));
  const spans: Span[] = [];
  let open: Span | null = null;
  const eventAt = (i: number) => (i < H ? hist[i].flag === "event" ? hist[i].events.join(", ") : "" : fut[i - H].events.join(", "));
  labels.forEach((_, i) => {
    const e = eventAt(i);
    if (e && open && open.label === e && open.to === i - 1) open.to = i;
    else if (e) { open = { from: i, to: i, label: e }; spans.push(open); }
  });
  const marks: Mark[] = hist.flatMap((h, i) => h.flag ? [{ i, v: h.raw,
    shape: h.flag === "event" ? "triangle" : h.flag === "stockout" ? "square" : "cross",
    label: h.flag === "stockout" ? `Out of stock: ${qty(h.raw)} sold, read as ${qty(h.cleaned)} demanded`
      : `${h.flag === "event" ? "Event" : "Outlier"}: ${qty(h.raw)} cleansed to ${qty(h.cleaned)}` } as Mark] : []);
  const interval = Math.round((intervalSetting ?? 0.8) * 100);
  const lo = (100 - interval) / 2;
  const champ = s.leaderboard.find((m) => m.model === s.champion);
  const flagged = hist.filter((h) => h.flag);
  const overrideCount = fut.filter((p) => p.override !== null).length;
  return (
    <div className="stack" style={{ minWidth: 0 }}>
      <Panel title={<div className="row wrap" style={{ gap: 8 }}>
        <h3><Prod id={s.product} /> at <Loc id={s.location} /></h3>
        <Badge sev="info">{s.segment.abc}{s.segment.xyz}</Badge><Badge>{s.segment.pattern}</Badge>
        {s.segment.lifecycle !== "mature" && <Badge sev="warning">{s.segment.lifecycle}</Badge>}
        <span className="faint small">Champion: <b>{s.champion_label || "—"}</b>{champ && <> · WAPE {pct(champ.wape)} · MASE {champ.mase?.toFixed(2)}</>}</span>
      </div>}>
        <BucketChart labels={labels} height={260} divider={H} dividerLabel="TODAY" spans={spans} marks={marks}
          series={[
            { name: "Actual (raw)", color: "var(--text-3)", values: pad(hist.map((h) => h.raw), 0, fut.length) },
            { name: "Cleansed", color: "var(--series-1)", values: pad(hist.map((h) => h.cleaned), 0, fut.length) },
            { name: "Backtest (1 ahead)", color: "var(--series-2)", kind: "dots", values: pad(hist.map((h) => backtest.get(h.start) ?? null), 0, fut.length) },
            { name: "Statistical", color: "var(--series-7)", dash: true, values: pad(fut.map((p) => p.statistical * p.event_factor), H, 0) },
            { name: "Consensus (final)", color: "var(--series-1)", dash: true, values: pad(fut.map((p) => p.final), H, 0) },
          ]}
          band={{ name: `P${lo}–P${100 - lo} range`, color: "var(--series-1)", lower: pad(fut.map((p) => p.lower), H, 0), upper: pad(fut.map((p) => p.upper), H, 0) }} />
        {s.basis && <p className="faint small" style={{ margin: "8px 0 0" }} data-testid="forecast-basis">{s.basis}</p>}
        {s.notes.length > 0 && <div className="banner warning" style={{ marginTop: 10, marginBottom: 0 }}>{s.notes.join(" ")}</div>}
      </Panel>

      <div className="row wrap" role="tablist" aria-label="Series detail sections" style={{ gap: 6 }}>
        <button type="button" role="tab" aria-selected={subTab === "periods"} className={`btn sm ${subTab === "periods" ? "primary" : ""}`} onClick={() => setSubTab("periods")} data-testid="series-subtab-periods">
          Forecast &amp; overrides{overrideCount > 0 ? ` (${overrideCount})` : ""}
        </button>
        <button type="button" role="tab" aria-selected={subTab === "events"} className={`btn sm ${subTab === "events" ? "primary" : ""}`} onClick={() => setSubTab("events")} data-testid="series-subtab-events">
          Events &amp; promos
        </button>
        <button type="button" role="tab" aria-selected={subTab === "models"} className={`btn sm ${subTab === "models" ? "primary" : ""}`} onClick={() => setSubTab("models")} data-testid="series-subtab-models">
          Model competition ({s.leaderboard.length})
        </button>
        <button type="button" role="tab" aria-selected={subTab === "drivers"} className={`btn sm ${subTab === "drivers" ? "primary" : ""}`} onClick={() => setSubTab("drivers")} data-testid="series-subtab-drivers">
          ML drivers &amp; cleansing{flagged.length > 0 ? ` (${flagged.length})` : ""}
        </button>
      </div>

      {subTab === "periods" && (
        <Panel
          flush
          title="Forecast by period"
          actions={
            <span className="row wrap small muted" style={{ gap: 10 }}>
              <span className="override-key"><i aria-hidden />Manual override active</span>
              <span>Type an override or clear to revert to statistical</span>
            </span>
          }
        >
          <PeriodTable s={s} />
        </Panel>
      )}

      {subTab === "events" && <SeriesEvents s={s} />}

      {subTab === "models" && <Panel
        flush
        title={`Model competition (${s.leaderboard.length} models)`}
        actions={
          <div className="ml-filter-seg" role="group" aria-label="Filter model family">
            {(
              [
                ["all", "All"],
                ["ml", "ML"],
                ["ensemble", "Ensemble"],
                ["statistical", "Statistical"],
                ["intermittent", "Intermittent"],
              ] as const
            ).map(([id, lbl]) => (
              <button
                key={id}
                type="button"
                className={`ml-filter-btn ${famFilter === id ? "on" : ""}`}
                onClick={() => setFamFilter(id)}
                data-testid={`ml-filter-${id}`}
              >
                {lbl}
              </button>
            ))}
          </div>
        }
      >
        {(() => {
          const groupOf = (fam: string) =>
            fam === "ml"
              ? "ml"
              : fam === "ensemble"
                ? "ensemble"
                : fam === "intermittent"
                  ? "intermittent"
                  : "statistical";
          const visible = famFilter === "all" ? s.leaderboard : s.leaderboard.filter((m) => groupOf(m.family) === famFilter);
          const maxWape = Math.max(0.05, ...visible.map((m) => m.wape ?? 0));
          return (
            <div className="table-wrap" data-testid="ml-model-leaderboard" style={{ maxHeight: 380 }}>
              <table className="t nowrap">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Model</th>
                    <th>Type</th>
                    <th className="num">WAPE</th>
                    <th style={{ width: 110 }}>Relative error</th>
                    <th className="num">MASE</th>
                    <th className="num">Bias</th>
                    <th className="num">RMSE</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((m) => {
                    const g = groupOf(m.family);
                    const tag = g === "ml" ? "ML" : g === "ensemble" ? "Ensemble" : g === "intermittent" ? "Interm." : "Stat";
                    const barPct = m.wape != null ? Math.min(100, Math.round((m.wape / maxWape) * 100)) : 0;
                    return (
                      <tr key={m.model} className={m.model === s.champion ? "selected" : ""} title={m.reason}>
                        <td className="num">{m.rank ?? "—"}</td>
                        <td>
                          <b>{m.label}</b>
                          {!m.eligible && <div className="faint small">{m.reason}</div>}
                        </td>
                        <td><span className={`ml-fam-tag fam-${g === "intermittent" ? "intermittent" : g === "statistical" ? "stat" : g}`}>{tag}</span></td>
                        <td className="num">{pct(m.wape)}</td>
                        <td>
                          {m.wape != null ? (
                            <div className="ml-err-track" style={{ width: 96 }}>
                              <div className={`ml-err-fill ${m.model === s.champion ? "win" : ""}`} style={{ width: `${barPct}%` }} />
                            </div>
                          ) : (
                            <span className="faint">—</span>
                          )}
                        </td>
                        <td className="num">{m.mase?.toFixed(2) ?? "—"}</td>
                        <td className="num">{pct(m.bias)}</td>
                        <td className="num">{m.rmse === null ? "—" : qty(m.rmse)}</td>
                      </tr>
                    );
                  })}
                  {!visible.length && <tr><td colSpan={8} className="faint">No models in this family.</td></tr>}
                </tbody>
              </table>
            </div>
          );
        })()}
        <div style={{ padding: "0 12px 12px" }}>
          <Reading formula={<>MASE = MAE ÷ mean |yₜ − yₜ₋₁| (below 1 beats a naïve one-step forecast). Each model forecasts several periods ahead from several past dates. Tree models are shown for comparison only, and a model replaces repeating the last period only when it misses at least a tenth less.</>}
            soWhat={s.fva !== null ? `${s.champion_label} saves ${(s.fva * 100).toFixed(1)} WAPE points over naïve on this series.` : undefined} />
        </div>
      </Panel>}

      {subTab === "drivers" && <div className="stack">
      <div className="grid-2" style={{ alignItems: "start" }}>
        <Panel title="ML Explainability & Feature Importance" actions={<Badge sev="info">GBDT Split-Gain</Badge>}>
          <div data-testid="ml-feature-importance" className="stack" style={{ gap: 12 }}>
            {s.ml_summary && (s.ml_summary.best_ml_wape != null || s.ml_summary.best_stat_wape != null) && (
              <div className="ml-vs-grid">
                <div className="ml-vs-card">
                  <div className="faint small">Best Machine Learning</div>
                  <div style={{ fontWeight: 650, marginTop: 2 }}>{s.ml_summary.best_ml_label ?? "—"}</div>
                  <div className="num" style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>{pct(s.ml_summary.best_ml_wape)} WAPE</div>
                </div>
                <div className="ml-vs-card">
                  <div className="faint small">Best Statistical Model</div>
                  <div style={{ fontWeight: 650, marginTop: 2 }}>{s.ml_summary.best_stat_label ?? "—"}</div>
                  <div className="num" style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>{pct(s.ml_summary.best_stat_wape)} WAPE</div>
                </div>
              </div>
            )}

            {(s.feature_importance ?? []).length > 0 ? (
              <div>
                <div className="small muted" style={{ marginBottom: 6 }}>
                  <b>What drives demand (GBDT tree split gain):</b>
                </div>
                <div className="bar-list">
                  {(s.feature_importance ?? []).slice(0, 6).map((fi) => {
                    const pctVal = Math.round(fi.importance * 1000) / 10;
                    const maxImp = Math.max(0.05, (s.feature_importance ?? [])[0]?.importance ?? 1);
                    return (
                      <div key={fi.feature} className="bar-row" style={{ gridTemplateColumns: "minmax(175px, 210px) 1fr 48px" }}>
                        <span className="small" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{fi.label}</span>
                        <div className="bar-track"><div className="bar-fill" style={{ width: `${Math.round((fi.importance / maxImp) * 100)}%` }} /></div>
                        <span className="num small">{pctVal.toFixed(1)}%</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="faint small">Needs at least 10 historical periods to compute GBDT feature split importances.</div>
            )}

            {(s.ml_summary?.stack_weights ?? []).length > 0 && (
              <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
                <div className="small muted" style={{ marginBottom: 6 }}>
                  <b>CV-Stacked Meta-Ensemble learned blend:</b>
                </div>
                <div className="row wrap" style={{ gap: 6 }}>
                  {(s.ml_summary?.stack_weights ?? []).map((w) => (
                    <span key={w.model} className="ml-weight-chip">
                      <span>{w.label}</span>
                      <b className="num">{Math.round(w.weight * 100)}%</b>
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Panel>

        <Panel title="Segment & variability">
          <table className="t">
            <tbody>
              <tr><td>ABC (revenue share)</td><td className="num"><b>{s.segment.abc}</b> · {pct(s.segment.revenue_share)}</td></tr>
              <tr><td>XYZ (forecast-error CV)</td><td className="num"><b>{s.segment.xyz}</b> · {s.segment.error_cv?.toFixed(2) ?? "—"}</td></tr>
              <tr><td>Pattern (ADI / CV²)</td><td className="num"><b>{s.segment.pattern}</b> · {s.segment.adi?.toFixed(2) ?? "—"} / {s.segment.cv2?.toFixed(2) ?? "—"}</td></tr>
              <tr><td>σ of 1-period error</td><td className="num">{s.sigma_one_step === null ? "—" : qty(s.sigma_one_step)}</td></tr>
              <tr><td>Weekly demand CV → safety stock</td><td className="num"><b>{s.demand_cv_weekly?.toFixed(3) ?? "—"}</b></td></tr>
              <tr><td>Suggested service level</td><td className="num"><b>{pct(s.segment.suggested_service_level, 0)}</b></td></tr>
              {Object.entries(s.lifts).map(([k, v]) => <tr key={k}><td>Measured {k} lift</td><td className="num">{pct(v)}</td></tr>)}
            </tbody>
          </table>
          <Reading formula="ADI = periods ÷ non-zero periods; CV² = (σ ÷ μ of non-zero sizes)². Smooth < 1.32 ADI and < 0.49 CV²."
            soWhat="Safety stock uses the forecast error, not raw demand variance: a good forecast lowers the buffer you need." />
        </Panel>
      </div>
      {flagged.length > 0 && (
        <Panel flush title={`History cleansing (${flagged.length})`}>
          <div className="table-wrap" style={{ maxHeight: 260 }}>
            <table className="t nowrap">
              <thead><tr><th>Period</th><th>Reason</th><th className="num">Raw</th><th className="num">Cleansed</th><th>Events</th></tr></thead>
              <tbody>{flagged.map((h) => (
                <tr key={h.start}><td>{h.label}</td><td>{h.flag === "event" ? "Event / promo: baseline from neighbours" : h.flag === "stockout" ? "Out of stock: demand turned away added back, or read at the neighbours' level" : "Outlier: clipped to robust bound"}</td>
                  <td className="num">{qty(h.raw)}</td><td className="num">{qty(h.cleaned)}</td><td>{h.events.join(", ")}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </Panel>
      )}
      </div>}
    </div>
  );
}

function PeriodTable({ s }: { s: ForecastSeries }) {
  const ro = useReadOnly();
  const me = useStore((st) => st.session?.user.email ?? "");
  const setOverride = (p: ForecastPoint, raw: string) => {
    const v = raw.trim() === "" ? null : Number(raw.replace(/,/g, ""));
    if (v !== null && (!Number.isFinite(v) || v < 0)) return;
    store.update((d) => {
      d.overrides = (d.overrides ?? []).filter(
        (o) => !(o.location === s.location && o.product === s.product && o.date >= p.start && o.date < p.end),
      );
      if (v !== null) {
        d.overrides.push({
          location: s.location,
          product: s.product,
          date: p.start,
          qty: v,
          change: null,
          reason: "Series workbench override",
          author: me,
        });
      }
    });
    void store.run("forecast");
  };
  return (
    <div className="table-wrap">
      <table className="t nowrap" data-testid="series-period-table">
        <thead><tr><th>Period</th><th className="num">Statistical</th><th className="num">Event ×</th><th>Events</th>
          <th className="num">Cannibalised</th><th className="num">Override ✎</th><th className="num">Final</th><th className="num">Range</th><th className="num">Released</th></tr></thead>
        <tbody>{s.forecast.map((p) => (
          <tr key={p.start}>
            <td>{p.label}{p.share < 1 && <span className="faint small"> ({Math.round(p.share * 100)}% in horizon)</span>}</td>
            <td className="num">{qty(p.statistical)}</td>
            <td className="num">{p.event_factor === 1 ? "" : p.event_factor.toFixed(2)}</td>
            <td>{p.events.join(", ")}</td>
            <td className="num">{p.cannibalised ? `−${qty(p.cannibalised)}` : ""}</td>
            <td className={`num ${p.override !== null ? "edit" : ""}`} title={p.override_reason || "Click to type an override quantity"}>
              <input
                className="cell-editable"
                disabled={ro}
                defaultValue={p.override !== null ? String(Math.round(p.override)) : ""}
                placeholder="override…"
                aria-label={`Override for ${p.label}`}
                key={`${p.start}-${p.override}`}
                onBlur={(e) => {
                  const prev = p.override !== null ? String(Math.round(p.override)) : "";
                  if (e.target.value !== prev) setOverride(p, e.target.value);
                }}
                onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
              />
            </td>
            <td className="num"><b>{qty(p.final)}</b></td>
            <td className="num faint">{qty(p.lower)}–{qty(p.upper)}</td>
            <td className="num">{qty(p.released_qty)}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
/** The IBP-style planning grid: series × periods, with consensus overrides typed straight into cells. */
function Consensus({ fc, ds }: { fc: ForecastResult; ds: Dataset }) {
  const me = useStore((st) => st.session?.user.email ?? "");
  const periods = fc.series[0]?.forecast ?? [];
  const totals = periods.map((_, i) => fc.series.reduce((a, s) => a + s.forecast[i].final, 0));
  const nm = namesOf(ds);
  // a grid of every series would be thousands of rows of inputs: the first ones, and a filter to find the rest
  const [q, setQ] = useState("");
  const rows = q ? fc.series.filter((s) => `${s.product} ${nm.prod(s.product)} ${s.location} ${nm.loc(s.location)}`.toLowerCase().includes(q.toLowerCase())) : fc.series;
  const GRID_ROWS = 100;
  const setOverride = (s: ForecastSeries, p: ForecastPoint, raw: string) => {
    const v = raw.trim() === "" ? null : Number(raw);
    if (v !== null && (!Number.isFinite(v) || v < 0)) return;
    store.update((d) => {
      d.overrides = (d.overrides ?? []).filter((o) => !(o.location === s.location && o.product === s.product && o.date >= p.start && o.date < p.end));
      if (v !== null) d.overrides.push({ location: s.location, product: s.product, date: p.start, qty: v, change: null, reason: "Consensus grid", author: me });
    });
    void store.run("forecast");
  };
  const setFamily = (family: string, p: ForecastPoint, raw: string) => {
    const v = raw.trim() === "" ? null : Number(raw);
    if (v !== null && (!Number.isFinite(v) || v < 0)) return;
    store.update((d) => {
      d.family_overrides = (d.family_overrides ?? []).filter((o) => !(o.family === family && !o.location && o.date >= p.start && o.date < p.end));
      if (v !== null) d.family_overrides.push({ family, location: null, date: p.start, qty: v, change: null, reason: "Consensus grid", author: me });
    });
    void store.run("forecast");
  };
  const families = fc.families ?? [];
  return (
    <div className="stack">
      <div className="banner info">
        <span>Type a quantity into any cell to set a consensus override (highlighted in warm amber); clear a cell to revert to the statistical forecast. <b>{ds.overrides?.length ?? 0}</b> active override{(ds.overrides?.length ?? 0) === 1 ? "" : "s"}.</span>
        <span className="spacer" />
        <span className="override-key"><i aria-hidden />Manual override</span>
      </div>
      {families.length > 0 && <Panel flush title="By product family" actions={<span className="small faint">all places together</span>}><Edits>
        <p className="small" style={{ margin: "10px 14px", maxWidth: "75ch" }}>Type a family's total for a period: it is spread over the family's
          series in proportion to their own forecast; a series with an override of its own keeps it, and the rest of the total goes to the others.</p>
        <div className="table-wrap">
          <table className="t nowrap" aria-label="By product family">
            <thead><tr><th className="stub">Family</th>{periods.map((p) => <th key={p.start} className="num">{p.label.replace(/^W\d+ /, "")}</th>)}</tr></thead>
            <tbody>{families.map((f) => (
              <tr key={f.family}>
                <td className="stub">{f.family}<div className="faint small">{plural(f.series, "series", "series")}</div></td>
                {f.periods.map((fp, i) => (
                  <td key={fp.start} className={`num ${fp.override !== null && fp.override !== undefined ? "edit" : ""}`}
                    title={`Statistical ${qty(fp.statistical)}${fp.overridden ? " · overridden" : ""}`}>
                    <input className="cell" defaultValue={fp.override !== null && fp.override !== undefined ? String(Math.round(fp.override)) : ""}
                      placeholder={qty(fp.final)} aria-label={`${f.family}, ${day(fp.start)}`} key={`${fp.start}-${fp.override}-${fp.final}`}
                      onBlur={(e) => { const was = fp.override !== null && fp.override !== undefined ? String(Math.round(fp.override)) : ""; if (e.target.value !== was) setFamily(f.family, periods[i], e.target.value); }}
                      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
                  </td>
                ))}
              </tr>
            ))}</tbody>
          </table>
        </div>
      </Edits></Panel>}
      <Panel flush title={fc.series.length > GRID_ROWS ? <input className="input" placeholder="Find a product or place…" value={q}
        onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 260 }} aria-label="Find series" /> : undefined}><Edits>
        <div className="table-wrap" style={{ maxHeight: "calc(100vh - 290px)" }}>
          <table className="t nowrap">
            <thead><tr><th className="stub">Series</th>{periods.map((p) => <th key={p.start} className="num">{p.label.replace(/^W\d+ /, "")}</th>)}</tr></thead>
            <tbody>
              {rows.slice(0, GRID_ROWS).map((s) => (
                <tr key={s.key}>
                  <td className="stub"><a href={href("demand", "series", s.key)}>{nm.prod(s.product)}</a> <span className="faint small">{nm.loc(s.location)}</span></td>
                  {s.forecast.map((p) => (
                    <td key={p.start} className={`num ${p.override !== null ? "edit" : ""}`} title={`Statistical ${qty(p.statistical * p.event_factor)}${p.override_reason ? ` · ${p.override_reason}` : ""}`}>
                      <input className="cell" defaultValue={p.override !== null ? String(Math.round(p.override)) : ""}
                        placeholder={qty(p.final)} aria-label={`${nm.prod(s.product)} at ${nm.loc(s.location)}, ${day(p.start)}`}
                        key={`${p.start}-${p.override}`}
                        onBlur={(e) => { if (e.target.value !== (p.override !== null ? String(Math.round(p.override)) : "")) setOverride(s, p, e.target.value); }}
                        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
                    </td>
                  ))}
                </tr>
              ))}
              <tr className="emph"><td className="stub">Total{fc.series.length > GRID_ROWS ? " (every series)" : ""}</td>{totals.map((t, i) => <td key={i} className="num">{qty(t)}</td>)}</tr>
            </tbody>
          </table>
          <MoreRows shown={GRID_ROWS} total={rows.length} what="series" how="Find a product or place to see its row." />
        </div>
      </Edits></Panel>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function ForecastSettingsPanel({ ds }: { ds: Dataset }) {
  const [models, setModels] = useState<ForecastModels | null>(null);
  useEffect(() => { api.forecastModels().then(setModels).catch(() => setModels(null)); }, []);
  const schemaErrors = useStore((s) => s.schemaErrors);
  const errors: Record<string, string> = {};
  for (const e of schemaErrors) {
    const loc = e.loc[0] === "body" ? e.loc.slice(1) : e.loc;
    if (loc[0] === "forecasting") errors[loc.slice(1).join(".")] = e.msg;
  }
  return (
    <div className="grid-2" style={{ alignItems: "start" }}>
      <Panel title="Forecast settings">
        <SchemaForm defName="ForecastSettings" value={(ds.forecasting ?? {}) as unknown as Obj} errors={errors}
          onChange={(next) => store.update((d) => { d.forecasting = next as unknown as Dataset["forecasting"]; })} />
      </Panel>
      <Panel flush title="Model library">
        <table className="t">
          <tbody>
            {models?.models.map((m) => (
              <tr key={m.id}><td><b>{m.label}</b><div className="faint small">{m.family}</div></td><td className="small">{m.description}</td></tr>
            ))}
          </tbody>
        </table>
      </Panel>
      <SectionBand title="How the competition works" />
      <div />
      <Reading formula="Each candidate forecasts H periods from K rolling origins spread over the last season. Errors are pooled; the lowest selection metric wins; exact ties go to the simpler model."
        soWhat="Intermittent series only compete among Croston/SBA/TSB and the baselines; smooth series never use the intermittent models." />
    </div>
  );
}

const EVENT_KINDS: [DemandEvent["kind"], string][] = [["promo", "Promotion"], ["price_change", "Price change"], ["launch", "Launch"],
  ["competitor", "Competitor"], ["store_opening", "Store opening"], ["disruption", "Disruption"], ["other", "Other"]];

const plusDays = (iso: string, n: number) => {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** The demand events that touch one series, where its forecast is looked at (R21): added for this product at this place,
 * starting without effect until a lift is typed (or the lift measured on past events of the kind is taken). */
function SeriesEvents({ s }: { s: ForecastSeries }) {
  const ds = useStore((x) => x.dataset)!;
  const ro = useReadOnly();
  const nm = useNames();
  const [showStudio, setShowStudio] = useState(false);
  const all = ds.events ?? [];
  const here = all.map((e, i) => ({ e, i })).filter(({ e }) => (!e.products?.length || e.products.includes(s.product))
    && (!e.locations?.length || e.locations.includes(s.location)));
  const edit = (i: number, f: (e: DemandEvent) => void) => store.update((d) => { f(d.events![i]); });
  const add = () => store.update((d) => {
    const taken = new Set((d.events ?? []).map((e) => e.id));
    let n = (d.events?.length ?? 0) + 1;
    while (taken.has(`EV-${n}`)) n++;
    const start = d.settings.planning_start;
    d.events = [...(d.events ?? []), { id: `EV-${n}`, name: "", kind: "promo", products: [s.product], locations: [s.location],
      start, end: plusDays(start, 6), lift: 0 } as DemandEvent];
  });
  const scope = (e: DemandEvent) => !e.products?.length && !e.locations?.length ? "every product, everywhere"
    : !e.products?.length ? `every product at ${e.locations!.map((l) => nm.loc(l)).join(", ")}`
    : !e.locations?.length ? `${e.products.map((p) => nm.prod(p)).join(", ")} everywhere`
    : e.products.length === 1 && e.locations.length === 1 ? "this series" : `${plural(e.products.length, "product")} at ${plural(e.locations.length, "place")}`;
  return (
    <div className="stack">
      {showStudio && <PromoStudio ds={ds} onClose={() => setShowStudio(false)} />}
      <Panel flush title={`Demand events for ${nm.prod(s.product)} at ${nm.loc(s.location)} (${here.length})`}
        actions={!ro && (
          <div className="row wrap" style={{ gap: 6 }}>
            <button className="btn sm" onClick={() => setShowStudio((v) => !v)}>
              {showStudio ? "Hide promo studio" : "+ Multi-store promo"}
            </button>
            <button className="btn sm" onClick={add}>+ Event for this series</button>
          </div>
        )}>
        {here.length === 0 ? <div className="faint small" style={{ padding: 12 }}>
          No promotion, price change or launch touches this series. Past events are taken out of the history before the forecast is
          made and their lift measured; a future one lifts the forecast while it runs.</div> : (
          <div className="table-wrap">
            <table className="t series-events-table" data-testid="series-events-table">
              <thead><tr><th style={{ minWidth: 190 }}>Event</th><th style={{ minWidth: 145 }}>Kind</th><th style={{ minWidth: 136 }}>From</th><th style={{ minWidth: 136 }}>To</th><th className="num" style={{ minWidth: 130 }}>Lift</th><th style={{ minWidth: 140 }}>Applies to</th><th /></tr></thead>
              <tbody>
                {here.map(({ e, i }) => {
                  const measured = s.lifts[e.kind ?? "promo"];
                  return (
                    <tr key={e.id}>
                      <td><input className="input" style={{ minWidth: 175 }} aria-label="Event name" value={e.name ?? ""} placeholder={e.id} disabled={ro}
                        onChange={(x) => edit(i, (v) => { v.name = x.target.value; })} /></td>
                      <td><select className="select" style={{ minWidth: 135 }} aria-label="Kind" value={e.kind ?? "promo"} disabled={ro}
                        onChange={(x) => edit(i, (v) => { v.kind = x.target.value as DemandEvent["kind"]; })}>
                        {EVENT_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></td>
                      <td><input className="input" style={{ minWidth: 128 }} type="date" aria-label="From" value={e.start} disabled={ro}
                        onChange={(x) => x.target.value && edit(i, (v) => { v.start = x.target.value; if (v.end < v.start) v.end = v.start; })} /></td>
                      <td><input className="input" style={{ minWidth: 128 }} type="date" aria-label="To" value={e.end} min={e.start} disabled={ro}
                        onChange={(x) => x.target.value && edit(i, (v) => { v.end = x.target.value < v.start ? v.start : x.target.value; })} /></td>
                      <td className="num">
                        <div className="row" style={{ justifyContent: "flex-end", gap: 4, flexWrap: "nowrap" }}>
                          <input className="input num" style={{ width: 76 }} type="number" step={5} aria-label="Lift %" disabled={ro}
                            value={e.lift === null || e.lift === undefined ? "" : Math.round(e.lift * 1000) / 10}
                            placeholder={measured !== undefined ? `${Math.round(measured * 100)}` : "auto"}
                            onChange={(x) => edit(i, (v) => { v.lift = x.target.value === "" ? null : Number(x.target.value) / 100; })} />
                          <span className="small muted">%</span>
                        </div>
                        {measured !== undefined && Math.abs((e.lift ?? NaN) - measured) > 0.005 && !ro && (
                          <div style={{ marginTop: 2 }}><button className="btn sm ghost" onClick={() => edit(i, (v) => { v.lift = Math.round(measured * 1000) / 1000; })}
                            title={`The lift measured on past ${e.kind} events in this series' history`}>use measured {pct(measured, 0)}</button></div>)}
                        {(e.lift === null || e.lift === undefined) && <div className="faint small">{measured !== undefined ? `measured ${pct(measured, 0)}` : "none measured: no effect"}</div>}</td>
                      <td className="small">{scope(e)}</td>
                      <td>{!ro && <button className="btn sm" aria-label={`Remove ${e.id}`} onClick={() => store.update((d) => { d.events = d.events!.filter((_, k) => k !== i); })}>Remove</button>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>)}
        <div className="small muted" style={{ padding: "6px 12px 12px" }}>A new event starts at 0 %: it changes nothing until a lift is typed.
          Empty takes the lift measured on past events of the kind. Run the forecast again to see it.</div>
      </Panel>
    </div>
  );
}
