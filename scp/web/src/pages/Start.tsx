import { useEffect, useMemo, useRef, useState } from "react";
import type { Dataset } from "../api/types";
import { Edits, Panel, StageHeader } from "../components/ui";
import { openNewCompany } from "../lib/newCompany";
import { go, href } from "../lib/router";
import { parseDelimited, readXlsxWorkbook, type WorkbookSheet } from "../lib/tabular";
import { countsIn } from "../lib/stockFile";
import { withDaysOver } from "../lib/startDay";
import { changesOf, FIELD_LABEL, fieldsOf, KIND_LABEL, readWorkbook, type Answers, type Columns, type FileReading, type Kind, type PlaceType, type Question } from "../lib/workbook";
import { day } from "../lib/format";
import { localToday, ownZone } from "../lib/today";
import { broughtForward } from "../lib/sampleDates";
import { store, useStore } from "../state/store";
import { api } from "../api/client";
import { SignIn, useAuthConfig } from "./Account";
import { blankCompany, CompanyForm, nextMonday } from "./Company";

const SAMPLES = ["products", "stock", "sales_history", "suppliers", "open_orders"];
const WEEKS: Record<string, { label: string; days: number[] }> = {
  six: { label: "Monday to Saturday", days: [0, 1, 2, 3, 4, 5] },
  five: { label: "Monday to Friday", days: [0, 1, 2, 3, 4] },
  seven: { label: "Every day", days: [0, 1, 2, 3, 4, 5, 6] },
};
const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED"];
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The one way in for a planner's own data, and the way to refresh it each week: drop files, check what was understood,
 *  save. Nothing is written until the last button. */
