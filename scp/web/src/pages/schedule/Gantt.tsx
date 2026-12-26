// The Gantt chart, where operations are dragged.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ScheduledOp, ScheduleResource, ScheduleResult } from "../../api/types";
import { Badge, useTheme, useTooltip } from "../../components/ui";
import { plural, qty } from "../../lib/format";
import type { RoutingLink } from "../../lib/impact";
import { useNames } from "../../lib/names";
import { go } from "../../lib/router";
import { type Move, clock, clockDay, hours, WD, when } from "./shared";

/** A machine with a few parallel units shows each one, idle ones too, so work can be dragged there. A pool of dozens
 *  (a team of operators) shows only the units with work, and one row when it has none. */
const wholeUnits = (r: ScheduleResource) => r.finite && r.units <= 4;

type Lane = { resource: ScheduleResource; unit: number; first: boolean };

/** Clip [a, b) to the working windows so paused jobs show as separate bars around the night. */
function segments(a: number, b: number, windows: number[][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [s, e] of windows) {
    if (e <= a) continue;
    if (s >= b) break;
    out.push([Math.max(a, s), Math.min(b, e)]);
  }
  if (!out.length && b > a) out.push([a, b]);
  return out;
}

type Drag = { op: ScheduledOp; lane: number; px: number; py: number; dx: number; dy: number; moved: boolean };

/** The water in a run's vessel (the Water look): two slow swells across the bar, down to its rounded corners. */
function wave(x: number, y: number, w: number, h: number) {
  const r = Math.min(9, w / 2 - 1), top = y + h * 0.56, s = Math.min(3, w / 20);
  return `M${x + 1} ${top}q${w / 4} ${-s * 2} ${w / 2 - 1} 0t${w / 2 - 1} 0V${y + h - r}q0 ${r - 1} ${-r + 1} ${r - 1}H${x + r}q${-r + 1} 0 ${-r + 1} ${-r + 1}Z`;
}

