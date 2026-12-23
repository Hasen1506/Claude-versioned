// Load by machine and the time line of each order.
import { useMemo, useState } from "react";
import type { ScheduleResult } from "../../api/types";
import { useWidth } from "../../components/charts";
import { Panel, useTooltip } from "../../components/ui";
import { pct, qty } from "../../lib/format";
import { useNames } from "../../lib/names";
import { buildOrderTimelineStats, buildResourceDailyLoad } from "../../lib/planningViews";
import { go, href } from "../../lib/router";
import { hours, when } from "./shared";

/** SAP PP/DS Resource Utilization Chart: Daily Stacked Run + Setup Hours vs Available Shift Capacity. */
export function ResourceLoadChart({ res }: { res: ScheduleResult }) {
  const tip = useTooltip();
  const sortedRes = useMemo(() => res.resources.filter((r) => r.sequence.length).sort((a, b) => b.utilization - a.utilization), [res.resources]);
  const [rid, setRid] = useState<string>(sortedRes[0]?.id ?? "");
  const activeId = res.resources.some((r) => r.id === rid) ? rid : (sortedRes[0]?.id ?? "");
  const activeRes = res.resources.find((r) => r.id === activeId);
  const daily = useMemo(() => buildResourceDailyLoad(res, activeId, 21), [res, activeId]);

  const [box, W] = useWidth<SVGSVGElement>(560);
  if (!activeRes || !daily.length) return null;

  const H = 220, ML = 42, MR = 16, MT = 22, MB = 36;
  const plotW = W - ML - MR;
  const plotH = H - MT - MB;
  const maxY = Math.max(
    4,
    ...daily.map((d) => Math.max(d.totalLoadHours, d.availableHours)),
  ) * 1.15;
  const slotW = plotW / daily.length;
  const barW = Math.max(6, Math.min(20, slotW * 0.68));
  const yOf = (h: number) => MT + ((maxY - h) / maxY) * plotH;

  // Step path for daily available shift capacity
  const capPath = daily
    .map((d, i) => {
      const x1 = ML + i * slotW;
      const x2 = x1 + slotW;
      const y = yOf(d.availableHours);
      return `${i === 0 ? "M" : "L"} ${x1} ${y} L ${x2} ${y}`;
    })
    .join(" ");

  const overloadDays = daily.filter((d) => d.overload).length;
  const highDays = daily.filter((d) => !d.overload && d.utilizationPct >= 85).length;

  return (
    <Panel
      title="Machine load"
      actions={
        <div className="row wrap" style={{ gap: 4 }}>
          {sortedRes.map((r) => (
            <button
              key={r.id}
              type="button"
              className={`btn sm ${r.id === activeId ? "primary" : "ghost"}`}
              onClick={() => setRid(r.id)}
            >
              {r.name || r.id} ({pct(r.utilization, 0)})
            </button>
          ))}
        </div>
      }
    >
      <div className="ds-chart-meta small">
        <span><b>{activeRes.name || activeRes.id}</b> · in use <b>{pct(activeRes.utilization, 0)}</b></span>
        <span>·</span>
        <span>Run {hours(activeRes.busy_hours)} · Setup {hours(activeRes.setup_hours)}</span>
        <span>·</span>
        <span className={overloadDays ? "neg" : highDays ? "warnc" : "faint"}>
          {overloadDays ? `${overloadDays} overloaded days` : highDays ? `${highDays} peak days (≥85%)` : "Within daily capacity"}
        </span>
      </div>
      <div className="ds-svg-wrap" data-testid="ds-resource-load-chart">
        <svg ref={box} viewBox={`0 0 ${W} ${H}`} className="ds-chart-svg" role="img" aria-label={`Daily load and capacity chart for ${activeRes.name || activeRes.id}`}>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => {
            const val = maxY * f;
            const yy = yOf(val);
            return (
              <g key={f}>
                <line x1={ML} x2={W - MR} y1={yy} y2={yy} className="gridline" />
                <text x={ML - 6} y={yy + 3.5} textAnchor="end" className="md04-axis-txt">{Math.round(val)}h</text>
              </g>
            );
          })}

          {daily.map((d, i) => {
            const cx = ML + i * slotW + slotW / 2;
            const bx = cx - barW / 2;
            const yBase = yOf(0);
            const runH = Math.max(0, yBase - yOf(d.runHours));
            const setupH = Math.max(0, yOf(d.runHours) - yOf(d.totalLoadHours));
            const runColor = d.overload ? "var(--critical)" : d.utilizationPct >= 85 ? "var(--warning)" : "var(--series-1)";
            const showDate = i === 0 || i === daily.length - 1 || i % Math.max(1, Math.ceil(daily.length / 7)) === 0;
            return (
              <g
                key={d.isoDate}
                style={{ cursor: "pointer" }}
                onMouseMove={(e) =>
                  tip.show(
                    e,
                    <div>
                      <b>{d.dateLabel}</b> · {activeRes.name || activeRes.id}
                      <div className="small">Run: <b>{d.runHours} h</b> · Setup: <b>{d.setupHours} h</b></div>
                      <div className="small">Total load: <b>{d.totalLoadHours} h</b> / Available: <b>{d.availableHours} h</b></div>
                      <div className="small">Utilization: <b style={{ color: d.overload ? "var(--critical-text)" : d.utilizationPct >= 85 ? "var(--warning-text)" : "var(--good-text)" }}>{d.utilizationPct}%</b></div>
                    </div>,
                  )
                }
                onMouseLeave={tip.hide}
              >
                {/* Invisible full-height hover column */}
                <rect x={ML + i * slotW} y={MT} width={slotW} height={plotH} fill="transparent" />
                {/* Run hours bar */}
                {runH > 0.5 && <rect x={bx} y={yBase - runH} width={barW} height={runH} rx={2} fill={runColor} opacity={0.9} />}
                {/* Setup hours stacked bar */}
                {setupH > 0.5 && <rect x={bx} y={yBase - runH - setupH} width={barW} height={setupH} rx={1.5} fill="var(--hl)" opacity={0.95} />}
                {/* Top utilization label for busy days */}
                {d.utilizationPct >= 75 && (
                  <text x={cx} y={Math.max(MT + 9, yBase - runH - setupH - 4)} textAnchor="middle" className="ds-bar-pct">
                    {d.utilizationPct}%
                  </text>
                )}
                {showDate && (
                  <text x={cx} y={H - 12} textAnchor="middle" className="md04-axis-txt">
                    {d.dateLabel}
                  </text>
                )}
              </g>
            );
          })}

          {/* Available shift capacity step line */}
          <path d={capPath} fill="none" stroke="var(--text)" strokeWidth={1.6} strokeDasharray="4 3" opacity={0.85} />
        </svg>
        {tip.node}
      </div>
      <div className="legend small" style={{ paddingTop: 6 }}>
        <span><span className="key box" style={{ background: "var(--series-1)" }} />Run hours</span>
        <span><span className="key box" style={{ background: "var(--hl)" }} />Setup / changeover</span>
        <span><span className="key box" style={{ background: "var(--warning)" }} />Peak ≥85%</span>
        <span><span className="key box" style={{ background: "var(--critical)" }} />Overload &gt;100%</span>
        <span><span className="key box" style={{ background: "transparent", borderTop: "2px dashed var(--text)", height: 2 }} />Available shift capacity</span>
      </div>
    </Panel>
  );
}

