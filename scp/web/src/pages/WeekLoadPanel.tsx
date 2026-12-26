// The weekly load of the machines and crews before anything is planned: what the open demand asks of each, against its hours.
import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { Dataset, MachineWeek, WeekLoad } from "../api/types";
import { Badge, Edits, Panel, Reading } from "../components/ui";
import { day, dayShort, pct, plural, qty } from "../lib/format";
import { Prod, useNames } from "../lib/names";
import { overtimeOn, setOvertime } from "../lib/overtime";
import { href } from "../lib/router";
import { store, useStore } from "../state/store";

/** A machine is worth a look before the plan when a week asks for this much of its hours. */
const NEARLY_FULL = 0.9;
type Machine = WeekLoad["machines"][number];
const critical = (m: Machine) => m.weeks.some((w) => w.status !== "ok" || (w.utilization ?? 0) >= NEARLY_FULL);
const share = (w: MachineWeek) => (w.required_hours <= 0 ? "·" : w.status === "blocked" ? "no hours" : pct(w.utilization, 0));

export function WeekLoadPanel({ ds }: { ds: Dataset }) {
  const nm = useNames();
  const rev = useStore((s) => s.revision);
  const blocking = useStore((s) => s.validation?.blocking ?? false);
  const [load, setLoad] = useState<WeekLoad | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [pick, setPick] = useState<{ machine: string; week: string } | null>(null);
  useEffect(() => {
    if (blocking) return;
    let live = true;
    api.weekLoad(ds).then((r) => { if (live) { setLoad(r); setErr(null); } }, (e) => { if (live) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [rev, blocking]); // the data belongs to the revision

  const title = <h3>Before the plan: hours asked for each week</h3>;
  if (err) return <Panel title={title}><div className="banner error" role="alert"><Badge sev="error">That didn't work</Badge>{err}</div></Panel>;
  if (blocking || !load?.ok) return blocking ? null : <Panel title={title}><p className="muted small" role="status" style={{ margin: 0 }}>Adding up the hours…</p></Panel>;
  if (!load.machines.length) return <Panel title={title}><p className="muted small" style={{ margin: 0 }}>The demand asks no work of a machine or crew that is limited by its hours.</p></Panel>;

  const full = load.machines.filter(critical), shown = all || !full.length ? load.machines : full, over = load.machines.filter((m) => m.weeks_over > 0);
  const crews = load.machines.some((m) => m.crew);
  const chosen = pick ? load.machines.find((m) => m.resource === pick.machine)?.weeks.find((w) => w.from === pick.week) : undefined;
  return (
    <Panel flush title={title} actions={full.length > 0 && full.length < load.machines.length
      ? <button className="btn sm" onClick={() => setAll(!all)}>{all ? "Only the full ones" : `Show all ${load.machines.length}${crews ? "" : " machines"}`}</button> : undefined}>
      <div style={{ padding: "0 14px 10px" }} data-testid="week-load-answer">
        {over.length === 0 ? <p className="small" style={{ margin: 0 }}>Every week's work fits the hours the machines{crews ? " and crews" : ""} have in it.</p>
          : <ul className="plain small" style={{ margin: 0 }}>{over.slice(0, 5).map((m) => (
            <li key={m.resource}><b>{nm.res(m.resource)}</b> is asked for more than it has in {plural(m.weeks_over, "week")}.{" "}
              {m.short_hours > 0 ? <>By {day(m.short_by)} it is <b className="neg">{qty(m.short_hours)} h short</b>, even when it works ahead every hour before that: expect something to be late unless you add {m.crew ? "people or shifts" : "hours"}{m.may_run_on.length ? <> or use {m.may_run_on.map((r) => nm.res(r)).join(" or ")}</> : null}.</>
                : <>The weeks before have room for it: counting hours alone, working ahead is enough.</>}</li>))}
            {over.length > 5 && <li className="faint">and {over.length - 5} more</li>}</ul>}
      </div>
      <div className="table-wrap"><table className="t nowrap" data-testid="week-load">
        <thead><tr><th className="stub">Share of its hours, week from</th>{shown[0].weeks.map((w) => <th key={w.from} className="num">{dayShort(w.from)}</th>)}</tr></thead>
        <tbody>{shown.map((m) => (
          <tr key={m.resource}>
            <td className="stub"><a href={href("machines", m.resource)}>{nm.res(m.resource)}</a>{m.crew && <span className="faint"> crew</span>}</td>
            {m.weeks.map((w) => (
              <td key={w.from} className={`num ${w.status !== "ok" ? "neg" : (w.utilization ?? 0) >= NEARLY_FULL ? "warnc" : ""}`}>
                {w.required_hours <= 0 ? <span className="faint">·</span>
                  : <button type="button" className="row-pick" aria-pressed={pick?.machine === m.resource && pick.week === w.from}
                    title={`${qty(w.required_hours)} of ${qty(w.available_hours)} h`} aria-label={`${nm.res(m.resource)}, week from ${day(w.from)}: ${share(w)}`}
                    onClick={() => setPick(pick?.machine === m.resource && pick.week === w.from ? null : { machine: m.resource, week: w.from })}>{share(w)}</button>}
              </td>))}
          </tr>))}</tbody>
      </table></div>
      {chosen && pick && <div style={{ padding: "10px 14px" }} data-testid="week-load-detail">
        <p className="small" style={{ margin: "0 0 6px" }}><b>{nm.res(pick.machine)}</b>, {day(chosen.from)} to {day(chosen.to)}: asked for <b>{qty(chosen.required_hours)} h</b>, has {qty(chosen.available_hours)} h
          {chosen.overtime_hours > 0 && <> and {qty(chosen.overtime_hours)} h of overtime{overtimeOn(ds) ? "" : " that the plan may not use"}</>}.</p>
        <ul className="plain small" style={{ margin: 0 }}>{chosen.products.map((p) => <li key={p.product}><Prod id={p.product} />: {qty(p.qty)} units, {qty(p.hours)} h</li>)}</ul>
      </div>}
      <div style={{ padding: "4px 14px 12px" }}>
        <Edits><label className="row small" style={{ gap: 6, margin: "6px 0" }}>
          <input type="checkbox" checked={overtimeOn(ds)} onChange={(e) => store.update((d) => setOvertime(d, e.target.checked))} />
          Let runs that would be late use the machines' overtime, at its cost</label></Edits>
        <Reading formula={<>A rough count, made before the plan and without it: every order and what is left of the forecast is taken through the recipes and routings, and the hours of each step
          are put in the week the goods are needed. A batch takes its hours however full it is, so what a week needs of a product counts as whole batches. Stock and open orders are taken off first. Lot sizes, safety stock, changeovers and the order of the runs are not counted, so the plan can need more.
          Hours = shifts × machines or people × efficiency, less days off.</>}
          soWhat="Look here first. A machine or crew that is short of hours makes orders late however the plan is made: add a shift, overtime, people or another machine, or agree later dates, and then plan." />
      </div>
    </Panel>
  );
}
