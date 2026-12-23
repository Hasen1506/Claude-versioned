import { useMemo, useState } from "react";
import { api } from "../api/client";
import type { Dataset, SopResult } from "../api/types";
import { BucketChart } from "../components/charts";
import {
  Badge, cols, Edits, Empty, Panel, Provenance, Reading, RunButton, SolverIO, StageHeader, StaleMark, StatTile, Tabs, PickRow } from "../components/ui";
import { money, pct, plural, qty } from "../lib/format";
import { Loc, Prod, useNames } from "../lib/names";
import { go, href } from "../lib/router";
import { SchemaForm, type Obj } from "../schema/SchemaForm";
import { isStale, store, useStore } from "../state/store";

type View = "overview" | "demand" | "capacity" | "prices" | "supply" | "settings";

// A pinned result to compare scenarios against. It lives for the browser session, outside React
// state, so it survives navigating between tabs and pages.
let pinned: { label: string; res: SopResult } | null = null;

export function Sop({ route }: { route: string[] }) {
  const run = useStore((s) => s.runs.sop);
  const res = run.data;
  const planOnTime = useStore((s) => (s.runs.plan.data?.ok ? s.runs.plan.data.kpis.on_time_fill_rate : null));
  const ds = useStore((s) => s.dataset)!;
  const stale = useStore((s) => isStale(s, "sop"));
  const blocking = useStore((s) => s.validation?.blocking ?? false);
  const view = ((route[1] as View) || "overview") as View;
  const [releasing, setReleasing] = useState(false);
  const [released, setReleased] = useState<string | null>(null);
  const [releaseCancelled, setReleaseCancelled] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [autoRecalc, setAutoRecalc] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const confirmRelease = async () => {
    setReleasing(true);
    setErr(null);
    setReleaseCancelled(false);
    try {
      const out = await api.sopRelease(ds);
      store.replace(out.dataset, ds);
      const r = out.release;
      setPreviewOpen(false);
      setReleased(`${r.records} monthly quantities for ${r.nodes} places and products replaced ${r.replaced} forecast rows ` +
        `(${qty(r.constrained_qty)} of ${qty(r.unconstrained_qty)} units can be supplied).${autoRecalc ? " Working out the supply plan and buying now." : " The supply plan is now out of date. Undo brings the forecast back."}`);
      if (autoRecalc) void store.planAll();
    } catch (e) {
      setErr(String(e));
    } finally {
      setReleasing(false);
    }
  };

  const head = (
    <StageHeader title="Capacity plan" kicker={<>The lowest-cost way to meet demand within what machines and suppliers can do, {(ds.sop?.bucket ?? "month") === "month" ? "in periods of 30 days" : "week by week"}: what to build early, what to leave out.</>}
      how={<>Making, buying, moving, storing and overtime are weighed together against the penalty for unmet demand, with every machine and supplier within its limit. <a href={href("sop", "prices")}>What limits it</a> shows what one more hour or unit of each full limit would be worth.</>}
      answer={res?.ok && res.kpis && <>{(ds.sop?.bucket ?? "month") === "month" ? "Period by period, the" : "Week by week, the"} network can supply {res.kpis.fill_rate >= 0.9995 ? "all" : pct(res.kpis.fill_rate)} of demand
        {res.kpis.lost > 0.5 ? <>, losing {qty(Math.round(res.kpis.lost))} units</> : null}.{" "}
        {res.binding[0] ? <>The tightest limit is {res.binding[0].label}{res.binding.length > 1 ? <>, one of {res.binding.length}</> : null}.</>
          : <>No limit holds it back.</>}
        {planOnTime !== null && planOnTime < res.kpis.fill_rate - 0.01 && <> Day by day, with lead times, the supply plan has only {pct(planOnTime)} on time:
          the difference is timing inside a period, not capacity.</>}</>}
      right={<>
      {res && <Provenance kind="solved" at={run.at} stale={stale} />}
      {res?.ok && <Edits><button className="btn" onClick={() => { setReleaseCancelled(false); setPreviewOpen(true); }} disabled={releasing || stale}
        data-testid="sop-release-pirs-btn"
        title={stale ? "Recalculate first: the data changed" : "See what changes, then replace the forecast in the plan with quantities that fit capacity. Undo reverts it."}>
        {releasing ? "Releasing…" : "Release to the supply plan"}</button></Edits>}
      <RunButton running={run.running} has={!!res} onClick={() => store.run("sop")} disabled={blocking} /></>} />
  );
  const sopPreviewModal = previewOpen && res?.ok && res.kpis && (
    <div
      className="pir-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sop-modal-title"
      data-testid="sop-release-modal"
      onClick={() => { if (!releasing) { setPreviewOpen(false); setReleaseCancelled(true); } }}
    >
      <div className="pir-modal" onClick={(e) => e.stopPropagation()}>
        <div className="pir-modal-head">
          <div>
            <h3 id="sop-modal-title" style={{ margin: "2px 0 0" }}>Release these quantities to the supply plan?</h3>
          </div>
          <button
            type="button"
            className="btn sm ghost"
            disabled={releasing}
            data-close onClick={() => { setPreviewOpen(false); setReleaseCancelled(true); }}
            aria-label="Close dialog"
          >
            ✕
          </button>
        </div>
        <p className="small muted" style={{ margin: "0 0 12px" }}>
          Replaces the open forecast with the quantities that fit capacity, including what to build early. Firm customer orders are preserved, and <kbd>Ctrl+Z</kbd> reverts anytime.
        </p>
        <div className="pir-delta-grid">
          <div className="pir-delta-cell">
            <span className="faint small">Demand</span>
            <strong className="num">{qty(Math.round(res.kpis.demand))} units</strong>
          </div>
          <div className="pir-delta-cell">
            <span className="faint small">Can be supplied</span>
            <strong className="num">{qty(Math.round(res.kpis.demand - res.kpis.lost))} units</strong>
          </div>
          <div className={`pir-delta-cell ${res.kpis.lost > 0.5 ? "is-warn" : ""}`}>
            <span className="faint small">Left out</span>
            <strong className="num">{qty(Math.round(res.kpis.lost))} units</strong>
          </div>
        </div>
        <label className="pir-recalc-check">
          <input
            type="checkbox"
            checked={autoRecalc}
            onChange={(e) => setAutoRecalc(e.target.checked)}
          />
          <span>Work out the supply plan and buying right after release</span>
        </label>
        <div className="pir-modal-actions">
          <button
            type="button"
            className="btn"
            disabled={releasing}
            onClick={() => { setPreviewOpen(false); setReleaseCancelled(true); }}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={releasing}
            onClick={confirmRelease}
          >
            {releasing ? "Releasing…" : autoRecalc ? "Release and recalculate" : "Release only"}
          </button>
        </div>
      </div>
    </div>
  );
  const body = (children: React.ReactNode) => <div>{head}<div className="content">{children}</div>{sopPreviewModal}</div>;
  const banners = <>
    {releaseCancelled && (
      <div className="banner info" role="status">
        <span><b>Nothing was released.</b> Your forecast is unchanged.</span>
        <span className="spacer" />
        <button type="button" className="btn sm ghost" aria-label="Dismiss" onClick={() => setReleaseCancelled(false)}>✕</button>
      </div>
    )}
    {released && (
      <div className="banner ok"><Badge sev="ok">Released</Badge><span>{released}</span>
        <span className="spacer" /><a className="btn sm primary" href={href("plan")}>Open the supply plan</a>
        <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setReleased(null)}>✕</button></div>
    )}
    {err && <div className="banner error" role="alert"><Badge sev="error">Release failed</Badge>{err}</div>}
  </>;
  if (view === "settings") return body(<><Nav view={view} res={res} /><Levers ds={ds} /></>);
  if (run.error) return body(<div className="banner error" role="alert"><Badge sev="error">No answer</Badge>{run.error}</div>);
  if (!res) {
    return body(<>
      {banners}
      <SolverIO answers="What can be sold, where it is made and bought, what that costs, and what limits it."
        from="Forecast and orders, stock, open orders, parts lists, machine hours, supplier and route limits, costs and prices."
        feeds="The supply plan, once released, and decisions about shifts and machines." />
      <div style={{ height: 14 }} />
      <Panel><Empty title={blocking ? "Fix the data first" : "Not worked out yet"}>
        {blocking ? <a className="btn" href={href("readiness")}>Open data checks</a> : <p>Calculate to see what can be supplied and what stands in the way.</p>}
      </Empty></Panel></>);
  }
  if (!res.ok || !res.kpis || !res.economics) {
    return body(<div className="banner error"><Badge sev="error">No plan</Badge>
      {res.issues.some((i) => i.severity === "error") ? <>Some data has to be fixed first. <a href={href("readiness")}>Review them</a>.</>
        : res.notes.join(" ")}</div>);
  }
  return body(<>
    {banners}
    {stale && <StaleMark what="S&OP plan" onRerun={() => store.run("sop")} busy={run.running} />}
    <Nav view={view} res={res} />
    {view === "overview" && <Overview res={res} ds={ds} />}
    {view === "demand" && <DemandView res={res} sel={route[2]} />}
    {view === "capacity" && <CapacityView res={res} sel={route[2]} />}
    {view === "prices" && <PricesView res={res} />}
    {view === "supply" && <SupplyView res={res} />}
  </>);
}

