import { useMemo, useState } from "react";
import type { Dataset, Peg, PlanResult, PlannedOrder, Requirement } from "../api/types";
import { BucketChart } from "../components/charts";
import {
  Badge, cols, Empty, Panel, Provenance, SolverIO, StageHeader, StaleMark, StatTile, Tabs, Term, type Severity,
} from "../components/ui";
import { Situations } from "../components/Situations";
import { situations, codeLabel } from "../lib/situations";
import { bucketWords, day, money, ORDER_LABEL, pct, plural, qty } from "../lib/format";
import { Loc, Msg, Prod, useNames } from "../lib/names";
import { go, href } from "../lib/router";
import { resolveIndustryProfile } from "../lib/industryProfile";
import { buildPlanActionQueue } from "../lib/planActions";
import { isStale, store, usePlanTrace, useStore } from "../state/store";
import { firmCandidates, Firming } from "./Firming";

/** Part of a late order is still on time: its inputs are only partly late (the part in stock ships as planned). */
const partOnTime = (o: PlannedOrder) => (o.projected_on_time_qty ?? 0) > 1e-9 && (o.projected_on_time_qty ?? 0) < o.qty - 1e-9;

type View = "overview" | "node" | "capacity" | "firm" | "orders";

/** How the plan was made when it was planned from the previous plan's work (S/4 net change planning). */
export function againWords(planned: number, nodes: number): string {
  if (planned === 0) return "Nothing the plan reads had changed since the last plan, so it stands as it was.";
  return `Only what the changes since the last plan reached was planned again: ${qty(planned)} of ${qty(nodes)} products at their places; the rest stand as they were.`;
}

export function Plan({ route }: { route: string[] }) {
  const run = useStore((s) => s.runs.plan);
  const plan = run.data;
  const stale = useStore((s) => isStale(s, "plan"));
  const blocking = useStore((s) => s.validation?.blocking ?? false);
  const view = ((route[1] as View) || "overview") as View;
  const ds = useStore((s) => s.dataset);

  const head = (
    <StageHeader title="Supply plan (MRP Live · MD01N)" kicker="Infinite-capacity MRP & DRP netting across the network: auto-runs on dataset load and recalculates net-change Planning File entries on demand."
      how={<><Term t="MRP" /> and <Term t="DRP" /> across the network: each location&apos;s PIRs and Customer Requirements (from ATP/BOP) are netted against unrestricted stock, receipts, and safety stock in low-level-code order on <b>infinite capacity</b>. Use <a href={href("sop")}>pMRP / S&amp;OP</a> for rough-cut capacity feasibility and <a href={href("schedule")}>PP/DS Detailed Scheduling</a> for finite-capacity sequencing.</>}
      answer={plan && <>{pct(plan.kpis.on_time_fill_rate)} of demand is covered on time, with {qty((plan.kpis.orders_make ?? 0) + (plan.kpis.orders_buy ?? 0) + (plan.kpis.orders_transfer ?? 0))} orders
        to make, buy and move costing {money(plan.kpis.total_cost, plan.currency)} over {plural(plan.buckets.length, "week")}.
        {plan.planned_again != null && <span className="again"> {againWords(plan.planned_again, plan.nodes.length)}</span>}</>}
      right={<>
      {plan && <Provenance kind="solved" at={run.at} stale={stale} />}
      <button type="button" className="btn primary" onClick={() => store.run("plan")} disabled={blocking || run.running} data-testid="run-mrp-live-btn">
        {run.running ? "Running MRP Live…" : plan ? "Run MRP Live (MD01N)" : "Run MRP Live"}
      </button></>} />
  );
  const body = (children: React.ReactNode) => <div>{head}<div className="content">{children}</div></div>;
  if (run.error) return body(<div className="banner error"><Badge sev="error">Plan failed</Badge>{run.error}</div>);
  if (!plan) {
    return body(<>
      <SolverIO answers="What to make, buy and move, when, where, and how much: with stock, capacity load and exceptions."
        from="Released PIRs and sales orders (via Planning File), stock, receipts, sources, BOMs, routings, lanes, calendars, policies."
        feeds="pMRP capacity load, PP/DS detailed scheduling, order promising (ATP/BOP), finance and the control tower." />
      <div style={{ height: 14 }} />
      <Panel><Empty title={blocking ? "Fix blocking readiness issues first" : "No MRP run yet"}>
        {blocking ? <a className="btn" href={href("readiness")}>Open readiness</a> : <p>Click <b>Run MRP Live</b> above to execute low-level-code netting and generate planned orders.</p>}
      </Empty></Panel></>);
  }
  if (!plan.ok) {
    return body(<div className="banner error"><Badge sev="error">Not planned</Badge>The dataset has blocking readiness issues. <a href={href("readiness")}>Review them</a>.</div>);
  }
  return body(<>
    {stale && <StaleMark what="MRP plan" onRerun={() => store.run("plan")} busy={run.running} />}
    <Tabs<View> value={view} onChange={(v) => go("plan", v)} tabs={[
      { id: "overview", label: "Overview" },
      { id: "node", label: "Stock & requirements (MD04)", count: plan.nodes.length },
      { id: "capacity", label: "Capacity load", count: plan.resources.length },
      { id: "firm", label: "Firm orders", count: ds ? firmCandidates(ds, plan.orders).length || undefined : undefined },
      { id: "orders", label: "Planned orders", count: plan.orders.length },
    ]} />
    {view === "overview" && <Overview plan={plan} ds={ds!} />}
    {view === "node" && <NodeView plan={plan} loc={route[2]} prod={route[3]} />}
    {view === "capacity" && <CapacityView plan={plan} res={route[2]} />}
    {view === "firm" && ds && <Firming ds={ds} />}
    {view === "orders" && <OrdersView plan={plan} sel={route[2]} />}
  </>);
}

