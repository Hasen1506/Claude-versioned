import { Fragment, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { AccuracySeries, ActualsView, Dataset, GoodsMovement, OpenOrderRow, PostAction, ProductionUsageInput, RollReport, ShortOrder, StockRow, YieldRow } from "../api/types";
import { BucketChart } from "../components/charts";
import {
  Badge, CardTable, Edits, Empty, MoreRows, Panel, Provenance, Reading, ROW_LIMIT, RunButton, SectionBand, SolverIO, StageHeader, StaleMark, StatTile, Tabs, Term, PickRow } from "../components/ui";
import { Kept } from "../components/SaveStatus";
import { day, pct, plural, qty } from "../lib/format";
import { Loc, Msg, namesOf, Prod, useNames } from "../lib/names";
import { journalLines, TYPE_TEXT } from "../lib/movements";
import { localToday } from "../lib/today";
import { weeklyReminder, weekUnderWay } from "../lib/newWeek";
import { go, href } from "../lib/router";
import { isStale, store, useFreshResult, useReadOnly, useStore } from "../state/store";
import { Batches } from "./Batches";
import { CycleCounts } from "./CycleCounts";
import { Quality } from "./Quality";
import { SalesPace } from "./SalesPace";
import {
  daysBetween, hasDetail, LotFields, lotExtra, LotsDetail, NO_LOT, overBy, OverReason, PhysicalInventory, postAct, ShortOrders, StockRules, StockTypeCells, type LotInput,
} from "./ExecutionStock";

type View = "stock" | "sales" | "batches" | "count" | "orders" | "quality" | "journal" | "roll" | "accuracy" | "yield";

// The last roll-forward report, kept across tab switches (the roll itself is an undoable dataset edit).
type RollSnapshot = { report: RollReport; on: Dataset };
let lastRoll: RollSnapshot | null = null;

const addDays = (iso: string, n: number) => {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const INFLOW = new Set(["opening", "receipt"]);

/** Post through the engine (ship, receive with parts issued, count), keep the new dataset and re-read the journal. */
async function postActual(ds: Dataset, action: PostAction, extra: Parameters<typeof api.postActual>[2]): Promise<string> {
  return (await postAct(ds, action, extra)).text;
}

export function Execution({ route }: { route: string[] }) {
  const run = useStore((s) => s.runs.actuals);
  useFreshResult("actuals");
  const res = run.data;
  const ds = useStore((s) => s.dataset)!;
  const stale = useStore((s) => isStale(s, "actuals"));
  const view = ((route[1] as View) || "stock") as View;
  const start = ds.settings.planning_start;

  const head = (
    <StageHeader title="Stock and actuals" kicker="What actually happened: goods received, used and shipped, stock on hand, and how the forecast compared with real sales."
      how={<>Every goods movement (receipts, issues, deliveries, scrap, counts) changes the stock at once; firm orders are received and
        closed as their goods arrive. Starting a new week moves the plan to a later day and measures the past forecast against
        what was sold. Planned orders inside the <Term t="Firm zone">firm zone</Term> are made firm with the supply plan
        (Supply → Firm orders).</>}
      answer={res && actualsAnswer(res, (ds.movements ?? []).reduce((m, x) => (x.date > m ? x.date : m), ""))}
      right={<>
      {res && <Provenance kind="derived" at={run.at} stale={stale} />}
      <RunButton running={run.running} has={!!res} onClick={() => store.run("actuals")} /></>} />
  );
  const body = (children: React.ReactNode) => <div>{head}<div className="content">{children}</div></div>;
  const nav = <Nav view={view} res={res} ds={ds} />;
  if (view === "journal") return body(<>{nav}<Journal ds={ds} /></>);
  if (view === "batches") return body(<>{nav}<Batches ds={ds} /></>);
  if (view === "count") return body(<>{nav}<Count ds={ds} res={res ?? null} /></>);
  if (view === "quality") return body(<>{nav}<Quality ds={ds} embedded /></>);
  if (view === "roll") return body(<>{nav}<Roll ds={ds} /></>);
  if (run.error) return body(<div className="banner error" role="alert"><Badge sev="error">Could not read the journal</Badge>{run.error}</div>);
  if (!res) {
    return body(<>
      <SolverIO answers="On-hand per node as the sum of goods movements, open and in-transit quantities of every firm order, forecast accuracy and bias per series."
        from="The goods-movement journal, firm receipts with their reservations, open sales orders, the accuracy log."
        feeds="The next planning run: rolled-forward stock, receipts and orders, sales history for the forecast, and the control tower's KPIs." />
      <div style={{ height: 14 }} />
      <Panel><Empty title="Journal not read yet">
        <p>{ds.movements?.length ?? 0} goods movements are posted. Planning starts {day(start)}.</p>
      </Empty></Panel></>);
  }
  return body(<>
    {stale && <StaleMark what="journal view" onRerun={() => store.run("actuals")} busy={run.running} />}
    {nav}
    {view === "stock" && <Stock res={res} ds={ds} />}
    {view === "orders" && <Orders res={res} ds={ds} />}
    {view === "sales" && <SalesPace res={res} sel={route[2]} />}
    {view === "accuracy" && <Accuracy res={res} sel={route[2]} />}
    {view === "yield" && <Yields res={res} ds={ds} />}
  </>);
}

function Nav({ view, res, ds }: { view: View; res: ActualsView | null; ds: Dataset }) {
  return (
    <Tabs<View> value={view} onChange={(v) => go("execution", v)} tabs={[
      { id: "stock", label: "Stock", count: res?.stock.length },
      { id: "sales", label: "Actual sales", count: res?.sales.rows.length },
      { id: "count", label: "Count stock" },
      ...(ds.batches?.length || view === "batches" ? [{ id: "batches" as View, label: "Batches and expiry", count: ds.batches?.length }] : []),
      { id: "orders", label: "Goods in & out", count: res?.open_orders.length },
      { id: "journal", label: "Movement journal", more: true, count: ds.movements?.length ?? 0 },
      { id: "roll", label: "Start a new week" },
      { id: "accuracy", label: "Forecast accuracy", more: true, count: res?.accuracy.series.length },
      { id: "yield", label: "Parts used", more: true, count: res?.yields?.filter((y) => y.change).length || undefined },
    ]} />
  );
}

// ------------------------------------------------------------------------------------------------
/** `last`: the latest movement's date (movements of the week under way run past the plan's start). */
function actualsAnswer(res: ActualsView, last: string) {
  const upTo = day(last > res.as_of ? last : res.as_of);
  const off = res.stock.filter((r) => Math.abs(r.difference) > 1e-6).length;
  const neg = res.stock.filter((r) => r.negative_on).length;
  const acc = res.accuracy && res.accuracy.periods > 0 ? res.accuracy.accuracy : null;
  const books = !res.movements ? "No goods movements are recorded yet."
    : off || neg ? `${plural(res.movements, "goods movement")} recorded up to ${upTo}; ${[off && `${plural(off, "place")} ${off === 1 ? "has" : "have"} stock that doesn't match them`, neg && `${plural(neg, "place")} would go negative`].filter(Boolean).join(" and ")}.`
    : `${plural(res.movements, "goods movement")} recorded up to ${upTo}, and stock matches them everywhere.`;
  return <>{books}{acc !== null && <> The forecast was {pct(acc, 0)} accurate against real sales over {plural(res.accuracy.periods, "week")}.</>}</>;
}

function Stock({ res, ds }: { res: ActualsView; ds: Dataset }) {
  const nm = useNames();
  const [done, setDone] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const [only, setOnly] = useState<"" | "held" | "expiring" | "check">("");
  const off = res.stock.filter((r) => Math.abs(r.difference) > 1e-6);
  const held = res.stock.filter((r) => r.quality > 1e-6 || r.blocked > 1e-6);
  const expired = res.stock.filter((r) => r.expired > 1e-6);
  const soon = res.stock.filter((r) => r.lots.some((l) => l.expires_on && !l.expired && l.qty > 1e-6 && daysBetween(res.as_of, l.expires_on) <= 7));
  const neg = res.stock.filter((r) => r.negative_on);
  const q = find.trim().toLowerCase();
  const shown = res.stock.filter((r) => (!q || nm.loc(r.location).toLowerCase().includes(q) || nm.prod(r.product).toLowerCase().includes(q)
    || r.lots.some((l) => (l.batch ?? "").toLowerCase().includes(q)) || r.serials.some((s) => s.toLowerCase() === q))
    && (only !== "held" || held.includes(r)) && (only !== "expiring" || expired.includes(r) || soon.includes(r)) && (only !== "check" || off.includes(r) || neg.includes(r)));
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="Movements" value={qty(res.movements)} sub="posted so far, all in the stock below" />
        <StatTile label="To check" value={qty(new Set([...off, ...neg]).size)} sub="don't match the movements, or went below zero" tone={off.length || neg.length ? "hl" : undefined} />
        <StatTile label="In inspection or blocked" value={qty(held.length)} sub="places with stock that is held back" />
        <StatTile label="Expired or expiring" value={qty(new Set([...expired, ...soon]).size)} sub={expired.length ? `${plural(expired.length, "place")} past the date` : "within 7 days"}
          tone={expired.length ? "hl" : undefined} />
        {res.unmatched.length > 0 && <StatTile label="Unknown references" value={qty(res.unmatched.length)} sub="movements naming no order here" />}
      </div>
      {done && <div className="banner info" role="status"><Kept>Posted</Kept><span>{done}</span><span className="spacer" />
        <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setDone(null)}>✕</button></div>}
      {off.length > 0 && <div className="banner warning"><Badge sev="warning">{plural(off.length, "place")} to count</Badge>
        <span>The stock there is not what its opening balance and movements add up to. Count it: the difference is posted, and both agree again.</span>
        <span className="spacer" /><a className="btn sm" href={href("execution", "count")}>Count stock</a></div>}
      <Panel flush title="Stock by place" actions={<div className="row wrap" style={{ gap: 8 }}>
        <input className="input" style={{ width: 220 }} placeholder="Place, product, batch or serial" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Find stock" />
        <select className="input" style={{ width: 190 }} value={only} onChange={(e) => setOnly(e.target.value as typeof only)} aria-label="Show">
          <option value="">Every place</option><option value="held">In inspection or blocked</option><option value="expiring">Expired or expiring</option><option value="check">To check</option>
        </select></div>}>
        {shown.length === 0 ? <Empty title="No stock like that" /> : <div className="table-wrap" style={{ maxHeight: 560 }}>
          <CardTable label="Stock by place">
            <thead><tr><th>Place</th><th>Product</th><th className="num">In stock</th><th className="num" title="Not held back and not past its expiry date">Free to use</th>
              <th className="num" title="Received, not yet released from quality inspection">Inspection</th><th className="num" title="Held back: planning does not count it">Blocked</th>
              <th className="num" title="Past its expiry date: planning does not count it">Expired</th><th className="num" title="Shipped to this place and not yet received">On the way</th>
              <th>Last moved</th><th><span className="sr">Details</span></th></tr></thead>
            <tbody>
              {shown.slice(0, ROW_LIMIT).map((r) => <StockLine key={`${r.location}|${r.product}`} r={r} ds={ds} asOf={res.as_of} onDone={setDone} />)}
            </tbody>
          </CardTable>
        </div>}
        <MoreRows shown={Math.min(shown.length, ROW_LIMIT)} total={shown.length} what="places" how="Find a place, product, batch or serial to narrow the list." />
      </Panel>
      <Reading formula="Stock = opening balance + received − used − sold − shipped − scrapped ± count differences. The plan starts from the stock that is not blocked and not past its expiry date."
        soWhat="Change stock by posting what happened, or by counting it. A figure typed over the stock leaves no trace of why it changed." />
      <StockRules ds={ds} />
    </div>
  );
}

