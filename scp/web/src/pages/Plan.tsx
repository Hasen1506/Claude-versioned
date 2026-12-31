import { useDraft } from "../lib/draft";
import { planRows } from "../lib/sheets";
import { download, toCsv } from "../lib/tabular";
import { useMemo, useState } from "react";
import type { Dataset, Peg, PlanResult, PlannedOrder, Requirement } from "../api/types";
import { NewWeek } from "../components/NewWeek";
import { BucketChart } from "../components/charts";
import {
  Badge, cols, Empty, MoreRows, Panel, Provenance, ROW_LIMIT, RunButton, SolverIO, StageHeader, StaleMark, StatTile, Tabs, Term, type Severity, PickRow } from "../components/ui";
import { Situations } from "../components/Situations";
import { situations, codeLabel } from "../lib/situations";
import { addDays, bucketWords, day, dayShort, money, ORDER_LABEL, pct, plural, qty, unitMoney } from "../lib/format";
import { Loc, Msg, Prod, useNames } from "../lib/names";
import { go, href } from "../lib/router";
import { isStale, store, usePlanTrace, useStore } from "../state/store";
import { enumOptionLabel } from "../schema/SchemaForm";
import { coveredOnTime } from "../lib/covered";
import { firmCandidates } from "../lib/firm";
import { Firming } from "./Firming";

/** Part of a late order is still on time: its inputs are only partly late (the part in stock ships as planned). */
const partOnTime = (o: PlannedOrder) => (o.projected_on_time_qty ?? 0) > 1e-9 && (o.projected_on_time_qty ?? 0) < o.qty - 1e-9;

type View = "overview" | "node" | "capacity" | "firm" | "orders" | "week";