/** SAP PP/DS Order / Product View Chart: Finite Start-to-Finish Span vs. MRP Due Date Diamond. */
export function OrderTimelineChart({ res, sel }: { res: ScheduleResult; sel: string | null }) {
  const nm = useNames();
  const origin = res.origin!;
  const stats = useMemo(() => buildOrderTimelineStats(res), [res]);
  const visible = stats.slice(0, 10);
  if (!visible.length) return null;

  const maxH = Math.max(24, res.span_hours, ...visible.map((o) => Math.max(o.finishHour, o.dueHour)));

  return (
    <Panel
      title={`Due date against finish: the ${visible.length} latest of ${stats.length}`}
      actions={<a className="btn sm ghost" href={href("schedule", "orders")}>All {stats.length} orders →</a>}
    >
      <div className="ds-chart-meta small">
        <span>Pick an order to see it on the board</span>
        <span>·</span>
        <span>Diamond (<b style={{ color: "var(--accent-text)" }}>◆</b>)  is the due date</span>
      </div>
      <div className="ds-order-bars" data-testid="ds-order-timeline-chart">
        {visible.map((o) => {
          const leftPct = Math.max(0, Math.min(96, (o.startHour / maxH) * 100));
          const widthPct = Math.max(2.5, Math.min(100 - leftPct, ((o.finishHour - o.startHour) / maxH) * 100));
          const duePct = Math.max(1, Math.min(99, (o.dueHour / maxH) * 100));
          const isSel = sel === o.id;
          return (
            <button
              key={o.id}
              type="button"
              className={`ds-order-row ${isSel ? "selected" : ""}`}
              onClick={() => go("schedule", "board", isSel ? undefined : o.id)}
              title={`${o.id} · ${nm.prod(o.product)} (${qty(o.qty)} u) · Start ${when(origin, o.startHour)} → Finish ${when(origin, o.finishHour)} · Due ${when(origin, o.dueHour)}`}
            >
              <div className="ds-order-lbl">
                <span className="mono ds-order-id">{o.id}</span>
                <span className="ds-order-prod">{nm.prod(o.product)} · {qty(o.qty)}u</span>
              </div>
              <div className="ds-order-track">
                {/* Bar from finite start to finite finish */}
                <div
                  className={`ds-order-span ${o.tardy ? "tardy" : "ontime"}`}
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                />
                {/* MRP due-date diamond marker */}
                <div
                  className={`ds-due-diamond ${o.tardy ? "tardy" : "ontime"}`}
                  style={{ left: `${duePct}%` }}
                  aria-label={`Due ${when(origin, o.dueHour)}`}
                />
              </div>
              <div className={`ds-order-delta mono ${o.tardy ? "neg" : "pos"}`}>
                {o.tardy ? `+${hours(o.latenessHours)}` : `−${hours(Math.abs(o.latenessHours))}`}
              </div>
            </button>
          );
        })}
      </div>
    </Panel>
  );
}
