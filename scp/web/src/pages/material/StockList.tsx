// Stock and requirements, line by line, with the chart above them.
import { useMemo, useState } from "react";
import type { Dataset, PlanResult } from "../../api/types";
import { CardTable, Badge, Empty, Panel, useTooltip } from "../../components/ui";
import { useWidth } from "../../components/charts";
import { day, plural, qty } from "../../lib/format";
import { useNames } from "../../lib/names";
import { buildMd04Timeline, type Md04ChartPoint } from "../../lib/planningViews";
import { href } from "../../lib/router";
import { codeLabel } from "../../lib/situations";
import { freshness, store, usePlanTrace, useStore } from "../../state/store";

/** SAP MD04 Projected Available Stock Sawtooth Curve (clean vector SVG with Safety Stock & Zero reference lines). */
function Md04SawtoothChart({
  points,
  safetyStock,
}: {
  points: Md04ChartPoint[];
  safetyStock: number;
}) {
  const tip = useTooltip();
  const [box, W] = useWidth<SVGSVGElement>(820);
  if (points.length === 0) return null;

  const H = 196;
  const PL = 58;
  const PR = 20;
  const PT = 16;
  const PB = 30;
  const plotW = W - PL - PR;
  const plotH = H - PT - PB;

  const vals = points.map((p) => p.available);
  const rawMax = Math.max(safetyStock * 1.25, ...vals, 10);
  const rawMin = Math.min(0, ...vals);
  const pad = Math.max(2, (rawMax - rawMin) * 0.1);
  const yMax = rawMax + pad;
  const yMin = rawMin < 0 ? rawMin - pad : 0;
  const ySpan = Math.max(1e-6, yMax - yMin);

  const xOf = (i: number) => (points.length === 1 ? PL + plotW / 2 : PL + (i / (points.length - 1)) * plotW);
  const yOf = (v: number) => PT + ((yMax - v) / ySpan) * plotH;

  const zeroY = yOf(0);
  const ssY = safetyStock > 0 ? yOf(safetyStock) : null;

  const stepPath = points
    .map((p, i) => {
      const x = xOf(i).toFixed(1);
      const y = yOf(p.available).toFixed(1);
      if (i === 0) return `M ${x} ${y}`;
      return `H ${x} V ${y}`;
    })
    .join(" ");

  const areaPath =
    points.length > 1
      ? `${stepPath} L ${xOf(points.length - 1).toFixed(1)} ${zeroY.toFixed(1)} L ${xOf(0).toFixed(1)} ${zeroY.toFixed(1)} Z`
      : "";

  const yTicks = [yMin, (yMin + yMax) / 2, yMax];
  if (yMin < 0 && yMax > 0) yTicks.push(0);
  const uniqTicks = [...new Set(yTicks.map((v) => Math.round(v)))].sort((a, b) => a - b);

  const xStep = Math.max(1, Math.ceil(points.length / 7));

  return (
    <div className="md04-chart-wrap" data-testid="md04-sawtooth-chart">
      <div className="md04-chart-head">
        <div>
          <span className="md04-chart-title">Projected available stock profile</span>
          <span className="faint small"> · End-of-day balance</span>
        </div>
        <div className="md04-chart-legend small muted">
          <span className="md04-leg-item"><i className="md04-leg-line stock" /> Available stock</span>
          {safetyStock > 0 && <span className="md04-leg-item"><i className="md04-leg-line safety" /> Safety stock ({qty(safetyStock)})</span>}
          <span className="md04-leg-item"><i className="md04-leg-dot danger" /> Stockout (&lt; 0)</span>
        </div>
      </div>
      <svg ref={box} viewBox={`0 0 ${W} ${H}`} className="md04-svg" role="img" aria-label="Projected available stock over time">
        {uniqTicks.map((tv) => {
          const y = yOf(tv);
          return (
            <g key={tv}>
              <line
                x1={PL}
                x2={W - PR}
                y1={y}
                y2={y}
                stroke={tv === 0 ? "var(--ink)" : "var(--border)"}
                strokeOpacity={tv === 0 ? 0.45 : 0.7}
                strokeDasharray={tv === 0 ? undefined : "2 3"}
              />
              <text x={PL - 8} y={y + 4} textAnchor="end" fontSize="12" fill="var(--text-2)" className="mono">
                {qty(tv)}
              </text>
            </g>
          );
        })}

        {ssY !== null && (
          <rect
            x={PL}
            y={Math.min(ssY, zeroY)}
            width={plotW}
            height={Math.abs(zeroY - ssY)}
            fill="var(--warning)"
            fillOpacity={0.08}
          />
        )}

        {yMin < 0 && (
          <rect
            x={PL}
            y={zeroY}
            width={plotW}
            height={Math.max(0, PT + plotH - zeroY)}
            fill="var(--critical)"
            fillOpacity={0.08}
          />
        )}

        {areaPath && <path d={areaPath} fill="var(--accent)" fillOpacity={0.11} />}

        {ssY !== null && (
          <g>
            <line x1={PL} x2={W - PR} y1={ssY} y2={ssY} stroke="var(--warning)" strokeWidth={1.5} strokeDasharray="5 4" />
            <text x={W - PR - 4} y={ssY - 4} textAnchor="end" fontSize="12" fontWeight="600" fill="var(--warning-text)">
              Safety {qty(safetyStock)}
            </text>
          </g>
        )}

        <path d={stepPath} fill="none" stroke="var(--accent)" strokeWidth={2.2} strokeLinejoin="round" />

        {points.map((pt, i) => {
          const x = xOf(i);
          const y = yOf(pt.available);
          const fill = pt.shortage ? "var(--critical)" : pt.belowSafety ? "var(--warning)" : "var(--accent)";
          return (
            <g key={pt.date}>
              <circle
                cx={x}
                cy={y}
                r={pt.shortage || pt.belowSafety ? 4.2 : 3}
                fill={fill}
                stroke="var(--surface)"
                strokeWidth={1.4}
                style={{ cursor: "pointer" }}
                onMouseMove={(e) =>
                  tip.show(
                    e,
                    <div>
                      <b>{day(pt.date)}</b>
                      <div>Available: <b>{qty(pt.available)} u</b></div>
                      {safetyStock > 0 && (
                        <div>
                          vs Safety ({qty(safetyStock)}):{" "}
                          <b>{pt.available - safetyStock >= 0 ? "+" : ""}{qty(pt.available - safetyStock)} u</b>
                        </div>
                      )}
                      {pt.shortage && <div className="neg">Stockout / shortage</div>}
                      {!pt.shortage && pt.belowSafety && <div className="warnc">Below safety stock</div>}
                    </div>,
                  )
                }
                onMouseLeave={tip.hide}
              />
              {(i % xStep === 0 || i === points.length - 1) && (
                <text x={x} y={H - 8} textAnchor="middle" fontSize="12" fill="var(--text-2)">
                  {day(pt.date)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {tip.node}
    </div>
  );
}

type Md04Filter = "all" | "supply" | "demand" | "exceptions";

export function StockList({ ds, plan, prod, loc }: { ds: Dataset; plan: PlanResult | null; prod: string; loc: string }) {
  const nm = useNames();
  const fresh = useStore((s) => freshness(s, "plan"));
  const running = useStore((s) => s.runs.plan.running);
  const tr = usePlanTrace(plan ? { location: loc, product: prod } : null);
  const [filter, setFilter] = useState<Md04Filter>("all");

  const summary = useMemo(
    () => (plan && tr.data ? buildMd04Timeline(ds, plan, tr.data.requirements, prod, loc, nm) : null),
    [ds, plan, tr.data, prod, loc, nm],
  );

  if (!plan) return (
    <Panel><Empty title="Not planned yet">
      <p>This lists stock, orders on their way, planned orders and every need, day by day. Calculate the supply plan to see it.</p>
      <button className="btn primary" disabled={running} onClick={() => store.run("plan")}>{running ? "Planning…" : "Plan"}</button>
    </Empty></Panel>
  );

  const node = plan.nodes.find((n) => n.location === loc && n.product === prod);
  const planEx = plan.exceptions.filter((e) => e.location === loc && e.product === prod && e.severity !== "info");

  if (!node) {
    return (
      <Panel title="Stock and needs">
        <p className="muted">Nothing needs {nm.prod(prod)} at {nm.loc(loc)}, so the plan leaves it alone.</p>
      </Panel>
    );
  }

  if (tr.error) {
    return <div className="banner error">The list could not be read: {tr.error}</div>;
  }

  if (!tr.data || !summary) {
    return <Panel title="Stock and needs"><p className="faint" role="status">Loading…</p></Panel>;
  }

  const visibleRows = summary.rows.filter((r) => {
    if (filter === "supply") return r.kind === "stock" || r.kind === "in";
    if (filter === "demand") return r.kind === "out";
    if (filter === "exceptions") return Boolean(r.exceptionCode);
    return true;
  });

  return (
    <div className="stack" data-testid="md04-redesign">
      {fresh === "stale" && (
        <div className="banner warning">
          Data or orders changed since the last plan.{" "}
          <button className="btn sm" disabled={running} onClick={() => store.run("plan")}>Plan again</button>
        </div>
      )}

      {/* 1. Structured SAP MD04 Header KPI Strip */}
      <div className="md04-kpi-bar" data-testid="md04-kpi-bar">
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Free stock</span>
          <span className="md04-kpi-val num">{qty(summary.onHand)}</span>
          <span className="md04-kpi-sub">
            {summary.daysOfSupply != null ? `enough for ${plural(summary.daysOfSupply, "day")}` : "Nothing needs it"}
          </span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Safety stock</span>
          <span className="md04-kpi-val num">{qty(summary.safetyStock)}</span>
          <span className="md04-kpi-sub">
            {summary.safetyStock > 0
              ? summary.onHand >= summary.safetyStock ? "Stock is above it today" : "Stock is below it today"
              : "None kept"}
          </span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Lead time</span>
          <span className="md04-kpi-val num">
            {summary.leadTimeDays != null ? `${qty(Math.round(summary.leadTimeDays * 10) / 10)} d` : "—"}
          </span>
          <span className="md04-kpi-sub">with checking in</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Coming in / going out</span>
          <span className="md04-kpi-val num">
            <span className="pos">+{qty(summary.totalReceipts)}</span>{" "}
            <span className="faint">/</span>{" "}
            <span>-{qty(summary.totalRequirements)}</span>
          </span>
          <span className="md04-kpi-sub">{summary.avgDailyDemand.toFixed(1)} a day on average</span>
        </div>
        <div className={`md04-kpi ${summary.firstStockoutDate ? "bad" : summary.firstSafetyBreachDate ? "warn" : "ok"}`}>
          <span className="md04-kpi-lbl">Lowest stock ahead</span>
          <span className="md04-kpi-val num">{qty(summary.minAvailable)}</span>
          <span className="md04-kpi-sub">
            {summary.firstStockoutDate
              ? `Short from ${day(summary.firstStockoutDate)}`
              : summary.firstSafetyBreachDate
                ? `Below safety stock ${day(summary.firstSafetyBreachDate)}`
                : "Never runs out"}
          </span>
        </div>
        <div className={`md04-kpi ${summary.exceptionCount + planEx.length > 0 ? "warn" : "ok"}`}>
          <span className="md04-kpi-lbl">To look at</span>
          <span className="md04-kpi-val num">{summary.exceptionCount}</span>
          <span className="md04-kpi-sub">
            {planEx.length > 0 ? `+ ${plural(planEx.length, "message")} from the plan` : "No messages from the plan"}
          </span>
        </div>
      </div>

      {/* 2. Projected Available Stock Sawtooth Chart */}
      <Panel
        title="Stock ahead"
        actions={<a className="btn sm ghost" href={href("plan", "node", loc, prod)}>Week by week →</a>}
      >
        <Md04SawtoothChart points={summary.chartPoints} safetyStock={summary.safetyStock} />
        {planEx.length > 0 && (
          <div className="md04-alerts-strip">
            <span className="small faint" style={{ fontWeight: 700, textTransform: "uppercase" }}>From the plan</span>
            {planEx.map((e, i) => (
              <span key={i} className="md04-alert-item small">
                <Badge sev={e.severity === "error" ? "error" : "warning"}>{codeLabel(e.code)}</Badge>
                {e.date ? ` ${day(e.date)}` : ""}
                {e.qty ? ` · ${qty(e.qty)}` : ""}
              </span>
            ))}
          </div>
        )}
      </Panel>

      {/* 3. Authentic SAP MD04 7-Column Stock/Requirements Ledger */}
      <Panel
        flush
        title={`Everything that comes in and goes out (${visibleRows.length} of ${summary.rows.length})`}
        actions={
          <div className="md04-filter-bar" role="group" aria-label="Filter the list">
            {(
              [
                ["all", `All (${summary.rows.length})`],
                ["supply", "Coming in"],
                ["demand", "Requirements"],
                ["exceptions", `To look at (${summary.exceptionCount})`],
              ] as [Md04Filter, string][]
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`btn sm ${filter === k ? "primary" : "ghost"}`}
                onClick={() => setFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
        }
      >
        <div className="table-wrap">
          <CardTable className="md04-table" testId="md04-ledger-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>What</th>
                <th>Which one</th>
                <th className="num">In / out</th>
                <th className="num">Stock after</th>
                <th className="num">Above safety stock</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((r) => {
                const rowTone =
                  r.availableAfter < -1e-6
                    ? "md04-row-short"
                    : r.exceptionSeverity === "warning"
                      ? "md04-row-warn"
                      : r.kind === "stock"
                        ? "md04-row-stock"
                        : "";
                return (
                  <tr key={r.id} className={rowTone}>
                    <td className="nowrap mono small">{day(r.date)}</td>
                    <td className="nowrap">
                      <span className={`md04-el-code ${r.kind}`}>{r.elementLabel}</span>
                    </td>
                    <td>
                      {r.link ? <a href={href(...r.link)}><b>{r.dataText}</b></a> : <span>{r.dataText}</span>}
                      {r.detail && <div className="faint small">{r.detail}</div>}
                    </td>
                    <td className={`num mono ${r.qty > 0 ? "pos" : r.qty < 0 ? "" : "faint"}`}>
                      {r.kind === "stock" ? qty(r.qty) : `${r.qty > 0 ? "+" : ""}${qty(r.qty)}`}
                    </td>
                    <td className={`num mono ${r.availableAfter < -1e-6 ? "neg" : r.availableAfter < summary.safetyStock - 1e-6 ? "warnc" : ""}`}>
                      <b>{qty(r.availableAfter)}</b>
                    </td>
                    <td className={`num mono small ${r.netVsSafety < -1e-6 ? "warnc" : "faint"}`}>
                      {summary.safetyStock > 0 ? `${r.netVsSafety >= 0 ? "+" : ""}${qty(r.netVsSafety)}` : "—"}
                    </td>
                    <td className={r.exceptionCode ? "small" : "small none"}>
                      {r.exceptionCode ? (
                        <span className={`md04-ex-msg ${r.exceptionSeverity ?? "warning"}`}>
                          <b className="mono">{r.exceptionCode}</b> {r.exceptionText}
                        </span>
                      ) : (
                        <span className="faint">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </CardTable>
        </div>
      </Panel>

      {/* 4. Individual Customer Stock Segments (MTO / Strategy 20) */}
      {summary.heldSegments.size > 0 && (
        <Panel flush title={`Kept for single orders (${summary.heldSegments.size})`}>
          <p className="small muted" style={{ margin: "10px 14px" }}>
            What is made or bought for one sales order is kept apart from the free stock above. No other customer can take it.
          </p>
          <div className="table-wrap">
            <CardTable className="md04-table">
              <thead>
                <tr>
                  <th>Sales order</th>
                  <th>Date</th>
                  <th>What</th>
                  <th>Which one</th>
                  <th className="num">In / out</th>
                  <th className="num">Stock after</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {[...summary.heldSegments.entries()].flatMap(([so, rows]) =>
                  rows.map((r, i) => (
                    <tr key={`${so}-${r.id}`}>
                      <td>{i === 0 ? <b className="mono">{so}</b> : ""}</td>
                      <td className="nowrap mono small">{day(r.date)}</td>
                      <td className="nowrap">
                        <span className={`md04-el-code ${r.kind}`}>{r.elementLabel}</span>
                      </td>
                      <td>
                        {r.link ? <a href={href(...r.link)}>{r.dataText}</a> : r.dataText}
                        {r.detail && <div className="faint small">{r.detail}</div>}
                      </td>
                      <td className={`num mono ${r.qty > 0 ? "pos" : ""}`}>{r.qty > 0 ? "+" : ""}{qty(r.qty)}</td>
                      <td className={`num mono ${r.availableAfter < -1e-6 ? "neg" : ""}`}><b>{qty(r.availableAfter)}</b></td>
                      <td className="small">
                        {r.exceptionCode ? <span className="md04-ex-msg error"><b className="mono">{r.exceptionCode}</b> {r.exceptionText}</span> : <span className="faint">—</span>}
                      </td>
                    </tr>
                  )),
                )}
              </tbody>
            </CardTable>
          </div>
        </Panel>
      )}
    </div>
  );
}