// ------------------------------------------------------------------------------------------------
function Overview({ plan, ds }: { plan: PlanResult; ds: Dataset }) {
  const k = plan.kpis;
  const c = plan.currency;
  const [sev, setSev] = useState<"" | "error" | "warning" | "info">("");
  const [msgQ, setMsgQ] = useState("");
  const costs: [string, number][] = [
    ["Purchases", k.purchase_cost ?? 0], ["Production (run)", k.production_cost ?? 0], ["Setups", k.setup_cost ?? 0],
    ["Ordering", k.ordering_cost ?? 0], ["Transport", k.transport_cost ?? 0], ["Handling", k.handling_cost ?? 0],
    ["Inventory holding", k.holding_cost ?? 0],
  ];
  const maxCost = Math.max(...costs.map(([, v]) => v), 1);
  const nm = useNames();
  const peak = plan.resources.flatMap((r) => r.buckets.map((b) => ({ r, b }))).sort((x, y) => y.b.utilization - x.b.utilization)[0];
  const peakBucket = peak ? plan.buckets[peak.b.bucket] : undefined;
  const qLow = msgQ.trim().toLowerCase();
  const ex = plan.exceptions.filter((e) => {
    if (sev && e.severity !== sev) return false;
    if (!qLow) return true;
    const target = e.resource ? nm.res(e.resource) : `${nm.prod(e.product ?? "")} ${nm.loc(e.location ?? "")}`;
    return `${codeLabel(e.code)} ${e.code} ${target} ${e.message}`.toLowerCase().includes(qLow);
  });
  const counts = { error: 0, warning: 0, info: 0 } as Record<string, number>;
  plan.exceptions.forEach((e) => counts[e.severity]++);
  const sits = useMemo(() => situations(plan, ds), [plan, ds]);
  const profile = useMemo(() => resolveIndustryProfile(ds), [ds]);
  const nextActions = useMemo(() => buildPlanActionQueue(plan, ds, profile), [plan, ds, profile]);
  const hasUrgent = counts.error > 0 || counts.warning > 0;
  const ppdsMarkedCount = (ds.location_products ?? []).filter((x) => Boolean(x.advanced_planning)).length;
  const planningFileChanged = plan.planned_again ?? plan.nodes.length;
  const worstShortageNode = useMemo(
    () =>
      plan.nodes
        .map((n) => ({ n, late: n.buckets.reduce((s, b) => s + Number(b.at_risk ?? 0), 0) }))
        .filter((x) => x.late > 0.5)
        .sort((a, b) => b.late - a.late)[0]?.n ?? null,
    [plan.nodes],
  );
  const totalOrders = (k.orders_make ?? 0) + (k.orders_buy ?? 0) + (k.orders_transfer ?? 0);
  return (
    <div className="stack">
      <div className="grid-auto">
        <a
          className="stat-tile-link"
          href={worstShortageNode ? href("plan", "node", worstShortageNode.location, worstShortageNode.product) : href("plan", "node")}
          title="Click to inspect Stock & Requirements (MD04)"
        >
          <StatTile
            label="Demand on time"
            value={pct(k.on_time_fill_rate)}
            sub={`${qty(k.on_time_qty)} of ${qty(k.independent_demand)} units · View MD04 →`}
            tone={(k.on_time_fill_rate ?? 1) < 0.95 ? "hl" : undefined}
          />
        </a>
        <a className="stat-tile-link" href={href("plan", "orders")} title="Click to browse all planned orders">
          <StatTile
            label="Planned orders"
            value={qty(totalOrders)}
            sub={`${k.orders_make} make · ${k.orders_buy} buy · ${k.orders_transfer} move →`}
          />
        </a>
        <a className="stat-tile-link" href={href("finance")} title="Click to open full Finance cost breakdown">
          <StatTile label="Total plan cost" value={money(k.total_cost, c)} sub={`over ${plan.buckets.length} weeks · Finance →`} />
        </a>
        <StatTile label="Average stock value" value={money(k.inventory_value_avg, c)} sub={`start ${money(k.inventory_value_start, c)} → end ${money(k.inventory_value_end, c)}`} />
        <a
          className="stat-tile-link"
          href={peak ? href("plan", "capacity", peak.r.resource) : href("plan", "capacity")}
          title="Click to inspect machine capacity load"
        >
          <StatTile
            label="Busiest machine's load"
            value={pct(k.max_utilization, 0)}
            sub={peak && peakBucket ? `${nm.res(peak.r.resource)}, ${bucketWords(peakBucket)} · Inspect →` : "of its regular capacity"}
            tone={(k.max_utilization ?? 0) > 1.0 ? "hl" : undefined}
          />
        </a>
      </div>
      <Panel
        title="What to do next from this MRP run"
        actions={
          <span className="faint small">
            Net-change: {qty(planningFileChanged)}/{qty(plan.nodes.length)} SKU-sites planned
            {profile.hasManufacturing ? ` · ${ppdsMarkedCount} PP/DS flagged` : ""}
          </span>
        }
      >
        <div className="plan-actions-grid" data-testid="plan-next-actions">
          {nextActions.map((act) => (
            <div key={act.id} className={`plan-action-card sev-${act.severity}`} data-testid={`plan-action-${act.id}`}>
              <div className="plan-action-head">
                <span className="plan-action-step">{act.step}</span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="plan-action-title">{act.title}</div>
                  <div className="plan-action-metric">{act.metric}</div>
                </div>
                <Badge sev={act.severity === "critical" ? "error" : act.severity === "warning" ? "warning" : act.severity === "ok" ? "ok" : "info"}>
                  {act.severity === "critical" ? "Action required" : act.severity === "warning" ? "Review" : act.severity === "ok" ? "Ready" : "Next"}
                </Badge>
              </div>
              <p className="small muted plan-action-reason">{act.reason}</p>
              <div className="plan-action-btns">
                <a className={`btn sm ${act.step === 1 && act.severity !== "ok" ? "primary" : ""}`} href={href(...act.ctaRoute)}>
                  {act.ctaLabel} →
                </a>
                {act.secondaryLabel && act.secondaryRoute && (
                  <a className="btn sm ghost" href={href(...act.secondaryRoute)}>
                    {act.secondaryLabel}
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      </Panel>
      <Situations list={sits} />
      <Panel title="Where the cost comes from">
        <div className="bar-list">
          {costs.map(([label, v]) => (
            <div key={label} className="bar-row">
              <span className="muted">{label}</span>
              <div className="bar-track"><div className="bar-fill" style={{ width: `${(v / maxCost) * 100}%` }} /></div>
              <span className="num">{money(v, c)}</span>
            </div>
          ))}
        </div>
        <p className="faint small" style={{ marginBottom: 0 }}>Holding cost is {pct(plan.carrying_rate)} a year (the cost of money, <Term t="WACC" />, plus
          storage) on the value of the stock the plan projects.</p>
      </Panel>
      <details className="panel fold" open={hasUrgent || plan.exceptions.length <= 20} data-testid="engine-messages-panel">
        <summary className="panel-head">
          <div className="row wrap" style={{ gap: 10, alignItems: "center" }}>
            <h3>The engine's messages ({plan.exceptions.length})</h3>
            {counts.error > 0 && <Badge sev="error">{counts.error} error{counts.error === 1 ? "" : "s"}</Badge>}
            {counts.warning > 0 && <Badge sev="warning">{counts.warning} warning{counts.warning === 1 ? "" : "s"}</Badge>}
            {counts.info > 0 && <Badge>{counts.info} info</Badge>}
          </div>
        </summary>
        <div className="panel-body stack" style={{ gap: 12 }}>
          <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
            <div className="row wrap" style={{ gap: 6 }}>
              {(["", "error", "warning", "info"] as const).map((s) => (
                <button key={s || "all"} type="button" className={`btn sm ${sev === s ? "primary" : ""}`} onClick={() => setSev(s)}>
                  {s === "" ? `All (${plan.exceptions.length})` : s === "error" ? `Errors (${counts.error})` : s === "warning" ? `Warnings (${counts.warning})` : `Info (${counts.info})`}
                </button>
              ))}
            </div>
            <span className="spacer" />
            <input
              className="input"
              style={{ maxWidth: 280 }}
              placeholder="Filter messages by SKU, site, or text…"
              value={msgQ}
              onChange={(e) => setMsgQ(e.target.value)}
              aria-label="Filter engine messages"
              data-testid="engine-messages-search"
            />
          </div>
          <div className="table-wrap" style={{ maxHeight: 480 }}>
            <ExceptionTable rows={ex} />
          </div>
        </div>
      </details>
    </div>
  );
}

function ExceptionTable({ rows }: { rows: PlanResult["exceptions"] }) {
  const nm = useNames();
  if (!rows.length) return <div className="faint" style={{ padding: "12px 4px" }}>No matching engine messages.</div>;
  return (
    <table className="t engine-msg-table" data-testid="engine-messages-table">
      <thead>
        <tr>
          <th style={{ width: 170 }}>Issue type</th>
          <th style={{ width: 240 }}>Affected item / site</th>
          <th>What happened &amp; why</th>
          <th style={{ width: 110, textAlign: "right" }}>Action</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((e, i) => {
          const where = e.order_id ? href("plan", "orders", e.order_id)
            : e.resource ? href("plan", "capacity", e.resource)
            : e.location && e.product ? href("plan", "node", e.location, e.product) : null;
          const settingsLink = e.location && e.product ? href("material", e.product, e.location, "mrp1") : null;
          const targetLabel = e.resource
            ? nm.res(e.resource)
            : e.product && e.location
              ? `${nm.prod(e.product)} at ${nm.loc(e.location)}`
              : e.product
                ? nm.prod(e.product)
                : e.location
                  ? nm.loc(e.location)
                  : "Network-wide";
          return (
            <tr key={i}>
              <td style={{ verticalAlign: "top" }}>
                <Badge sev={e.severity as Severity}>{codeLabel(e.code)}</Badge>
                {e.date && <div className="faint small" style={{ marginTop: 4 }}>{day(e.date)}</div>}
              </td>
              <td style={{ verticalAlign: "top", fontWeight: 500 }}>
                {where ? <a href={where}>{targetLabel}</a> : targetLabel}
                {e.qty != null && e.qty > 0 && <div className="faint small" style={{ marginTop: 3 }}>Qty: {qty(e.qty)}</div>}
              </td>
              <td style={{ verticalAlign: "top", lineHeight: 1.55, whiteSpace: "normal", minWidth: 320 }}>
                <Msg text={e.message} />
              </td>
              <td style={{ verticalAlign: "top", textAlign: "right", whiteSpace: "nowrap" }}>
                {settingsLink ? (
                  <a className="btn sm" href={settingsLink}>Edit MRP</a>
                ) : where ? (
                  <a className="btn sm" href={where}>Inspect</a>
                ) : (
                  <span className="faint small">—</span>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

// ------------------------------------------------------------------------------------------------
function NodeView({ plan, loc, prod }: { plan: PlanResult; loc?: string; prod?: string }) {
  const [q, setQ] = useState("");
  const exBy = useMemo(() => {
    const m = new Map<string, { n: number; error: boolean }>();
    plan.exceptions.forEach((e) => {
      if (!e.location || !e.product || e.severity === "info") return;
      const k = `${e.location}|${e.product}`;
      const cur = m.get(k) ?? { n: 0, error: false };
      m.set(k, { n: cur.n + 1, error: cur.error || e.severity === "error" });
    });
    return m;
  }, [plan]);
  const nodes = plan.nodes.filter((n) => !q || `${n.location} ${n.product}`.toLowerCase().includes(q.toLowerCase()));
  const node = plan.nodes.find((n) => n.location === loc && n.product === prod) ?? null;
  return (
    <div className="split" style={cols("380px minmax(0,1fr)")}>
      <Panel flush title={<input className="input" placeholder="Filter nodes…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter nodes" />}>
        <div className="table-wrap" style={{ maxHeight: "calc(100vh - 260px)" }}>
          <table className="t nowrap">
            <thead><tr><th>Location</th><th>Product</th><th className="num">LLC</th><th /></tr></thead>
            <tbody>
              {nodes.map((n) => {
                const x = exBy.get(`${n.location}|${n.product}`);
                return (
                  <tr key={`${n.location}|${n.product}`} className={`clickable ${node === n ? "selected" : ""}`}
                    onClick={() => go("plan", "node", n.location, n.product)}>
                    <td><Loc id={n.location} /></td><td><Prod id={n.product} /></td><td className="num">{n.llc}</td>
                    <td>{x ? <Badge sev={x.error ? "error" : "warning"}>{x.n}</Badge> : null}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      {node ? <NodeDetail plan={plan} node={node} /> : <Panel><div className="faint">Select a location–product to see its stock/requirements picture.</div></Panel>}
    </div>
  );
}

function NodeDetail({ plan, node }: { plan: PlanResult; node: PlanResult["nodes"][number] }) {
  const labels = plan.buckets.map((b) => b.label.replace(/^W\d+ /, ""));
  const b = node.buckets;
  const orders = plan.orders.filter((o) => o.location === node.location && o.product === node.product);
  const [sel, setSel] = useState<string | null>(null);
  const rows: [string, (x: typeof b[number]) => number, string?][] = [
    ["Independent demand", (x) => x.gross_independent ?? 0],
    ["Dependent / transfer demand", (x) => x.gross_dependent ?? 0],
    ...(b.some((x) => (x.expiring ?? 0) > 1e-9) ? [["Expires unused", (x: typeof b[number]) => x.expiring ?? 0, "risk"] as [string, (x: typeof b[number]) => number, string]] : []),
    ["Scheduled receipts", (x) => x.scheduled_receipts ?? 0],
    ["Planned receipts", (x) => x.planned_receipts ?? 0],
    ["Projected on hand", (x) => x.projected_on_hand ?? 0, "emph"],
    ["Safety stock", (x) => x.safety_stock ?? 0],
  ];
  // shown only when they carry something: the S&OP build-ahead target, and demand that supply reaches late
  const hasTarget = b.some((x) => (x.target_stock ?? 0) > 1e-9);
  const hasRisk = b.some((x) => (x.at_risk ?? 0) > 1e-9);
  if (hasTarget) rows.push(["Stock target (S&OP)", (x) => x.target_stock ?? 0]);
  if (hasRisk) rows.push(["Demand reached late", (x) => x.at_risk ?? 0, "risk"]);
  return (
    <div className="stack">
      <Panel title={<div className="context-bar"><a href={href("network", node.location)}>{node.location}</a><span>›</span><b>{node.product}</b></div>}
        actions={<a className="btn sm" href={href("material", node.product, node.location, "mrp1")}>Planning settings</a>}>
        <div className="grid-auto small" style={{ marginBottom: 12 }}>
          <div><div className="faint">Strategy · MRP type</div>{node.strategy} · {node.mrp_type}</div>
          <div><div className="faint">Lot sizing</div>{node.lot_policy}</div>
          <div><div className="faint">Safety stock</div>{node.safety_stock_method}<div className="faint">{node.safety_stock_note}</div></div>
          <div><div className="faint">Replenishment lead time</div>{node.lead_time_days != null ? `${qty(node.lead_time_days)} days` : "—"}</div>
          <div><div className="faint">Unit value</div>{money(node.unit_value, plan.currency)}<div className="faint">{node.value_basis === "bom_rollup" ? "BOM Cost Rollup" : node.value_basis.replace(/_/g, " ")}</div></div>
          <div><div className="faint">Sources</div>{node.sources?.length ? node.sources.join(", ") : "none"}</div>
        </div>
        <BucketChart labels={labels} series={[
          { name: "Safety stock", color: "var(--series-2)", values: b.map((x) => x.safety_stock ?? 0), kind: "step" },
          { name: "Projected on hand (end of bucket)", color: "var(--series-1)", values: b.map((x) => x.projected_on_hand ?? 0), kind: "line" },
          ...(hasTarget ? [{ name: "Stock target (S&OP)", color: "var(--series-3)", values: b.map((x) => x.target_stock ?? 0), kind: "step" as const }] : []),
          ...(hasRisk ? [{ name: "Demand reached late", color: "var(--critical)", values: b.map((x) => x.at_risk ?? 0), kind: "column" as const }] : []),
        ]} />
      </Panel>
      <Panel flush title="Stock / requirements by bucket">
        <div className="table-wrap">
          <table className="t">
            <thead><tr><th className="stub">Row</th>{plan.buckets.map((bk) => <th key={bk.index} className="num" title={`${day(bk.start)} – ${day(bk.end)}`}>{bk.label.replace(/^W\d+ /, "")}</th>)}</tr></thead>
            <tbody>
              {rows.map(([label, get, cls]) => (
                <tr key={label} className={cls}>
                  <td className="stub">{label}</td>
                  {b.map((x, i) => {
                    const v = get(x);
                    const neg = label === "Projected on hand" && v < -1e-6;
                    const low = label === "Projected on hand" && !neg && (x.below_safety ?? 0) > 1e-6;
                    const late = cls === "risk" && v > 1e-6;
                    return <td key={i} className={`num ${neg || late ? "neg" : low ? "warnc" : ""}`}
                      title={late ? "Demand in this bucket that the plan covers only after its date" : undefined}>{Math.abs(v) < 1e-9 ? "·" : qty(v)}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Panel flush title={`Planned orders (${orders.length})`} actions={<span className="faint small">Numbers are temporary: each plan hands them out again</span>}>
        <div className="split" style={cols(sel ? "minmax(0,1fr) minmax(0,1fr)" : "minmax(0,1fr)", { gap: 0 })}>
          <div className="table-wrap" style={{ maxHeight: 420 }}>
            <OrderTable plan={plan} orders={orders} sel={sel} onSelect={setSel} compact />
          </div>
          {sel && <div style={{ borderLeft: "1px solid var(--border)", padding: 12, maxHeight: 420, overflow: "auto" }}><PegTree plan={plan} orderId={sel} /></div>}
        </div>
      </Panel>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function CapacityView({ plan, res }: { plan: PlanResult; res?: string }) {
  const r = plan.resources.find((x) => x.resource === res) ?? plan.resources[0];
  if (!r) return <Panel><div className="faint">No resources in this network.</div></Panel>;
  const labels = plan.buckets.map((b) => b.label.replace(/^W\d+ /, ""));
  return (
    <div className="split" style={cols("300px minmax(0,1fr)")}>
      <Panel flush>
        <table className="t nowrap">
          <thead><tr><th>Resource</th><th className="num">Peak</th></tr></thead>
          <tbody>
            {plan.resources.map((x) => {
              const peak = Math.max(0, ...x.buckets.map((b) => (Number.isFinite(b.utilization) ? b.utilization : 9.99)));
              const over = x.buckets.some((b) => b.load_hours > b.capacity_hours + b.overtime_hours + 1e-6);
              const ot = x.buckets.some((b) => b.load_hours > b.capacity_hours + 1e-6);
              return (
                <tr key={x.resource} className={`clickable ${x === r ? "selected" : ""}`} onClick={() => go("plan", "capacity", x.resource)}>
                  <td>{x.resource}<div className="faint small">{x.location} · {x.kind}{x.finite ? "" : " · infinite"}</div></td>
                  <td className="num">{over ? <Badge sev="error">{pct(peak, 0)}</Badge> : ot ? <Badge sev="warning">{pct(peak, 0)}</Badge> : pct(peak, 0)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Panel>
      <div className="stack">
        <Panel title={<div className="context-bar"><span>Resource</span><span>›</span><b>{r.resource}</b></div>}
          actions={<a className="btn sm" href={href("data", "resources", r.resource)}>Edit resource</a>}>
          <BucketChart labels={labels} unit=" h" series={[
            { name: "Load", color: "var(--series-1)", values: r.buckets.map((b) => b.load_hours), kind: "column" },
            { name: "Regular capacity", color: "var(--text-2)", values: r.buckets.map((b) => b.capacity_hours), kind: "step" },
            { name: "Capacity incl. overtime", color: "var(--series-2)", values: r.buckets.map((b) => b.capacity_hours + b.overtime_hours), kind: "step" },
          ]} />
        </Panel>
        <Panel flush title="Load by bucket">
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th className="stub">Hours</th>{plan.buckets.map((b) => <th key={b.index} className="num">{b.label.replace(/^W\d+ /, "")}</th>)}</tr></thead>
              <tbody>
                <tr><td className="stub">Load</td>{r.buckets.map((b) => <td key={b.bucket} className="num">{qty(b.load_hours)}</td>)}</tr>
                <tr><td className="stub">Capacity</td>{r.buckets.map((b) => <td key={b.bucket} className="num">{qty(b.capacity_hours)}</td>)}</tr>
                <tr><td className="stub">Overtime available</td>{r.buckets.map((b) => <td key={b.bucket} className="num">{qty(b.overtime_hours)}</td>)}</tr>
                <tr className="emph"><td className="stub">Utilisation</td>{r.buckets.map((b) => (
                  <td key={b.bucket} className={`num ${b.load_hours > b.capacity_hours + b.overtime_hours + 1e-6 ? "neg" : b.load_hours > b.capacity_hours + 1e-6 ? "warnc" : ""}`}>{pct(b.utilization, 0)}</td>
                ))}</tr>
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function OrdersView({ plan, sel }: { plan: PlanResult; sel?: string }) {
  const [kind, setKind] = useState("");
  const [q, setQ] = useState("");
  const [late, setLate] = useState(false);
  const nm = useNames();
  // by id or by name: "White base" finds WHITE-BASE-BULK
  const rows = plan.orders.filter((o) => (!kind || o.kind === kind) && (!late || (o.delay_days ?? 0) !== 0)
    && (!q || `${o.id} ${o.product} ${nm.prod(o.product)} ${o.location} ${nm.loc(o.location)} ${o.origin ?? ""} ${o.origin ? nm.loc(o.origin) : ""}`.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => a.start_date.localeCompare(b.start_date) || a.id.localeCompare(b.id));
  const LIMIT = 1000;
  return (
    <div className="split" style={cols(sel ? "minmax(0,1fr) 440px" : "minmax(0,1fr)")}>
      <Panel flush title={<div className="row wrap" style={{ flex: 1 }}>
        <input className="input" placeholder="Search id, product, location…" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 260 }} aria-label="Search orders" />
        <select className="select" value={kind} onChange={(e) => setKind(e.target.value)} style={{ width: 150 }} aria-label="Order kind">
          <option value="">All kinds</option><option value="make">Production</option><option value="buy">Purchase</option><option value="transfer">Transfer</option>
        </select>
        <label className="row small"><input type="checkbox" checked={late} onChange={(e) => setLate(e.target.checked)} /> late only</label>
        <span className="faint small">{rows.length} orders</span>
      </div>}>
        <div className="table-wrap" style={{ maxHeight: "calc(100vh - 260px)" }}>
          <OrderTable plan={plan} orders={rows.slice(0, LIMIT)} sel={sel ?? null} onSelect={(id) => go("plan", "orders", id)} />
          {rows.length > LIMIT && <div className="faint small" style={{ padding: 10 }}>Showing the first {LIMIT} of {rows.length} by start date. Filter to narrow the list.</div>}
        </div>
      </Panel>
      {sel && <Panel title={<div className="context-bar"><span>Order</span><span>›</span><b>{sel}</b></div>}
        actions={<a className="btn ghost sm" href={href("plan", "orders")}>Close</a>}><PegTree plan={plan} orderId={sel} /></Panel>}
    </div>
  );
}

function OrderTable({ plan, orders, sel, onSelect, compact }: {
  plan: PlanResult; orders: PlannedOrder[]; sel: string | null; onSelect: (id: string) => void; compact?: boolean;
}) {
  const products = useStore((s) => s.dataset?.products);
  // a planning material is never made itself: its orders only plan the parts its variants share
  const bases = useMemo(() => new Set((products ?? []).map((p) => p.planning_material).filter(Boolean)), [products]);
  return (
    <table className="t nowrap">
      <thead><tr>
        <th>Order</th>{!compact && <th>Product</th>}{!compact && <th>At</th>}<th>From</th>
        <th className="num">Qty</th><th>Start</th><th>Available</th><th className="num">Late</th><th className="num">Cost</th>
      </tr></thead>
      <tbody>
        {orders.map((o) => (
          <tr key={o.id} className={`clickable ${sel === o.id ? "selected" : ""}`} onClick={() => onSelect(o.id)}>
            <td><span className="mono">{o.id}</span> <span className="faint small">{ORDER_LABEL[o.kind]}</span>
              {!o.convertible && <> <Badge>{bases.has(o.product) ? "Planning only" : "ATO"}</Badge></>}</td>
            {!compact && <td><Prod id={o.product} /></td>}
            {!compact && <td><Loc id={o.location} /></td>}
            <td className="small">{o.origin ?? o.source_id}</td>
            <td className="num">{qty(o.qty)}{o.start_qty > o.qty && <div className="faint small">start {qty(o.start_qty)}</div>}</td>
            <td className="small">{day(o.start_date)}{o.start_in_past && <> <Badge sev="warning">past</Badge></>}</td>
            <td className="small">{day(o.available_date)}{o.fence_shifted && <> <Badge sev="info">fence</Badge></>}
              {o.capacity_shift_days !== 0 && <> <Badge sev={o.capacity_shift_days > 0 ? "warning" : "info"}>{o.capacity_shift_days > 0 ? `+${o.capacity_shift_days}` : o.capacity_shift_days} d to fit</Badge></>}
              {Object.keys(o.step_resources ?? {}).length > 0 && <> <Badge sev="info">alt. machine</Badge></>}</td>
            <td className="num">{o.delay_days === -1 ? <Badge sev="error">uncovered</Badge> : (o.delay_days ?? 0) > 0 ? <><Badge sev="warning">{o.delay_days} d</Badge>{partOnTime(o) && <div className="faint small">{qty(o.projected_on_time_qty ?? 0)} on time</div>}</> : "·"}</td>
            <td className="num">{money(o.total_cost, plan.currency)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ------------------------------------------------------------------------------------------------
/** Pegging tree: what this order serves (upstream to the customer) and what it depends on. */
function PegTree({ plan, orderId }: { plan: PlanResult; orderId: string }) {
  const nm = useNames();
  const orders = useMemo(() => new Map(plan.orders.map((o) => [o.id, o])), [plan]);
  // the plan comes without its pegging (Phase S): this order's chain is asked for
  const tr = usePlanTrace({ order: orderId });
  const idx = useMemo(() => {
    const reqs = new Map((tr.data?.requirements ?? []).map((r) => [r.id, r]));
    const bySupply = new Map<string, Peg[]>();
    const byReq = new Map<string, Peg[]>();
    const byParent = new Map<string, Requirement[]>();
    for (const p of tr.data?.pegs ?? []) {
      bySupply.set(p.supply_id, [...(bySupply.get(p.supply_id) ?? []), p]);
      byReq.set(p.requirement_id, [...(byReq.get(p.requirement_id) ?? []), p]);
    }
    for (const r of tr.data?.requirements ?? []) if (r.parent_order) byParent.set(r.parent_order, [...(byParent.get(r.parent_order) ?? []), r]);
    return { orders, reqs, bySupply, byReq, byParent };
  }, [orders, tr.data]);
  const o = idx.orders.get(orderId);
  if (!o) return <div className="faint">Order not found.</div>;

  const serves = (id: string, depth: number): JSX.Element[] => (idx.bySupply.get(id) ?? []).map((p, i) => {
    const r = idx.reqs.get(p.requirement_id)!;
    const parent = r.parent_order ? idx.orders.get(r.parent_order) : null;
    return (
      <li key={i}>
        <b className="num">{qty(p.qty)}</b> → {r.kind === "forecast" || r.kind === "sales_order"
          ? <><Badge sev="info">{r.kind === "sales_order" ? "sales order" : "forecast"}</Badge> {r.product} at {r.location} on {day(r.date)}</>
          : parent ? <>{r.kind} requirement of <a href={href("plan", "orders", parent.id)}>{parent.id}</a> ({ORDER_LABEL[parent.kind]} {parent.product} at {parent.location}) on {day(r.date)}</>
          : r.id}
        {parent && depth < 6 && <ul>{serves(parent.id, depth + 1)}</ul>}
      </li>
    );
  });

  const needs = (id: string, depth: number): JSX.Element[] => (idx.byParent.get(id) ?? []).map((r) => {
    const pegs = idx.byReq.get(r.id) ?? [];
    const covered = pegs.reduce((s, p) => s + p.qty, 0);
    return (
      <li key={r.id}>
        needs <b className="num">{qty(r.qty)}</b> {r.product} at {r.location} on {day(r.date)}
        {covered < r.qty - 1e-6 && <> <Badge sev="error">{qty(r.qty - covered)} uncovered</Badge></>}
        <ul>
          {pegs.map((p, i) => {
            const so = p.supply_kind === "order" ? idx.orders.get(p.supply_id) : null;
            return (
              <li key={i}>
                <b className="num">{qty(p.qty)}</b> from {so
                  ? <><a href={href("plan", "orders", so.id)}>{so.id}</a> ({ORDER_LABEL[so.kind]}{so.origin ? ` from ${nm.loc(so.origin)}` : ""}, available {day(so.available_date)})
                    {depth < 6 && <ul>{needs(so.id, depth + 1)}</ul>}</>
                  : p.supply_kind === "on_hand" ? "stock on hand" : `scheduled receipt ${p.supply_id}`}
              </li>
            );
          })}
        </ul>
      </li>
    );
  });

  const buffer = o.for_buffer ?? 0;
  const rounding = o.for_lot_size ?? 0;
  return (
    <div className="peg-tree stack">
      <div>
        <div style={{ fontWeight: 600 }}>{ORDER_LABEL[o.kind]} of {qty(o.qty)} {o.product} at {o.location}</div>
        <div className="muted small">
          {o.origin && <>from {o.origin} · </>}source {o.source_id} · start {day(o.start_date)} · due {day(o.due_date)} · available {day(o.available_date)}
          {o.projected_available_date && o.projected_available_date !== o.available_date && <> · projected {partOnTime(o)
            ? <>{qty(o.projected_on_time_qty ?? 0)} on time, the rest by {day(o.projected_available_date)}</> : day(o.projected_available_date)}</>}
        </div>
        <div className="muted small">Need date {day(o.need_date)} · cost {money(o.total_cost, plan.currency)}{o.shipments ? ` · ${o.shipments} shipment(s)` : ""}</div>
        {(buffer > 1e-6 || rounding > 1e-6) && (
          <div className="muted small">Sized {qty(o.qty - buffer - rounding)} for requirements
            {buffer > 1e-6 && <> · {qty(buffer)} to restore the safety stock or stock target</>}
            {rounding > 1e-6 && <> · {qty(rounding)} lot-size rounding</>}</div>
        )}
      </div>
      {tr.error && <div className="banner error">What this order serves could not be read: {tr.error}</div>}
      {!tr.data && !tr.error && <div className="faint small" role="status">Reading what this order serves and depends on…</div>}
      {tr.data && <>
      <div>
        <h3>Serves</h3>
        {(idx.bySupply.get(o.id) ?? []).length ? <ul>{serves(o.id, 0)}</ul> : <div className="faint small">Not pegged to a requirement: it builds the buffer or is lot-size rounding.</div>}
      </div>
      <div>
        <h3>Depends on</h3>
        {(idx.byParent.get(o.id) ?? []).length ? <ul>{needs(o.id, 0)}</ul> : <div className="faint small">{o.kind === "buy" ? "Bought from the supplier: the end of the chain." : "No inputs."}</div>}
      </div>
      </>}
    </div>
  );
}