function StockLine({ r, ds, asOf, onDone }: { r: StockRow; ds: Dataset; asOf: string; onDone: (msg: string) => void }) {
  const nm = useNames();
  const [open, setOpen] = useState(false);
  const moves = Object.entries(r.by_type).map(([t, v]) => `${TYPE_TEXT[t] ?? t}: ${v > 0 ? "+" : ""}${qty(v)}`).join(" · ");
  return (<>
    <tr>
      <td><Loc id={r.location} /></td><td><Prod id={r.product} /></td>
      <td className="num"><b>{qty(r.master_on_hand)}</b>
        {Math.abs(r.difference) > 1e-6 && <div><Badge sev="warning">movements give {qty(r.movement_stock)}</Badge></div>}
        {r.negative_on && <div><Badge sev="warning">below zero {day(r.negative_on)}</Badge></div>}</td>
      <StockTypeCells r={r} />
      <td title={moves || undefined}>{r.last_date && <>{day(r.last_date)}<div className="faint small">{plural(r.movements, "movement")}</div></>}</td>
      <td className="nowrap">{(hasDetail(r) || r.master_on_hand > 1e-6) && <button className="btn sm ghost" aria-expanded={open} aria-label={`${open ? "Close" : r.lots.length > 1 ? plural(r.lots.length, "part") : "Open"} ${nm.prod(r.product)} at ${nm.loc(r.location)}: batches, holds and scrap`}
        onClick={() => setOpen(!open)}>{open ? "Close" : r.lots.length > 1 ? plural(r.lots.length, "part") : "Open"}</button>}</td>
    </tr>
    {open && <tr className="sub"><td colSpan={10}><LotsDetail r={r} ds={ds} asOf={asOf} onDone={onDone} /></td></tr>}
  </>);
}

