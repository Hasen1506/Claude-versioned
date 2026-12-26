// The planning board: its tools, filters and the Gantt chart.
import { useMemo, useState } from "react";
import type { Dataset, ScheduleResult } from "../../api/types";
import { Panel, Reading } from "../../components/ui";
import { filterScheduleBoard } from "../../lib/impact";
import { useNames } from "../../lib/names";
import { type Move, groupColors, RULE_NAME, hours } from "./shared";
import { Kpis } from "../Schedule";
import { Gantt } from "./Gantt";
import { OrderDetail } from "./Orders";
import { ResourceLoadChart, OrderTimelineChart } from "./Charts";

const ZOOMS: [string, number][] = [["Month", 1.8], ["2 weeks", 4.4], ["Week", 7.2], ["Days", 13]];
const QUICK_RULES: { id: string; label: string }[] = [
  { id: "plan", label: "As planned" },
  { id: "edd", label: "The one due first" },
  { id: "spt", label: "The shortest job" },
  { id: "slack", label: "The one with least time to spare" },
  { id: "cr", label: "The one furthest behind" },
  { id: "campaign", label: "Same kind together, fewer changeovers" },
  { id: "backward", label: "As late as still on time" },
];

export function Board({ res, ds, sel, busy, onMove, onRule, ruleDelta, onClearRuleDelta }: {
  res: ScheduleResult;
  ds: Dataset;
  sel?: string;
  busy: boolean;
  onMove: Move;
  onRule: (rule: string) => void;
  ruleDelta: { rule: string; dLate: number; dTardy: number; dSetup: number } | null;
  onClearRuleDelta: () => void;
}) {
  const [zoom, setZoom] = useState(4.4);
  const [lateOnly, setLateOnly] = useState(false);
  const [bottleneckOnly, setBottleneckOnly] = useState(false);
  const [ppdsOnly, setPpdsOnly] = useState(false);
  const [showLinks, setShowLinks] = useState(true);
  const [query, setQuery] = useState("");
  const order = res.orders.find((o) => o.id === sel) ?? null;
  const colors = useMemo(() => groupColors(res), [res]);
  const nm = useNames();
  const productNames = useMemo(
    () => Object.fromEntries((ds.products ?? []).map((p) => [p.id, p.name || p.id])),
    [ds.products],
  );
  const ppdsKeys = useMemo(
    () => new Set((ds.location_products ?? []).filter((lp) => Boolean(lp.advanced_planning)).map((lp) => `${lp.location}|${lp.product}`)),
    [ds.location_products],
  );
  const ppdsOrderIds = useMemo(
    () => new Set(res.orders.filter((o) => ppdsKeys.has(`${o.location}|${o.product}`)).map((o) => o.id)),
    [res.orders, ppdsKeys],
  );
  const baseFiltered = useMemo(
    () => filterScheduleBoard(res, { lateOnly, bottleneckOnly, query }, productNames),
    [res, lateOnly, bottleneckOnly, query, productNames],
  );
  const filtered = useMemo(() => {
    if (!ppdsOnly) return baseFiltered;
    const matchingOrderIds = new Set([...baseFiltered.matchingOrderIds].filter((id) => ppdsOrderIds.has(id)));
    return {
      ...baseFiltered,
      matchingOrderIds,
      routingLinks: baseFiltered.routingLinks.filter((l) => matchingOrderIds.has(l.orderId)),
    };
  }, [baseFiltered, ppdsOnly, ppdsOrderIds]);
  const found = res.search.mode === "optimized" && res.search.moves_accepted > 0;
  const activeRule = res.search.mode === "manual" || found ? null : res.search.mode === "rule" ? res.search.start_rule : "plan";

  const fmtSigned = (n: number, fmt: (v: number) => string) =>
    Math.abs(n) < 1e-6 ? "0" : `${n < 0 ? "−" : "+"}${fmt(Math.abs(n))}`;

  return (
    <div className="stack">
      <Panel flush title="Planning board" actions={
        <div className="row wrap board-tools" style={{ gap: 8 }}>
          <label className="row small muted" style={{ gap: 6 }}>First on each machine
            <select className="select" style={{ width: "auto" }} value={activeRule ?? ""} disabled={busy} data-testid="gantt-rule-switcher" aria-label="First on each machine"
              onChange={(e) => onRule(e.target.value)}>
              {!activeRule && <option value="">{res.search.mode === "manual" ? "as you moved it" : "best order found"}</option>}
              {QUICK_RULES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </select></label>
          <button type="button" className={`btn sm ${found ? "" : "primary"}`} disabled={busy} onClick={() => onRule("improve")} data-testid="optimize-sa-btn"
            title="Tries many orders of the jobs and keeps the one with the least lateness and changeover time, weighed as in the settings">
            {busy ? "Working…" : "Improve"}
          </button>
          <div className="seg" role="group" aria-label="Time shown">
            {ZOOMS.map(([l, z]) => <button key={l} type="button" className={zoom === z ? "on" : ""} aria-pressed={zoom === z} onClick={() => setZoom(z)}>{l}</button>)}
          </div>
        </div>}>
        <div className="gantt-toolbar" data-testid="gantt-toolbar">
          <div className="row wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn sm toggle" aria-pressed={lateOnly}
              onClick={() => setLateOnly((v) => !v)}
              data-testid="filter-late-only"
            >
              Late only ({filtered.lateCount})
            </button>
            <button
              type="button"
              className="btn sm toggle" aria-pressed={bottleneckOnly}
              onClick={() => setBottleneckOnly((v) => !v)}
              data-testid="filter-bottlenecks"
            >
              Bottlenecks ({filtered.bottleneckResourceIds.size})
            </button>
            {(ppdsOnly || (ppdsOrderIds.size > 0 && ppdsOrderIds.size < res.orders.length)) && <button
            type="button"
            className="btn sm toggle" aria-pressed={ppdsOnly}
            onClick={() => setPpdsOnly((v) => !v)}
            data-testid="filter-ppds-only"
            title="Only products marked for detailed scheduling"
          >
            Marked for scheduling ({ppdsOrderIds.size})
          </button>}
            <button
              type="button"
              className="btn sm toggle" aria-pressed={showLinks}
              onClick={() => setShowLinks((v) => !v)}
              data-testid="toggle-routing-links"
              title="Draw lines between the steps of one production order"
            >
              Links between steps ({filtered.routingLinks.length})
            </button>
            <div className="gantt-search-wrap">
              <input
                type="search"
                className="input sm"
                placeholder="Filter order or product…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Filter orders or products on the planning board"
                data-testid="gantt-search"
              />
              {query && (
                <button type="button" className="btn sm ghost" aria-label="Clear filter" onClick={() => setQuery("")}>✕</button>
              )}
            </div>
          </div>
          <div className="row wrap" style={{ gap: 8 }}>
            {(lateOnly || bottleneckOnly || ppdsOnly || query) && (
              <span className="small faint mono">
                Showing {filtered.matchingOrderIds.size}/{res.orders.length} orders · {filtered.visibleResourceIds.size}/{res.resources.length} resources
              </span>
            )}
            {ruleDelta && (
              <span className="gantt-delta-chip mono" data-testid="gantt-rule-delta">
                <b>{RULE_NAME[ruleDelta.rule] ?? ruleDelta.rule}</b>:
                {" "}late {fmtSigned(ruleDelta.dLate, (v) => `${v}`)} ·
                {" "}tardiness {fmtSigned(ruleDelta.dTardy, hours)} ·
                {" "}setup {fmtSigned(ruleDelta.dSetup, hours)}
                <button type="button" className="btn sm ghost" aria-label="Dismiss rule delta" onClick={onClearRuleDelta}>✕</button>
              </span>
            )}
          </div>
        </div>
        <Gantt
          res={res}
          pxh={zoom}
          sel={order?.id ?? null}
          colors={colors}
          busy={busy}
          onMove={onMove}
          visibleResources={filtered.visibleResourceIds}
          matchingOrders={filtered.matchingOrderIds}
          routingLinks={showLinks || !!order ? filtered.routingLinks : []}
          filterActive={lateOnly || !!query}
          frozenDays={ds.scheduling?.frozen_days ?? 0}
        />
        <div className="legend" style={{ padding: "8px 12px" }}>
          {Object.entries(colors).map(([g, c]) => <span key={g}><span className="key box" style={{ background: c }} />{nm.any(g)}</span>)}
          <span><span className="key box gantt-setup-key" />changeover</span>
          <span><span className="key box gantt-off-key" />off shift</span>
          <span><span className="key box" style={{ background: "transparent", outline: "2px solid var(--critical)" }} />late order</span>
          {showLinks && <span><span className="key box" style={{ background: "var(--ink)", height: 2 }} />link between steps</span>}
          {res.orders.some((o) => o.frozen) && <span><span className="key box" style={{ background: "transparent", outline: "2px dashed var(--ink)" }} />frozen (stays put)</span>}
        </div>
      </Panel>
      {order ? <div data-detail><OrderDetail res={res} id={order.id} busy={busy} onMove={onMove} /></div>
        : <p className="faint small" style={{ margin: 0 }}>Drag a step to another time or to another machine that can do it. Choose a step to see the whole order, its changeovers and when its parts arrive.</p>}

      <Kpis res={res} />

      {/* Machine load by day, and each order's finish against its due date */}
      <div className="ds-charts-grid" data-testid="ds-synchronized-charts">
        <ResourceLoadChart res={res} />
        <OrderTimelineChart res={res} sel={order?.id ?? null} />
      </div>

      <Reading formula={<>Each machine works its list in order. A step starts when the step before it is done, its parts are there and the machine is free;
        then comes the changeover (none after the same product, a short one within a group, else the time in the table) and the run,
        work ÷ efficiency, inside the shifts. Score = w<sub>late</sub>·Σ hours late + w<sub>setup</sub>·Σ changeover hours
        + w<sub>early</sub>·Σ hours early + w<sub>span</sub>·hours to clear the window. A dragged step keeps its new machine and place; every
        other step keeps its machine and order, and frozen orders keep theirs.</>}
        soWhat={<>The supply plan already keeps to these hours, shifts, changeovers, crews and parts arriving, and this page shows them hour by hour. Its order needn't be the best one. Try another rule, look for a better order or drag a step, then send the dates to the plan.</>} />
    </div>
  );
}
