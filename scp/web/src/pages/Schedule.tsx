import { useState } from "react";
import { api } from "../api/client";
import type { Dataset, ScheduleResult } from "../api/types";
import { Kept } from "../components/SaveStatus";
import { Badge, Edits, Empty, Panel, Provenance, RunButton, SolverIO, StageHeader, StaleMark, Tabs, Term } from "../components/ui";
import { pct, plural, qty } from "../lib/format";
import { go, href } from "../lib/router";
import { isStale, store, useStore } from "../state/store";
import { outcome, shown, when, hours, RULE_NAME } from "./schedule/shared";
import { SettingsView, Methods, SetupMatrix } from "./schedule/Settings";
import { Board } from "./schedule/Board";
import { Orders, Resources } from "./schedule/Orders";

type View = "board" | "methods" | "orders" | "resources" | "setups" | "settings";

export function Schedule({ route }: { route: string[] }) {
  const run = useStore((s) => s.runs.schedule);
  const res = run.data;
  const ds = useStore((s) => s.dataset)!;
  const rev = useStore((s) => s.revision);
  const stale = useStore((s) => isStale(s, "schedule"));
  const blocking = useStore((s) => s.validation?.blocking ?? false);
  const partsCheck = ds.scheduling?.wait_for_parts ?? true;
  const view = ((route[1] as View) || "board") as View;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [applied, setApplied] = useState<string | null>(null);

  /** Fix the schedule's dates on its orders: planned ones become production orders, released ones are re-dated. */
  const useDates = async () => {
    if (!res) return;
    setBusy(true);
    setErr(null);
    try {
      // exactly the schedule on the page: the optimiser need not find the same one twice
      const out = await api.applySchedule(ds, shown(res));
      store.replace(out.dataset, ds);
      const made = out.report.applied.filter((a) => a.new).length;
      const moved = out.report.applied.filter((a) => !a.new && (a.due_date !== a.was_due || a.start_date !== a.was_start)).length;
      setApplied(`${plural(made, "planned order")} became production orders with the schedule's dates${moved ? `, and ${plural(moved, "released order")} got new dates` : ""}. `
        + "The supply plan, promises and money now use these dates; an order the schedule finishes late shows up there as late, not as a new order.");
      setAsking(false);
      await Promise.all([store.run("plan"), store.run("schedule")]);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const [moved, setMoved] = useState<string | null>(null);
  const [undoStack, setUndoStack] = useState<ScheduleResult[]>([]);
  const [ruleDelta, setRuleDelta] = useState<{ rule: string; dLate: number; dTardy: number; dSetup: number } | null>(null);

  /** Switch dispatch rule live directly from the Planning Board and report exact before/after KPI shifts. */
  const tryRule = async (rule: "edd" | "spt" | "slack" | "cr" | "campaign" | "backward") => {
    if (!res) return;
    setBusy(true);
    setErr(null);
    try {
      const previewDs: Dataset = {
        ...ds,
        scheduling: ds.scheduling
          ? { ...ds.scheduling, profile: "custom", start_rule: rule, improve: false }
          : ({
              horizon_days: 42,
              day_start_hour: 6,
              minor_setup_factor: 0.2,
              tardiness_weight: 4,
              setup_weight: 1,
              earliness_weight: 0,
              makespan_weight: 0,
              profile: "custom",
              start_rule: rule,
              improve: false,
              backward_buffer_days: 1,
              frozen_days: 0,
              wait_for_parts: true,
              optimizer: false,
              overtime: false,
            } as NonNullable<Dataset["scheduling"]>),
      };
      const next = await api.schedule(previewDs);
      store.put("schedule", next, rev);
      setRuleDelta({
        rule,
        dLate: next.kpis.late_orders - res.kpis.late_orders,
        dTardy: next.kpis.tardiness_hours - res.kpis.tardiness_hours,
        dSetup: next.kpis.setup_hours - res.kpis.setup_hours,
      });
      setMoved(null);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  /** Run the Multi-Start Simulated Annealing metaheuristic optimizer across all 6 dispatch seeds. */
  const runOptimize = async () => {
    if (!res) return;
    setBusy(true);
    setErr(null);
    try {
      const next = await api.schedule(ds, undefined, true);
      store.put("schedule", next, rev);
      setRuleDelta({
        rule: "optimize",
        dLate: next.kpis.late_orders - res.kpis.late_orders,
        dTardy: next.kpis.tardiness_hours - res.kpis.tardiness_hours,
        dSetup: next.kpis.setup_hours - res.kpis.setup_hours,
      });
      setMoved(null);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  /** Re-time the schedule with an operation dragged to a new machine, sequence slot, and/or target clock hour. */
  const move = async (key: string, to: string, before: string | null, holdHour?: number | null) => {
    if (!res) return;
    const all = { ...shown(res).sequence };
    const from = res.resources.find((r) => r.sequence.includes(key))?.id;
    for (const r of Object.keys(all)) all[r] = all[r].filter((k) => k !== key);
    const seq = all[to] ?? [];
    const at = before ? seq.indexOf(before) : -1;
    all[to] = at < 0 ? [...seq, key] : [...seq.slice(0, at), key, ...seq.slice(at)];

    const [order, step] = key.split(/:(?=[^:]*$)/);
    const nextHolds: Record<string, number> = { ...(res.holds ?? {}) };
    if (holdHour !== undefined) {
      if (holdHour === null) {
        delete nextHolds[order];
      } else {
        nextHolds[order] = Math.max(0, Math.round(holdHour * 2) / 2);
      }
    }

    setBusy(true);
    setErr(null);
    try {
      const next = await api.schedule(ds, { ...shown(res), sequence: all, hold: nextHolds });
      setUndoStack((prev) => [...prev.slice(-14), res]);
      store.put("schedule", next, rev);
      setRuleDelta(null);
      const k0 = res.kpis, k1 = next.kpis;
      const dLate = k1.late_orders - k0.late_orders;
      const dTardy = k1.tardiness_hours - k0.tardiness_hours;
      const dSetup = k1.setup_hours - k0.setup_hours;
      const fmtDelta = (v: number, fn: (x: number) => string) =>
        Math.abs(v) < 0.05 ? "±0" : `${v > 0 ? "+" : "−"}${fn(Math.abs(v))}`;
      const timeNote = holdHour != null && res.origin ? ` at ${when(res.origin, holdHour)}` : "";
      setMoved(
        `${order} step ${step} ${from !== to ? `reassigned to ${to}` : "rescheduled"}${timeNote}`
        + `${before ? ` (before ${before.split(/:(?=[^:]*$)/)[0]})` : " (end of lane)"}. ${outcome(res, next, key, to, all[to])} `
        + `Late ${k0.late_orders} → ${k1.late_orders} (${fmtDelta(dLate, (x) => `${x}`)}), `
        + `hours late ${fmtDelta(dTardy, hours)}, changeovers ${fmtDelta(dSetup, hours)}.`
      );
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const undoLastDrag = () => {
    if (!undoStack.length) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    store.put("schedule", prev, rev);
    setMoved("Reverted the last drag-and-drop move.");
  };

  const head = (
    <StageHeader title="Shop-floor schedule" kicker="Finite-capacity shop-floor scheduling in clock time: run DS Heuristics or the DS Optimizer (Simulated Annealing) on shift calendars and setup matrices."
      how={<>Production orders from the supply plan are sequenced on each machine and line in finite clock time with sequence-dependent <Term t="Changeover">changeovers</Term>, parallel units, alternative machines, and component availability checks. Pick a <b>rule</b> (EDD, SPT, Least Slack, Critical Ratio, Campaign, Backward JIT) or run the <b>optimizer</b> (Multi-Start Simulated Annealing + Local Search minimizing weighted tardiness, setups, earliness &amp; makespan).</>}
      answer={res && (res.kpis.orders ? <>{res.kpis.late_orders ? <>{res.kpis.late_orders} of {plural(res.kpis.orders, "production order")} finish late:{" "}
        {qty(res.kpis.late_qty)} units miss a customer's date, the worst by {hours(res.kpis.max_lateness_hours)}.</> : <>All {plural(res.kpis.orders, "production order")} finish on time.</>}{" "}
        {plural(res.kpis.changeovers, "changeover")} take {hours(res.kpis.setup_hours)}.
        {partsCheck ? (res.kpis.waiting_for_parts > 0 && <> {plural(res.kpis.waiting_for_parts, "order")} {res.kpis.waiting_for_parts === 1 ? "waits" : "wait"} for parts before a step can start.</>)
          : <> Parts are assumed to be there (the parts check is off in Settings).</>}</> : <>No production orders fall in the window.</>)}
      right={<>
      {res && <Provenance kind="solved" at={run.at} stale={stale} />}
      {res?.ok && res.orders.length > 0 && <Edits><button className="btn" onClick={() => setAsking(true)} disabled={busy || stale || run.running}
        title={stale ? "Schedule again first" : "Put these dates on the production orders, so the plan and order promises use them"}>Send dates to the plan</button></Edits>}
      {res?.search.mode === "manual" && <button className="btn" onClick={() => { setUndoStack([]); setMoved(null); void store.run("schedule"); }} disabled={run.running}>Reset to auto-schedule</button>}
      <RunButton running={run.running} has={!!res} onClick={() => { setUndoStack([]); setMoved(null); void store.run("schedule"); }} disabled={blocking} /></>} />
  );
  const body = (children: React.ReactNode) => <div>{head}<div className="content">{children}</div></div>;
  if (view === "settings") return body(<><Nav view={view} res={res} /><SettingsView ds={ds} /></>);
  if (view === "methods") return body(<><Nav view={view} res={res} /><Methods ds={ds} res={res} running={run.running} /></>);
  if (view === "setups") return body(<><Nav view={view} res={res} /><SetupMatrix ds={ds} res={res} /></>);
  if (run.error) return body(<div className="banner error" role="alert"><Badge sev="error">Scheduling failed</Badge>{run.error}</div>);
  if (!res) {
    return body(<>
      <SolverIO answers="When each production order runs on which machine, in what sequence, what it spends on changeovers, and which orders finish late."
        from="Production orders, planned and firm, the steps to make each product, shifts, machine efficiency and changeover times."
        feeds="The work list per machine, and finish dates you can promise." />
      <div style={{ height: 14 }} />
      <Panel><Empty title={blocking ? "Fix the errors in your data first" : "Not scheduled yet"}>
        {blocking ? <a className="btn" href={href("readiness")}>See the errors</a>
          : <p>Schedule the next {ds.scheduling?.horizon_days ?? 42} days of production orders within the hours the machines have.</p>}
      </Empty></Panel></>);
  }
  if (!res.ok || !res.origin) {
    return body(<div className="banner error"><Badge sev="error">Not scheduled</Badge>
      Your data has errors that must be fixed first. <a href={href("readiness")}>See the errors</a>.</div>);
  }
  return body(<>
    {stale && <StaleMark what="schedule" onRerun={() => store.run("schedule")} busy={run.running} />}
    {err && <div className="banner error" role="alert"><Badge sev="error">That didn't work</Badge>{err}</div>}
    {asking && <UseDates res={res} busy={busy} onYes={useDates} onNo={() => setAsking(false)} />}
    {applied && <div className="banner info"><Kept>Dates in the plan</Kept><span>{applied} <a href={href("plan")}>Open the supply plan</a></span>
      <span className="spacer" /><button className="btn sm ghost" aria-label="Dismiss" onClick={() => setApplied(null)}>✕</button></div>}
    {res.violations.length > 0 && (
      <div className="banner error"><Badge sev="error">{res.violations.length} feasibility violations</Badge>{res.violations.slice(0, 3).join(" · ")}</div>
    )}
    {(res.search.mode === "manual" || moved) && (
      <div className="banner info" data-testid="schedule-manual-banner"><Badge sev="info">Manual schedule</Badge>
        <span>{moved ?? "Operations were rescheduled manually on the Gantt board."}</span>
        <span className="spacer" />
        {undoStack.length > 0 && (
          <button className="btn sm" onClick={undoLastDrag} disabled={busy} data-testid="undo-drag-btn">
            Undo last move ({undoStack.length})
          </button>
        )}
        {res.search.mode === "manual" && (
          <button className="btn sm ghost" onClick={() => { setUndoStack([]); setMoved(null); void store.run("schedule"); }} disabled={busy || run.running}>
            Reset auto
          </button>
        )}
        {moved && <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setMoved(null)}>✕</button>}
      </div>
    )}
    <Nav view={view} res={res} />
    {view === "board" && <Board res={res} ds={ds} sel={route[2]} busy={busy} onMove={move} onRule={tryRule} onOptimize={runOptimize} ruleDelta={ruleDelta} onClearRuleDelta={() => setRuleDelta(null)} />}
    {view === "orders" && <Orders res={res} />}
    {view === "resources" && <Resources res={res} />}
  </>);
}

/** The confirmation step for writing the schedule's dates into the data (the viewer never shows browser dialogs). */
function UseDates({ res, busy, onYes, onNo }: { res: ScheduleResult; busy: boolean; onYes: () => void; onNo: () => void }) {
  const planned = res.orders.filter((o) => !o.firm).length;
  const firm = res.orders.length - planned;
  const late = res.orders.filter((o) => o.days_late > 0).length;
  return (
    <div className="banner warning" role="alertdialog" aria-label="Use the schedule's dates">
      <Badge sev="warning">Check</Badge>
      <span>This makes {plural(planned, "planned order")} firm production orders{firm ? ` and re-dates ${plural(firm, "released order")}` : ""},
        each starting and finishing when this schedule says{late ? `; ${plural(late, "order")} will then show as late in the supply plan` : ""}.
        Undo reverts it.</span>
      <span className="spacer" />
      <Edits><button className="btn sm accent" onClick={onYes} disabled={busy}>{busy ? "Saving…" : "Use the dates"}</button></Edits>
      <button className="btn sm ghost" onClick={onNo} disabled={busy}>Cancel</button>
    </div>
  );
}

function Nav({ view, res }: { view: View; res: ScheduleResult | null }) {
  return (
    <Tabs<View> value={view} onChange={(v) => go("schedule", v)} tabs={[
      { id: "board", label: "Planning board" },
      { id: "methods", label: "Methods" },
      { id: "orders", label: "Orders", count: res?.orders.length },
      { id: "resources", label: "Machines and people", count: res?.resources.length },
      { id: "setups", label: "Changeovers" },
      { id: "settings", label: "Settings" },
    ]} />
  );
}

// ------------------------------------------------------------------------------------------------
export function Kpis({ res }: { res: ScheduleResult }) {
  const k = res.kpis;
  const b = res.baseline;
  const delta = (cur: number, base: number, unit: (v: number) => string) =>
    Math.abs(cur - base) < 1e-6 ? "same as by due date" : `${cur < base ? "−" : "+"}${unit(Math.abs(cur - base))} than by due date`;
  const busiest = [...res.resources].sort((x, y) => y.utilization - x.utilization)[0];
  const firm = res.orders.filter((o) => o.firm).length;
  const s = res.search;
  const ruleLabel = s.mode === "manual"
    ? "Manual sequence"
    : s.mode === "optimized" && s.optimizer?.kept
    ? "Best found"
    : s.mode === "improved" && s.moves_accepted
    ? `${RULE_NAME[s.start_rule] ?? s.start_rule}, ${plural(s.moves_accepted, "move")} better`
    : (RULE_NAME[s.start_rule] ?? s.start_rule);
  const otHours = res.overtime?.used ? Object.values(res.overtime.hours).reduce((a, h) => a + h, 0) : 0;

  return (
    <div className="sched-kpi-bar" data-testid="schedule-kpi-bar">
      <div className="sched-kpi">
        <span className="sched-kpi-lbl">Orders</span>
        <span className="sched-kpi-val mono">{qty(k.orders)}</span>
        <span className="sched-kpi-sub">{plural(k.operations, "step")}{firm ? ` · ${firm} released` : ""}</span>
      </div>
      <div className={`sched-kpi ${k.late_orders ? "is-bad" : ""}`}>
        <span className="sched-kpi-lbl">Late orders</span>
        <span className="sched-kpi-val mono">{k.late_orders} / {k.orders}</span>
        <span className="sched-kpi-sub">{k.late_orders ? `${qty(k.late_qty)} units late · ` : ""}{delta(k.late_orders, b.late_orders, (v) => `${v}`)}</span>
      </div>
      <div className="sched-kpi">
        <span className="sched-kpi-lbl">Hours late</span>
        <span className="sched-kpi-val mono">{hours(k.tardiness_hours)}</span>
        <span className="sched-kpi-sub">worst {hours(Math.max(0, k.max_lateness_hours))} · {delta(k.tardiness_hours, b.tardiness_hours, hours)}</span>
      </div>
      <div className={`sched-kpi ${k.waiting_for_parts ? "is-hl" : ""}`}>
        <span className="sched-kpi-lbl">Waiting for parts</span>
        <span className="sched-kpi-val mono">{k.waiting_for_parts} / {k.orders}</span>
        <span className="sched-kpi-sub">{k.waiting_for_parts ? `${hours(res.orders.reduce((a, o) => a + o.held_for_parts, 0))} held` : "all parts ready"}</span>
      </div>
      <div className="sched-kpi">
        <span className="sched-kpi-lbl">Changeovers</span>
        <span className="sched-kpi-val mono">{hours(k.setup_hours)}</span>
        <span className="sched-kpi-sub">{k.changeovers} setups · {delta(k.setup_hours, b.setup_hours, hours)}</span>
      </div>
      {busiest && (
        <div className="sched-kpi">
          <span className="sched-kpi-lbl">Busiest</span>
          <span className="sched-kpi-val mono">{pct(busiest.utilization, 0)}</span>
          <span className="sched-kpi-sub" title={busiest.name || busiest.id}>{busiest.name || busiest.id}</span>
        </div>
      )}
      <div className="sched-kpi">
        <span className="sched-kpi-lbl">Sequence</span>
        <span className="sched-kpi-val">{ruleLabel}</span>
        <span className="sched-kpi-sub">{otHours > 0 ? `overtime ${hours(otHours)}` : k.earliness_hours > 0.05 ? `early ${hours(k.earliness_hours)}` : `over ${plural(Math.round(res.span_hours / 24), "day")}`}</span>
      </div>
    </div>
  );
}