// ------------------------------------------------------------------------------------------------
/** Where each product is kept: planning policies, production (and its parts), purchasing, routes that name it, the journal. */
function stockNodes(ds: Dataset): [string, string][] {
  const type = new Map((ds.locations ?? []).map((l) => [l.id, l.type]));
  const phantom = new Set((ds.location_products ?? []).filter((x) => x.phantom).map((x) => `${x.location}|${x.product}`));
  const out = new Map<string, [string, string]>();
  const add = (l?: string | null, p?: string | null) => {
    const t = l ? type.get(l) : undefined;
    if (!l || !p || !t || t === "customer" || t === "supplier" || phantom.has(`${l}|${p}`)) return;
    out.set(`${l}|${p}`, [l, p]);
  };
  for (const x of ds.location_products ?? []) add(x.location, x.product);
  for (const ps of ds.production_sources ?? []) {
    add(ps.location, ps.product);
    for (const c of ps.components ?? []) add(ps.location, c.product);
    for (const c of ps.co_products ?? []) add(ps.location, c.product);
  }
  for (const pu of ds.purchasing_sources ?? []) add(pu.location, pu.product);
  for (const ln of ds.lanes ?? []) for (const p of ln.products ?? []) { add(ln.origin, p); add(ln.destination, p); }
  for (const m of ds.movements ?? []) add(m.location, m.product);
  // A route that names no products carries all of them: its destination holds what its origin has and is sold at
  // or beyond it (not the plant's raw materials, not another channel's goods).
  const demand = new Set((ds.demand ?? []).map((d) => `${d.location}|${d.product}`));
  const sold = (l: string, p: string, seen = new Set<string>()): boolean => {
    if (demand.has(`${l}|${p}`)) return true;
    seen.add(l);
    return (ds.lanes ?? []).some((ln) => ln.origin === l && !seen.has(ln.destination)
      && (!(ln.products ?? []).length || ln.products!.includes(p)) && sold(ln.destination, p, seen));
  };
  const open = (ds.lanes ?? []).filter((ln) => !(ln.products ?? []).length);
  for (let grew = true; grew; ) {
    grew = false;
    for (const ln of open) for (const [l, p] of [...out.values()]) {
      if (l !== ln.origin || out.has(`${ln.destination}|${p}`) || !sold(ln.destination, p)) continue;
      add(ln.destination, p);
      grew ||= out.has(`${ln.destination}|${p}`);
    }
  }
  return [...out.values()];
}