export function Plan({ route }: { route: string[] }) {
  const run = useStore((s) => s.runs.plan);
  const plan = run.data;
  const stale = useStore((s) => isStale(s, "plan"));
  const blocking = useStore((s) => s.validation?.blocking ?? false);
  const view = ((route[1] as View) || "overview") as View;
  const ds = useStore((s) => s.dataset);
  const planning = useStore((s) => !!s.planning);

  const head = (
    <StageHeader title="Supply plan" kicker="What to make, buy and move, when and where, so every customer need is met."
      how={<>Each place's needs (forecast and customer orders) are met first from stock, then from orders already on their way, and what is
        still missing becomes a new order, dated back by its lead time (<Term t="MRP" /> for making and buying, <Term t="DRP" /> for moving).
        Then the <a href={href("schedule")}>shop-floor schedule</a> fits the runs into the machines' hours, what is wanted first going first, and its dates are the ones shown here.
        See <a href={href("capacity")}>Machine load</a> first for weeks that ask for more hours than there are.</>}
      answer={plan?.ok && <>{coveredOnTime(plan.kpis) === null ? "There is no demand to cover yet. The plan has " : <>{pct(plan.kpis.on_time_fill_rate)} of demand is covered on time, with </>}{qty((plan.kpis.orders_make ?? 0) + (plan.kpis.orders_buy ?? 0) + (plan.kpis.orders_transfer ?? 0))} orders
        to make, buy and move costing {money(plan.kpis.total_cost, plan.currency)} over {plural(plan.buckets.length, "week")}.</>}
      right={<>
      {plan?.ok && <Provenance kind="solved" at={run.at} stale={stale} />}
      <RunButton running={run.running} has={!!plan} onClick={() => store.run("plan")} disabled={blocking} first="Calculate plan" testId="run-mrp-live-btn" /></>} />
  );
  const body = (children: React.ReactNode) => <div>{head}<div className="content">{children}</div></div>;
  if (run.error) return body(<div className="banner error" role="alert"><Badge sev="error">Plan failed</Badge>{run.error}</div>);
  if (!plan) {
    return body(<>
      <SolverIO answers="What to make, buy and move, when, where, and how much: with stock, capacity load and exceptions."
        from="Demand, stock, orders on their way, suppliers, bills of materials, routings, lanes, calendars and planning policies."
        feeds="Capacity, the shop-floor schedule, order promising, money and performance." />
      <div style={{ height: 14 }} />
      <Panel><Empty title={blocking ? "Some data must be put right first" : run.running || planning ? "Working out the plan…" : "No plan yet"}>
        {!blocking && (run.running || planning) ? null : blocking ? <a className="btn" href={href("readiness")}>See what is wrong</a> : <p>Press <b>Calculate plan</b> above to work out what to make, buy and move.</p>}
      </Empty></Panel></>);
  }
  if (!plan.ok) {
    return body(<div className="banner error"><Badge sev="error">Not planned</Badge>Some data must be put right before a plan can be made. <a href={href("readiness")}>See what is wrong</a>.</div>);
  }
  return body(<>
    {ds && <NewWeek ds={ds} />}
    {stale && <StaleMark what="plan" onRerun={() => store.run("plan")} busy={run.running} />}
    <Tabs<View> value={view === "week" ? "orders" : view} onChange={(v) => go("plan", v)} tabs={[
      { id: "overview", label: "Overview" },
      { id: "node", label: "Stock and needs", count: plan.nodes.length },
      { id: "capacity", label: "Capacity load", count: plan.resources.length },
      { id: "firm", label: "Firm orders", count: ds ? firmCandidates(ds, plan.orders).length || undefined : undefined },
      { id: "orders", label: "Planned orders", count: plan.orders.length },
    ]} />
    {view === "overview" && <Overview plan={plan} ds={ds!} />}
    {view === "node" && <NodeView plan={plan} loc={route[2]} prod={route[3]} />}
    {view === "capacity" && <CapacityView plan={plan} res={route[2]} />}
    {view === "firm" && ds && <Firming ds={ds} />}
    {(view === "orders" || view === "week") && <OrdersView plan={plan} sel={route[2]} view={view} />}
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
          title="See where demand is late"
        >
          <StatTile
            label="Demand on time"
            value={coveredOnTime(k) === null ? "—" : pct(k.on_time_fill_rate)}
            sub={coveredOnTime(k) === null ? "No demand yet →" : `${qty(k.on_time_qty)} of ${qty(k.independent_demand)} units →`}
            tone={(coveredOnTime(k) ?? 1) < 0.95 ? "hl" : undefined}
          />
        </a>
        <a className="stat-tile-link" href={href("plan", "orders")} title="See all planned orders">
          <StatTile
            label="Planned orders"
            value={qty(totalOrders)}
            sub={`${k.orders_make} make · ${k.orders_buy} buy · ${k.orders_transfer} move →`}
          />
        </a>
        <a className="stat-tile-link" href={href("finance")} title="See the cost breakdown">
          <StatTile label="Total plan cost" value={money(k.total_cost, c)} sub={`over ${plan.buckets.length} weeks →`} />
        </a>
        <StatTile label="Average stock value" value={money(k.inventory_value_avg, c)} sub={`start ${money(k.inventory_value_start, c)} → end ${money(k.inventory_value_end, c)}`} />
        <a
          className="stat-tile-link"
          href={peak ? href("plan", "capacity", peak.r.resource) : href("plan", "capacity")}
          title="See machine load"
        >
          <StatTile
            label="Busiest machine's load"
            value={pct(k.max_utilization, 0)}
            sub={peak && peakBucket ? `${nm.res(peak.r.resource)}, ${bucketWords(peakBucket)} →` : "of its regular capacity"}
            tone={(k.max_utilization ?? 0) > 1.0 ? "hl" : undefined}
          />
        </a>
      </div>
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
      <details className="panel fold" data-testid="engine-messages-panel">
        <summary className="panel-head">
          <div className="row wrap" style={{ gap: 10, alignItems: "center" }}>
            <h3>Every message behind this ({plan.exceptions.length})</h3>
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
              placeholder="Product, place or text"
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
  const [limit, setLimit] = useState(ROW_LIMIT);
  if (!rows.length) return <div className="faint" style={{ padding: "12px 4px" }}>No matching messages.</div>;
  const shown = rows.slice(0, limit);
  return (
    <>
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
        {shown.map((e, i) => {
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
            <tr key={`${e.code}-${e.order_id ?? e.resource ?? `${e.location ?? ""}|${e.product ?? ""}`}-${e.date ?? ""}-${i}`}>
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
                  <a className="btn sm" href={settingsLink}>Planning settings</a>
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
    {rows.length > shown.length && (
      <div className="row wrap" style={{ gap: 8, alignItems: "center", padding: "6px 10px" }}>
        <MoreRows shown={shown.length} total={rows.length} what="messages" how="Filter above or show more below." />
        <button type="button" className="btn sm" onClick={() => setLimit((n) => n + ROW_LIMIT)}>
          Show {Math.min(ROW_LIMIT, rows.length - shown.length)} more
        </button>
      </div>
    )}
    </>
  );
}

// ------------------------------------------------------------------------------------------------
function NodeView({ plan, loc, prod }: { plan: PlanResult; loc?: string; prod?: string }) {
  const [q, setQ] = useState("");
  const nm = useNames();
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
  const nodes = plan.nodes.filter((n) => !q || `${n.location} ${n.product} ${nm.loc(n.location)} ${nm.prod(n.product)}`.toLowerCase().includes(q.toLowerCase()));
  const node = plan.nodes.find((n) => n.location === loc && n.product === prod) ?? null;
  return (
    <div className="split" style={cols("380px minmax(0,1fr)")}>
      <Panel flush title={<input className="input" placeholder="Find a product or place…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a product or place" />}>
        <div className="table-wrap" style={{ maxHeight: "calc(100vh - 260px)" }}>
          <table className="t">
            <thead><tr><th>Product</th><th>Place</th><th><span className="sr">Messages</span></th></tr></thead>
            <tbody>
              {nodes.map((n) => {
                const x = exBy.get(`${n.location}|${n.product}`);
                return (
                  <PickRow key={`${n.location}|${n.product}`} selected={node === n} onPick={() => go("plan", "node", n.location, n.product)}>
                    <td><Prod id={n.product} /></td><td><Loc id={n.location} /></td>
                    <td>{x ? <Badge sev={x.error ? "error" : "warning"}>{x.n}</Badge> : null}</td>
                  </PickRow>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      {node ? <div data-detail><NodeDetail plan={plan} node={node} /></div> : <Panel><div className="faint">Pick a product to see what it needs, what is coming and how much stock is left each week.</div></Panel>}
    </div>
  );
}

function NodeDetail({ plan, node }: { plan: PlanResult; node: PlanResult["nodes"][number] }) {
  const labels = plan.buckets.map((b) => dayShort(b.start));
  const b = node.buckets;
  const orders = plan.orders.filter((o) => o.location === node.location && o.product === node.product);
  const [sel, setSel] = useState<string | null>(null);
  const rows: [string, (x: typeof b[number]) => number, string?][] = [
    ["Customers and forecast need", (x) => x.gross_independent ?? 0],
    ["Production and other places need", (x) => x.gross_dependent ?? 0],
    ...(b.some((x) => (x.expiring ?? 0) > 1e-9) ? [["Expires unused", (x: typeof b[number]) => x.expiring ?? 0, "risk"] as [string, (x: typeof b[number]) => number, string]] : []),
    ["Already on order", (x) => x.scheduled_receipts ?? 0],
    ["New orders arriving", (x) => x.planned_receipts ?? 0],
    ["Stock at the end", (x) => x.projected_on_hand ?? 0, "emph"],
    ["Safety stock", (x) => x.safety_stock ?? 0],
  ];
  // shown only when they carry something: the S&OP build-ahead target, and demand that supply reaches late
  const hasTarget = b.some((x) => (x.target_stock ?? 0) > 1e-9);
  const hasRisk = b.some((x) => (x.at_risk ?? 0) > 1e-9);
  if (hasTarget) rows.push(["Stock target from the capacity plan", (x) => x.target_stock ?? 0]);
  if (hasRisk) rows.push(["Supplied late", (x) => x.at_risk ?? 0, "risk"]);
  return (
    <div className="stack">
      <Panel title={<div className="context-bar"><b><Prod id={node.product} /></b><span>at</span><a href={href("network", node.location)}><Loc id={node.location} /></a></div>}
        actions={<a className="btn sm" href={href("material", node.product, node.location, "mrp1")}>Planning settings</a>}>
        <div className="grid-auto small" style={{ marginBottom: 12 }}>
          <div><div className="faint">Planned for</div>{enumOptionLabel("strategy", node.strategy)}<div className="faint">{enumOptionLabel("mrp_type", node.mrp_type)}</div></div>
          <div><div className="faint">Order size</div>{enumOptionLabel("policy", node.lot_policy)}</div>
          <div><div className="faint">Time to get more</div>{node.lead_time_days != null ? `${qty(node.lead_time_days)} days` : "—"}</div>
          <div><div className="faint">Cost of one</div>{node.unit_value > 0 ? unitMoney(node.unit_value, plan.currency) : "—"}<div className="faint">{node.value_basis}</div></div>
          <div style={{ gridColumn: "1 / -1" }}><div className="faint">Safety stock</div>{qty(b[0]?.safety_stock ?? 0)}<span className="faint"> · {node.safety_stock_note}</span></div>
        </div>
        <BucketChart labels={labels} series={[
          { name: "Safety stock", color: "var(--series-2)", values: b.map((x) => x.safety_stock ?? 0), kind: "step" },
          { name: "Stock at the end of the period", color: "var(--series-1)", values: b.map((x) => x.projected_on_hand ?? 0), kind: "line" },
          ...(hasTarget ? [{ name: "Stock target from the capacity plan", color: "var(--series-3)", values: b.map((x) => x.target_stock ?? 0), kind: "step" as const }] : []),
          ...(hasRisk ? [{ name: "Supplied late", color: "var(--critical)", values: b.map((x) => x.at_risk ?? 0), kind: "column" as const }] : []),
        ]} />
      </Panel>
      <Panel flush title="Needs, supply and stock">
        <div className="table-wrap">
          <table className="t">
            <thead><tr><th className="stub">Units, period from</th>{plan.buckets.map((bk) => <th key={bk.index} className="num" title={bucketWords(bk)}>{dayShort(bk.start)}</th>)}</tr></thead>
            <tbody>
              {rows.map(([label, get, cls]) => (
                <tr key={label} className={cls}>
                  <td className="stub">{label}</td>
                  {b.map((x, i) => {
                    const v = get(x);
                    const neg = label === "Stock at the end" && v < -1e-6;
                    const low = label === "Stock at the end" && !neg && (x.below_safety ?? 0) > 1e-6;
                    const late = cls === "risk" && v > 1e-6;
                    return <td key={i} className={`num ${neg || late ? "neg" : low ? "warnc" : ""}`}
                      title={late ? "Needed in this period, but supplied only after its date" : undefined}>{Math.abs(v) < 1e-9 ? "·" : qty(v)}</td>;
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
  const nm = useNames();
  const r = plan.resources.find((x) => x.resource === res) ?? plan.resources[0];
  if (!r) return <Panel><div className="faint">No machines or lines are entered.</div></Panel>;
  const labels = plan.buckets.map((b) => dayShort(b.start));
  return (
    <div className="split" style={cols("300px minmax(0,1fr)")}>
      <Panel flush>
        <table className="t">
          <thead><tr><th>Machine or team</th><th className="num">Asked at most</th></tr></thead>
          <tbody>
            {plan.resources.map((x) => {
              const peak = Math.max(0, ...x.buckets.map((b) => (b.asked_hours <= 0 ? 0 : b.capacity_hours > 0 ? b.asked_hours / b.capacity_hours : 9.99)));
              const over = x.finite && x.buckets.some((b) => b.asked_hours > b.capacity_hours + b.overtime_hours + 1e-6);
              const ot = x.buckets.some((b) => b.asked_hours > b.capacity_hours + 1e-6);
              return (
                <PickRow key={x.resource} selected={x === r} onPick={() => go("plan", "capacity", x.resource)}>
                  <td>{nm.res(x.resource)}<div className="faint small">{nm.loc(x.location)}{x.finite ? "" : ", no limit set"}</div></td>
                  <td className="num">{over ? <><b className="flag error">{pct(peak, 0)}</b><div className="flag error">over</div></> : ot ? <><b className="flag warning">{pct(peak, 0)}</b><div className="flag warning">overtime</div></> : pct(peak, 0)}</td>
                </PickRow>
              );
            })}
          </tbody>
        </table>
      </Panel>
      <div className="stack">
        <Panel title={<div className="context-bar"><b>{nm.res(r.resource)}</b><span>at {nm.loc(r.location)}</span></div>}
          actions={<a className="btn sm" href={href("data", "resources", r.resource)}>Edit hours and shifts</a>}>
          <BucketChart labels={labels} unit=" h" series={[
            { name: "Runs as fitted in", color: "var(--series-1)", values: r.buckets.map((b) => b.load_hours), kind: "column" },
            { name: "Asked for by the wanted dates", color: "var(--critical)", values: r.buckets.map((b) => b.asked_hours), kind: "step" },
            { name: "Normal hours", color: "var(--text-2)", values: r.buckets.map((b) => b.capacity_hours), kind: "step" },
            { name: "With overtime", color: "var(--series-2)", values: r.buckets.map((b) => b.capacity_hours + b.overtime_hours), kind: "step" },
          ]} />
        </Panel>
        <Panel flush title="Hours needed and available">
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th className="stub">Hours, period from</th>{plan.buckets.map((b) => <th key={b.index} className="num" title={bucketWords(b)}>{dayShort(b.start)}</th>)}</tr></thead>
              <tbody>
                <tr><td className="stub">Asked for by the wanted dates</td>{r.buckets.map((b) => <td key={b.bucket} className={`num ${r.finite && b.asked_hours > b.capacity_hours + b.overtime_hours + 1e-6 ? "neg" : b.asked_hours > b.capacity_hours + 1e-6 ? "warnc" : ""}`}>{qty(b.asked_hours)}</td>)}</tr>
                <tr><td className="stub">Runs as fitted in</td>{r.buckets.map((b) => <td key={b.bucket} className="num">{qty(b.load_hours)}</td>)}</tr>
                <tr><td className="stub">Normal hours</td>{r.buckets.map((b) => <td key={b.bucket} className="num">{qty(b.capacity_hours)}</td>)}</tr>
                <tr><td className="stub">Overtime possible</td>{r.buckets.map((b) => <td key={b.bucket} className="num">{qty(b.overtime_hours)}</td>)}</tr>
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
function OrdersView({ plan, sel, view }: { plan: PlanResult; sel?: string; view: "orders" | "week" }) {
  const [kind, setKind] = useDraft("plan.orders.kind", "");
  const [q, setQ] = useDraft("plan.orders.find", "");
  const [late, setLate] = useDraft("plan.orders.late", false);
  const week = view === "week";      // Home's "this week": the orders that start within seven days, an address of its own
  const ds = useStore((s) => s.dataset);
  const nm = useNames();
  // by id or by name: "White base" finds WHITE-BASE-BULK
  const cut = ds ? addDays(ds.settings.planning_start, 7) : "";
  const rows = plan.orders.filter((o) => (!week || o.start_date < cut) && (!kind || o.kind === kind) && (!late || (o.delay_days ?? 0) !== 0)
    && (!q || `${o.id} ${o.product} ${nm.prod(o.product)} ${o.location} ${nm.loc(o.location)} ${o.origin ?? ""} ${o.origin ? nm.loc(o.origin) : ""}`.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => a.start_date.localeCompare(b.start_date) || a.id.localeCompare(b.id));
  const LIMIT = 1000;
  return (
    <div className="split" style={cols(sel ? "minmax(0,1fr) 440px" : "minmax(0,1fr)")}>
      <Panel flush title={<div className="row wrap list-tools">
        <input className="input" placeholder="Find a product, place or number…" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: "1 1 170px", maxWidth: 260 }} aria-label="Search orders" />
        <select className="select" value={kind} onChange={(e) => setKind(e.target.value)} style={{ width: 125 }} aria-label="Order kind">
          <option value="">All kinds</option><option value="make">Production</option><option value="buy">Purchase</option><option value="transfer">Transfer</option>
        </select>
        <label className="row small"><input type="checkbox" checked={week} onChange={(e) => go("plan", e.target.checked ? "week" : "orders")} /> starts this week</label>
        <label className="row small"><input type="checkbox" checked={late} onChange={(e) => setLate(e.target.checked)} /> late only</label>
        <span className="faint small">{rows.length} orders</span>
      </div>} actions={<button className="btn sm" disabled={!rows.length || !ds} onClick={() => download(`supply-plan-${ds!.settings.planning_start}.csv`, toCsv(planRows(ds!, rows, plan.currency)))}>Export CSV</button>}>
        <div className="table-wrap" style={{ maxHeight: "calc(100vh - 260px)" }}>
          <OrderTable plan={plan} orders={rows.slice(0, LIMIT)} sel={sel ?? null} onSelect={(id) => go("plan", view, id)} />
          {rows.length > LIMIT && <div className="faint small" style={{ padding: 10 }}>Showing the first {LIMIT} of {rows.length} by start date. Filter to narrow the list.</div>}
        </div>
      </Panel>
      {sel && <div data-detail><Panel title={<div className="context-bar"><span>Order</span><span>›</span><b>{sel}</b></div>}
        actions={<a className="btn ghost sm" href={href("plan", view)}>Close</a>}><PegTree plan={plan} orderId={sel} /></Panel></div>}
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
        {!compact && <th>Product</th>}<th className="num">Qty</th><th>Start</th><th>Available</th><th className="num">Late</th><th>Order</th>
        {!compact && <th>At</th>}<th>From</th><th className="num">Cost</th>
      </tr></thead>
      <tbody>
        {orders.map((o) => (
          <PickRow key={o.id} cell={compact ? 1 : 0} selected={sel === o.id} onPick={() => onSelect(o.id)}>
            {!compact && <td><Prod id={o.product} /></td>}
            <td className="num">{qty(o.qty)}{o.start_qty > o.qty && <div className="faint small">{qty(o.start_qty)} started</div>}</td>
            <td className="small">{day(o.start_date)}{o.start_in_past && <> <span className="flag warning" title="To be on time it had to start before today">overdue</span></>}</td>
            <td className="small" >{day(o.available_date)}{(o.parts?.length ?? 0) > 1 && <div className="faint small">first of {o.parts!.length} parts {day(o.parts![0].date)}</div>}{o.fence_shifted && <div className="faint small">after the fixed period</div>}
              {o.capacity_shift_days !== 0 && <div className={o.capacity_shift_days > 0 ? "flag warning" : "faint small"}>{o.capacity_shift_days > 0 ? `+${o.capacity_shift_days}` : o.capacity_shift_days} days to fit</div>}
              {Object.keys(o.step_resources ?? {}).length > 0 && <div className="faint small">on another machine</div>}</td>
            <td className="num">{o.delay_days === -1 ? <span className="flag error">no date</span> : (o.delay_days ?? 0) > 0 ? <><span className="flag warning">{o.delay_days} d</span>{partOnTime(o) && <div className="faint small">{qty(o.projected_on_time_qty ?? 0)} on time</div>}</> : "·"}</td>
            <td><span className="mono">{o.id}</span> <span className="faint small">{ORDER_LABEL[o.kind]}</span>
              {!o.convertible && <div className="faint small">{bases.has(o.product) ? "planning only" : "made to order"}</div>}</td>
            {!compact && <td><Loc id={o.location} /></td>}
            <td className="small">{o.origin ? <Loc id={o.origin} /> : "made here"}</td>
            <td className="num">{money(o.total_cost, plan.currency)}</td>
          </PickRow>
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
    const what = <>{nm.prod(r.product)} at {nm.loc(r.location)}, {day(r.date)}</>;
    return (
      <li key={i}>
        <b className="num">{qty(p.qty)}</b> for {r.kind === "forecast" || r.kind === "sales_order"
          ? <><Badge sev="info">{r.kind === "sales_order" ? "customer order" : "forecast"}</Badge> {what}</>
          : parent ? <><a href={href("plan", "orders", parent.id)}>{parent.id}</a>, {ORDER_LABEL[parent.kind].toLowerCase()} of {nm.prod(parent.product)} at {nm.loc(parent.location)}, {day(r.date)}</>
          : what}
        {parent && depth < 6 && <ul>{serves(parent.id, depth + 1)}</ul>}
      </li>
    );
  });

  const needs = (id: string, depth: number): JSX.Element[] => (idx.byParent.get(id) ?? []).map((r) => {
    const pegs = idx.byReq.get(r.id) ?? [];
    const covered = pegs.reduce((s, p) => s + p.qty, 0);
    return (
      <li key={r.id}>
        needs <b className="num">{qty(r.qty)}</b> {nm.prod(r.product)} at {nm.loc(r.location)} on {day(r.date)}
        {covered < r.qty - 1e-6 && <> <Badge sev="error">{qty(r.qty - covered)} with nothing to cover it</Badge></>}
        <ul>
          {pegs.map((p, i) => {
            const so = p.supply_kind === "order" ? idx.orders.get(p.supply_id) : null;
            return (
              <li key={i}>
                <b className="num">{qty(p.qty)}</b> from {so
                  ? <><a href={href("plan", "orders", so.id)}>{so.id}</a> ({ORDER_LABEL[so.kind]}{so.origin ? ` from ${nm.loc(so.origin)}` : ""}, available {day(so.available_date)})
                    {depth < 6 && <ul>{needs(so.id, depth + 1)}</ul>}</>
                  : p.supply_kind === "on_hand" ? "stock on hand" : `${p.supply_id}, already on order`}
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
        <div style={{ fontWeight: 600 }}>{ORDER_LABEL[o.kind]} of {qty(o.qty)} {nm.prod(o.product)} {o.kind === "make" ? "at" : "for"} {nm.loc(o.location)}</div>
        <div className="muted small">
          {o.origin && <>From {nm.loc(o.origin)}. </>}Start {day(o.start_date)}, ready to use {day(o.available_date)}, needed {day(o.need_date)}
          {o.projected_available_date && o.projected_available_date !== o.available_date && <>. Expected {partOnTime(o)
            ? <>{qty(o.projected_on_time_qty ?? 0)} on time, the rest by {day(o.projected_available_date)}</> : day(o.projected_available_date)}</>}
          {(o.parts?.length ?? 0) > 1 && <>. It comes in parts: {o.parts!.map((p) => `${qty(p.qty)} on ${day(p.date)}`).join(", ")}</>}
        </div>
        <div className="muted small">Costs {money(o.total_cost, plan.currency)}{o.shipments ? ` in ${plural(o.shipments, "shipment")}` : ""}</div>
        {(buffer > 1e-6 || rounding > 1e-6) && (
          <div className="muted small">Why this many: {[
            [o.qty - buffer - rounding, "needed"],
            [buffer, "to bring the safety stock back up"],
            [rounding, "to fill the order size, used by later needs"],
          ].filter(([n]) => (n as number) > 1e-6).map(([n, why]) => `${qty(n as number)} ${why}`).join(", ")}.</div>
        )}
      </div>
      {tr.error && <div className="banner error" role="alert">What this order serves could not be read: {tr.error}</div>}
      {!tr.data && !tr.error && <div className="faint small" role="status">Reading what this order serves and depends on…</div>}
      {tr.data && <>
      <div>
        <h3>What it is for</h3>
        {(idx.bySupply.get(o.id) ?? []).length ? <ul>{serves(o.id, 0)}</ul> : <div className="faint small">No single need: it brings the safety stock back up or fills the order size.</div>}
      </div>
      <div>
        <h3>What it needs</h3>
        {(idx.byParent.get(o.id) ?? []).length ? <ul>{needs(o.id, 0)}</ul> : <div className="faint small">{o.kind === "buy" ? "Bought from the supplier, so nothing else is needed." : "Nothing."}</div>}
      </div>
      </>}
    </div>
  );
}
