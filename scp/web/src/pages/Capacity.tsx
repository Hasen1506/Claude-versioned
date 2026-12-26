// Machine load: what the demand asks of each machine week by week before the plan, and what the plan runs on it day by
// day. The daily load is the plan's own, as the Schedule placed it; the day's capacity is the same arithmetic as
// Machines & shifts and the engine.
import { useMemo, useState, type CSSProperties } from "react";
import { api } from "../api/client";
import type { Dataset, PlannedOrder, PlanResult, Resource, ResourcePlan } from "../api/types";
import { BucketChart } from "../components/charts";
import { Badge, Edits, Empty, Panel, Provenance, RunButton, StageHeader, StatTile } from "../components/ui";
import { day, pct, plural, qty } from "../lib/format";
import { Prod } from "../lib/names";
import { go, href } from "../lib/router";
import { calendarOf, dayCap, hoursOf } from "./Machines";
import { isStale, store, useReadOnly, useStore } from "../state/store";
import { WeekLoadPanel } from "./WeekLoadPanel";

const DAY = 86400000;
const toT = (iso: string) => new Date(iso + "T00:00:00Z").getTime();
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
type Scale = "days" | "weeks";

interface DayRow { date: string; load: number; cap: number }
interface MachineLoad { r: Resource; rp: ResourcePlan; days: DayRow[]; over: DayRow[]; peak: DayRow | null }

/** Each machine's load and capacity for every day of the plan. */
function machineLoads(ds: Dataset, plan: PlanResult): MachineLoad[] {
  const start = toT(ds.settings.planning_start);
  const n = ds.settings.horizon_days ?? 182;
  const dayStart = ds.scheduling?.day_start_hour ?? 6;
  return (ds.resources ?? []).flatMap((r) => {
    const rp = plan.resources.find((x) => x.resource === r.id);
    if (!rp) return [];
    const cal = calendarOf(ds, r);
    const days: DayRow[] = [];
    for (let k = 0; k < n; k++) {
      const t = start + k * DAY;
      days.push({ date: iso(t), load: rp.daily_load?.[iso(t)] ?? 0, cap: hoursOf(dayCap(r, cal.isWork, t, dayStart)) });
    }
    const over = r.finite === false ? [] : days.filter((d) => d.load > d.cap + 1e-6);
    const peak = days.reduce<DayRow | null>((best, d) => (d.load > 0 && (!best || d.load / (d.cap || 1e-9) > best.load / (best.cap || 1e-9)) ? d : best), null);
    return [{ r, rp, days, over, peak }];
  });
}

const util = (d: DayRow) => (d.cap > 0 ? d.load / d.cap : d.load > 0 ? Infinity : 0);

export function Capacity({ route }: { route: string[] }) {
  const ds = useStore((s) => s.dataset);
  if (!ds) return null;
  return <CapacityPage ds={ds} sel={route[1]} />;
}