export function Gantt({ res, pxh, sel, colors, busy, onMove, visibleResources, matchingOrders, routingLinks, filterActive, frozenDays }: {
  res: ScheduleResult;
  pxh: number;
  sel: string | null;
  colors: Record<string, string>;
  busy: boolean;
  onMove: Move;
  visibleResources: Set<string>;
  matchingOrders: Set<string>;
  routingLinks: RoutingLink[];
  filterActive: boolean;
  /** Days from the start inside which released runs keep their place (scheduling settings). */
  frozenDays: number;
}) {
  const water = useTheme() === "water";
  const tip = useTooltip();
  const nm = useNames();
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragged = useRef(false);
  const origin = res.origin!;
  const lanes: Lane[] = useMemo(() => res.resources
    .filter((r) => visibleResources.has(r.id))
    .flatMap((r) => {
      const used = new Set(res.ops.filter((o) => o.resource === r.id).map((o) => o.unit)).size;
      const units = wholeUnits(r) && used ? r.units : Math.max(1, used);
      return Array.from({ length: units }, (_, u) => ({ resource: r, unit: u, first: u === 0 }));
    }), [res, visibleResources]);
  const unitIndex = useMemo(() => {
    // a pool (or a machine without a limit) shows only the units with work: compact the engine's unit ids to lanes
    const m = new Map<string, number>();
    for (const r of res.resources) {
      if (wholeUnits(r)) continue;
      [...new Set(res.ops.filter((o) => o.resource === r.id).map((o) => o.unit))].forEach((u, i) => m.set(`${r.id}|${u}`, i));
    }
    return m;
  }, [res]);
  const orderById = useMemo(() => Object.fromEntries(res.orders.map((o) => [o.id, o])), [res]);
  const selOrder = sel ? orderById[sel] : null;
  const LABEL = 192, TOP = 42, RH = 52;
  const span = Math.ceil(res.span_hours / 24) * 24;
  const W = Math.max(760, span * pxh);
  const H = TOP + lanes.length * RH + 10;
  const x = (h: number) => h * pxh;
  const laneOf = (op: ScheduledOp) => {
    const u = unitIndex.get(`${op.resource}|${op.unit}`) ?? op.unit;
    return lanes.findIndex((l) => l.resource.id === op.resource && l.unit === u);
  };
  const days = Array.from({ length: span / 24 }, (_, d) => d);
  const scroller = useRef<HTMLDivElement>(null);
  const focus = selOrder?.release ?? null;
  useEffect(() => {
    // bring the selected order into view (release a little in from the left edge)
    if (focus !== null && scroller.current) scroller.current.scrollTo({ left: Math.max(0, focus * pxh - 60), behavior: "smooth" });
  }, [focus, pxh]);
  const dayLabel = pxh * 24 >= 42;
  /** Where a drag would drop: the lane under the pointer, whether that machine can run the step, the time, and the step
   *  it would go before. */
  const target = (d: Drag) => {
    const li = Math.max(0, Math.min(lanes.length - 1, d.lane + Math.round(d.dy / RH)));
    const to = lanes[li].resource.id;
    const machines = d.op.machines?.length ? d.op.machines : [d.op.resource];
    const t = d.op.setup_start + d.dx / pxh;
    const starts = new Map<string, number>();
    for (const o of res.ops) {
      if (o.resource === to && o.key !== d.op.key) starts.set(o.key, Math.min(starts.get(o.key) ?? Infinity, o.setup_start));
    }
    const seq = (res.resources.find((r) => r.id === to)?.sequence ?? []).filter((k) => k !== d.op.key);
    const before = seq.find((k) => (starts.get(k) ?? Infinity) > t) ?? null;
    return { li, to, ok: machines.includes(to), t, before };
  };
  const drop = drag?.moved ? target(drag) : null;
  return (
    <div className="gantt" data-testid="ppds-gantt">
      <div className="gantt-labels" style={{ width: LABEL }}>
        <div className="gantt-label-head" style={{ height: TOP }}>Machine and load</div>
        {lanes.map((l) => {
          const utilPct = Math.round(l.resource.utilization * 100);
          const utilTone = utilPct > 100 ? "var(--critical-text)" : utilPct >= 85 ? "var(--warning-text)" : "var(--good-text)";
          return (
            <div key={`${l.resource.id}-${l.unit}`} className={`gantt-lane-label ${l.first ? "first" : ""}`} style={{ height: RH }}>
              {l.first ? (
                <div className="gantt-lane-info">
                  <div className="gantt-lane-top">
                    <b className="lane-name" title={l.resource.name || l.resource.id}>{l.resource.name || l.resource.id}</b>
                    <span className="mono small" style={{ color: utilTone, fontWeight: 700 }}>{utilPct}%</span>
                  </div>
                  <div className="gantt-lane-meter">
                    <div className="gantt-lane-fill" style={{ width: `${Math.min(100, utilPct)}%`, background: utilTone }} />
                  </div>
                  <div className="faint" style={{ fontSize: 12 }}>
                    {l.resource.sequence.length ? <>{plural(l.resource.sequence.length, "step")} · {hours(l.resource.setup_hours)} setup</> : "shared team"}
                  </div>
                </div>
              ) : (
                <span className="faint small">Machine {l.unit + 1}</span>
              )}
            </div>
          );
        })}
      </div>
      <div className="gantt-scroll" ref={scroller}>
        <svg className="chart" width={W} height={H} role="img" aria-label="Gantt chart of the detailed schedule">
          <defs>
            <pattern id="gantt-off" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="6" height="6" fill="var(--surface-2)" /><line x1="0" y1="0" x2="0" y2="6" stroke="var(--surface-3)" strokeWidth="2.5" />
            </pattern>
            <pattern id="gantt-setup" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
              <rect width="5" height="5" fill="var(--hl)" fillOpacity="0.28" /><line x1="0" y1="0" x2="0" y2="5" stroke="var(--hl)" strokeWidth="1.6" />
            </pattern>
            <marker id="gantt-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
              <path d="M0,1 L7,4 L0,7 z" fill="var(--ink)" />
            </marker>
            <marker id="gantt-arrow-late" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
              <path d="M0,1 L7,4 L0,7 z" fill="var(--critical)" />
            </marker>
          </defs>
          {/* day grid + alternating subtle bands + axis */}
          {days.map((d) => {
            const dt = clock(origin, d * 24);
            const monday = dt.getUTCDay() === 1;
            return (
              <g key={d}>
                {d % 2 === 1 && <rect x={x(d * 24)} y={TOP} width={x(24)} height={H - TOP} fill="var(--surface-2)" opacity={0.35} />}
                <line x1={x(d * 24)} x2={x(d * 24)} y1={TOP - 6} y2={H} className="gridline" style={monday ? { stroke: "var(--border-strong)" } : undefined} />
                {(dayLabel || monday) && <text x={x(d * 24) + 5} y={TOP - 22} className="gantt-day-lbl">{dayLabel ? WD[dt.getUTCDay()] : "WK"}</text>}
                {(dayLabel || monday) && <text x={x(d * 24) + 5} y={TOP - 8} className="gantt-date-lbl">{clockDay(dt)}</text>}
              </g>
            );
          })}
          {/* lanes: off-shift hatch, working windows on top */}
          {lanes.map((l, i) => (
            <g key={`${l.resource.id}-${l.unit}`}>
              <rect x={0} y={TOP + i * RH} width={W} height={RH} fill="url(#gantt-off)" opacity={0.65} />
              {l.resource.windows.map(([s, e]) => <rect key={s} x={x(s)} y={TOP + i * RH} width={x(e) - x(s)} height={RH} fill="var(--surface)" opacity={0.85} />)}
              <line x1={0} x2={W} y1={TOP + (i + 1) * RH} y2={TOP + (i + 1) * RH} stroke="var(--border)" strokeWidth={1} />
              {l.first && i > 0 && <line x1={0} x2={W} y1={TOP + i * RH} y2={TOP + i * RH} stroke="var(--border-strong)" strokeWidth={1.5} />}
            </g>
          ))}
          {/* the fence: released runs that start before it stay where they are */}
          {frozenDays > 0 && frozenDays * 24 < span && <g pointerEvents="none">
            <rect x={0} y={TOP} width={x(frozenDays * 24)} height={H - TOP} fill="var(--accent)" opacity={0.06} />
            <line x1={x(frozenDays * 24)} x2={x(frozenDays * 24)} y1={TOP - 6} y2={H} stroke="var(--accent)" strokeWidth={2} />
            <text x={x(frozenDays * 24) - 5} y={H - 4} textAnchor="end" className="gantt-fence">Released runs stay put until {clockDay(clock(origin, frozenDays * 24))}</text>
          </g>}
          {selOrder && <>
            {selOrder.parts_ready > selOrder.release + 1e-6 && <>
              <line x1={x(selOrder.parts_ready)} x2={x(selOrder.parts_ready)} y1={TOP} y2={H} stroke="var(--warning)" strokeDasharray="2 3" strokeWidth={2} />
              <text x={x(selOrder.parts_ready) + 4} y={TOP + 12} style={{ fill: "var(--warning-text)", fontSize: 12, fontWeight: 600 }}>parts ready</text></>}
            <line x1={x(selOrder.release)} x2={x(selOrder.release)} y1={TOP} y2={H} stroke="var(--text-2)" strokeDasharray="2 3" strokeWidth={1.5} />
            <line x1={x(selOrder.due)} x2={x(selOrder.due)} y1={TOP} y2={H} stroke={selOrder.tardy ? "var(--critical)" : "var(--good)"} strokeDasharray="5 3" strokeWidth={2} />
            <text x={x(selOrder.due) + 4} y={H - 6} style={{ fill: selOrder.tardy ? "var(--critical-text)" : "var(--good-text)", fontSize: 12, fontWeight: 700 }}>◆ due {selOrder.id}</text>
          </>}
          {drop && (
            <g pointerEvents="none">
              {/* Highlight all compatible lanes subtly while dragging */}
              {lanes.map((l, idx) => {
                const machines = drag!.op.machines?.length ? drag!.op.machines : [drag!.op.resource];
                const compat = machines.includes(l.resource.id);
                if (idx === drop.li) {
                  return <rect key={`hl-${idx}`} x={0} y={TOP + idx * RH} width={W} height={RH} fill={drop.ok ? "var(--good)" : "var(--critical)"} opacity={0.18} />;
                }
                return compat ? (
                  <rect key={`hl-${idx}`} x={0} y={TOP + idx * RH} width={W} height={RH} fill="var(--good)" opacity={0.05} />
                ) : null;
              })}
              {/* Vertical drop time guide line */}
              <line
                x1={Math.max(0, x(drop.t))}
                x2={Math.max(0, x(drop.t))}
                y1={TOP}
                y2={H}
                stroke={drop.ok ? "var(--accent)" : "var(--critical)"}
                strokeWidth={1.75}
                strokeDasharray="4 3"
              />
            </g>
          )}
          {/* operations */}
          {res.ops.map((op) => {
            const li = laneOf(op);
            if (li < 0) return null;
            const y = TOP + li * RH + 3;
            const h = RH - 6;
            const wins = lanes[li].resource.windows;
            const matched = !filterActive || matchingOrders.has(op.order);
            const dim = drag?.moved && drag.op.id === op.id
              ? 0.35
              : sel
              ? (op.order === sel ? 1 : 0.18)
              : (matched ? 1 : 0.15);
            const c = colors[op.group];
            const ord = orderById[op.order];
            const locked = !!ord?.frozen;
            const alts = (op.machines ?? []).filter((m) => m !== op.resource);
            const show = (e: React.MouseEvent) => tip.show(e, <div>
              <b>{op.order}</b> · {nm.prod(op.product)} {ord?.firm && <Badge>firm</Badge>}
              <div className="faint small">{nm.res(op.resource)} unit {op.unit + 1} · operation {op.seq}{op.sub > 0 || res.ops.some((o) => o.key === op.key && o.sub > 0) ? ` · sublot ${op.sub + 1}` : ""}</div>
              <div className="small">{qty(op.qty)} units</div>
              {op.setup_hours > 0 && <div className="small">Setup {hours(op.setup_hours)} {op.setup_from ? `(${nm.any(op.setup_from)} → ${nm.any(op.group)})` : "(first on unit)"}</div>}
              <div className="small">Run {hours(op.run_hours)} · {when(origin, op.run_start)} → {when(origin, op.end)}</div>
              {ord && <div className="small">Order due {when(origin, ord.due)} · {ord.tardy ? <b style={{ color: "var(--critical)" }}>late {hours(ord.lateness_hours)}</b> : `${hours(-ord.lateness_hours)} early`}</div>}
              {ord?.hold != null && <div className="small">Held back until {when(origin, ord.hold)} (so it isn't built early)</div>}
              <div className="faint small">{locked ? "Frozen: already dated inside the frozen zone, it keeps its place and machine."
                : `Drag to move${alts.length ? `; can also run on ${alts.join(", ")}` : ""}.`}</div>
            </div>);
            const run = segments(op.run_start, op.end, wins);
            return (
              <g key={op.id} data-order={op.order} data-op={op.key} opacity={dim} style={{ cursor: locked ? "pointer" : busy ? "progress" : "grab" }}
                onClick={() => { if (dragged.current) { dragged.current = false; return; } go("schedule", "board", op.order === sel ? undefined : op.order); }}
                onMouseMove={drag ? undefined : show} onMouseLeave={tip.hide}
                onPointerDown={(e) => {
                  // mouse and pen drag; on a touch screen a drag scrolls the board and a tap selects
                  if (locked || busy || e.pointerType === "touch" || e.button !== 0) return;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDrag({ op, lane: li, px: e.clientX, py: e.clientY, dx: 0, dy: 0, moved: false });
                }}
                onPointerMove={(e) => {
                  if (!drag || drag.op.id !== op.id) return;
                  const dx = e.clientX - drag.px, dy = e.clientY - drag.py;
                  if (!drag.moved && Math.hypot(dx, dy) < 5) return;
                  tip.hide();
                  setDrag({ ...drag, dx, dy, moved: true });
                }}
                onPointerUp={() => {
                  if (!drag || drag.op.id !== op.id) return;
                  setDrag(null);
                  if (!drag.moved) return;
                  dragged.current = true;
                  const d = target(drag);
                  if (!d.ok) return;
                  const shiftedHrs = d.t - op.setup_start;
                  const minRel = ord?.release ?? 0;
                  // Dragging right by >= 1h schedules the operation at the dropped clock hour via `hold`;
                  // dragging left clears any prior hold so the job pulls forward as early as possible.
                  const holdHour =
                    shiftedHrs >= 1
                      ? Math.max(minRel, Math.round(d.t * 2) / 2)
                      : shiftedHrs <= -1
                      ? null
                      : undefined;
                  onMove(op.key, d.to, d.before, holdHour);
                }}
                onPointerCancel={() => setDrag(null)}>
                {segments(op.setup_start, op.run_start, wins).map(([a, b]) => {
                  const sw = Math.max(2, x(b) - x(a));
                  return (
                    <g key={`s${a}`}>
                      <rect x={x(a)} y={y + 4} width={sw} height={h - 8} rx={2} fill="url(#gantt-setup)" stroke="var(--hl)" strokeWidth={1} />
                      {sw >= 13 && (
                        <text x={x(a) + sw / 2} y={y + h / 2 + 3} textAnchor="middle" style={{ fill: "var(--text)", fontSize: 12, fontWeight: 700, pointerEvents: "none" }}>
                          S
                        </text>
                      )}
                    </g>
                  );
                })}
                {run.map(([a, b], segIdx) => {
                  const rw = Math.max(2.5, x(b) - x(a));
                  // the bar says what is made; its number is on the second line where there is room, and in the bar's title
                  const name = nm.prod(op.product), room = Math.floor((rw - 10) / 7);
                  const fit = (t: string) => t.length <= room ? t : room < 3 ? "" : `${t.slice(0, room - 1).trimEnd()}…`;
                  const lateTag = ord?.tardy ? `+${hours(ord.lateness_hours)}` : "";
                  return (
                    <g key={`r${a}`}>
                      <rect
                        x={x(a)}
                        y={y + 4}
                        width={rw}
                        height={h - 8}
                        rx={3}
                        fill={c}
                        stroke={op.late ? "var(--critical)" : locked ? "var(--ink)" : "rgba(0,0,0,0.22)"}
                        strokeWidth={op.late || locked ? 2 : 1}
                        strokeDasharray={locked && !op.late ? "3 2" : undefined}
                      />
                      {water && rw >= 18 && <path className="gantt-wave" d={wave(x(a), y + 4, rw, h - 8)} aria-hidden />}
                      {segIdx > 0 && rw >= 48 && (
                        <text x={x(a) + 6} y={y + h / 2 + 4} style={{ fill: "var(--gantt-sub)", fontSize: 12, fontWeight: 500, pointerEvents: "none" }}>
                          {fit(name)}
                        </text>
                      )}
                      {segIdx === 0 && rw >= 104 && (
                        <>
                          <text x={x(a) + 6} y={y + 18} style={{ fill: "var(--gantt-ink)", fontSize: 12, fontWeight: 700, pointerEvents: "none" }}>
                            {fit(name)}
                          </text>
                          <text x={x(a) + 6} y={y + 31} style={{ fill: "var(--gantt-sub)", fontSize: 12, fontWeight: 600, pointerEvents: "none" }}>
                            {fit(`${qty(op.qty)} · ${lateTag || hours(op.run_hours)} · ${op.order}`)}
                          </text>
                        </>
                      )}
                      {segIdx === 0 && rw >= 48 && rw < 104 && (
                        <>
                          <text x={x(a) + 5} y={y + 18} style={{ fill: "var(--gantt-ink)", fontSize: 12, fontWeight: 700, pointerEvents: "none" }}>
                            {fit(name)}
                          </text>
                          <text x={x(a) + 5} y={y + 30} style={{ fill: "var(--gantt-sub)", fontSize: 12, fontWeight: 600, pointerEvents: "none" }}>
                            {fit(`${qty(op.qty)}${lateTag ? ` · ${lateTag}` : ""}`)}
                          </text>
                        </>
                      )}
                      {segIdx === 0 && rw >= 18 && rw < 48 && (
                        <text x={x(a) + rw / 2} y={y + h / 2 + 3.5} textAnchor="middle" style={{ fill: "var(--gantt-ink)", fontSize: 12, fontWeight: 700, pointerEvents: "none" }}>
                          {qty(op.qty)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            );
          })}
          {/* multi-step routing precedence links */}
          {routingLinks.length > 0 && (
            <g className="gantt-links" pointerEvents="none">
              {routingLinks.map((lk) => {
                if (sel && lk.orderId !== sel) return null;
                const u1 = unitIndex.get(`${lk.fromResource}|${lk.fromUnit}`) ?? lk.fromUnit;
                const u2 = unitIndex.get(`${lk.toResource}|${lk.toUnit}`) ?? lk.toUnit;
                const l1 = lanes.findIndex((l) => l.resource.id === lk.fromResource && l.unit === u1);
                const l2 = lanes.findIndex((l) => l.resource.id === lk.toResource && l.unit === u2);
                if (l1 < 0 || l2 < 0) return null;
                const x1 = x(lk.fromEnd), y1 = TOP + l1 * RH + RH / 2;
                const x2 = x(lk.toStart), y2 = TOP + l2 * RH + RH / 2;
                const mx = x1 + Math.max(8, (x2 - x1) * 0.5);
                const d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
                const hi = sel === lk.orderId;
                return (
                  <path
                    key={`${lk.fromOpId}-${lk.toOpId}`}
                    d={d}
                    fill="none"
                    stroke={lk.tardy ? "var(--critical)" : "var(--ink)"}
                    strokeWidth={hi ? 1.8 : 1.1}
                    strokeDasharray={hi ? undefined : "3 2"}
                    opacity={hi ? 0.92 : 0.35}
                    markerEnd={lk.tardy ? "url(#gantt-arrow-late)" : "url(#gantt-arrow)"}
                  />
                );
              })}
            </g>
          )}
          {drag?.moved && drop && (() => {
            const gx = Math.max(0, x(drag.op.setup_start) + drag.dx);
            const gw = Math.max(8, x(drag.op.end) - x(drag.op.setup_start));
            const gy = TOP + drop.li * RH + 3;
            const dropLabel = drop.ok
              ? `${nm.res(drop.to)} · ${when(origin, Math.max(0, drop.t))}${drop.before ? ` (before ${drop.before.split(/:(?=[^:]*$)/)[0]})` : " (end)"}`
              : `${nm.res(drop.to)} cannot run ${drag.op.order}`;
            const pillW = Math.min(460, Math.max(120, dropLabel.length * 6.8 + 18));
            const pillX = Math.min(Math.max(4, gx), Math.max(4, W - pillW - 4));
            const pillY = gy > TOP + 22 ? gy - 21 : gy + RH;
            return (
              <g pointerEvents="none" data-testid="gantt-drag-ghost">
                <rect x={gx} y={gy} width={gw} height={RH - 6}
                  fill={colors[drag.op.group]} opacity={0.82}
                  stroke={drop.ok ? "var(--ink)" : "var(--critical)"} strokeWidth={2} strokeDasharray="4 3" />
                <rect x={pillX} y={pillY} width={pillW} height={18} rx={2}
                  fill={drop.ok ? "var(--ink)" : "var(--critical)"} opacity={0.95} />
                <text x={pillX + 7} y={pillY + 12.5} style={{ fill: "var(--surface)", fontSize: 12, fontWeight: 600 }}>
                  {dropLabel}
                </text>
              </g>
            );
          })()}
        </svg>
      </div>
      {tip.node}
    </div>
  );
}
