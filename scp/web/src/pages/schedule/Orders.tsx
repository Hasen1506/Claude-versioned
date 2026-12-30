// Orders and machines of the schedule as tables.
import { useMemo, useState } from "react";
import type { ScheduleResult } from "../../api/types";
import { BucketChart } from "../../components/charts";
import { CardTable, Badge, Empty, Panel, Reading, StatTile, PickRow } from "../../components/ui";
import { day, humanize, pct, plural, qty } from "../../lib/format";
import { Prod, useNames } from "../../lib/names";
import { go, href } from "../../lib/router";
import { useStore } from "../../state/store";
import { type Move, when, hours } from "./shared";
import { Kpis } from "../Schedule";

export function OrderDetail({ res, id, busy, onMove }: {
  res: ScheduleResult; id: string; busy: boolean; onMove: Move;
}) {
  const o = res.orders.find((x) => x.id === id)!;
  const origin = res.origin!;
  const nm = useNames();
  const ops = res.ops.filter((x) => x.order === id).sort((a, b) => a.seq - b.seq || a.sub - b.sub);
  const keys = [...new Set(ops.map((x) => x.key))];
  /** One place earlier or later on its machine. */
  const step = (key: string, dir: -1 | 1) => {
    const r = res.resources.find((x) => x.sequence.includes(key))!;
    const seq = r.sequence.filter((k) => k !== key);
    const i = r.sequence.indexOf(key) + dir;
    if (i < 0 || i > seq.length) return;
    onMove(key, r.id, seq[i] ?? null);
  };
  /** Onto another machine that can run it, where its current start time falls in that machine's sequence. */
  const onto = (key: string, to: string) => {
    const at = Math.min(...ops.filter((x) => x.key === key).map((x) => x.setup_start));
    const starts = new Map<string, number>();
    for (const x of res.ops) if (x.resource === to) starts.set(x.key, Math.min(starts.get(x.key) ?? Infinity, x.setup_start));
    const seq = res.resources.find((r) => r.id === to)?.sequence ?? [];
    onMove(key, to, seq.find((k) => (starts.get(k) ?? Infinity) > at) ?? null);
  };
  return (
    <Panel
      title={`${o.id} · ${nm.prod(o.product)} · ${qty(o.qty)} units`}
      actions={
        <div className="row" style={{ gap: 6 }}>
          <a className="btn sm" href={href("plan", "trace", o.run_of ?? o.id)}>Trace parts in Supply Plan →</a>
          <button className="btn sm ghost" onClick={() => go("schedule", "board")}>Close</button>
        </div>
      }
    >
      <div className="grid-auto" style={{ marginBottom: 12 }}>
        <StatTile label="Released" value={when(origin, o.release)} sub={o.run_of ? `a later run of ${o.run_of}: its parts come later` : o.firm ? "firm production order" : `planned to start ${day(o.mrp_start_date)}`} />
        <StatTile label="Due" value={when(origin, o.due)} sub="when customers need the first of it" />
        <StatTile label="Finishes" value={when(origin, o.completion)} sub={o.tardy ? `${qty(o.late_qty)} of ${qty(o.qty)} late for customers` : `${hours(-o.lateness_hours)} to spare`} />
        <StatTile label="Usable from" value={o.available_date ? day(o.available_date) : "—"} sub={o.days_late ? `${plural(o.days_late, "day")} after the plan's date` : "no later than the plan has it"}
          tone={o.days_late ? "hl" : undefined} />
        <StatTile label="Against the plan" value={hours(o.completion - o.baseline_completion)} sub={o.completion < o.baseline_completion - 1e-6 ? "earlier" : o.completion > o.baseline_completion + 1e-6 ? "later" : "unchanged"} />
        {o.hold != null && <StatTile label="Held back until" value={when(origin, o.hold)} sub="not started earlier, so stock isn't built ahead of need" />}
      </div>
      {o.frozen && <p className="small" style={{ marginTop: 0 }}><Badge>frozen</Badge> Dated by an earlier schedule and starting inside the frozen zone
        (Settings → Frozen zone): it keeps its place and machine whatever else moves.</p>}
      <Parts res={res} id={id} />
      <CardTable className="nowrap">
        <thead><tr><th>Op</th><th>Resource</th><th className="num">Position</th><th>Start</th><th>End</th><th className="num">Setup</th><th className="num">Run</th><th>Sequence</th></tr></thead>
        <tbody>
          {keys.map((k) => {
            const parts = ops.filter((x) => x.key === k);
            const r = res.resources.find((x) => x.sequence.includes(k));
            const pos = r ? r.sequence.indexOf(k) : -1;
            return (
              <tr key={k}>
                <td className="num">{parts[0].seq}{parts.length > 1 && <span className="faint small"> ×{parts.length}</span>}</td>
                <td>{(parts[0].machines ?? []).length > 1 && !o.frozen
                  ? <select aria-label={`Machine for step ${parts[0].seq}`} value={parts[0].resource} disabled={busy} onChange={(e) => onto(k, e.target.value)}>
                    {(parts[0].machines ?? []).map((m) => <option key={m} value={m}>{nm.res(m)}{m !== parts[0].machines![0] ? " (alternative)" : ""}</option>)}
                  </select>
                  : nm.res(parts[0].resource)}</td>
                <td className="num">{pos + 1} / {r?.sequence.length}</td>
                <td>{when(origin, Math.min(...parts.map((p) => p.setup_start)))}</td>
                <td>{when(origin, Math.max(...parts.map((p) => p.end)))}</td>
                <td className="num">{hours(parts.reduce((a, p) => a + p.setup_hours, 0))}</td>
                <td className="num">{hours(parts.reduce((a, p) => a + p.run_hours, 0))}</td>
                <td>
                  <button className="btn sm" disabled={busy || o.frozen || pos <= 0} onClick={() => step(k, -1)} title="Swap with the operation before it">◀ earlier</button>{" "}
                  <button className="btn sm" disabled={busy || o.frozen || !r || pos >= r.sequence.length - 1} onClick={() => step(k, 1)} title="Swap with the operation after it">later ▶</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </CardTable>
    </Panel>
  );
}

/** Where an order's parts come from, when they are there, and how long its steps waited for them. */
function Parts({ res, id }: { res: ScheduleResult; id: string }) {
  const o = res.orders.find((x) => x.id === id)!;
  const origin = res.origin!;
  if (!o.parts_from.length && !o.missing_parts.length) {
    return <p className="small muted" style={{ marginTop: 0 }}>Parts: all there when each step can start (from stock or earlier arrivals).</p>;
  }
  return (
    <div style={{ marginBottom: 12 }}>
      <p className="small" style={{ marginTop: 0 }}>
        {o.held_for_parts > 0 ? <><b>Waited {hours(o.held_for_parts)} for parts.</b> </> : <>Parts arrive after it is released, but in time for the step that uses them. </>}
        {o.missing_parts.length > 0 && <Badge sev="error">no supply for {o.missing_parts.join(", ")}</Badge>}
      </p>
      {o.parts_from.length > 0 && <div className="table-wrap"><CardTable className="nowrap">
        <thead><tr><th>Part</th><th>Comes from</th><th>There from</th></tr></thead>
        <tbody>{o.parts_from.map((p) => (
          <tr key={`${p.supply}-${p.product}`}>
            <td><Prod id={p.product} /></td>
            <td>{p.scheduled ? <a href={href("schedule", "board", p.supply)}>{p.supply}</a> : p.supply}
              <span className="faint small"> {p.scheduled ? "made on this schedule" : "incoming (purchase, transfer or order outside the window)"}</span></td>
            <td>{when(origin, p.available)}</td>
          </tr>))}
        </tbody>
      </CardTable></div>}
    </div>
  );
}

export function Orders({ res }: { res: ScheduleResult }) {
  const receipts = useStore((s) => s.dataset?.receipts);
  const was = useMemo(() => new Map((receipts ?? []).filter((r) => r.planned_as).map((r) => [r.id, r.planned_as!])), [receipts]);
  const origin = res.origin!;
  const maxAbs = Math.max(1, ...res.orders.map((o) => Math.abs(o.lateness_hours)));
  return (
    <div className="stack">
      <Kpis res={res} />
      <Panel flush title="Orders by due date">
        <div className="table-wrap" style={{ maxHeight: 620 }}>
          <CardTable className="nowrap">
            <thead><tr><th>Order</th><th>Product</th><th className="num">Qty</th><th>Released</th><th>Parts</th><th>Due</th><th>Finishes</th>
              <th className="num">Units late</th><th className="num">Lateness</th><th style={{ width: 200 }}>early ◀ │ ▶ late</th><th className="num">Against the plan</th></tr></thead>
            <tbody>
              {res.orders.map((o) => {
                const w = (Math.abs(o.lateness_hours) / maxAbs) * 50;
                return (
                  <PickRow key={o.id} onPick={() => go("schedule", "board", o.id)}>
                    <td><b>{o.id}</b> {o.firm && <Badge>firm</Badge>}{was.get(o.id) && <div className="faint small">was {was.get(o.id)}</div>}{o.run_of && <div className="faint small">later run of {o.run_of}</div>}</td><td><Prod id={o.product} /></td><td className="num">{qty(o.qty)}</td>
                    <td>{when(origin, o.release)}</td>
                    <td>{o.missing_parts.length ? <Badge sev="error">missing</Badge> : o.held_for_parts > 0 ? <Badge sev="warning">waited {hours(o.held_for_parts)}</Badge> : <span className="faint">·</span>}</td>
                    <td>{when(origin, o.due)}</td><td>{when(origin, o.completion)}</td>
                    <td className="num">{o.late_qty ? qty(o.late_qty) : <span className="faint">·</span>}</td>
                    <td className="num">{o.tardy ? <Badge sev="error">{hours(o.lateness_hours)}</Badge> : <span className="muted">{hours(o.lateness_hours)}</span>}</td>
                    <td>
                      <div style={{ position: "relative", height: 10 }}>
                        <div style={{ position: "absolute", left: "50%", top: -2, bottom: -2, width: 1, background: "var(--ink)" }} />
                        <div style={{ position: "absolute", top: 1, height: 8, background: o.tardy ? "var(--critical)" : "var(--good)",
                          left: o.tardy ? "50%" : `${50 - w}%`, width: `${w}%` }} />
                      </div>
                    </td>
                    <td className="num small">{Math.abs(o.completion - o.baseline_completion) < 1e-6 ? "·" : hours(o.completion - o.baseline_completion)}</td>
                  </PickRow>
                );
              })}
            </tbody>
          </CardTable>
        </div>
      </Panel>
      <Reading formula="Lateness = when the run finishes − when the first customer it misses needed it; negative = time to spare. A long run hands over what it finishes each day, so only part of it can be late: that part is under Units late. Parts: a step starts once the parts it uses are there (from stock, an incoming order, or the order on this schedule that makes them)."
        soWhat="A late order here is a real conflict on the shop floor or in the parts: move it up the sequence, add capacity, chase the part, or re-promise." />
    </div>
  );
}

export function Resources({ res }: { res: ScheduleResult }) {
  const nm = useNames();
  const labour = [...new Set(res.labour.map((l) => l.resource))];
  const [pool, setPool] = useState(labour[0] ?? "");
  const days = res.labour.filter((l) => l.resource === pool);
  const over = res.labour.filter((l) => l.overload);
  return (
    <div className="stack">
      <Panel flush title="How busy each machine is">
        <div className="table-wrap">
          <CardTable className="nowrap">
            <thead><tr><th>Machine or team</th><th>Kind</th><th className="num">How many</th><th className="num">Efficiency</th><th style={{ width: 220 }}>In use</th>
              <th className="num">Busy</th><th className="num">Setup</th><th className="num">Changeovers</th><th className="num">Steps</th></tr></thead>
            <tbody>
              {res.resources.map((r) => (
                <tr key={r.id}>
                  <td><b>{r.name || r.id}</b></td><td>{humanize(r.kind)}{!r.finite && <> · <Badge>no limit</Badge></>}</td>
                  <td className="num">{r.units}</td><td className="num">{pct(r.efficiency, 0)}</td>
                  <td><div className="row"><div className="bar-track" style={{ flex: 1, minWidth: 90 }}><div className="bar-fill" style={{ width: `${Math.min(100, r.utilization * 100)}%`,
                    background: r.utilization > 0.85 ? "var(--warning)" : "var(--series-1)" }} /></div><span className="num small">{pct(r.utilization, 0)}</span></div></td>
                  <td className="num">{hours(r.busy_hours)}</td><td className="num">{hours(r.setup_hours)}</td>
                  <td className="num">{r.changeovers}</td><td className="num">{r.sequence.length}</td>
                </tr>
              ))}
            </tbody>
          </CardTable>
        </div>
      </Panel>
      <div className="row between wrap"><h2 className="h3" style={{ margin: 0 }}>People</h2>{over.length ? <Badge sev="warning">{plural(over.length, "day")} with too few people</Badge> : labour.length > 0 && <Badge sev="ok">Enough people every day</Badge>}</div>
      {labour.length === 0 ? <Panel><Empty title="No people are entered for these steps" /></Panel> : <>
        <div className="row wrap">{labour.map((l) => <button key={l} className={`btn sm ${l === pool ? "primary" : ""}`} onClick={() => setPool(l)}>{nm.res(l)}</button>)}</div>
        <Panel title={`${nm.res(pool)}: hours of work a day`}>
          <BucketChart labels={days.map((d) => d.date.slice(5))} unit=" h" series={[
            { name: "Needed by the schedule", color: "var(--series-1)", values: days.map((d) => d.required), kind: "column" },
            { name: "There (people × shift × efficiency)", color: "var(--text-2)", values: days.map((d) => d.available), kind: "step" },
          ]} />
        </Panel>
      </>}
      <Reading formula="In use = hours with a job on the machine ÷ (shift hours × number of machines). People's hours are spread over the days the run is on the machine."
        soWhat="The schedule does not wait for people, it only checks them. A day with too few needs overtime, a moved shift or another order of work on the machines they run." />
    </div>
  );
}