export function Start({ ds, asNew: wantsNew = false }: { ds: Dataset | null; asNew?: boolean }) {
  const session = useStore((s) => s.session);
  const config = useAuthConfig();
  const fileRef = useRef<HTMLInputElement>(null);
  const [sheets, setSheets] = useState<WorkbookSheet[]>([]);
  const [answers, setAnswers] = useState<Answers>({});
  const [fresh, setFresh] = useState(!ds || wantsNew);
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState<string | null>(null);
  const [week, setWeek] = useState("six");
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState("");
  const [over, setOver] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [forecast, setForecast] = useState<boolean | null>(null);
  const asNew = fresh || !ds;

  const base = useMemo(() => (asNew
    ? blankCompany({ name: "", currency: currency ?? "INR", start: localToday(), horizonWeeks: 26, workdays: WEEKS[week].days, cover: "week", fx: {}, timezone: ownZone() })
    : ds), [asNew, currency, week, ds]);
  const read = useMemo(() => (sheets.length ? readWorkbook(sheets, base, { ...answers, replace: asNew }, localToday()) : null), [sheets, base, answers, asNew]);
  const changes = useMemo(() => (read && !asNew ? changesOf(base, read.dataset) : []), [read, asNew, base]);

  // another first day, and a forecast made anew, change the plan as much as a row does
  const from = base.settings.planning_start, to = read?.dataset.settings.planning_start ?? from, moved = !asNew && to !== from;
  const [closes, setCloses] = useState("");
  useEffect(() => {
    let on = true;
    setCloses("");
    if (moved && read) void withDaysOver(base, read.dataset).then((r) => { if (on) setCloses(r.says); }).catch((e: unknown) => { if (on) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { on = false; };
  }, [moved, read, base]);

  const add = (more: WorkbookSheet[]) => {
    // a file dropped again replaces its earlier self; two different files never share a name
    setSheets((now) => [...now.filter((s) => !more.some((m) => m.name === s.name)), ...more]);
    setErr(null);
  };
  const take = async (files: FileList | File[] | null) => {
    if (!files?.length) return;
    try {
      const saved = Array.from(files).find((f) => /\.json$/i.test(f.name));
      if (saved) {
        const copy = await saved.text().then((t) => JSON.parse(t) as Dataset).catch(() => null);
        if (!copy?.settings || !Array.isArray(copy.products)) throw new Error(`${saved.name} is not a company saved from here.`);
        if (await openNewCompany(copy, !!session)) { go("home"); void store.planAll(); }
        return;
      }
      const got: WorkbookSheet[] = [];
      for (const f of Array.from(files)) {
        const stem = f.name.replace(/\.[^.]+$/, "");
        if (/\.xls$/i.test(f.name)) throw new Error(`${f.name} is in Excel's old format. In Excel, save it as .xlsx and drop it again.`);
        const read = /\.xlsx$/i.test(f.name) ? await readXlsxWorkbook(await f.arrayBuffer()) : [{ name: stem, grid: parseDelimited(await f.text()) }];
        const filled = read.filter((s) => s.grid.length > 1);
        if (!filled.length) throw new Error(`${f.name} has no rows under a heading row.`);
        got.push(...filled.map((s) => ({ ...s, name: got.some((g) => g.name === s.name) || (files.length > 1 && read.length > 1) ? `${stem}: ${s.name}` : s.name })));
      }
      add(got);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  const samples = async () => {
    try {
      const got = await Promise.all(SAMPLES.map(async (n) => {
        const r = await fetch(`${import.meta.env.BASE_URL}sample/${n}.csv`);
        if (!r.ok) throw new Error("The sample files could not be loaded. Check the connection and try again.");
        return { name: n, grid: broughtForward(parseDelimited(await r.text()), localToday()) };
      }));
      setAnswers({}); setSheets(got); setErr(null);
      if (!name) setName("Sample: kitchen appliances");
      setFresh(true);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };

  // sales only become demand through a forecast; a company that has none yet, or uses one already, gets a new one
  const sales = !!read?.files.some((f) => f.kind === "sales" && f.used);
  const renew = sales && (forecast ?? (asNew ? !read!.files.some((f) => f.kind === "forecast" && f.used) : (ds?.demand ?? []).some((d) => d.released)));
  const save = async () => {
    if (!read) return;
    if (asNew && !name.trim()) { setErr("Give the company a name first."); document.getElementById("start-name")?.focus(); return; }
    setBusy(true); setErr(null);
    try {
      let next = asNew ? { ...read.dataset, settings: { ...read.dataset.settings, company_name: name.trim() } } : read.dataset;
      if (!asNew) {
        next = (await withDaysOver(ds!, next)).dataset;
        const c = countsIn(ds!, next);
        if (c.counts.length) next = (await api.postActual(c.dataset, "count", { counts: c.counts, date: c.date, note: "From a stock file" })).dataset;
      }
      if (renew) next = (await api.release(next)).dataset;
      if (asNew) {
        if (!(await openNewCompany(next, !!session))) return;
      } else store.replace(next, ds!);
      go("home");
      void store.planAll();
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };

  // a row that says an order is all delivered brings nothing new, but it closes the order here
  const nothing = !!read && read.files.every((f) => !f.used) && !changes.length;
  const n = (k: "products" | "locations" | "history" | "receipts" | "demand") => (read?.dataset[k] ?? []).length;
  const unread = read?.files.reduce((a, f) => a + f.skipped.length, 0) ?? 0;

  return (
    <div data-testid="start-page">
      <StageHeader title={ds ? "Bring in files" : "Plan with your own data"}
        kicker={ds ? "Drop this week's exports: stock, sales, open orders. Rows you already have are updated, not doubled, and you see every change before it is saved."
          : "Drop the exports you already have, in any layout. You see what was understood, and what wasn't, before anything is saved."} />
      <div className="content stack start">
        {config?.require_signin && !session ? <Panel title="Sign in first"><SignIn config={config} /></Panel> : <>
          <div className={`start-drop ${over ? "over" : ""} ${sheets.length ? "has" : ""}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); void take(e.dataTransfer.files); }}>
            <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv,.tsv,.txt,.json" multiple hidden aria-label="Files to bring in" onChange={(e) => { void take(e.target.files); e.target.value = ""; }} />
            <div>
              <b>{sheets.length ? "Drop more files here" : "Drop Excel or CSV files here"}</b>
              {!sheets.length && <p className="small muted">Stock and past sales are enough to begin. Products, suppliers, open purchase orders, customer orders, parts lists
                and routes make the plan better.</p>}
            </div>
            <div className="row wrap">
              <button type="button" className={`btn ${sheets.length ? "" : "primary"}`} onClick={() => fileRef.current?.click()}>Choose files</button>
              <button type="button" className="btn" aria-expanded={pasting} onClick={() => setPasting(!pasting)}>Paste a table</button>
              {!sheets.length && <button type="button" className="btn ghost" onClick={() => void samples()}>Try sample files</button>}
            </div>
          </div>
          {pasting && <div className="start-paste">
            <label className="qf"><span className="qf-l">Copied from a spreadsheet, headings included</span>
              <textarea className="input mono small" rows={6} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder={"Item\tLocation\tStock\nMG-750\tPune Plant\t180"} /></label>
            <button type="button" className="btn" disabled={parseDelimited(pasted).length < 2} onClick={() => {
              const k = sheets.filter((s) => s.name.startsWith("Pasted table")).length + 1;
              add([{ name: `Pasted table ${k}`, grid: parseDelimited(pasted) }]); setPasted(""); setPasting(false);
            }}>Add this table</button>
          </div>}
          {!sheets.length && <p className="small muted">What the sample files look like: {SAMPLES.map((s, i) => <span key={s}>{i > 0 && ", "}<a href={`${import.meta.env.BASE_URL}sample/${s}.csv`} download>{s}.csv</a></span>)}.
            {!ds && <> No files yet? <a href={href("new")}>Start with an empty company</a> and type things in.</>}</p>}
          {err && <div className="banner error" role="alert">{err}</div>}

          {read && <>
            <Panel title="What was read" actions={<button type="button" className="btn sm ghost" onClick={() => { setSheets([]); setAnswers({}); }}>Start over</button>}>
              <div className="start-files">
                {read.files.map((f) => <FileCard key={f.name} f={f} onKind={(k) => setAnswers((a) => ({ ...a, kinds: { ...a.kinds, [f.name]: k }, columns: { ...a.columns, [f.name]: {} } }))}
                  onColumns={(c) => setAnswers((a) => ({ ...a, columns: { ...a.columns, [f.name]: { ...a.columns?.[f.name], ...c } } }))}
                  onRemove={() => setSheets((s) => s.filter((x) => x.name !== f.name))} />)}
              </div>
            </Panel>

            {read.questions.length > 0 && <Panel title="Check what was assumed">
              <Questions list={read.questions} answers={answers} onAnswer={(patch) => setAnswers((a) => patch(a))} />
            </Panel>}

            {read.gaps.length > 0 && <Panel title="What the plan can't do yet">
              <ul className="start-gaps">{read.gaps.map((g) => <li key={g}>{g}</li>)}</ul>
              <p className="small muted">You can go ahead and add these later, or drop another file now.</p>
            </Panel>}

            <Panel title={asNew ? "Your company" : "What will change"}>
              {ds && <div className="row wrap start-mode" role="radiogroup" aria-label="Where these files go">
                <label><input type="radio" name="start-mode" checked={!asNew} onChange={() => setFresh(false)} /> Update {ds.settings.company_name}</label>
                <label><input type="radio" name="start-mode" checked={asNew} onChange={() => setFresh(true)} /> Make a new company</label>
              </div>}
              {asNew ? <div className="qrow">
                <label className="qf"><span className="qf-l">Company name</span><input id="start-name" className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="organization" /></label>
                <label className="qf"><span className="qf-l">Currency</span><select className="select" value={read.currency} onChange={(e) => setCurrency(e.target.value)} disabled={currency === null && read.currency !== base.settings.currency}>
                  {[...new Set([read.currency, ...CURRENCIES])].map((c) => <option key={c}>{c}</option>)}</select></label>
                <label className="qf"><span className="qf-l">Working week</span><select className="select" value={week} onChange={(e) => setWeek(e.target.value)}>
                  {Object.entries(WEEKS).map(([k, w]) => <option key={k} value={k}>{w.label}</option>)}</select></label>
              </div> : !changes.length && !moved && !renew ? <p>Nothing: the company already holds what these files say.</p>
                : changes.length > 0 && <div className="table-wrap"><table className="t"><thead><tr><th>In the company</th><th className="num">New</th><th className="num">Changed</th><th className="num">Removed</th></tr></thead>
                  <tbody>{changes.map((c) => <tr key={c.what}><td>{c.what}</td>{[c.added, c.changed, c.removed].map((x, i) => <td key={i} className="num">{x ? x.toLocaleString() : "–"}</td>)}</tr>)}</tbody></table></div>}
              {moved && <p data-testid="start-moves">The plan starts on <b>{day(to)}</b> instead of {day(from)}. {closes}</p>}
              {!asNew && renew && (base.demand ?? []).some((d) => d.released) && <p>The forecast made in the app before is replaced by a new one.</p>}
              {sales && <label className="start-forecast"><input type="checkbox" checked={renew} onChange={(e) => setForecast(e.target.checked)} />
                <span>Forecast demand from the past sales and plan with it<span className="small muted"> You can check and change it under Demand forecast.</span></span></label>}
              <div className="row wrap start-go">
                <Edits><button type="button" className="btn primary" disabled={busy || nothing || (!asNew && !changes.length && !moved && !renew)} onClick={() => void save()} data-testid="start-save">
                  {busy ? "Saving…" : asNew ? "Create the company and plan" : "Save the changes and plan"}</button></Edits>
                <span className="small muted">{nothing ? "No row could be used yet: say what each file is above."
                  : <>{plural(n("products"), "product")}, {plural(n("locations"), "place")}{n("history") > 0 && <>, {plural(n("history"), "row")} of past sales</>}
                    {n("receipts") > 0 && <>, {plural(n("receipts"), "open order")}</>}{n("demand") > 0 && <>, {plural(n("demand"), "line")} of forecast and customer orders</>}.
                    {unread > 0 && <> {plural(unread, "row")} left out, listed above.</>}{!asNew && " Undo brings the old data back."}</>}</span>
              </div>
            </Panel>
          </>}
        </>}
      </div>
    </div>
  );
}

/** An empty company, for typing everything in. */
export function NewCompany() {
  const session = useStore((s) => s.session);
  const config = useAuthConfig();
  const [err, setErr] = useState<string | null>(null);
  return <div>
    <StageHeader title="Start with an empty company" kicker={<>You add places, products and suppliers yourself. <a href={href("start")}>Bringing in files</a> is quicker if you have any.</>} />
    <div className="content stack">
      {err && <div className="banner error" role="alert">{err}</div>}
      <Panel>{config?.require_signin && !session ? <SignIn config={config} />
        : <CompanyForm ds={null} submitLabel="Create the company" initial={{ name: "", currency: "INR", start: nextMonday(), horizonWeeks: 26, workdays: [0, 1, 2, 3, 4, 5], cover: "week", fx: {}, timezone: ownZone() }}
          submit={(v) => { setErr(null); openNewCompany(blankCompany(v), !!session).then((ok) => { if (ok) go("setup"); }, (e) => setErr(e instanceof Error ? e.message : String(e))); }} />}</Panel>
    </div>
  </div>;
}

function FileCard({ f, onKind, onColumns, onRemove }: { f: FileReading; onKind: (k: Kind) => void; onColumns: (c: Columns) => void; onRemove: () => void }) {
  const state = f.kind === "skip" ? "Not used" : f.missing.length ? `Needs a column for ${f.missing.map((m) => FIELD_LABEL[m].toLowerCase()).join(" and ")}`
    : f.used === f.rows ? `All ${plural(f.rows, "row")} read` : `${f.used.toLocaleString()} of ${plural(f.rows, "row")} read`;
  const reasons = new Map<string, number[]>();
  for (const s of f.skipped) reasons.set(s.why, [...(reasons.get(s.why) ?? []), s.line]);
  const lines = (at: number[]) => (at[0] === 0 ? "" : `Row ${at.slice(0, 12).join(", ")}${at.length > 12 ? ` and ${at.length - 12} more` : ""}: `);
  const notes = f.notes.length + reasons.size + f.changed.length;
  return (
    <article className={`start-file ${f.missing.length ? "bad" : ""}`} data-testid="start-file">
      <div className="start-file-head">
        <b>{f.name}</b>
        <select className="select" value={f.kind} aria-label={`What ${f.name} is`} onChange={(e) => onKind(e.target.value as Kind)}>
          {(Object.keys(KIND_LABEL) as Kind[]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}</select>
        <span className="start-file-state">{state}</span>
        <button type="button" className="btn sm ghost" aria-label={`Remove ${f.name}`} onClick={onRemove}>Remove</button>
      </div>
      {f.kind !== "skip" && !f.missing.length && notes > 0 && <ul className="start-notes">
        {f.notes.map((n) => <li key={n}>{n}.</li>)}
        {[...reasons].map(([why, at]) => <li key={why}><b>Left out.</b> {lines(at)}{why}.</li>)}
        {f.changed.slice(0, 8).map((c, i) => <li key={i}><b>Changed.</b> Row {c.line}: {c.what}.</li>)}
        {f.changed.length > 8 && <li>And {f.changed.length - 8} more changed cells like these.</li>}
      </ul>}
      {f.kind !== "skip" && <details open={f.missing.length > 0 || undefined}>
        <summary>Columns{f.ignored.length > 0 && <span className="muted"> (not used: {f.ignored.join(", ")})</span>}</summary>
        <div className="start-cols">{fieldsOf(f.kind).map(({ field, required }) => <label key={field} className="qf"><span className="qf-l">{FIELD_LABEL[field]}{required && " (needed)"}</span>
          <select className="select" value={f.columns[field] ?? -1} onChange={(e) => onColumns({ [field]: Number(e.target.value) })}>
            <option value={-1}>Not in the file</option>{f.headers.map((h, i) => h && <option key={i} value={i}>{h}</option>)}</select></label>)}</div>
      </details>}
    </article>
  );
}

const GROUPS: { ids: Question["id"][]; title: string }[] = [
  { ids: ["dates", "dateIs", "salesIs", "price", "monthly", "forecastIs", "where", "twice", "share", "receiveAt", "absent", "start"], title: "" },
  { ids: ["pack", "batch"], title: "Packs and batches" },
  { ids: ["rate"], title: "Exchange rates" },
  { ids: ["leadTime"], title: "Supplier lead times" },
  { ids: ["supplier"], title: "Who supplies each product" },
  { ids: ["serves"], title: "Who serves each customer" },
  { ids: ["transit"], title: "Routes the files don't give" },
  { ids: ["placeType"], title: "Places found in your files" },
];

function Questions({ list, answers, onAnswer }: { list: Question[]; answers: Answers; onAnswer: (patch: (a: Answers) => Answers) => void }) {
  const [all, setAll] = useState<Record<string, boolean>>({});
  const set = (qs: Question[], value: string) => onAnswer((a) => qs.reduce((x, q) => answer(x, q, value), a));
  return <div className="start-questions">{GROUPS.map((g) => {
    const qs = list.filter((q) => g.ids.includes(q.id));
    if (!qs.length) return null;
    const shown = all[g.title] || qs.length <= 8 ? qs : qs.slice(0, 6);
    return <section key={g.title} aria-label={g.title || "About the files"}>
      {g.title && <h3>{g.title}</h3>}
      {qs.length > 3 && g.ids[0] === "supplier" && <label className="start-q"><span>All {qs.length} below come from</span>
        <select className="select" value={qs.every((q) => q.value === qs[0].value) ? qs[0].value : "?"} onChange={(e) => set(qs, e.target.value)}>
          <option value="?" disabled>Different suppliers</option>{qs[0].choices!.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</select></label>}
      {qs.length > 3 && g.ids[0] === "serves" && <label className="start-q"><span>All {qs.length} below are served by</span>
        <select className="select" value={same(qs) ?? "?"} onChange={(e) => set(qs, e.target.value)}>
          <option value="?" disabled>Different places</option><option value="">Whichever gets the most there in time</option>{qs[0].choices!.filter((c) => qs.every((q) => q.choices!.some((x) => x.value === c.value))).map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</select></label>}
      {qs.length > 3 && g.ids[0] === "transit" && fromEach(qs).map(([from, list]) => <label key={from} className="start-q"><span>All {list.length} routes from {from}</span>
        <span className="start-days"><input className="input num" type="number" min={0} max={730} placeholder="varies" value={same(list) ?? ""} onChange={(e) => set(list, e.target.value)} /> days</span></label>)}
      {qs.length > 3 && g.ids[0] === "placeType" && <label className="start-q"><span>All {qs.length} below are</span>
        <select className="select" value={same(qs) ?? "?"} onChange={(e) => set(qs, e.target.value)}>
          <option value="?" disabled>Different kinds of place</option>{qs[0].choices!.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</select></label>}
      {shown.map((q) => <label key={q.id + (q.subject ?? "")} className="start-q"><span>{q.ask}{q.why && <span className="small muted"> {q.why}</span>}</span>
        {q.choices ? <select className="select" value={q.value} onChange={(e) => set([q], e.target.value)}>{q.choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</select>
          : <span className="start-days"><input className="input num" type="number" min={0} max={q.unit ? undefined : 730} step={q.unit ? "any" : undefined} value={typed(answers, q) ?? q.value} onChange={(e) => set([q], e.target.value)} /> {q.unit ?? "days"}</span>}
      </label>)}
      {shown.length < qs.length && <button type="button" className="btn sm ghost" onClick={() => setAll({ ...all, [g.title]: true })}>Show all {qs.length}</button>}
    </section>;
  })}</div>;
}

/** The answer all of them have, if they have the same. */
const same = (qs: Question[]) => (qs.every((q) => q.value === qs[0].value) ? qs[0].value : undefined);
/** Questions about routes, by the place they start from; a place with a single one needs no answer for all. */
const fromEach = (qs: Question[]): [string, Question[]][] => {
  const by = new Map<string, Question[]>();
  for (const q of qs) { const from = /^How many days from (.*) to /.exec(q.ask)?.[1] ?? ""; by.set(from, [...(by.get(from) ?? []), q]); }
  return [...by].filter(([, list]) => list.length > 1);
};
const typed = (a: Answers, q: Question): string | undefined => {
  if (q.unit) return a.other?.[`${q.id}|${q.subject}`];
  const v = (q.id === "transit" ? a.transit : a.leadTimes)?.[q.subject!];
  return v === undefined ? undefined : String(v);
};
function answer(a: Answers, q: Question, value: string): Answers {
  const days = value === "" ? undefined : Math.max(0, Math.round(Number(value)));
  const put = <T,>(m: Record<string, T> | undefined, v: T | undefined) => { const out = { ...m }; if (v === undefined) delete out[q.subject!]; else out[q.subject!] = v; return out; };
  switch (q.id) {
    case "dates": return { ...a, dayFirst: value === "day" };
    case "price": return { ...a, priceIs: value as "price" | "cost" };
    case "monthly": return { ...a, salesAre: value as "monthly" | "asDated" };
    case "receiveAt": return { ...a, receiveAt: value };
    case "start": return { ...a, moveStart: value === "today" };
    case "absent": return { ...a, absent: { ...a.absent, [q.subject!]: value as "keep" | "clear" } };
    case "supplier": return { ...a, suppliers: put(a.suppliers, value) };
    case "leadTime": return { ...a, leadTimes: put(a.leadTimes, days) };
    case "transit": return { ...a, transit: put(a.transit, days) };
    case "placeType": return { ...a, placeTypes: put(a.placeTypes, value as PlaceType) };
    default: return { ...a, other: { ...a.other, [`${q.id}|${q.subject}`]: value } };
  }
}