function Nav({ view, res }: { view: View; res: SopResult | null }) {
  return (
    <Tabs<View> value={view} onChange={(v) => go("sop", v)} tabs={[
      { id: "overview", label: "Overview" },
      { id: "demand", label: "Demand vs supply", count: res?.demand.length },
      { id: "capacity", label: "Capacity", count: res?.resources.filter((r) => r.finite).length },
      { id: "prices", label: "What limits it", count: res?.binding.length },
      { id: "supply", label: "Where from", count: res?.flows.filter((f) => f.qty.some((q) => q > 0)).length },
      { id: "settings", label: "What to assume" },
    ]} />
  );
}

// ------------------------------------------------------------------------------------------------
interface SopMilpMeta {
  enabled: boolean;
  binary_vars: number;
  integer_vars: number;
  setup_activations: number;
  moq_orders: number;
  integer_trucks: number;
  total_co2_kg: number | null;
  co2_cap_kg: number | null;
  co2_utilization: number | null;
  co2_shadow_price: number;
  lp_relaxation_objective: number;
  mip_integrality_premium: number;
}

function Overview({ res, ds }: { res: SopResult; ds: Dataset }) {
  const k = res.kpis!;
  const e = res.economics!;
  const c = res.currency;
  const [, force] = useState(0);
  const milp = (res as SopResult & { milp?: SopMilpMeta }).milp;
  const sopCfg = (ds.sop ?? {}) as Record<string, unknown>;
  const [milpOn, setMilpOn] = useState<boolean>(Boolean(sopCfg.milp));
  const [enSetup, setEnSetup] = useState<boolean>(sopCfg.enforce_setup !== false);
  const [enMoq, setEnMoq] = useState<boolean>(sopCfg.enforce_moq !== false);
  const [enFtl, setEnFtl] = useState<boolean>(sopCfg.enforce_ftl !== false);
  const [co2Input, setCo2Input] = useState<string>(sopCfg.co2_cap_kg ? String(sopCfg.co2_cap_kg) : "");
  const [applyingMilp, setApplyingMilp] = useState(false);

  const applyMilpSettings = async (override?: { milp?: boolean; co2?: string }) => {
    const nextMilp = override?.milp ?? milpOn;
    const rawCo2 = override?.co2 ?? co2Input;
    const capNum = rawCo2.trim() === "" ? null : Number(rawCo2);
    const nextCap = capNum != null && Number.isFinite(capNum) && capNum > 0 ? capNum : null;
    setApplyingMilp(true);
    try {
      store.update((d) => {
        const cur = (d.sop ?? {
          mode: "cost",
          bucket: "month",
          backlog_rate_per_day: 0.005,
          lost_sale_rate: 2,
          ss_shortfall_rate_per_day: 0.002,
          allow_overtime: true,
          demand_factor: 1,
          capacity_factor: 1,
          capacity_add_hours_per_week: {},
        }) as Record<string, unknown>;
        cur.milp = nextMilp;
        cur.enforce_setup = enSetup;
        cur.enforce_moq = enMoq;
        cur.enforce_ftl = enFtl;
        cur.co2_cap_kg = nextCap;
        d.sop = cur as Dataset["sop"];
      });
      await store.run("sop");
    } finally {
      setApplyingMilp(false);
    }
  };

  const base = pinned && pinned.res !== res ? pinned : null;
  const costs: [string, number][] = [
    ["Purchases", e.purchase], ["Production", e.production], ["Transport & handling", e.transport], ["Holding", e.holding],
    ["Overtime", e.overtime], ["Late-delivery penalty", e.backlog_penalty], ["Lost-sale penalty", e.lost_penalty],
    ["Safety-stock shortfall", e.ss_penalty],
  ];
  const max = Math.max(1, ...costs.map(([, v]) => v));
  const labels = res.buckets.map((b) => b.label);
  const T = labels.length;
  const sum = (f: (t: number) => number) => Array.from({ length: T }, (_, t) => f(t));
  const demand = sum((t) => res.demand.reduce((a, d) => a + d.demand[t], 0));
  const sales = sum((t) => res.demand.reduce((a, d) => a + d.sales[t], 0));
  const late = sum((t) => res.demand.reduce((a, d) => a + d.backlog[t], 0));
  const delta = (now: number, was: number | undefined, fmt: (v: number) => string) =>
    was === undefined ? undefined : `${now - was >= 0 ? "+" : "−"}${fmt(Math.abs(now - was))} vs ${base!.label}`;
  const nm = useNames();
  const peak = res.resources.filter((r) => r.finite).flatMap((r) => r.utilization.map((u, t) => ({ r, u, t })))
    .filter((x) => Number.isFinite(x.u)).sort((a, b) => b.u - a.u)[0];
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="Demand served" value={pct(k.fill_rate)} sub={delta(k.fill_rate * 100, base ? base.res.kpis!.fill_rate * 100 : undefined, (v) => `${v.toFixed(1)} pts`) ?? `${qty(k.sales)} of ${qty(k.demand)} units`} />
        <StatTile label="On time" value={pct(k.on_time_rate)} sub={`${qty(k.backlog_end)} still open at the end`} />
        <StatTile label={res.mode === "profit" ? "Profit" : "Total cost"} value={money(res.mode === "profit" ? e.profit : e.total_cost, c)}
          sub={delta(res.mode === "profit" ? e.profit : e.total_cost, base ? (res.mode === "profit" ? base.res.economics!.profit : base.res.economics!.total_cost) : undefined, (v) => money(v, c))
            ?? (e.unpriced?.length ? (e.revenue > 0 ? `revenue ${money(e.revenue, c)} on priced products` : "no revenue: no selling prices") : `revenue ${money(e.revenue, c)}`)} />
        <StatTile label="Busiest machine" value={pct(k.max_utilization, 0)} sub={peak ? `${nm.res(peak.r.resource)}, ${res.buckets[peak.t]?.label ?? ""}: of its regular hours` : "of regular hours"} />
        <StatTile label="Limits reached" value={res.binding.length} sub={res.binding[0] ? `first: ${res.binding[0].label}` : "nothing stands in the way"} />
      </div>
      {(e.unpriced?.length ?? 0) > 0 && <div className="banner info"><Badge sev="info">No price</Badge>
        <span>{e.unpriced!.length === 1 ? "One product has" : `${e.unpriced!.length} products have`} no selling price ({e.unpriced!.slice(0, 4).map((id, i) => <span key={id}>{i ? ", " : ""}<Prod id={id} /></span>)}{e.unpriced!.length > 4 ? ", …" : ""}):
          {" "}their sales are valued at cost, so they earn no margin and are left out of revenue.</span>
        <span className="spacer" /><a className="btn sm" href={href("setup", "products")}>Set prices</a></div>}
      <div className="grid-2">
        <Panel title="Demand and what can be delivered">
          <BucketChart labels={labels} series={[
            { name: "Demand", color: "var(--series-1)", values: demand, kind: "column" },
            { name: "Delivered", color: "var(--series-3)", values: sales, kind: "column" },
            { name: "Open late", color: "var(--series-2)", values: late, kind: "line" },
          ]} />
        </Panel>
        <Panel title={res.mode === "profit" ? "Revenue and cost" : "Cost build-up"}>
          <div className="bar-list">
            {costs.map(([label, v]) => (
              <div key={label} className="bar-row">
                <span className="muted">{label}</span>
                <div className="bar-track"><div className="bar-fill" style={{ width: `${(v / max) * 100}%` }} /></div>
                <span className="num">{money(v, c)}</span>
              </div>
            ))}
          </div>
          <p className="faint small" style={{ marginBottom: 0 }}>Penalties steer the plan away from late, lost and below-safety-stock demand. They are not money you pay.</p>
        </Panel>
      </div>
      <Panel title="Compare two plans" actions={<button className="btn sm" onClick={() => {
        pinned = { label: `plan kept at ${new Date().toLocaleTimeString("en-GB")}`, res };
        force((x) => x + 1);
      }}>Keep this plan to compare</button>}>
        {!pinned ? <p className="muted small" style={{ margin: 0 }}>Keep this plan, change something under <a href={href("sop", "settings")}>What to assume</a> (more demand, less capacity, no overtime), calculate again, and the figures above show the difference.</p>
          : <table className="t"><thead><tr><th>Measure</th><th className="num">{pinned.label}</th><th className="num">This plan</th></tr></thead>
            <tbody>
              <tr><td>Aim</td><td className="num">{aim(pinned.res)}</td><td className="num">{aim(res)}</td></tr>
              <tr><td>Demand served</td><td className="num">{pct(pinned.res.kpis!.fill_rate)}</td><td className="num">{pct(k.fill_rate)}</td></tr>
              <tr><td>On time</td><td className="num">{pct(pinned.res.kpis!.on_time_rate)}</td><td className="num">{pct(k.on_time_rate)}</td></tr>
              <tr><td>Revenue</td><td className="num">{money(pinned.res.economics!.revenue, c)}</td><td className="num">{money(e.revenue, c)}</td></tr>
              <tr><td>Cost without penalties</td>
                <td className="num">{money(opCost(pinned.res), c)}</td><td className="num">{money(opCost(res), c)}</td></tr>
              <tr><td>Overtime hours</td><td className="num">{qty(otHours(pinned.res))}</td><td className="num">{qty(otHours(res))}</td></tr>
            </tbody></table>}
      </Panel>
      <details className="panel fold" data-testid="sop-milp-bar">
        <summary className="panel-head">
          <h3>Whole lots, whole trucks and CO₂</h3>
          <span className="faint small">{milp?.enabled ? "Whole lots are on" : "Off: any quantity is allowed"}</span>
        </summary>
        <div className="panel-body stack" style={{ gap: 12 }}>
          <p className="small muted" style={{ margin: 0 }}>Normally the plan may make or buy any quantity, which is quick and close enough by the month.
            Switch whole lots on to respect set-ups, minimum orders and full trucks. It takes longer to work out.</p>
          <Edits>
            <div className="row wrap" style={{ gap: 14, alignItems: "center" }}>
              <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={milpOn} onChange={(ev) => setMilpOn(ev.target.checked)} data-testid="sop-milp-toggle" /><b>Whole lots only</b></label>
              {milpOn && <>
                <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={enSetup} onChange={(ev) => setEnSetup(ev.target.checked)} />Set-ups and smallest lots</label>
                <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={enMoq} onChange={(ev) => setEnMoq(ev.target.checked)} />Suppliers' minimum orders</label>
                <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={enFtl} onChange={(ev) => setEnFtl(ev.target.checked)} />Whole trucks</label>
              </>}
              {(milp?.total_co2_kg != null || co2Input !== "") && <label className="row small" style={{ gap: 6 }}>Most transport CO₂ (kg)
                <input type="number" className="input sm" style={{ width: 108 }} min={0} step={500} placeholder="No limit" value={co2Input}
                  onChange={(ev) => setCo2Input(ev.target.value)} data-testid="sop-co2-cap-input" /></label>}
              <button type="button" className="btn sm" onClick={() => applyMilpSettings()} disabled={applyingMilp} data-testid="sop-milp-apply-btn">
                {applyingMilp ? "Working it out…" : "Work out the plan with these"}</button>
            </div>
          </Edits>
          <p className="small" style={{ margin: 0 }} data-testid="sop-co2">{milp?.total_co2_kg != null
            ? <>Transport emits <b>{qty(Math.round(milp.total_co2_kg))} kg CO₂</b> by the factors on your routes{milp.co2_cap_kg ? `, against a limit of ${qty(Math.round(milp.co2_cap_kg))} kg` : ""}.
              {milp.co2_shadow_price > 0 && <> One kilogram less would cost {money(milp.co2_shadow_price, c)}.</>}</>
            : <>CO₂ is not worked out, because no route has a CO₂ figure. <a href={href("data", "lanes")}>Enter kg per unit on the routes</a> to see and limit it.</>}</p>
          {milp?.enabled && <p className="small" style={{ margin: 0 }} data-testid="sop-milp-summary">
            {plural(milp.setup_activations, "set-up")}, {plural(milp.moq_orders, "minimum order")} and {plural(milp.integer_trucks, "truck")}.
            {" "}Whole numbers cost {money(Math.max(0, milp.mip_integrality_premium), c)} more than the plan with any quantity.</p>}
        </div>
      </details>
      <Reading formula="Lowest total of buying, making, moving, holding and overtime, plus the penalties for late, lost and below-safety-stock demand. In every period and place, stock in = stock out, and hours, supplier, route, storage and shelf-life limits hold."
        soWhat={<>{T} periods and {plural(res.flows.length, "way")} to make, buy or move are weighed together by the open-source solver HiGHS. Late demand costs {pct(ds.sop?.backlog_rate_per_day ?? 0.005, 2)} of its value a day, lost demand {(ds.sop?.lost_sale_rate ?? 2).toFixed(1)} times its value, missing safety stock {pct(ds.sop?.ss_shortfall_rate_per_day ?? 0.002, 2)} a day; change them in <a href={href("sop", "settings")}>What to assume</a>. Release the plan and the supply plan works to what the network can supply.</>} />
      {res.notes.length > 0 && <details className="how"><summary>Assumptions ({res.notes.length})</summary><div>
        <ul style={{ margin: 0, paddingLeft: 18 }}>{res.notes.map((n) => <li key={n}>{n}</li>)}</ul></div></details>}
    </div>
  );
}

