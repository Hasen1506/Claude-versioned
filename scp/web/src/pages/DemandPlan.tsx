// The demand plan: exactly the demand the supply plan works to, product by place and week. Type into the grid, upload a
// spreadsheet, or release a forecast into it. A forecast record that covers several weeks (a monthly bucket) is shown
// spread over its working days, as planning spreads it; editing one of its weeks splits it into weekly records first, so nothing is lost.
import { useMemo, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { localToday } from "../lib/today";
import type { Dataset, DemandRecord } from "../api/types";
import { ImportPanel } from "../components/Import";
import { Badge, Edits, Empty, MoreRows, Panel } from "../components/ui";
import { addDays, day, qty } from "../lib/format";
import { cell, fillKey, parseGrid, pasteNote, placeBlock } from "../lib/gridpaste";
import { href } from "../lib/router";
import { validateDemandInput } from "../lib/safeMath";
import { download, toCsv } from "../lib/tabular";
import { isStale, store, useStore } from "../state/store";

const DAY = 86400000;
/** Rows of the grid drawn at once: each has an input per week. */
const DP_ROWS = 200;
const toDate = (iso: string) => new Date(iso + "T00:00:00Z").getTime();
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Monday (or the company's week start) on or before the planning start, then one column per week to the horizon end. */
export function weeks(ds: Dataset): string[] {
  const startIso = ds.settings.planning_start || localToday();
  const start = toDate(startIso);
  const ws = ds.settings.week_start ?? 0;
  const dow = (new Date(start).getUTCDay() + 6) % 7;         // 0 = Monday
  const first = start - (((dow - ws) + 7) % 7) * DAY;
  const hDays = Number(ds.settings.horizon_days) > 0 ? Number(ds.settings.horizon_days) : 84;
  const end = start + hDays * DAY;
  const out: string[] = [];
  for (let t = first; t < end; t += 7 * DAY) out.push(iso(t));
  return out;
}

/** Whether a day is a working day at a place: its calendar, else the company's default one, else Monday to Friday, as
 * the supply plan reads it. Worked out once per place. */
function workdays(ds: Dataset): (loc: string) => (t: number) => boolean {
  const cals = new Map((ds.calendars ?? []).map((c) => [c.id, c]));
  const locs = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const made = new Map<string, (t: number) => boolean>();
  return (loc: string) => {
    let f = made.get(loc);
    if (!f) {
      const c = cals.get(locs.get(loc)?.calendar ?? ds.settings.default_calendar ?? "");
      const days = new Set(c?.workdays ?? [0, 1, 2, 3, 4]);
      const off = new Set((c?.holidays ?? []).map(toDate));
      f = (t: number) => days.has((new Date(t).getUTCDay() + 6) % 7) && !off.has(t);
      made.set(loc, f);
    }
    return f;
  };
}

/** How much of a record falls in [from, to): a forecast over several days is spread evenly over the working days in
 * it, as the supply plan spreads it (N8); with no working day in it, all of it falls on its first day. */
function share(r: DemandRecord, from: number, to: number, isWork: (t: number) => boolean): number {
  const a = toDate(r.date);
  const days = r.kind === "forecast" && r.period_days ? r.period_days : 1;
  if (days <= 1) return a >= from && a < to ? r.qty : 0;
  let n = 0, k = 0;
  for (let i = 0, t = a; i < days; i++, t += DAY) {
    if (!isWork(t)) continue;
    n++;
    if (t >= from && t < to) k++;
  }
  if (!n) return a >= from && a < to ? r.qty : 0;
  return (r.qty * k) / n;
}

interface Series { location: string; product: string; fc: number[]; so: number[]; before: number; after: number }

export function DemandPlan({ ds }: { ds: Dataset }) {
  const cols = useMemo(() => weeks(ds), [ds]);
  const [upload, setUpload] = useState(false);
  const [addLoc, setAddLoc] = useState("");
  const [addProd, setAddProd] = useState("");
  const [extra, setExtra] = useState<string[]>([]);    // series added but still empty
  const [validationMsg, setValidationMsg] = useState<{ severity: "error" | "warning"; message: string } | null>(null);
  const names = useMemo(() => ({
    loc: Object.fromEntries((ds.locations ?? []).map((l) => [l.id, l.name || l.id])) as Record<string, string>,
    prod: Object.fromEntries((ds.products ?? []).map((p) => [p.id, p.name || p.id])) as Record<string, string>,
  }), [ds]);

  const series = useMemo(() => {
    const m = new Map<string, Series>();
    const get = (l: string, p: string) => {
      const k = `${l}|${p}`;
      if (!m.has(k)) m.set(k, { location: l, product: p, fc: cols.map(() => 0), so: cols.map(() => 0), before: 0, after: 0 });
      return m.get(k)!;
    };
    const first = toDate(cols[0] ?? ds.settings.planning_start), end = first + cols.length * 7 * DAY;
    const cal = workdays(ds);
    // each record visits its own days only (a large company has a hundred thousand records): as `share` spreads it
    for (const r of ds.demand ?? []) {
      const s = get(r.location, r.product);
      const into = r.kind === "sales_order" ? s.so : s.fc;
      const add = (t: number, v: number) => {
        if (t < first) s.before += v;
        else if (t >= end) s.after += v;
        else into[Math.floor((t - first) / (7 * DAY))] += v;
      };
      const a = toDate(r.date);
      const days = r.kind === "forecast" && r.period_days ? r.period_days : 1;
      if (days <= 1) { add(a, r.qty); continue; }
      const isWork = cal(r.location);
      const work: number[] = [];
      for (let i = 0, t = a; i < days; i++, t += DAY) if (isWork(t)) work.push(t);
      if (!work.length) add(a, r.qty);
      else for (const t of work) add(t, r.qty / work.length);
    }
    for (const k of extra) { const [l, p] = k.split("|"); get(l, p); }
    return [...m.values()].sort((a, b) => (names.prod[a.product] ?? a.product).localeCompare(names.prod[b.product] ?? b.product)
      || (names.loc[a.location] ?? a.location).localeCompare(names.loc[b.location] ?? b.location));
  }, [ds, cols, extra, names]);

  const [q, setQ] = useState("");
  const shown = useMemo(() => (q ? series.filter((s) => `${s.product} ${names.prod[s.product] ?? ""} ${s.location} ${names.loc[s.location] ?? ""}`
    .toLowerCase().includes(q.toLowerCase())) : series), [series, q, names]);
  const total = series.reduce((a, s) => a + s.fc.reduce((x, y) => x + y, 0) + s.so.reduce((x, y) => x + y, 0), 0);
  const planned = useStore((s) => (s.runs.plan.data?.ok && !isStale(s, "plan") ? s.runs.plan.data.kpis.independent_demand : null));
  const orders = series.reduce((a, s) => a + s.so.reduce((x, y) => x + y, 0), 0);
  const places = (ds.locations ?? []).filter((l) => l.type !== "supplier");

  /** Set the forecast of one product at one place in one week. Records spanning other weeks are split into weekly ones. */
  const setWeek = (s: Series, i: number, value: number) => setWeeks([{ s, i, value }]);
  /** Several cells in one change (a paste, a fill): one undo step. */
  const setWeeks = (cells: { s: Series; i: number; value: number }[]) => store.update((d) => {
    for (const { s, i, value } of cells) {
    const from = toDate(cols[i]), to = from + 7 * DAY;
    const isWork = workdays(ds)(s.location);
    {
      const list = (d.demand ??= []);
      const mine = (r: DemandRecord) => r.location === s.location && r.product === s.product && r.kind === "forecast";
      const touching = list.filter((r) => mine(r) && share(r, from, to, isWork) > 0);
      // split any record that also covers other weeks into its weekly parts
      for (const r of touching) {
        const a = toDate(r.date), b = a + (r.period_days ?? 1) * DAY;
        if (a >= from && b <= to) continue;
        list.splice(list.indexOf(r), 1);
        const W = 7 * DAY;
        for (let t = from + Math.floor((a - from) / W) * W; t < b; t += W) {
          const part = share(r, t, t + W, isWork);
          if (part <= 0 || t === from) continue;
          const lo = Math.max(t, a), hi = Math.min(t + W, b);
          list.push({ location: r.location, product: r.product, date: iso(lo), qty: +part.toFixed(6), kind: "forecast",
            period_days: Math.max(1, Math.round((hi - lo) / DAY)) } as DemandRecord);
        }
      }
      // replace this week's forecast with one weekly record
      d.demand = list.filter((r) => !(mine(r) && toDate(r.date) >= from && toDate(r.date) < to));
      // the first week may start before the plan does: its forecast covers only the days from the start
      const at = Math.max(from, toDate(ds.settings.planning_start));
      if (value > 0) d.demand.push({ location: s.location, product: s.product, date: iso(at), qty: value, kind: "forecast",
        period_days: Math.round((to - at) / DAY) } as DemandRecord);
    }
    }
  });
  const [note, setNote] = useState<string | null>(null);
  /** A block pasted from a spreadsheet, from this cell rightwards and downwards over the rows shown. */
  const paste = (e: ClipboardEvent<HTMLInputElement>, row: number, col: number) => {
    const block = parseGrid(e.clipboardData.getData("text/plain"));
    if (!block) return;
    e.preventDefault();
    const rows = shown.slice(0, DP_ROWS);
    const { writes, skipped, clipped } = placeBlock(block, row, col, rows.length, cols.length);
    if (writes.length) setWeeks(writes.map((w) => ({ s: rows[w.r], i: w.c, value: w.v })));
    setNote(pasteNote(writes.length, skipped, clipped));
  };
  /** Ctrl+R: this week's value into every later week of the row; Ctrl+D: into the same week of every row below. */
  const fill = (e: KeyboardEvent<HTMLInputElement>, row: number, col: number) => {
    const how = fillKey(e);
    if (!how) return false;
    e.preventDefault();
    const t = e.currentTarget.value.trim(), v = t === "" ? 0 : cell(t);
    if (Number.isNaN(v)) return true;
    const rows = shown.slice(0, DP_ROWS);
    const cells = how === "right" ? cols.map((_, i) => i).filter((i) => i >= col).map((i) => ({ s: rows[row], i, value: v }))
      : rows.map((_, r) => r).filter((r) => r >= row).map((r) => ({ s: rows[r], i: col, value: v }));
    setWeeks(cells);
    setNote(pasteNote(cells.length, 0, 0));
    return true;
  };

  const addSeries = () => {
    if (!addLoc || !addProd) return;
    setExtra((x) => [...new Set([...x, `${addLoc}|${addProd}`])]);
    setAddLoc(""); setAddProd("");
  };

  const exportCsv = () => {
    const rows: (string | number)[][] = [["product", "location", "kind", ...cols, "total"]];
    for (const s of shown) {
      const fcTotal = s.fc.reduce((a, b) => a + b, 0);
      rows.push([s.product, s.location, "forecast", ...s.fc.map((v) => Math.round(v)), Math.round(fcTotal)]);
      const soTotal = s.so.reduce((a, b) => a + b, 0);
      if (soTotal > 0) {
        rows.push([s.product, s.location, "sales_order", ...s.so.map((v) => Math.round(v)), Math.round(soTotal)]);
      }
    }
    download(`sapinaxis67-demand-plan-${ds.settings.planning_start || "export"}.csv`, toCsv(rows), "text/csv");
    setNote(`Exported ${shown.length} demand series (${cols.length} weeks) to CSV for Excel editing.`);
  };

  return (
    <div className="stack">
      <Panel title={<h3>Forecast and customer orders</h3>} actions={<>
        <button type="button" className="btn sm" onClick={exportCsv} disabled={shown.length === 0} data-testid="demand-export-csv">Export CSV (Excel)</button>
        <Edits><button className="btn sm" onClick={() => setUpload(!upload)} aria-expanded={upload}>Upload CSV / Excel</button></Edits>
        <a className="btn sm ghost" href={href("data", "demand")}>Every demand record</a></>}>
        <p className="muted" style={{ marginTop: 0 }}>
          {total > 0 ? <>{qty(Math.round(total))} units over the next {cols.length} weeks, {qty(Math.round(orders))} of them on customer orders.{" "}
            {planned !== null && planned < total - 1 && <>Orders use up the forecast for the same weeks, so the supply plan works to <b>{qty(Math.round(planned))}</b> units.{" "}</>}
            </> : <>No demand yet. </>}
          Type a week's forecast into the grid, upload a spreadsheet, or <a href={href("demand", "overview")}>forecast it from past sales</a> and use that.
          Customer orders show under each row and are changed on the <a href={href("promise")}>Orders</a> page.</p>
        <p className="small muted" style={{ marginBottom: 0 }}>Spreadsheet keys: paste a block copied from Excel into any week and it fills
          rightwards and downwards; <kbd>Ctrl</kbd>+<kbd>R</kbd> fills a week's value to the right, <kbd>Ctrl</kbd>+<kbd>D</kbd> copies it down.</p>
        {note && <p className="small" role="status" style={{ marginBottom: 0 }}>{note}</p>}
      </Panel>
      {validationMsg && (
        <div
          className={`banner ${validationMsg.severity === "error" ? "error" : "warning"}`}
          role={validationMsg.severity === "error" ? "alert" : "status"}
          data-testid="demand-validation-banner"
        >
          <span>{validationMsg.message}</span>
          <span className="spacer" />
          <button type="button" className="btn sm ghost" onClick={() => setValidationMsg(null)} aria-label="Dismiss validation notice">✕</button>
        </div>
      )}
      {upload && <ImportPanel ds={ds} ckey="demand" onClose={() => setUpload(false)} />}
      {series.length === 0 && !upload ? (
        <Panel><Empty title="No demand to plan for yet">
          <p>Say which product is sold where, then enter how many per week. Or upload a file with one row per product, place, date and quantity.</p>
        </Empty></Panel>
      ) : series.length > 0 && (
        <Panel flush title={series.length > DP_ROWS ? <input className="input" placeholder="Find a product or place…" value={q}
          onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 260 }} aria-label="Find a product or place" /> : undefined}>
          <Edits><div className="table-wrap dp-wrap">
            <table className="t dp">
              <thead><tr>
                <th className="dp-stub">Product at place</th>
                <th className="num dp-total-col" title="Full horizon total (Forecast + Firm Sales Orders)">Total</th>
                {series.some((s) => s.before > 0) && <th className="num" title="Due before the plan starts: planned as overdue">Overdue</th>}
                {cols.map((w) => <th key={w} className="num" title={`Week of ${day(w)} to ${day(addDays(w, 6))}`}>{day(w)}</th>)}
              </tr></thead>
              <tbody>{shown.slice(0, DP_ROWS).map((s, row) => {
                const fcT = s.fc.reduce((a, b) => a + b, 0), soT = s.so.reduce((a, b) => a + b, 0);
                return [
                  <tr key={`${s.location}|${s.product}`}>
                    <td className="dp-stub"><b>{names.prod[s.product] ?? s.product}</b> <span className="muted">at {names.loc[s.location] ?? s.location}</span>
                      {(!names.prod[s.product] || !names.loc[s.location]) && <Badge sev="warning">unknown</Badge>}</td>
                    <td className="num dp-total-col"><b>{qty(Math.round(fcT + soT))}</b></td>
                    {series.some((x) => x.before > 0) && <td className="num faint">{s.before ? qty(Math.round(s.before)) : ""}</td>}
                    {s.fc.map((v, i) => <td key={i} className="num dp-cell">
                      <input className="dp-in" inputMode="decimal" defaultValue={v ? +v.toFixed(2) : ""} key={`${v}`}
                        aria-label={`Forecast of ${names.prod[s.product] ?? s.product} at ${names.loc[s.location] ?? s.location}, week of ${day(cols[i])}`}
                        onBlur={(e) => {
                          const raw = e.target.value.trim().replace(/,/g, "");
                          if (raw === "") {
                            setValidationMsg(null);
                            if (Math.abs(0 - v) > 1e-9) setWeek(s, i, 0);
                            return;
                          }
                          const check = validateDemandInput(raw);
                          if (!check.valid || check.value === null) {
                            e.target.value = v ? String(+v.toFixed(2)) : "";
                            setValidationMsg({ severity: "error", message: check.message ?? "Invalid demand quantity." });
                            return;
                          }
                          if (check.severity === "warning" && check.message) {
                            setValidationMsg({ severity: "warning", message: check.message });
                          } else {
                            setValidationMsg(null);
                          }
                          if (Math.abs(check.value - v) > 1e-9) setWeek(s, i, check.value);
                        }}
                        onPaste={(e) => paste(e, row, i)}
                        onKeyDown={(e) => { if (fill(e, row, i)) return; if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} /></td>)}
                  </tr>,
                  soT > 0 && <tr key={`${s.location}|${s.product}|so`} className="dp-so" title="Firm booked customer orders — managed on the Orders page">
                    <td className="dp-stub small muted">
                      <span className="row" style={{ gap: 6, justifyContent: "space-between" }}>
                        <span>Customer orders (firm)</span>
                        <a href={href("promise")} className="small" style={{ fontWeight: 600 }}>Manage →</a>
                      </span>
                    </td>
                    <td className="num small dp-total-col">{qty(Math.round(soT))}</td>
                    {series.some((x) => x.before > 0) && <td />}
                    {s.so.map((v, i) => <td key={i} className="num small">{v ? qty(Math.round(v)) : ""}</td>)}
                  </tr>,
                ];
              })}</tbody>
            </table>
            <MoreRows shown={DP_ROWS} total={shown.length} what="products at places" how="Find a product or place to see its row." />
          </div></Edits>
          {series.some((s) => s.after > 0) && <p className="faint small" style={{ padding: "0 14px" }}>Demand after the end of the plan is kept but not planned.</p>}
        </Panel>
      )}
      <div className="row wrap">
        <span className="small muted">Add a row:</span>
        <select className="select" style={{ width: "auto" }} value={addProd} onChange={(e) => setAddProd(e.target.value)} aria-label="Product">
          <option value="">Product…</option>{(ds.products ?? []).filter((p) => p.type === "FG" || p.type === "SFG").map((p) => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}</select>
        <span className="small muted">at</span>
        <select className="select" style={{ width: "auto" }} value={addLoc} onChange={(e) => setAddLoc(e.target.value)} aria-label="Place">
          <option value="">Place…</option>{places.map((l) => <option key={l.id} value={l.id}>{l.name || l.id}</option>)}</select>
        <Edits><button className="btn sm" disabled={!addLoc || !addProd} onClick={addSeries}>Add</button></Edits>
      </div>
    </div>
  );
}
