// Set-up times, scheduling methods and their settings.
import { useEffect, useMemo, useState } from "react";
import { api } from "../../api/client";
import type { Changeover, CompareRow, Dataset, ScheduleCatalogue, ScheduleComparison, ScheduleResult } from "../../api/types";
import { CardTable, Badge, cols, Edits, Empty, Panel, Reading } from "../../components/ui";
import { useNames } from "../../lib/names";
import { SchemaForm, type Obj } from "../../schema/SchemaForm";
import { store, useStore } from "../../state/store";
import { hours } from "./shared";

/** The setup matrix for one resource: rows = from group, columns = to group, cells = hours. */
export function SetupMatrix({ ds, res }: { ds: Dataset; res: ScheduleResult | null }) {
  const nm = useNames();
  const used = useMemo(() => {
    const m = new Map<string, Set<string>>();
    const groupOf = (p: string) => (ds.products ?? []).find((x) => x.id === p)?.setup_group || p;
    for (const ps of ds.production_sources ?? []) {
      for (const op of ps.operations ?? []) {
        for (const r of [op.resource, ...(op.alternatives ?? [])]) {
          if (!r) continue;
          if (!m.has(r)) m.set(r, new Set());
          m.get(r)!.add(groupOf(ps.product));
        }
      }
    }
    return m;
  }, [ds]);
  const resources = [...used.keys()].sort();
  const [rid, setRid] = useState(resources[0] ?? "");
  const groups = [...(used.get(rid) ?? [])].sort();
  const cos = (ds.changeovers ?? []) as Changeover[];
  const find = (from: string, to: string) => cos.findIndex((c) => (c.resource ?? null) === rid && c.from_group === from && c.to_group === to);
  const generic = (from: string, to: string) => cos.find((c) => !c.resource && c.from_group === from && c.to_group === to);
  const setCell = (from: string, to: string, raw: string) => {
    const v = raw.trim() === "" ? null : Number(raw);
    if (v !== null && (!Number.isFinite(v) || v < 0)) return;
    store.update((d) => {
      const list = ((d.changeovers ?? []) as Changeover[]).filter((c) => !((c.resource ?? null) === rid && c.from_group === from && c.to_group === to));
      if (v !== null) list.push({ resource: rid, from_group: from, to_group: to, hours: v });
      d.changeovers = list;
    });
  };
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const op of res?.ops ?? []) {
      if (op.resource === rid && op.setup_from && op.setup_from !== op.group && op.setup_hours > 0) {
        m.set(`${op.setup_from}|${op.group}`, (m.get(`${op.setup_from}|${op.group}`) ?? 0) + 1);
      }
    }
    return m;
  }, [res, rid]);
  const fullSetup = (g: string) => {
    const hrs = (ds.production_sources ?? []).filter((ps) => ((ds.products ?? []).find((p) => p.id === ps.product)?.setup_group || ps.product) === g)
      .flatMap((ps) => (ps.operations ?? []).filter((o) => o.resource === rid).map((o) => o.setup_hours ?? 0));
    return hrs.length ? Math.max(...hrs) : 0;
  };
  const minor = ds.scheduling?.minor_setup_factor ?? 0.2;
  if (!resources.length) return <Panel><Empty title="No machine steps yet">Add the steps and machines of what you make under Master data, Recipes and routings.</Empty></Panel>;
  return (
    <div className="split" style={cols("minmax(0, 1fr) minmax(260px, 360px)")}>
      <div className="stack">
        <div className="row wrap">{resources.map((r) => <button key={r} className={`btn sm ${r === rid ? "primary" : ""}`} onClick={() => setRid(r)}>{nm.res(r)}</button>)}</div>
        <Panel flush title={`${nm.res(rid)}: changeover hours`}>
          <Edits><div className="table-wrap">
            <CardTable className="nowrap">
              <thead><tr><th>From, then to</th>{groups.map((g) => <th key={g} className="num">{nm.prod(g)}</th>)}</tr></thead>
              <tbody>
                {groups.map((f) => (
                  <tr key={f}>
                    <td><b>{nm.prod(f)}</b></td>
                    {groups.map((t) => {
                      if (f === t) return <td key={t} className="num faint small">{Math.round(minor * 100)}% of the full time</td>;
                      const i = find(f, t);
                      const gen = generic(f, t);
                      const n = counts.get(`${f}|${t}`);
                      return (
                        <td key={t} className="num">
                          <input className="cell" aria-label={`Hours from ${nm.prod(f)} to ${nm.prod(t)}`} defaultValue={i >= 0 ? String(cos[i].hours) : ""} key={`${rid}-${f}-${t}-${i >= 0 ? cos[i].hours : ""}`}
                            placeholder={gen ? String(gen.hours) : String(fullSetup(t))} onBlur={(e) => setCell(f, t, e.target.value)}
                            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
                          {n ? <div className="faint small">{n}× in schedule</div> : null}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </CardTable>
          </div></Edits>
        </Panel>
      </div>
      <Reading formula={<>First job on a machine: the full set-up time of its step. Same product again: none. Same group: {Math.round(minor * 100)}% of the full time.
        Another group: the hours entered here, or those entered for all machines, or the full time.</>}
        soWhat="Some changes are quicker one way than back, such as light to dark. Enter those, and the schedule puts jobs in the cheaper order. An empty cell uses the hours in grey. Schedule again after a change." />
    </div>
  );
}

/** The settings a method (a row of the comparison) runs with. */
function methodSettings(m: string): Record<string, unknown> {
  if (m === "optimize") return { optimizer: true, improve: true };
  if (m === "improve") return { optimizer: false, improve: true };
  return { start_rule: m, improve: false, optimizer: false };
}

/** Profiles (how to schedule, in one click), the comparison of every method on this window, and what each does. */
export function Methods({ ds, res, running }: { ds: Dataset; res: ScheduleResult | null; running: boolean }) {
  const [cat, setCat] = useState<ScheduleCatalogue | null>(null);
  const [cmp, setCmp] = useState<ScheduleComparison | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const rev = useStore((s) => s.revision);
  const [cmpRev, setCmpRev] = useState(-1);
  useEffect(() => { api.scheduleCatalogue().then(setCat, (e) => setErr(String(e))); }, []);
  const cfg = (ds.scheduling ?? {}) as unknown as Record<string, unknown>;
  const current = String(cfg.profile ?? "balanced");
  const pick = async (patch: Record<string, unknown>, profile: string) => {
    store.update((d) => { d.scheduling = { ...(d.scheduling ?? {}), ...patch, profile } as unknown as Dataset["scheduling"]; });
    await store.run("schedule");
  };
  const compare = async () => {
    setBusy(true); setErr(null);
    try { setCmp(await api.compareSchedules(ds)); setCmpRev(rev); } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const name = (m: string) => cat?.heuristics.find((h) => h.id === m)?.name ?? m;
  const rows = cmp?.rows ?? [];
  const worst = Math.max(1, ...rows.map((r) => r.kpis.objective));
  const cmpStale = cmp !== null && cmpRev !== rev;
  const inUse = (r: CompareRow) => {
    if (r.method === "optimize") return !!cfg.optimizer;
    if (r.method === "improve") return !cfg.optimizer && cfg.improve !== false;
    return !cfg.optimizer && cfg.improve === false && (cfg.start_rule ?? "edd") === r.method;
  };
  return (
    <div className="stack">
      {err && <div className="banner error" role="alert"><Badge sev="error">That didn't work</Badge>{err}</div>}
      <Panel title="How to schedule" actions={res && <span className="small muted">now: <b>{current === "custom" ? "your own settings" : cat?.profiles.find((p) => p.id === current)?.name ?? current}</b></span>}>
        <p className="small" style={{ marginTop: 0 }}>A profile sets the start rule, the search and what the score weighs, together. Picking one schedules again; Undo puts
          the settings back. Change any field in Settings to make your own.</p>
        <Edits><div className="grid-auto">
          {(cat?.profiles ?? []).map((p) => {
            const on = current === p.id;
            return (
              <button key={p.id} className={`panel tile choice ${on ? "on" : ""}`} aria-pressed={on} disabled={running}
                onClick={() => pick(p.settings as Record<string, unknown>, p.id)} style={{ textAlign: "left", cursor: "pointer" }}>
                <div className="label">{on ? "✓ in use" : "profile"}</div>
                <div style={{ fontWeight: 650, margin: "2px 0 4px" }}>{p.name}</div>
                <div className="small muted">{p.what}</div>
              </button>
            );
          })}
        </div></Edits>
      </Panel>
      <Panel flush title="Compare the methods on these orders" actions={<button className="btn sm accent" onClick={compare} disabled={busy}>
        {busy ? "Trying every method…" : cmp ? "Compare again" : "Compare all methods"}</button>}>
        {!cmp ? <p className="small muted" style={{ padding: "0 14px 12px", margin: 0 }}>Schedules the same orders with every start rule, both searches for a better order,
          all scored by your own settings, so you can see which suits this week. Takes a few seconds.</p> : <>
          {cmpStale && <p className="small" style={{ padding: "0 14px", margin: 0 }}><Badge sev="warning">out of date</Badge> The data or settings changed since; compare again.</p>}
          <div className="table-wrap"><CardTable className="nowrap">
            <thead><tr><th>Method</th><th className="num">Late orders</th><th className="num">Hours late</th><th className="num">Changeovers</th>
              <th className="num">Hours early</th><th className="num">Score</th><th style={{ width: 160 }}>Lower is better</th><th className="num">Time taken</th><th /></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.method}>
                <td><b>{name(r.method)}</b> {r.best && <Badge sev="ok">best</Badge>} {inUse(r) && <Badge>in use</Badge>}</td>
                <td className="num">{r.kpis.late_orders} / {r.kpis.orders}</td>
                <td className="num">{hours(r.kpis.tardiness_hours)}</td>
                <td className="num">{r.kpis.changeovers} <span className="faint small">{hours(r.kpis.setup_hours)}</span></td>
                <td className="num">{hours(r.kpis.earliness_hours)}</td>
                <td className="num"><b>{r.kpis.objective.toFixed(0)}</b></td>
                <td><div className="bar-track"><div className="bar-fill" style={{ width: `${(r.kpis.objective / worst) * 100}%`,
                  background: r.best ? "var(--good)" : "var(--series-1)" }} /></div></td>
                <td className="num small">{r.seconds < 0.05 ? "<0.1 s" : `${r.seconds.toFixed(1)} s`}</td>
                <td>{!inUse(r) && <Edits><button className="btn sm" disabled={running} onClick={() => pick(methodSettings(r.method), "custom")}>Use this</button></Edits>}</td>
              </tr>))}</tbody>
          </CardTable></div>
          <p className="small muted" style={{ padding: "8px 14px 12px", margin: 0 }}>Score = {Object.entries(cmp.weights).filter(([, v]) => v > 0)
            .map(([k, v]) => `${v} × ${k === "tardiness" ? "hours late" : k === "setup" ? "changeover hours" : k === "earliness" ? "hours early" : "hours to clear the window"}`).join(" + ")}.
            The local search starts from the start rule in Settings; the optimiser starts from the local search's answer, so it is never worse.</p>
        </>}
      </Panel>
      <Panel flush title="What each method does">
        <div className="table-wrap"><CardTable>
          <thead><tr><th>Method</th><th>What it does</th><th>Good for</th></tr></thead>
          <tbody>{(cat?.heuristics ?? []).map((h) => (
            <tr key={h.id}><td style={{ minWidth: 150 }}><b>{h.name}</b></td><td className="small">{h.what}</td><td className="small">{h.good_for}</td></tr>))}</tbody>
        </CardTable></div>
      </Panel>
      <Reading formula="Every method builds a sequence per machine and runs it through the same timing on the shift calendars (parts, queues, parallel units), so the scores compare like with like. Start rules are one pass; the local search tries moves and keeps those that lower the score; the optimiser (a constraint solver) chooses machines and order together, then its answer is timed exactly and kept only if it scores better."
        soWhat="If campaigns or the optimiser win clearly, make that your profile. If the start rules all score about the same, the capacity, not the sequence, is what makes orders late: look at Capacity levelling." />
    </div>
  );
}

const PROFILE_FIELDS = ["tardiness_weight", "setup_weight", "earliness_weight", "makespan_weight", "start_rule", "improve", "optimizer"];

export function SettingsView({ ds }: { ds: Dataset }) {
  const schemaErrors = useStore((s) => s.schemaErrors);
  const errors: Record<string, string> = {};
  for (const e of schemaErrors) {
    const loc = e.loc[0] === "body" ? e.loc.slice(1) : e.loc;
    if (loc[0] === "scheduling") errors[loc.slice(1).join(".")] = e.msg;
  }
  return (
    <div className="grid-2" style={{ alignItems: "start" }}>
      <Panel title="Scheduling rules">
        <SchemaForm defName="ScheduleSettings" value={(ds.scheduling ?? {}) as unknown as Obj} errors={errors}
          onChange={(next) => store.update((d) => {
            // changing what a profile sets makes the settings your own
            const was = (d.scheduling ?? {}) as unknown as Obj;
            const own = PROFILE_FIELDS.some((k) => next[k] !== was[k]);
            d.scheduling = { ...next, ...(own ? { profile: "custom" } : {}) } as unknown as Dataset["scheduling"];
          })} />
      </Panel>
      <Reading formula="The window decides which orders are scheduled, by their planned start. The weights score every schedule: hours late, changeover hours, hours early and hours until everything is done. A profile on the Methods tab sets the start rule, the search and the weights together; changing a field here makes it your own."
        soWhat="More weight on changeovers gives longer runs of one product, more weight on lateness protects due dates, and some weight on earliness keeps stock from being built ahead. A frozen zone keeps orders that are about to start where they are." />
    </div>
  );
}