const aim = (r: SopResult) => (r.mode === "profit" ? "highest profit" : "lowest cost");
const opCost = (r: SopResult) => {
  const e = r.economics!;
  return e.purchase + e.production + e.transport + e.holding + e.overtime;
};
const otHours = (r: SopResult) => r.resources.reduce((a, x) => a + x.overtime.reduce((b, v) => b + v, 0), 0);

// ------------------------------------------------------------------------------------------------
function DemandView({ res, sel }: { res: SopResult; sel?: string }) {
  const nm = useNames();
  const c = res.currency;
  const key = (d: { location: string; product: string }) => `${d.location}|${d.product}`;
  const cur = res.demand.find((d) => key(d) === sel) ?? res.demand[0];
  const labels = res.buckets.map((b) => b.label);
  if (!cur) return <Panel><Empty title="No demand in the horizon" /></Panel>;
  return (
    <div className="split" style={cols("minmax(240px, 320px) minmax(0, 1fr)")}>
      <Panel flush title="Places and products">
        <div className="table-wrap" style={{ maxHeight: "calc(100vh - 260px)" }}>
          <table className="t">
            <thead><tr><th>Product</th><th className="num">Served</th></tr></thead>
            <tbody>
              {res.demand.map((d) => {
                const dem = d.demand.reduce((a, v) => a + v, 0);
                const got = d.sales.reduce((a, v) => a + v, 0);
                return (
                  <PickRow key={key(d)} selected={key(d) === key(cur)} onPick={() => go("sop", "demand", key(d))}>
                    <td><b><Prod id={d.product} /></b><div className="faint small">{nm.loc(d.location)}</div></td>
                    <td className="num">{got < dem - 0.5 ? <Badge sev="warning">{pct(got / dem, 0)}</Badge> : pct(dem ? got / dem : 1, 0)}</td>
                  </PickRow>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      <div className="stack">
        <Panel title={`${nm.prod(cur.product)} at ${nm.loc(cur.location)}`}>
          <BucketChart labels={labels} series={[
            { name: "Demand", color: "var(--series-1)", values: cur.demand, kind: "column" },
            { name: "Delivered", color: "var(--series-3)", values: cur.sales, kind: "column" },
            { name: "Open late", color: "var(--series-2)", values: cur.backlog, kind: "line" },
          ]} />
        </Panel>
        <Panel flush title="Period by period">
          <div className="table-wrap">
            <table className="t nowrap">
              <thead><tr><th>Period</th><th className="num">Demand</th><th className="num">Delivered</th><th className="num">Open late</th>
                <th className="num">Lost</th><th className="num">Cost of one more</th><th className="num">Price</th></tr></thead>
              <tbody>
                {res.buckets.map((b, t) => (
                  <tr key={b.index}>
                    <td>{b.label}</td><td className="num">{qty(cur.demand[t])}</td><td className="num">{qty(cur.sales[t])}</td>
                    <td className="num">{qty(cur.backlog[t])}</td><td className="num">{qty(cur.lost[t])}</td>
                    <td className="num">{money(cur.marginal_cost[t], c)}</td><td className="num">{money(cur.price, c)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
        <Reading formula="Cost of one more = how much the plan's total cost rises for one more unit of demand in that period."
          soWhat="Where it exceeds the price, serving that extra unit loses money." />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function CapacityView({ res, sel }: { res: SopResult; sel?: string }) {
  const nm = useNames();
  const c = res.currency;
  const finite = res.resources.filter((r) => r.finite);
  const cur = finite.find((r) => r.resource === sel) ?? [...finite].sort((a, b) => Math.max(...b.utilization) - Math.max(...a.utilization))[0];
  const labels = res.buckets.map((b) => b.label);
  if (!cur) return <Panel><Empty title="No machine limits the plan">Mark a machine as limited by its hours to plan within them.</Empty></Panel>;
  return (
    <div className="stack">
      <div className="row wrap">
        {finite.map((r) => (
          <button key={r.resource} className={`btn sm ${r.resource === cur.resource ? "primary" : ""}`} onClick={() => go("sop", "capacity", r.resource)}>
            {nm.res(r.resource)} {pct(Math.max(0, ...r.utilization.filter(Number.isFinite)), 0)}
          </button>
        ))}
      </div>
      <Panel title={`${nm.res(cur.resource)} at ${nm.loc(cur.location)}: hours`}>
        <BucketChart labels={labels} unit=" h" series={[
          { name: "Load", color: "var(--series-1)", values: cur.load, kind: "column" },
          { name: "Regular capacity", color: "var(--text-2)", values: cur.capacity, kind: "step" },
          { name: "With overtime", color: "var(--series-2)", values: cur.capacity.map((v, t) => v + cur.overtime_limit[t]), kind: "step", dash: true },
        ]} />
      </Panel>
      <Panel flush title="What more hours are worth">
        <div className="table-wrap">
          <table className="t nowrap">
            <thead><tr><th>Period</th><th className="num">Load</th><th className="num">Capacity</th><th className="num">Overtime used</th>
              <th className="num">Utilisation</th><th className="num">Worth of one more hour</th><th className="num">Holds between</th></tr></thead>
            <tbody>
              {res.buckets.map((b, t) => (
                <tr key={b.index}>
                  <td>{b.label}</td><td className="num">{qty(cur.load[t])}</td><td className="num">{qty(cur.capacity[t])}</td>
                  <td className="num">{qty(cur.overtime[t])}{cur.overtime_limit[t] > 0 && <span className="faint small"> / {qty(cur.overtime_limit[t])}</span>}</td>
                  <td className="num">{Number.isFinite(cur.utilization[t]) ? pct(cur.utilization[t], 0) : "—"}</td>
                  <td className="num">{cur.shadow_price[t] > 0 ? <b>{money(cur.shadow_price[t], c)}</b> : money(0, c)}</td>
                  <td className="num small">{cur.shadow_price[t] > 0 ? `${fmtRange(cur.valid_down[t])} – ${fmtRange(cur.valid_up[t])} h` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Reading formula="Worth of one more hour = how much the plan's total cost falls with one more regular hour, as long as the hours stay in the range shown."
        soWhat="Anything above zero marks a bottleneck. Compare it with the cost of a shift, overtime or a new machine." />
    </div>
  );
}

const fmtRange = (v: number | null | undefined) => (v === null || v === undefined ? "∞" : qty(v));

// ------------------------------------------------------------------------------------------------
function PricesView({ res }: { res: SopResult }) {
  const c = res.currency;
  if (!res.binding.length) {
    return <Panel><Empty title="Nothing limits this plan">Every machine, supplier and route has room left.</Empty></Panel>;
  }
  return (
    <div className="stack">
      <Panel flush title="Limits the plan runs into, the most valuable first">
        <div className="table-wrap" style={{ maxHeight: 560 }}>
          <table className="t nowrap">
            <thead><tr><th>Kind</th><th>What</th><th className="num">Limit</th><th className="num">Used</th>
              <th className="num">Worth of one more</th><th className="num">Holds between</th></tr></thead>
            <tbody>
              {res.binding.map((b, i) => (
                <tr key={i}>
                  <td><Badge>{b.kind.replace("_", " ")}</Badge></td><td>{b.label}</td>
                  <td className="num">{qty(b.limit)} {b.unit}</td><td className="num">{qty(b.used)}</td>
                  <td className="num"><b>{money(b.shadow_price, c)}</b> <span className="faint small">/ {b.unit}</span></td>
                  <td className="num small">{b.valid_down === null && b.valid_up === null ? "—" : `${fmtRange(b.valid_down)} – ${fmtRange(b.valid_up)}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Reading formula="Worth of one more = how much the plan's total cost falls when that limit is raised by one."
        soWhat="Raise the most valuable limits first. Beyond the range shown, another limit takes over." />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function SupplyView({ res }: { res: SopResult }) {
  const nm = useNames();
  const c = res.currency;
  const flows = useMemo(() => res.flows.filter((f) => f.qty.some((q) => q > 1e-6)), [res]);
  return (
    <Panel flush title="Planned quantities, by where they come from and when they arrive">
      <div className="table-wrap" style={{ maxHeight: 600 }}>
        <table className="t nowrap">
          <thead><tr><th>How</th><th>Source</th><th>To</th><th>Product</th><th className="num">Periods ahead</th>
            {res.buckets.map((b) => <th key={b.index} className="num">{b.label}</th>)}<th className="num">Unit cost</th></tr></thead>
          <tbody>
            {flows.map((f) => (
              <tr key={`${f.kind}-${f.source_id}-${f.product}`}>
                <td>{f.kind === "make" ? "Make" : f.kind === "buy" ? "Buy" : "Move"}</td><td>{f.origin ? <>from {nm.loc(f.origin)}</> : f.source_id}</td>
                <td><Loc id={f.location} /></td><td><b><Prod id={f.product} /></b></td><td className="num">{f.lead_buckets}</td>
                {f.qty.map((q, t) => <td key={t} className="num">{q > 1e-6 ? qty(q) : <span className="faint">·</span>}</td>)}
                <td className="num">{money(f.unit_cost, c)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

// ------------------------------------------------------------------------------------------------
function Levers({ ds }: { ds: Dataset }) {
  const schemaErrors = useStore((s) => s.schemaErrors);
  const errors: Record<string, string> = {};
  for (const e of schemaErrors) {
    const loc = e.loc[0] === "body" ? e.loc.slice(1) : e.loc;
    if (loc[0] === "sop") errors[loc.slice(1).join(".")] = e.msg;
  }
  return (
    <div className="grid-2" style={{ alignItems: "start" }}>
      <Panel title="What to assume">
        <SchemaForm defName="SopSettings" value={(ds.sop ?? {}) as unknown as Obj} errors={errors}
          onChange={(next) => store.update((d) => { d.sop = next as unknown as Dataset["sop"]; })} />
      </Panel>
      <Reading formula="Lowest cost serves all the demand it can as cheaply as it can. Highest profit serves only demand that earns more than it costs."
        soWhat="To compare: calculate, keep the plan on the Overview, change something here, and calculate again. Undo brings the old settings back." />
    </div>
  );
}