function Count({ ds, res }: { ds: Dataset; res: ActualsView | null }) {
  const nm = useNames();
  const start = ds.settings.planning_start;
  const [on, setOn] = useState(start);
  const [place, setPlace] = useState("");
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const uom = new Map((ds.products ?? []).map((p) => [p.id, p.base_uom ?? "EA"]));
  const rows = useMemo(() => stockNodes(ds).sort((a, b) => nm.loc(a[0]).localeCompare(nm.loc(b[0])) || nm.prod(a[1]).localeCompare(nm.prod(b[1]))), [ds, nm]);
  const places = [...new Set(rows.map((r) => r[0]))];
  const now = (l: string, p: string) => {
    const r = res?.stock.find((x) => x.location === l && x.product === p);
    if (r) return r.master_on_hand;
    return (ds.location_products ?? []).find((x) => x.location === l && x.product === p)?.on_hand ?? 0;
  };
  const changed = Object.entries(edits).filter(([, v]) => v.trim() !== "" && Number.isFinite(Number(v)));
  const below = changed.filter(([, v]) => Number(v) < 0);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const counts = changed.map(([k, v]) => { const [location, product] = k.split("|"); return { location, product, qty: Number(v) }; });
      setMsg(await postActual(ds, "count", { counts, date: on }));
      setEdits({});
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };
  if (!rows.length) {
    return <Panel><Empty title="Nothing is kept anywhere yet">Add places and products first: <a href={href("setup")}>Set up the company</a>.</Empty></Panel>;
  }
  const shown = rows.filter((r) => !place || r[0] === place);
  return (
    <div className="stack">
      <CycleCounts ds={ds} />
      <PhysicalInventory ds={ds} nodes={rows} />
      <Panel title="Quick count" actions={
        <Edits><button className="btn sm accent" onClick={save} disabled={busy || !changed.length || below.length > 0}
          title={below.length ? "A count is what is there: 0 or more" : undefined}>{busy ? "Saving…" : changed.length ? `Save ${plural(changed.length, "count")}` : "Save counts"}</button></Edits>}>
        <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
          <label className="small muted" htmlFor="count-date">Counted at the end of</label>
          <input id="count-date" type="date" className="input" style={{ width: 170 }} value={on} onChange={(e) => setOn(e.target.value)} />
          <select className="input" style={{ width: 220 }} value={place} onChange={(e) => setPlace(e.target.value)} aria-label="Place">
            <option value="">Every place</option>
            {places.map((l) => <option key={l} value={l}>{nm.loc(l)}</option>)}
          </select>
          <span className="faint small">What differs from the books is posted on this day, and the stock is what you counted from then on.</span>
        </div>
        {msg && <div className="banner info" style={{ marginTop: 10 }}><Kept>Saved</Kept><span>{msg}</span></div>}
        {err && <div className="banner error" role="alert" style={{ marginTop: 10 }}><Badge sev="error">Not saved</Badge>{err}</div>}
        {below.length > 0 && <div className="banner warning" style={{ marginTop: 10 }} role="status">A count is what is on the shelf: 0 or more.
          Fix {below.map(([k]) => { const [l, p] = k.split("|"); return `${nm.prod(p)} at ${nm.loc(l)}`; }).join(", ")}.</div>}
      </Panel>
      <Panel flush><Edits>
        <div className="table-wrap" style={{ maxHeight: 620 }}>
          <table className="t">
            <thead><tr><th>Place</th><th>Product</th><th className="num">Stock now</th><th className="num">Counted</th><th>Unit</th></tr></thead>
            <tbody>
              {shown.map(([l, p]) => {
                const k = `${l}|${p}`;
                const cur = now(l, p);
                return (
                  <tr key={k}>
                    <td><Loc id={l} /></td><td><Prod id={p} /></td>
                    <td className="num" style={cur < 0 ? { color: "var(--warning-text)" } : undefined}
                      title={cur < 0 ? "Below zero: more went out than was recorded coming in. Count what is there." : undefined}>{qty(cur)}</td>
                    <td className="num"><input className="input" type="number" min={0} step="any" style={{ width: 110, textAlign: "right" }}
                      value={edits[k] ?? ""} placeholder={qty(Math.max(0, cur))} onChange={(e) => setEdits({ ...edits, [k]: e.target.value })}
                      aria-label={`Counted ${nm.prod(p)} at ${nm.loc(l)}`} /></td>
                    <td className="faint">{uom.get(p)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Edits></Panel>
      <Reading formula="Difference posted = counted − stock in the books. A place that had no stock gets the count as its first."
        soWhat="The count itself is kept, also when it finds what the books say: that is what the counting accuracy is measured on." />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function shipFrom(ds: Dataset, customer: string, order: string): string | null {
  const c = (ds.confirmations ?? []).find((x) => x.order === order);
  if (c) return c.ship_from;
  const lanes = (ds.lanes ?? []).filter((l) => l.destination === customer).sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1));
  if (lanes[0]) return lanes[0].origin;
  const own = (ds.locations ?? []).find((l) => l.id === customer);
  return own && own.type !== "customer" && own.type !== "supplier" ? customer : null;
}

/** The last day an order can leave and still reach the customer on the date asked: the promise's ship date when it
 *  was saved, else the date asked less the route's transit time (in whole days, as arrivals are counted). */
function shipBy(ds: Dataset, customer: string, order: string, due: string): string {
  const c = (ds.confirmations ?? []).filter((x) => x.order === order).map((x) => x.ship_date).sort()[0];
  if (c) return c;
  const from = shipFrom(ds, customer, order);
  const lane = (ds.lanes ?? []).find((l) => l.origin === from && l.destination === customer);
  const t = Math.max(0, Math.ceil(((lane?.modes?.find((m) => m.default) ?? lane?.modes?.[0])?.transit_days ?? 0) - 0.5 - 1e-9));   // up to half a day: same day
  const d = new Date(due + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - t);
  return d.toISOString().slice(0, 10);
}

function Orders({ res, ds }: { res: ActualsView; ds: Dataset }) {
  const [postDate, setPostDate] = useState(ds.settings.planning_start);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [short, setShort] = useState<ShortOrder[]>([]);
  const [place, setPlace] = useState("");
  const [dueOnly, setDueOnly] = useState(false);
  // a storekeeper's place: receipts arriving there, transfers leaving it, customer orders shipped from it
  const at = (o: OpenOrderRow) => !place || (o.kind === "sales" ? shipFrom(ds, o.location, o.id) === place
    : o.location === place || (o.kind === "transfer" && o.counterparty === place));
  // a transfer still to leave is due on its shipping day, a customer order on the day it must leave, a receipt on its date
  const leaves = useMemo(() => new Map((ds.receipts ?? []).filter((r) => r.start_date).map((r) => [r.id, r.start_date!])), [ds.receipts]);
  const dueOn = (o: OpenOrderRow) => o.kind === "sales" ? shipBy(ds, o.location, o.id, o.due_date)
    : o.kind === "transfer" && o.ordered - o.delivered - o.in_transit > 1e-6 ? leaves.get(o.id) ?? o.due_date : o.due_date;
  const due = (o: OpenOrderRow) => o.open > 1e-6 && dueOn(o) <= postDate;
  const mine = res.open_orders.filter(at);
  const places = [...new Set(res.open_orders.flatMap((o) => o.kind === "sales" ? [shipFrom(ds, o.location, o.id)]
    : [o.location, o.kind === "transfer" ? o.counterparty : null]).filter((x): x is string => !!x))].sort();
  const byDue = (a: OpenOrderRow, b: OpenOrderRow) => a.due_date.localeCompare(b.due_date) || a.id.localeCompare(b.id);
  const receipts = mine.filter((o) => o.kind !== "sales" && (!dueOnly || due(o))).sort(byDue);
  const sales = mine.filter((o) => o.kind === "sales" && (!dueOnly || due(o))).sort(byDue);
  const inDue = mine.filter((o) => o.kind !== "sales" && due(o)).length;
  const outDue = mine.filter((o) => o.kind === "sales" && due(o)).length;
  const late = mine.filter((o) => o.past_due && o.open > 1e-6).length;
  const closed = [...(ds.closed_orders ?? [])].reverse().slice(0, 30);
  const act = async (id: string, action: PostAction, extra: Parameters<typeof api.postActual>[2] = {}) => {
    setBusy(id);
    setErr(null);
    try {
      const out = await postAct(ds, action, { order: id, date: postDate, ...extra });
      setMsg(out.text);
      setShort(out.report.short_orders ?? []);
      setOpen(null);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  };
  const toShip = (o: OpenOrderRow) => o.ordered - o.delivered - o.in_transit;
  return (
    <div className="stack">
      <div className="row" style={{ gap: 10 }}>
        <label className="small muted" htmlFor="post-date">Posting date</label>
        <input id="post-date" type="date" className="input" style={{ width: 170 }} value={postDate} onChange={(e) => setPostDate(e.target.value)} />
        <span className="faint small">The day it happened. The stock and the order change as soon as you post.</span>
      </div>
      <div className="row wrap" style={{ gap: 10 }}>
        <label className="small muted" htmlFor="goods-place">Place</label>
        <select id="goods-place" className="select" style={{ width: 240 }} value={place} onChange={(e) => setPlace(e.target.value)}>
          <option value="">Every place</option>
          {places.map((p) => <option key={p} value={p}>{namesOf(ds).loc(p)}</option>)}
        </select>
        <label className="row small"><input type="checkbox" checked={dueOnly} onChange={(e) => setDueOnly(e.target.checked)} /> only what is due by {day(postDate)}</label>
      </div>
      <div className="grid-auto">
        <StatTile label="To receive" value={qty(inDue)} sub={`due in by ${day(postDate)}`} />
        <StatTile label="To ship" value={qty(outDue)} sub={`customer orders to leave by ${day(postDate)}`} />
        <StatTile label="Past due" value={qty(late)} sub="open after the date due" tone={late ? "hl" : undefined} />
      </div>
      {msg && <div className="banner info"><Kept>Posted</Kept><span>{msg}</span><span className="spacer" />
        <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setMsg(null)}>✕</button></div>}
      {err && <div className="banner error" role="alert"><Badge sev="error">Not posted</Badge>{err}</div>}
      <ShortOrders list={short} ds={ds} onDone={setMsg} />
      <Panel flush title="Firm receipts: purchase, production and transfer orders">
        {receipts.length === 0 ? <Empty title={dueOnly || place ? "Nothing to receive here" : "No firm receipts"}>Firm planned orders on <a href={href("plan", "firm")}>Supply → Firm orders</a>, or order on Buying.</Empty> : (
          <div className="table-wrap" style={{ maxHeight: 520 }}>
            <table className="t">
              <thead><tr><th>Order</th><th>Kind</th><th>Receiving</th><th>Product</th><th>From</th><th className="num">Ordered</th>
                <th className="num">Received</th><th className="num">Open</th><th className="num">In transit</th><th className="num">Parts to issue</th><th>Due</th><th /></tr></thead>
              <tbody>
                {receipts.map((o) => (
                  <Fragment key={o.id}>
                    <tr>
                      <td><b>{o.id}</b>{o.planned_as && <div className="faint small" title="The planned order it was firmed from">was {o.planned_as}</div>}</td><td>{KIND[o.kind] ?? o.kind}</td><td><Loc id={o.location} /></td><td><Prod id={o.product} /></td>
                      <td>{o.kind === "production" ? <span className="faint">made here</span> : o.counterparty ? <Loc id={o.counterparty} /> : ""}</td>
                      <td className="num">{qty(o.ordered)}</td><td className="num">{o.delivered ? qty(o.delivered) : ""}</td><td className="num">{qty(o.open)}</td>
                      <td className="num">{o.in_transit ? qty(o.in_transit) : ""}</td><td className="num">{o.reservations_open ? qty(o.reservations_open) : ""}</td>
                      <td>{day(o.due_date)} {o.past_due && <Badge sev="warning">past due</Badge>}</td>
                      <td className="nowrap">
                        <Edits>{o.kind === "transfer" && <button className="btn sm" onClick={() => act(o.id, "ship")} disabled={!!busy || toShip(o) <= 1e-6}
                          aria-label={`Ship ${o.id}`} title="Goods issue at the sending place: the goods are then in transit">Ship</button>}{" "}
                        <button className="btn sm" onClick={() => act(o.id, "receive")} disabled={!!busy || o.open <= 1e-6} aria-label={`Receive ${o.id}`}
                          title={o.kind === "production" ? "Post what was made and issue its parts" : o.kind === "transfer" ? "Post the arrival (and the dispatch, if it was not posted)" : "Goods receipt of the open quantity"}>
                          {o.kind === "production" ? "Confirm" : "Receive"}</button>{" "}
                        <button className="btn sm ghost" onClick={() => setOpen(open === o.id ? null : o.id)} aria-expanded={open === o.id}
                          aria-label={`Post part of ${o.id}`} title="Part of it, a final delivery, or the parts actually used">…</button></Edits>
                      </td>
                    </tr>
                    {open === o.id && <tr className="sub"><td colSpan={12}><PostForm o={o} ds={ds} busy={busy === o.id}
                      onPost={(extra) => act(o.id, "receive", extra)} onShip={(q, lot) => act(o.id, "ship", { qty: q, ...lotExtra(lot) })} /></td></tr>}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <Panel flush title="Open sales orders">
        {sales.length === 0 ? <Empty title={dueOnly || place ? "Nothing to ship from here" : "No open sales orders"} /> : (
          <div className="table-wrap" style={{ maxHeight: 420 }}>
            <table className="t">
              <thead><tr><th>Order</th><th>Customer</th><th>Product</th><th className="num">Ordered</th><th className="num">Delivered</th>
                <th className="num">Open</th><th title="The day it must leave to arrive on the date asked">Ship by</th><th>Arrives by</th><th /></tr></thead>
              <tbody>
                {sales.map((o) => {
                  const by = shipBy(ds, o.location, o.id, o.due_date);
                  return (
                  <tr key={o.id}>
                    <td><b>{o.id}</b></td><td><Loc id={o.location} /></td><td><Prod id={o.product} /></td><td className="num">{qty(o.ordered)}</td>
                    <td className="num">{o.delivered ? qty(o.delivered) : ""}</td><td className="num">{qty(o.open)}</td>
                    <td>{day(by)} {o.open > 1e-6 && postDate > by && <Badge sev="warning">late if sent {day(postDate)}</Badge>}</td>
                    <td>{day(o.due_date)} {o.past_due && <Badge sev="warning">past due</Badge>}</td>
                    <td className="nowrap"><Edits><button className="btn sm" onClick={() => act(o.id, "deliver")} disabled={!!busy || o.open <= 1e-6 || !shipFrom(ds, o.location, o.id)}
                      aria-label={`Deliver ${o.id}`} title="Goods issue of the open quantity to the customer, from where it was promised">Deliver</button></Edits>{" "}
                      <a className="btn sm ghost" href={href("promise", "orders", o.id)} aria-label={`Open ${o.id}`} title="Part of it, change or cancel">…</a></td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {closed.length > 0 && (
        <Panel flush title="Recently closed" actions={<a className="btn sm ghost" href={href("data", "closed_orders")}>All closed orders</a>}>
          <div className="table-wrap" style={{ maxHeight: 320 }}>
            <table className="t">
              <thead><tr><th>Order</th><th>Kind</th><th>Product</th><th className="num">Ordered</th><th className="num">Delivered</th><th>Due</th><th>Last delivery</th><th>OTIF</th></tr></thead>
              <tbody>
                {closed.map((c) => {
                  const onTime = !!c.last_delivery && c.last_delivery <= c.due_date;
                  const inFull = c.delivered_qty >= c.ordered_qty * (1 - (ds.execution?.delivery_tolerance ?? 0)) - 1e-6;
                  return (
                    <tr key={`${c.kind}|${c.id}`}><td><b>{c.id}</b></td><td>{c.kind}</td><td><Prod id={c.product} /></td><td className="num">{qty(c.ordered_qty)}</td>
                      <td className="num">{qty(c.delivered_qty)}</td><td>{day(c.due_date)}</td><td>{c.last_delivery ? day(c.last_delivery) : "—"}</td>
                      <td>{onTime && inFull ? <Badge sev="ok">OTIF</Badge> : <Badge sev="warning">{!onTime ? "late" : ""}{!onTime && !inFull ? " · " : ""}{!inFull ? "short" : ""}</Badge>}</td></tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </div>
  );
}

const KIND: Record<string, string> = { purchase: "purchase", production: "production", transfer: "transfer" };

/** Post part of an order, close it short, or (production) the parts actually used instead of the backflush. */
function PostForm({ o, ds, busy, onPost, onShip }: { o: OpenOrderRow; ds: Dataset; busy: boolean;
  onPost: (extra: Parameters<typeof api.postActual>[2]) => void; onShip: (qty: number, lot: LotInput) => void }) {
  const [lot, setLot] = useState<LotInput>(NO_LOT);
  const [q, setQ] = useState(String(o.open));
  const [final, setFinal] = useState(false);
  const [actual, setActual] = useState(false);
  const [usage, setUsage] = useState<Record<string, string>>({});
  const n = Number(q), over = o.kind === "purchase" ? overBy(ds, o.counterparty, o.open, n) : 0;
  const [why, setWhy] = useState("");
  const [preview, setPreview] = useState<{ on: Dataset; qty: number; parts: ProductionUsageInput[] } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const ready = o.kind !== "production" || (preview?.on === ds && preview.qty === n);
  const parts = ready ? preview?.parts ?? [] : [];
  useEffect(() => {
    let current = true;
    setPreviewError(null);
    if (o.kind === "production" && n > 0 && Number.isFinite(n)) {
      void api.productionUsage(ds, o.id, n).then((parts) => {
        if (current) setPreview({ on: ds, qty: n, parts });
      }).catch((e) => { if (current) setPreviewError(String(e)); });
    }
    return () => { current = false; };
  }, [ds, o.id, o.kind, n, retry]);
  return (
    <Edits><div className="stack" style={{ gap: 8, padding: "6px 4px" }}>
      <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
        <label className="small muted">Quantity <input className="input" type="number" min={0} step="any" value={q} onChange={(e) => setQ(e.target.value)}
          style={{ width: 110 }} aria-label={`Quantity for ${o.id}`} /></label>
        <label className="small"><input type="checkbox" checked={final} onChange={(e) => setFinal(e.target.checked)} /> Last delivery: close the order even if short</label>
        {o.kind === "production" && parts.length > 0 && <label className="small"><input type="checkbox" checked={actual} onChange={(e) => setActual(e.target.checked)} /> Enter the parts actually used</label>}
        <span className="spacer" />
        {o.kind === "transfer" && <button className="btn sm" disabled={busy || !(n > 0)} onClick={() => onShip(n, lot)}>Ship {qty(n || 0)}</button>}
        <button className="btn sm accent" disabled={busy || !(n > 0) || !ready}
          onClick={() => onPost({ qty: n, final, ...(over ? { over_reason: why } : {}), ...lotExtra(lot),
            usage: actual ? parts.map((r) => ({ product: r.product, qty: Number(usage[r.product] ?? r.qty.toFixed(6)) || 0 })) : null })}>
          {o.kind === "production" ? "Confirm" : "Receive"} {qty(n || 0)}</button>
      </div>
      {over > 0 && <OverReason id={o.id} over={over} open={o.open} value={why} onChange={setWhy} />}
      <LotFields ds={ds} product={o.product} value={lot} onChange={setLot} receiving={o.kind !== "transfer"} />
      {o.kind === "production" && parts.length > 0 && (
        <div className="small muted">{actual ? "Parts used:" : "Parts issued with it:"}{" "}
          {parts.map((r) => (
            <span key={r.product} style={{ marginRight: 14, whiteSpace: "nowrap" }}><Prod id={r.product} />{" "}
              {actual ? <input className="input" type="number" min={0} step="any" style={{ width: 90 }} value={usage[r.product] ?? r.qty.toFixed(6)}
                onChange={(e) => setUsage({ ...usage, [r.product]: e.target.value })} aria-label={`Used ${namesOf(ds).prod(r.product)}`} />
                : <b>{qty(r.qty)}</b>}</span>
          ))}
        </div>
      )}
      {o.kind === "production" && n > 0 && !ready && !previewError && <div className="small faint" role="status">Calculating parts…</div>}
      {o.kind === "production" && ready && !parts.length && <div className="small faint">No parts need to be issued with this receipt.</div>}
      {previewError && <div className="banner error" role="alert">{previewError} <button className="btn sm" onClick={() => setRetry((x) => x + 1)}>Read parts again</button></div>}
    </div></Edits>
  );
}

// ------------------------------------------------------------------------------------------------
const TYPES = ["all", "opening", "receipt", "issue", "sale", "transfer_out", "scrap", "return", "adjustment", "status"] as const;
const STOCK_TEXT: Record<string, string> = { quality: "inspection", blocked: "blocked" };

/** The quantity as it counts in stock: + in, − out, count differences and stock changes as signed; a reversal the other way. */
function signedQty(m: GoodsMovement): number {
  const s = m.type === "adjustment" || m.type === "status" ? m.qty : INFLOW.has(m.type) ? m.qty : -m.qty;
  return m.reversal_of ? -s : s;
}

function Journal({ ds }: { ds: Dataset }) {
  const [type, setType] = useState<(typeof TYPES)[number]>("all");
  const [form, setForm] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const lines = useMemo(() => journalLines(ds.movements ?? undefined), [ds.movements]);
  const reverse = async (m: GoodsMovement) => {
    setBusy(m.id);
    setErr(null);
    try { setDone(await postActual(ds, "reverse", { movement: m.id })); } catch (e) { setErr(String(e)); } finally { setBusy(null); }
  };
  const [err, setErr] = useState<string | null>(null);
  const q = find.trim().toLowerCase();
  const rows = lines.filter(({ m, type: is }) => (type === "all" || is === type)
    && (!q || [m.id, m.doc, m.batch, m.reference, m.product, m.location, ...(m.serials ?? [])].some((x) => (x ?? "").toLowerCase().includes(q))))
    .sort(({ m: a }, { m: b }) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id.localeCompare(a.id)));
  return (
    <div className="stack">
      {form && <WithoutOrder ds={ds} close={() => setForm(false)} />}
      <Panel flush title="Goods movements" actions={<div className="row wrap" style={{ gap: 8 }}>
        <input className="input" style={{ width: 200 }} placeholder="Document, batch, order, serial" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Find movements" />
        <select className="input" style={{ width: 150 }} value={type} onChange={(e) => setType(e.target.value as (typeof TYPES)[number])} aria-label="Movement type filter">
          {TYPES.map((t) => <option key={t} value={t}>{t === "all" ? "All types" : TYPE_TEXT[t] ?? t}</option>)}
        </select>
        {!form && <Edits><button className="btn sm" onClick={() => setForm(true)}>Post goods without an order</button></Edits>}</div>}>
        {done && <div className="banner info" style={{ margin: 12 }}><Kept>Reversed</Kept><span>{done}</span><span className="spacer" />
          <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setDone(null)}>✕</button></div>}
        {err && <div className="banner error" role="alert" style={{ margin: 12 }}><Badge sev="error">Not reversed</Badge><span>{err.replace(/^Error:\s*/, "")}</span></div>}
        {rows.length === 0 ? <Empty title="No movements">Receiving, shipping, using, scrapping and counting goods all show here.</Empty> : (
          <div className="table-wrap" style={{ maxHeight: 620 }}>
            <CardTable label="Goods movements">
              <thead><tr><th>Date</th><th>What</th><th>Product</th><th>Place</th><th className="num">Quantity</th><th>Batch</th><th>For</th><th>Document</th><th><span className="sr">Reverse</span></th></tr></thead>
              <tbody>
                {rows.slice(0, 400).map(({ m, what, reverses, reversed, canReverse }) => {
                  const signed = signedQty(m);
                  return (
                    <tr key={m.id}>
                      <td>{day(m.date)}</td>
                      <td>{what}{m.final && <> <Badge sev="info">final</Badge></>}
                        {reverses && <> <Badge sev="info">reverses {reverses}</Badge></>}{reversed && <> <Badge sev="warning">reversed</Badge></>}</td>
                      <td><Prod id={m.product} /></td><td><Loc id={m.location} /></td>
                      <td className="num" style={{ color: signed < 0 ? "var(--warning-text)" : undefined }}
                        title={m.serials?.length ? `Serial numbers: ${m.serials.join(", ")}` : undefined}>{signed > 0 ? "+" : ""}{qty(signed)}</td>
                      <td>{m.batch}{m.stock_type && m.stock_type !== "unrestricted" && <span className="faint small"> {STOCK_TEXT[m.stock_type]}</span>}</td>
                      <td>{m.reference}{m.counterparty && <div className="faint small"><Loc id={m.counterparty} /></div>}{m.note && !m.counterparty && !reverses && <div className="faint small">{m.note}</div>}</td>
                      <td className="faint small">{m.doc && <>{m.doc} · </>}{m.id}</td>
                      <td>{canReverse && <Edits><button className="btn sm ghost" disabled={!!busy} onClick={() => reverse(m)}
                        aria-label={`Reverse ${m.id}`} title={m.doc ? `Take back every movement of ${m.doc}` : "Take this movement back"}>Reverse</button></Edits>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </CardTable>
          </div>
        )}
      </Panel>
      <Reading formula="In: received, returned by customers. Out: used, sold, shipped to another place, scrapped, sent back. A stock change moves goods between free, in inspection and blocked."
        soWhat="Nothing here is edited or deleted. A mistake is reversed: the opposite movement is posted, and the order it belonged to is open again." />
    </div>
  );
}

/** Goods that belong to no order: taken in, used up by the company itself, or thrown away. */
function WithoutOrder({ ds, close }: { ds: Dataset; close: () => void }) {
  const nm = useNames();
  const [what, setWhat] = useState<"goods_in" | "goods_out" | "scrap">("goods_in");
  const [place, setPlace] = useState("");
  const [product, setProduct] = useState("");
  const [amount, setAmount] = useState("");
  const [on, setOn] = useState(ds.settings.planning_start);
  const [why, setWhy] = useState("");
  const [lot, setLot] = useState<LotInput>(NO_LOT);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const rows = useMemo(() => stockNodes(ds), [ds]);
  const places = [...new Set(rows.map((r) => r[0]))].sort((a, b) => nm.loc(a).localeCompare(nm.loc(b)));
  const products = rows.filter((r) => r[0] === place).map((r) => r[1]).sort((a, b) => nm.prod(a).localeCompare(nm.prod(b)));
  const ready = !!place && !!product && Number(amount) > 0 && (what === "scrap" || !!why.trim());
  const submit = async () => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      setMsg(await postActual(ds, what, { location: place, product, qty: Number(amount), date: on, note: why.trim(), ...lotExtra(lot) }));
      setAmount(""); setWhy(""); setLot(NO_LOT);
    } catch (e) { setErr(String(e).replace(/^Error:\s*/, "")); } finally { setBusy(false); }
  };
  return (
    <Panel title="Goods without an order" actions={<button className="btn sm ghost" onClick={close}>Close</button>}>
      <Edits><form className="grid-auto" style={{ gap: 12, alignItems: "end" }} onSubmit={(e) => { e.preventDefault(); if (ready && !busy) void submit(); }}>
        <label className="field"><span className="label">What happened</span><select className="input" aria-label="What happened" value={what} onChange={(e) => setWhat(e.target.value as typeof what)}>
          <option value="goods_in">Came in without an order</option><option value="goods_out">Taken for our own use</option><option value="scrap">Scrapped</option></select></label>
        <label className="field"><span className="label">Place</span><select className="input" aria-label="Place" value={place} onChange={(e) => { setPlace(e.target.value); setProduct(""); }}>
          <option value="">Choose…</option>{places.map((l) => <option key={l} value={l}>{nm.loc(l)}</option>)}</select></label>
        <label className="field"><span className="label">Product</span><select className="input" aria-label="Product" value={product} disabled={!place} onChange={(e) => setProduct(e.target.value)}>
          <option value="">{place ? "Choose…" : "Choose a place first"}</option>{products.map((p) => <option key={p} value={p}>{nm.prod(p)}</option>)}</select></label>
          <label className="field"><span className="label">How many</span><input className="input" type="number" min={0} step="any" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
          <label className="field"><span className="label">On</span><input className="input" type="date" value={on} onChange={(e) => setOn(e.target.value)} /></label>
        {product && <LotFields ds={ds} product={product} value={lot} onChange={setLot} receiving={what === "goods_in"} />}
        <label className="field"><span className="label">Why{what === "scrap" ? " (optional)" : ""}</span><input className="input" value={why} maxLength={200} onChange={(e) => setWhy(e.target.value)}
          placeholder={what === "goods_in" ? "Free samples from the supplier" : what === "goods_out" ? "Trade fair" : "Damaged by a forklift"} /></label>
        <div><button className="btn accent" type="submit" disabled={busy || !ready}>{busy ? "Posting…" : "Post"}</button></div>
      </form></Edits>
      {msg && <div className="banner info" role="status" style={{ marginTop: 10 }}><Kept>Posted</Kept><span>{msg}</span></div>}
      {err && <div className="banner error" role="alert" style={{ marginTop: 10 }}><Badge sev="error">Not posted</Badge><span>{err}</span></div>}
      <p className="small muted" style={{ marginTop: 10 }}>Goods of an order are posted on <a href={href("execution", "orders")}>Goods in &amp; out</a>, so the order knows about them. Stock that is simply wrong is <a href={href("execution", "count")}>counted</a>.</p>
    </Panel>
  );
}

// ------------------------------------------------------------------------------------------------
function Roll({ ds }: { ds: Dataset }) {
  const start = ds.settings.planning_start;
  // the date picked belongs to the planning start it was picked from: another company, an undo or a roll made
  // elsewhere starts again at the week under way (the page may stay mounted through all of them)
  const [pick, setPick] = useState({ start, to: weekUnderWay(start, localToday()) });
  const to = pick.start === start ? pick.to : weekUnderWay(start, localToday());
  const setTo = (v: string) => setPick({ start, to: v });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<RollSnapshot | null>(lastRoll);
  const rep = snapshot?.on === ds ? snapshot.report : null;
  const pending = (ds.movements ?? []).filter((m) => m.date >= start && m.date < to);
  const roll = async () => {
    setBusy(true);
    setErr(null);
    try {
      const out = await api.roll(ds, to);
      store.replace(out.dataset, ds);
      lastRoll = { report: out.report, on: out.dataset };
      setSnapshot(lastRoll);
      await store.run("actuals");
      setPick({ start: out.dataset.settings.planning_start, to: weekUnderWay(out.dataset.settings.planning_start, localToday()) });
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };
  const remind = () => {
    const url = URL.createObjectURL(new Blob([weeklyReminder(ds.settings.company_name || "your company", start, localToday(), `${location.origin}/${href("execution", "roll")}`)], { type: "text/calendar;charset=utf-8" }));
    Object.assign(document.createElement("a"), { href: url, download: "new-planning-week.ics" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };
  return (
    <div className="stack">
      <Panel title="Start the plan from a later day">
        <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
          <span className="muted">From <b>{day(start)}</b> to</span>
          <input type="date" className="input" style={{ width: 170 }} value={to} min={addDays(start, 1)} onChange={(e) => setTo(e.target.value)} aria-label="Roll forward to" />
          <Edits><button className="btn accent" onClick={roll} disabled={busy || to <= start}>{busy ? "Moving…" : "Move the plan to this date"}</button></Edits>
          <span className="faint small">{pending.length ? `${plural(pending.length, "movement")} posted in these days.` : "Nothing is posted in these days yet: post what came in, went out and was sold first."} You can undo it.</span>
        </div>
        {err && <div className="banner error" role="alert" style={{ marginTop: 10 }}><Badge sev="error">Not moved</Badge>{err}</div>}
        <p className="small muted" style={{ marginTop: 10 }}>This app sends no e-mail. <button type="button" className="linkish" onClick={remind}>Add a weekly reminder to your calendar</button></p>
      </Panel>
      {rep && <RollResult rep={rep} />}
      <Reading formula="Forecast for days that are over is dropped; a week under way keeps its remaining days' share. Each week that is over is logged as forecast against what was sold."
        soWhat="Stock and orders do not change here: they changed when the goods were posted. What was not delivered stays open and is planned from the first day." />
    </div>
  );
}

function RollResult({ rep }: { rep: RollReport }) {
  return (
    <>
      <SectionBand step="✓" title={`The plan now starts on ${day(rep.to_date)}`} />
      <div className="grid-auto">
        <StatTile label="Stock moved" value={qty(rep.stock.length)} sub={`products at a place, since ${day(rep.from_date)}`} />
        <StatTile label="Orders finished" value={qty(rep.orders.filter((o) => o.closed).length)} sub={`${qty(rep.orders.filter((o) => !o.closed).length)} delivered in part`} />
        <StatTile label="Forecast periods over" value={qty(rep.forecast_dropped)} sub={`${rep.forecast_prorated} more are under way`} />
        <StatTile label="Sales recorded" value={qty(rep.history_added)} sub="deliveries, now part of the sales history" />
        <StatTile label="Forecast measured" value={qty(rep.accuracy.length)} sub="products and places, week by week" />
      </div>
      {rep.warnings.map((w, i) => <div key={i} className="banner warning"><Badge sev="warning">Check</Badge><Msg text={w} /></div>)}
      <div className="grid-2" style={{ alignItems: "start" }}>
        <Panel flush title="Stock, first day to last">
          {rep.stock.length === 0 ? <Empty title="No goods moved in these days" /> : (
            <div className="table-wrap" style={{ maxHeight: 360 }}>
              <table className="t"><thead><tr><th>Location</th><th>Product</th><th className="num">Before</th><th className="num">After</th><th className="num">Δ</th></tr></thead>
                <tbody>{rep.stock.map((s) => <tr key={`${s.location}|${s.product}`}><td><Loc id={s.location} /></td><td><Prod id={s.product} /></td><td className="num">{qty(s.before)}</td>
                  <td className="num">{qty(s.after)}</td><td className="num">{s.after - s.before > 0 ? "+" : ""}{qty(s.after - s.before)}</td></tr>)}</tbody></table>
            </div>
          )}
        </Panel>
        <Panel flush title="Orders delivered">
          {rep.orders.length === 0 ? <Empty title="Nothing was delivered in these days" /> : (
            <div className="table-wrap" style={{ maxHeight: 360 }}>
              <table className="t"><thead><tr><th>Order</th><th>Kind</th><th>Product</th><th className="num">Open before</th><th className="num">Open after</th><th /></tr></thead>
                <tbody>{rep.orders.map((o) => <tr key={`${o.kind}|${o.id}`}><td><b>{o.id}</b></td><td>{o.kind}</td><td><Prod id={o.product} /></td>
                  <td className="num">{qty(o.open_before)}</td><td className="num">{qty(o.open_after)}</td>
                  <td>{o.closed ? <Badge sev="ok">closed</Badge> : <Badge sev="info">partial</Badge>}</td></tr>)}</tbody></table>
            </div>
          )}
        </Panel>
      </div>
    </>
  );
}

// ------------------------------------------------------------------------------------------------
function Accuracy({ res, sel }: { res: ActualsView; sel?: string }) {
  const nm = useNames();
  const a = res.accuracy;
  const key = (s: AccuracySeries) => `${s.location}|${s.product}`;
  const cur = a.series.find((s) => key(s) === sel) ?? a.series[0];
  if (a.series.length === 0) {
    return <Panel><Empty title="No elapsed weeks yet">Move the plan past a week with posted sales; each elapsed week is logged as forecast against actual.
      <div style={{ marginTop: 10 }}><a className="btn" href={href("execution", "roll")}>Start a new week</a></div></Empty></Panel>;
  }
  const sevOf = (acc: number | null) => (acc === null ? undefined : acc >= 0.8 ? "ok" : acc >= 0.6 ? "warning" : "error");
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="Forecast accuracy" value={pct(a.accuracy, 0)} sub="1 − WMAPE over every series-week" />
        <StatTile label="WMAPE" value={pct(a.wmape, 1)} sub="Σ|F − A| / ΣA" />
        <StatTile label="Bias" value={a.bias === null ? "—" : `${a.bias > 0 ? "+" : ""}${pct(a.bias, 1)}`} sub={a.bias === null ? "" : a.bias > 0 ? "over-forecast" : "under-forecast"} />
        <StatTile label="Weeks measured" value={qty(a.periods)} sub={`${qty(a.actual)} units sold vs ${qty(a.forecast)} forecast`} />
      </div>
      {cur && (
        <Panel title={`${nm.prod(cur.product)} at ${nm.loc(cur.location)}: forecast against actual`}>
          <BucketChart labels={cur.weeks.map((w) => day(w.start))} height={220} series={[
            { name: "Actual sales", color: "var(--series-1)", values: cur.weeks.map((w) => w.actual), kind: "column" },
            { name: "Forecast", color: "var(--series-2)", values: cur.weeks.map((w) => w.forecast), kind: cur.weeks.length > 1 ? "line" : "dots", dash: true },
          ]} />
        </Panel>
      )}
      <Panel flush title="By series">
        <div className="table-wrap" style={{ maxHeight: 480 }}>
          <table className="t">
            <thead><tr><th>Location</th><th>Product</th><th className="num">Forecast</th><th className="num">Actual</th><th className="num">|Error|</th>
              <th className="num">WMAPE</th><th className="num">Bias</th><th>Accuracy</th></tr></thead>
            <tbody>
              {a.series.map((s) => (
                <PickRow key={key(s)} selected={cur && key(cur) === key(s)} onPick={() => go("execution", "accuracy", key(s))} cell={1}>
                  <td><Loc id={s.location} /></td><td><Prod id={s.product} /></td><td className="num">{qty(s.forecast)}</td><td className="num">{qty(s.actual)}</td>
                  <td className="num">{qty(s.abs_error)}</td><td className="num">{pct(s.wmape, 1)}</td>
                  <td className="num">{s.bias === null ? "—" : `${s.bias > 0 ? "+" : ""}${pct(s.bias, 1)}`}</td>
                  <td>{s.accuracy === null ? <span className="faint">no sales</span> : <Badge sev={sevOf(s.accuracy)}>{pct(s.accuracy, 0)}</Badge>}</td>
                </PickRow>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Reading formula="WMAPE = Σ|forecast − actual| / Σ actual, per series over the logged weeks; bias = (Σ forecast − Σ actual) / Σ actual; accuracy = max(0, 1 − WMAPE). A sale counts at the customer when demand is planned there, else at the shipping location."
        soWhat="Persistent positive bias inflates stock; negative bias shows up as late orders. The actuals are already appended to sales history, so the next forecast run learns from them." />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
/** Parts used against the bill of materials (R17): the loss measured on orders posted with what they really used. */
function Yields({ res, ds }: { res: ActualsView; ds: Dataset }) {
  const nm = useNames();
  const rows = res.yields ?? [];
  const viewer = useReadOnly();
  const put = (y: YieldRow) => store.update((d) => {
    const ps = (d.production_sources ?? []).find((p) => p.id === y.source);
    for (const c of ps?.components ?? []) if (c.product === y.part) c.scrap = y.scrap_measured;
  });
  if (rows.length === 0) {
    return <Panel><Empty title="No production posted with what it used">
      When a production order is confirmed with the parts it really used (instead of the bill of materials' quantities), each part's
      loss is measured here against the loss the bill of materials plans with, so the plan buys parts with the loss in them.
    </Empty></Panel>;
  }
  const off = rows.filter((y) => y.change);
  return (
    <div className="stack">
      <Panel flush title="Parts used against the bill of materials" actions={off.length > 0 && !viewer && (
        <button className="btn" onClick={() => off.forEach(put)}>Put every measured loss in its bill of materials</button>)}>
        <div className="table-wrap" style={{ maxHeight: 520 }}>
          <table className="t">
            <thead><tr><th>Made</th><th>At</th><th>Part</th><th className="num">Orders</th><th className="num">Good made</th>
              <th className="num">Planned</th><th className="num">Used</th><th className="num">Loss planned</th><th className="num">Loss measured</th><th /></tr></thead>
            <tbody>
              {rows.map((y) => {
                const now = (ds.production_sources ?? []).find((p) => p.id === y.source)?.components?.find((c) => c.product === y.part)?.scrap ?? y.scrap_now;
                const done = Math.abs(now - y.scrap_measured) < 0.005;
                return (
                  <tr key={`${y.source}|${y.part}`}>
                    <td><Prod id={y.product} /> <span className="faint">{y.source}</span></td><td><Loc id={y.location} /></td><td><Prod id={y.part} /></td>
                    <td className="num">{y.orders}</td><td className="num">{qty(y.made)}</td><td className="num">{qty(y.planned)}</td><td className="num">{qty(y.used)}</td>
                    <td className="num">{pct(now, 1)}</td>
                    <td className="num">{y.change && !done ? <Badge sev={y.scrap_measured > now ? "warning" : "info"}>{pct(y.scrap_measured, 1)}</Badge> : pct(y.scrap_measured, 1)}</td>
                    <td>{y.change && !done && !viewer && <button className="btn sm" title={`Set ${nm.prod(y.part)}'s loss in ${y.source} to ${pct(y.scrap_measured, 1)}`}
                      onClick={() => put(y)}>Use {pct(y.scrap_measured, 1)}</button>}
                      {done && y.change && <span className="faint">in the bill of materials</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      <Reading formula="Loss measured = 1 − (what the bill of materials needs before the part's loss ÷ what was used), over every order posted with actual usage. Backflushed orders repeat the bill of materials and are left out."
        soWhat="A part used above its bill of materials runs below zero every week (raw milk, R17). With the measured loss in the bill of materials, the plan buys and reserves the part with the loss in it." />
    </div>
  );
}