function CapacityPage({ ds, sel }: { ds: Dataset; sel?: string }) {
  const run = useStore((s) => s.runs.plan);
  const plan = run.data;
  const stale = useStore((s) => isStale(s, "plan"));
  const blocking = useStore((s) => s.validation?.blocking ?? false);
  const loads = useMemo(() => (plan?.ok ? machineLoads(ds, plan) : []), [ds, plan]);
  const worst = loads.filter((m) => m.over.length).sort((a, b) => util(b.peak!) - util(a.peak!));
  const current = loads.find((m) => m.r.id === sel) ?? worst[0] ?? loads[0] ?? null;
  const overDays = worst.reduce((a, m) => a + m.over.length, 0);

  const head = (
    <StageHeader title="Machine load" kicker="Before the plan: in which weeks a machine is asked for more hours than it has. After it: what runs on each day."
      how={<>First the open demand is counted against each machine's hours, week by week, so you see where hours are missing before you plan. Then the plan fits its runs into those hours, and each day below shows them.
        An hour is a productive one: shifts × machines × efficiency, with any capacity change that day.</>}
      answer={plan?.ok ? (worst.length
        ? <>{plural(worst.length, "machine or crew", "machines or crews")} {worst.length === 1 ? "has" : "have"} more work than hours on {plural(overDays, "day")};
          the worst is {worst[0].r.name || worst[0].r.id} at {pct(util(worst[0].peak!), 0)} on {day(worst[0].peak!.date)}. Choose a red day to see which runs.</>
        : <>The plan's runs all fit the hours of their machines and crews.</>) : undefined}
      right={<>{plan && <Provenance kind="solved" at={run.at} stale={stale} />}
        <RunButton running={run.running} has={!!plan} onClick={() => store.run("plan")} disabled={blocking} /></>} />
  );
  // who had it on, or off, has to know that it decides something else now
  const limits = <p className="small muted" style={{ margin: 0 }} data-testid="machine-limits-note">The plan always keeps to the hours of machines, crews and tools. The setting &quot;Plan within machine capacity&quot; no longer counts for that: it is now &quot;Keep to the weekly limits of suppliers and lanes&quot;, and here it is {ds.settings.capacity_constrained ? "on" : "off"}.{" "}
    A crew&apos;s hours are counted by the day, not by the hour: two runs of one day may need the same people at the same time.</p>;
  if (!plan) {
    return <div>{head}<div className="content stack">{limits}<WeekLoadPanel ds={ds} /><Panel><Empty title={blocking ? "Fix the data check first" : "No supply plan yet"}>
      {blocking ? <a className="btn" href={href("readiness")}>Open the data check</a>
        : <button className="btn" onClick={() => store.run("plan")} disabled={run.running}>Calculate the supply plan</button>}
    </Empty></Panel></div></div>;
  }
  if (!plan.ok) {
    return <div>{head}<div className="content"><div className="banner error"><Badge sev="error">Not planned</Badge>
      The data has blocking problems. <a href={href("readiness")}>Review them</a>.</div></div></div>;
  }
  return (
    <div>{head}<div className="content stack">
      {limits}
      <WeekLoadPanel ds={ds} />
      {loads.length === 0 ? <Panel><Empty title="No machines or crews">Add resources and routings to see their load.</Empty></Panel> : <>
        <div className="row wrap" role="tablist" aria-label="Machines and crews">
          {loads.map((m) => (
            <button key={m.r.id} role="tab" aria-selected={m === current} className={`btn sm ${m === current ? "primary" : ""}`}
              onClick={() => go("capacity", m.r.id)}>
              {m.r.name || m.r.id}{" "}
              {m.r.finite === false ? <span className="faint small">not limited</span>
                : m.over.length ? <Badge sev="error">{plural(m.over.length, "day")} over</Badge> : <span className="faint small">{m.peak ? pct(util(m.peak), 0) : "idle"}</span>}
            </button>
          ))}
        </div>
        {current && <MachineView ds={ds} m={current} plan={plan} stale={stale} key={current.r.id} />}
      </>}
    </div></div>
  );
}

// ------------------------------------------------------------------------------------------------
function MachineView({ ds, m, plan, stale }: { ds: Dataset; m: MachineLoad; plan: PlanResult; stale: boolean }) {
  const [scale, setScale] = useState<Scale>("days");
  const firstOver = m.over.length ? m.days.indexOf(m.over[0]) : -1;
  // days: eight weeks from the first overloaded day (or today); weeks: the whole plan
  const from = scale === "days" ? Math.max(0, Math.min(firstOver >= 0 ? firstOver - 3 : 0, Math.max(0, m.days.length - 56))) : 0;
  const rows = useMemo(() => {
    if (scale === "days") {
      return m.days.slice(from, from + 56).map((d) => ({
        label: d.date.slice(5),
        from: d.date,
        to: d.date,
        load: d.load,
        cap: d.cap,
        dow: new Date(d.date + "T00:00:00Z").toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }),
        dom: d.date.slice(8),
      }));
    }
    const out: { label: string; from: string; to: string; load: number; cap: number; dow: string; dom: string }[] = [];
    for (let i = 0; i < m.days.length; i += 7) {
      const w = m.days.slice(i, i + 7);
      out.push({
        label: w[0].date.slice(5),
        from: w[0].date,
        to: w[w.length - 1].date,
        load: w.reduce((a, d) => a + d.load, 0),
        cap: w.reduce((a, d) => a + d.cap, 0),
        dow: "Wk",
        dom: w[0].date.slice(5),
      });
    }
    return out;
  }, [m, scale, from]);

  // Auto-select the first overloaded day (or busiest active day) so orders are immediately visible on load
  const defaultPick = useMemo(() => {
    const ovIdx = rows.findIndex((r) => m.r.finite !== false && r.load > r.cap + 1e-6);
    if (ovIdx >= 0) return ovIdx;
    let bestIdx = -1;
    let bestLoad = 0;
    rows.forEach((r, i) => { if (r.load > bestLoad) { bestLoad = r.load; bestIdx = i; } });
    return bestIdx >= 0 ? bestIdx : null;
  }, [rows, m.r.finite]);

  const [pick, setPick] = useState<number | null>(defaultPick);
  // levelling by hand: a planned run dragged (or moved with its date field / +/-1d buttons) to another day, confirmed, made firm there
  const [move, setMove] = useState<{ id: string; to: string; basis: string } | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const today = ds.settings.planning_start;
  const ro = useReadOnly();

  const pickMove = (id: string, to: string) => {
    if (to < today) {
      setNote({ ok: false, text: `Cannot move ${id} before the plan start (${day(today)}).` });
      return;
    }
    if (stale || !plan.firming_sha256) {
      setNote({ ok: false, text: "The supply plan is out of date — click Recalculate above before moving runs." });
      return;
    }
    setNote(null);
    setMove({ id, to, basis: plan.firming_sha256 });
  };

  const shiftDays = (isoDate: string, delta: number) => iso(toT(isoDate) + delta * DAY);
  const moveStale = stale || move?.basis !== plan.firming_sha256;
  const doMove = async () => {
    if (!move || moveStale) return;
    setBusy(true); setNote(null);
    try {
      const out = await api.firm(ds, [move.id], move.basis, { [move.id]: move.to });
      store.replace(out.dataset, ds);
      const f = out.report.firmed[0];
      setNote(f ? { ok: true, text: `${move.id} is now ${f.receipt_id}, a firm run starting ${day(f.start_date)}; it stays there when the plan is recalculated. Undo reverts it.` }
        : { ok: false, text: out.report.skipped[move.id] ?? "It could not be moved." });
      setMove(null);
      await store.run("plan");
    } catch (e) { setNote({ ok: false, text: String(e) }); } finally { setBusy(false); }
  };

  const activePick = pick !== null && pick < rows.length ? pick : defaultPick;
  const sel = activePick !== null ? rows[activePick] : null;
  const orders = useMemo(() => new Map(plan.orders.map((o) => [o.id, o])), [plan]);
  const inRange = (d: string) => !!sel && d >= sel.from && d <= sel.to;
  const lines = sel ? m.rp.orders.map((ol) => ({ ol, h: Object.entries(ol.hours).filter(([d]) => inRange(d)).reduce((a, [, v]) => a + v, 0),
    total: Object.values(ol.hours).reduce((a, v) => a + v, 0) })).filter((x) => x.h > 1e-9).sort((a, b) => b.h - a.h) : [];
  const total = m.days.reduce((a, d) => a + d.load, 0);
  const capTotal = m.days.reduce((a, d) => a + d.cap, 0);
  const limited = m.r.finite !== false;

  // For daily view, break the capacity line on non-working days (cap === 0) so the chart doesn't draw jarring vertical spikes every weekend
  const capSeriesValues = rows.map((r) => (scale === "days" && r.cap <= 0 ? null : r.cap));
  // Only show working days + overloaded non-working days in the interactive drag-and-drop day strip (keeps strip clean, readable, and easy to drop onto)
  const dayTiles = useMemo(() => rows.map((r, i) => ({ ...r, idx: i })).filter((r) => r.cap > 0 || r.load > 0), [rows]);

  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="Hours of work" value={qty(total)} sub={`of ${qty(capTotal)} over the plan · ${pct(capTotal ? total / capTotal : 0, 0)}`} />
        <StatTile label="Days over capacity" value={limited ? String(m.over.length) : "—"} sub={limited ? (m.over.length ? `First ${day(m.over[0].date)}` : "None") : "This resource is not limited"}
          tone={m.over.length ? "hl" : undefined} />
        <StatTile label="Busiest day" value={m.peak ? pct(util(m.peak), 0) : "—"} sub={m.peak ? `${day(m.peak.date)}: ${qty(m.peak.load)} of ${qty(m.peak.cap)} h` : "No load"} />
        <StatTile label="Orders on it" value={String(m.rp.orders.length)} sub={`${m.rp.orders.filter((o) => o.firm).length} released`} />
      </div>
      <Panel title={<h3>{m.r.name || m.r.id}: hours of work {scale === "days" ? "each day" : "each week"}</h3>} actions={
        <div className="row">
          {(["days", "weeks"] as Scale[]).map((s) => <button key={s} className={`btn sm ${scale === s ? "primary" : ""}`} onClick={() => { setScale(s); setPick(null); }}>
            {s === "days" ? "Days (8 weeks)" : "Weeks (whole plan)"}</button>)}
          <a className="btn sm ghost" href={href("machines", m.r.id)}>Shifts</a>
        </div>}>
        <BucketChart labels={rows.map((r) => r.label)} unit=" h" height={230} picked={activePick} onPick={(i) => setPick(i)}
          series={[
            { name: "Hours of work", color: "var(--series-1)", values: rows.map((r) => r.load), kind: "column",
              colorAt: (i) => (limited && rows[i].load > rows[i].cap + 1e-6 ? "var(--critical)" : undefined) },
            { name: "Working-day capacity", color: "var(--ink)", values: capSeriesValues, kind: "step" },
          ]} />
        <div className="legend" style={{ marginTop: 6 }}>
          {limited && <span><span className="key box" style={{ background: "var(--critical)" }} />Over capacity</span>}
          <span className="faint small">Days off have no line. Choose a bar or a day below to see its runs.</span>
        </div>
        {scale === "days" && (
          <div className="cap-strip-wrap" data-testid="cap-day-strip">
            <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <span className="small">
                <b>Day by day</b>{" "}
                <span className="muted">
                  {draggingId
                    ? <>Dragging <b>{draggingId}</b> — drop onto any highlighted day below to reschedule it.</>
                    : <>Click a working day to see its runs{ro ? "." : ", or drag a planned run from the table below onto a day tile."}</>}
                </span>
              </span>
            </div>
            <div className="cap-day-strip" role="group" aria-label="Working days">
              {dayTiles.map((d) => {
                const u = d.cap > 0 ? d.load / d.cap : d.load > 0 ? 2 : 0;
                const isOver = limited && d.load > d.cap + 1e-6;
                const past = d.from < today;
                const isSelected = activePick === d.idx;
                const isDropTarget = over === d.from;
                return (
                  <button
                    key={d.from}
                    type="button"
                    data-testid={`cap-day-${d.from}`}
                    className={`cap-day-tile ${isSelected ? "is-sel" : ""} ${isOver ? "is-over" : ""} ${isDropTarget ? "is-drop" : ""} ${draggingId && !past ? "is-drop-ready" : ""}`}
                    aria-pressed={isSelected}
                    title={`${day(d.from)}: ${qty(d.load)} of ${qty(d.cap)} h${past ? "" : " · drop a planned run here to move it"}`}
                    onClick={() => setPick(d.idx)}
                    onDragOver={(e) => { if (!past) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; if (over !== d.from) setOver(d.from); } }}
                    onDragLeave={() => { if (over === d.from) setOver(null); }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setOver(null);
                      const id = e.dataTransfer.getData("text/plain") || draggingId;
                      setDraggingId(null);
                      if (id && !past) pickMove(id, d.from);
                    }}
                    disabled={false}
                    style={{ opacity: past ? 0.45 : 1, "--full": `${Math.min(100, Math.round(u * 100))}%` } as CSSProperties}
                  >
                    <span className="cap-day-dow">{d.dow}</span>
                    <span className="cap-day-dom mono">{d.from.slice(5)}</span>
                    <span className="cap-day-bar" aria-hidden>
                      <i style={{ width: `${Math.min(100, Math.round(u * 100))}%`, background: isOver ? "var(--critical)" : "var(--series-1)" }} />
                    </span>
                    <span className="cap-day-hrs mono">{Math.round(d.load)}/{Math.round(d.cap)}h</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </Panel>
      {note && <div className={`banner ${note.ok ? "ok" : "error"}`} data-testid="cap-move-note"><span>{note.text}</span><span className="spacer" />
        <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setNote(null)}>✕</button></div>}
      {move && <div className="banner warning" role="alertdialog" aria-label="Move the run" data-testid="cap-move-confirm">
        <Badge sev="warning">Confirm move</Badge>
        <span>Start <b>{move.id}</b> on <b>{day(move.to)}</b>? It becomes a firm production run on that date so later plans keep it there and reserve its materials.</span>
        <span className="spacer" />
        <Edits><button className="btn sm accent" onClick={doMove} disabled={busy || moveStale} title={moveStale ? "Recalculate the supply plan first" : undefined}>
          {busy ? "Moving…" : `Move to ${day(move.to)}`}</button></Edits>
        <button className="btn sm ghost" onClick={() => setMove(null)} disabled={busy}>Cancel</button>
      </div>}
      {sel && <Panel flush title={<h3>Orders on {m.r.name || m.r.id}, {sel.from === sel.to ? day(sel.from) : `week of ${day(sel.from)}`}:
        {" "}{qty(sel.load)} of {qty(sel.cap)} h</h3>} actions={<span className="faint small">{lines.length} {plural(lines.length, "run")}</span>}>
        {lines.length === 0 ? <Empty title="Nothing runs on this day" /> : (
          <div className="table-wrap"><table className="t nowrap" data-testid="cap-day-orders">
            <thead><tr><th>Order</th><th>Product</th><th className="num">Hours then</th><th className="num">Hours total</th><th>Runs</th><th>Needed by</th><th>Fitted in</th><th>Move start date</th></tr></thead>
            <tbody>{lines.map(({ ol, h, total: t }) => {
              const o: PlannedOrder | undefined = orders.get(ol.order);
              const canMove = !!o && o.kind === "make" && !ro;
              const startDrag = (e: React.DragEvent) => {
                if (!canMove) return;
                e.dataTransfer.setData("text/plain", ol.order);
                e.dataTransfer.effectAllowed = "move";
                setDraggingId(ol.order);
              };
              const endDrag = () => { setDraggingId(null); setOver(null); };
              return (
                <tr key={ol.order} draggable={canMove} className={draggingId === ol.order ? "is-dragging" : ""}
                  onDragStart={startDrag} onDragEnd={endDrag}>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      {canMove && (
                        <span className="cap-drag-handle" draggable onDragStart={startDrag} onDragEnd={endDrag} title="Drag onto any working day above to move">
                          ⠿ Drag
                        </span>
                      )}
                      {o ? <a href={href("plan", "orders", o.id)}><b>{ol.order}</b></a> : <b>{ol.order}</b>}
                      {ol.firm && <Badge>released</Badge>}
                    </div>
                  </td>
                  <td><Prod id={ol.product} /></td>
                  <td className="num">{qty(h)}</td><td className="num">{qty(t)}</td>
                  <td>{o ? `${day(o.start_date)} → ${day(o.due_date)}` : "—"}</td>
                  <td>{o ? day(o.need_date) : "—"}</td>
                  <td>{!o ? <span className="faint small">Released: re-date on Orders</span>
                    : o.capacity_shift_days < 0 ? <Badge sev="info">{plural(-o.capacity_shift_days, "day")} earlier</Badge>
                    : o.capacity_shift_days > 0 ? <Badge sev="warning">{plural(o.capacity_shift_days, "day")} later</Badge>
                    : Object.keys(o.step_resources ?? {}).length ? <Badge sev="info">on {Object.values(o.step_resources ?? {}).join(", ")}</Badge>
                    : <span className="faint">·</span>}</td>
                  <td>{canMove && o ? <Edits>
                    <div className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
                      <button type="button" className="btn sm ghost" title="Shift 1 day earlier"
                        disabled={shiftDays(o.start_date, -1) < today}
                        onClick={() => pickMove(ol.order, shiftDays(o.start_date, -1))}>−1d</button>
                      <input type="date" className="cell" style={{ width: 118 }} aria-label={`Move ${ol.order} to`} min={today}
                        defaultValue={o.start_date} key={o.start_date}
                        onChange={(e) => { const v = e.target.value; if (v && v >= today && v !== o.start_date) pickMove(ol.order, v); }} />
                      <button type="button" className="btn sm ghost" title="Shift 1 day later"
                        onClick={() => pickMove(ol.order, shiftDays(o.start_date, 1))}>+1d</button>
                    </div>
                  </Edits>
                    : <span className="faint small">—</span>}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
      </Panel>}
    </div>
  );
}
