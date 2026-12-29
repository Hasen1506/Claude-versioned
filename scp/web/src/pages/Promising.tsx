import { useEffect, useMemo, useState } from "react";
import { useDraft, forgetDrafts } from "../lib/draft";
import { api } from "../api/client";
import type { AtpNode, CtpStep, Dataset, DemandRecord, OrderPromise, PromiseResult, ScheduleLine, SubstituteOffer, WhyStep } from "../api/types";
import { BucketChart } from "../components/charts";
import {
  Badge, CardTable, cols, Edits, Empty, Panel, Provenance, Reading, RunButton, SectionBand, SolverIO, StageHeader, StaleMark, StatTile, Tabs, Term, type Severity, useTooltip, PickRow } from "../components/ui";
import { Kept } from "../components/SaveStatus";
import { addDays, day, humanize, money, pct, plural, qty, unitMoney } from "../lib/format";
import { Loc, Prod, namesOf, useNames } from "../lib/names";
import { takenBack } from "../lib/movements";
import { checkBlocked, orderProblems, orderWarnings } from "../lib/orderchecks";
import { highEnd, safeWords } from "../lib/safe";
import { Breaks } from "../components/Breaks";
import { go, href } from "../lib/router";
import { CUSTOMER_GROUPS } from "../../../../server/engine/promise/groups";
import { enumOptionLabel, SchemaForm, type Obj } from "../schema/SchemaForm";
import { isStale, store, useFreshResult, useReadOnly, useStore } from "../state/store";

type View = "orders" | "atp" | "simulate" | "bop" | "allocations" | "settings";

// The last BOP simulation, kept across tab switches with the dataset revision it was run on.
let bopRun: { rev: number; res: PromiseResult } | null = null;

const STATUS: Record<OrderPromise["status"], [Severity, string]> = {
  on_time: ["ok", "on time"], late: ["warning", "late"], partial: ["warning", "partial"], unconfirmed: ["error", "unconfirmed"],
};
const CHANGE: Record<OrderPromise["change"], Severity | undefined> = {
  new: "info", kept: undefined, gained: "ok", lost: "error", changed: "info", unchanged: undefined,
};

export function Promising({ route }: { route: string[] }) {
  const run = useStore((s) => s.runs.promise);
  useFreshResult("promise");
  const res = run.data;
  const ds = useStore((s) => s.dataset)!;
  const stale = useStore((s) => isStale(s, "promise"));
  const blocking = useStore((s) => s.validation?.blocking ?? false);
  const view = ((route[1] as View) || "orders") as View;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const commitPromises = async (mode: "entry" | "bop") => {
    const epoch = store.getLoadEpoch();
    setBusy(true);
    setErr(null);
    try {
      const out = await api.promiseCommit(ds, mode);
      if (store.getLoadEpoch() !== epoch) return;
      store.replace(out.dataset, ds);
      if (!store.put("promise", out.result, store.get().revision, epoch)) return;
      if (mode === "bop") bopRun = null;
      setNote(`${out.dataset.confirmations?.length ?? 0} schedule lines committed for ${out.result.kpis.orders} orders. ` +
        "Later checks treat them as promised supply; undo reverts the commit.");
    } catch (e) {
      if (store.getLoadEpoch() === epoch) setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const head = (
    <StageHeader title="Promise dates" kicker="What you can promise each customer order, how much, from where and when. Check a new order before you accept it."
      how={<>Each order is checked against <Term t="ATP" /> (stock and incoming supply not yet promised), in priority order, with its
        delivery rules, product allocations and alternative shipping locations. What stock can't cover is checked for <Term t="CTP" />:
        could it be moved, made or bought in time? Beyond the <Term t="RLT">replenishment lead time</Term> what is bought can be promised without one; what is made on machines with limited hours still needs those hours.
        {" "}<Term t="BOP" /> re-decides who gets scarce stock after a shortage.</>}
      answer={res?.kpis && (res.kpis.orders ? <>{res.kpis.on_time_orders === res.kpis.orders ? "All" : res.kpis.on_time_orders} of {plural(res.kpis.orders, "customer order")} can
        ship in full on the date asked.{res.kpis.unconfirmed_qty > 0.5 && <> {qty(Math.round(res.kpis.unconfirmed_qty))} units{res.kpis.value_unconfirmed > 0.5 && !res.kpis.unpriced_unconfirmed
          ? <> worth {money(res.kpis.value_unconfirmed, res.currency)}</> : null} can't be confirmed yet.</>}
        {res.kpis.at_risk_orders > 0 && <> {plural(res.kpis.at_risk_orders, "earlier promise")} {res.kpis.at_risk_orders === 1 ? "is" : "are"} now at risk.</>}</> : <>There are no open customer orders.</>)}
      right={<>
      {res && <Provenance kind="solved" at={run.at} stale={stale} />}
      {res?.ok && <Edits><button className="btn" onClick={() => commitPromises("entry")} disabled={busy || stale}
        title={stale ? "Recalculate first" : "Saves every promised date and quantity on the orders in your data, so later checks keep them. Undo reverts it."}>Save these promised dates</button></Edits>}
      <RunButton running={run.running} has={!!res} onClick={() => store.run("promise")} disabled={blocking} /></>} />
  );
  const body = (children: React.ReactNode) => <div>{head}<div className="content">{children}</div></div>;
  const banners = <>
    {note && <div className="banner info"><Kept>Saved</Kept><span>{note}</span><span className="spacer" />
      <a className="btn sm" href={href("data", "confirmations")}>View the promises</a>
      <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setNote(null)}>✕</button></div>}
    {err && <div className="banner error" role="alert"><Badge sev="error">Not saved</Badge>{err}</div>}
    {done && <div className="banner info" role="status"><Kept>Saved</Kept><span>{done}</span><span className="spacer" />
      <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setDone(null)}>✕</button></div>}
  </>;
  if (view === "settings") return body(<><Nav view={view} res={res} /><SettingsView ds={ds} /></>);
  if (view === "simulate") return body(<><Nav view={view} res={res} /><Simulate ds={ds} onDone={setDone} /></>);
  if (view === "bop") return body(<>{banners}<Nav view={view} res={res} /><Bop ds={ds} busy={busy} onCommit={() => commitPromises("bop")} /></>);
  if (run.error) return body(<div className="banner error" role="alert"><Badge sev="error">Check failed</Badge>{run.error}</div>);
  if (!res) {
    return body(<>
      {banners}
      <SolverIO answers="For every open sales order: how much can be confirmed on the requested date, the dates of the rest, from which place, and what the date rests on."
        from="Stock, orders on the way, planned orders, what production needs, earlier promises, shares per customer, routes and free machine hours."
        feeds="The promised dates once saved, sharing out scarce stock, and the service figures." />
      <div style={{ height: 14 }} />
      <Panel><Empty title={blocking ? "Fix the errors in your data first" : "Not checked yet"}>
        {blocking ? <a className="btn" href={href("readiness")}>See the errors</a>
          : <p>Check the {ds.demand?.filter((d) => d.kind === "sales_order").length ?? 0} open sales orders against the supply picture.</p>}
      </Empty></Panel></>);
  }
  if (!res.ok) {
    return body(<div className="banner error"><Badge sev="error">Not checked</Badge>
      The dataset has blocking readiness issues. <a href={href("readiness")}>Review them</a>.</div>);
  }
  return body(<>
    {banners}
    {stale && <StaleMark what="availability check" onRerun={() => store.run("promise")} busy={run.running} />}
    {res.kpis.at_risk_orders > 0 && (
      <div className="banner error"><Badge sev="error">{res.kpis.at_risk_orders} promises at risk</Badge>
        <span>More was promised than there will be. Decide who keeps what.</span>
        <span className="spacer" /><a className="btn sm" href={href("promise", "bop")}>Share out scarce stock</a></div>
    )}
    <Nav view={view} res={res} />
    {view === "orders" && <Orders res={res} sel={route[2]} ds={ds} onDone={setDone} />}
    {view === "atp" && <Atp res={res} sel={route[2]} />}
    {view === "allocations" && <Allocations res={res} />}
  </>);
}

function Nav({ view, res }: { view: View; res: PromiseResult | null }) {
  return (
    <Tabs<View> value={view} onChange={(v) => go("promise", v)} tabs={[
      { id: "orders", label: "Sales orders", count: res?.orders.length },
      { id: "atp", label: "Free to promise", count: res?.nodes.length },
      { id: "simulate", label: "New order" },
      { id: "bop", label: "Share out scarce stock" },
      { id: "allocations", label: "Allocations", count: res?.allocations.length },
      { id: "settings", label: "Rules" },
    ]} />
  );
}

// ------------------------------------------------------------------------------------------------
function LineChip({ l }: { l: ScheduleLine }) {
  const from = useNames().loc(l.ship_from);
  return (
    <span className="chip" title={l.goods_issue ? `there to pick ${day(l.ship_date)} at ${from} · leaves ${day(l.goods_issue)} · delivers ${day(l.date)}`
      : `ships ${day(l.ship_date)} from ${from} · delivers ${day(l.date)}`}>
      <b>{qty(l.qty)}</b>&nbsp;{day(l.date)}&nbsp;<span className="faint">{from}</span>
      {l.method !== "atp" && <>&nbsp;<Badge sev={l.method === "ctp" ? "info" : "warning"}>{l.method === "ctp" ? "needs new supply" : "usual lead time"}</Badge></>}
      {!l.on_time && <>&nbsp;<span style={{ color: "var(--warning-text)" }}>late</span></>}
    </span>
  );
}

function Kpis({ res }: { res: PromiseResult }) {
  const k = res.kpis;
  return (
    <div className="grid-auto">
      <StatTile label="Orders on time" value={`${k.on_time_orders} / ${k.orders}`} sub={`${pct(k.qty ? k.on_time_qty / k.qty : 1)} of the quantity on the requested date`} tone={k.on_time_orders < k.orders ? "hl" : undefined} />
      <StatTile label="Promised" value={pct(k.qty ? k.confirmed_qty / k.qty : 1)} sub={`${qty(k.confirmed_qty)} of ${qty(k.qty)} units`} />
      <StatTile label="Not promised" value={qty(k.unconfirmed_qty)} sub={k.unpriced_unconfirmed && !k.value_unconfirmed ? "units waiting (no prices entered)"
        : `${money(k.value_unconfirmed, res.currency)} of sales waiting${k.unpriced_unconfirmed ? `, plus ${plural(k.unpriced_unconfirmed, "order")} without a price` : ""}`} />
      <StatTile label="On the usual lead time" value={qty(k.rlt_lines)} sub="lines promised with nothing ordered for them yet" />
      <StatTile label="From new supply" value={qty(k.ctp_lines)} sub="lines that need something made or bought first" />
      <StatTile label="From another place" value={qty(k.alternative_lines)} sub="lines shipped from a second choice" />
    </div>
  );
}

function Orders({ res, sel, ds, onDone }: { res: PromiseResult; sel?: string; ds: Dataset; onDone: (m: string) => void }) {
  const n = useNames();
  const [filter, setFilter] = useState<"all" | "issues">("all");
  const rows = res.orders.filter((o) => filter === "all" || o.status !== "on_time" || o.at_risk);
  const cur = res.orders.find((o) => o.order === sel);
  useEffect(() => {
    if (!sel) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") go("promise", "orders");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sel]);
  return (
    <div className="stack">
      <Kpis res={res} />
      <Panel flush title="Open sales orders, oldest first" actions={
        <div className="row">
          <div className="seg" role="group" aria-label="Orders shown">
            <button className={filter === "all" ? "on" : ""} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>All</button>
            <button className={filter === "issues" ? "on" : ""} aria-pressed={filter === "issues"} onClick={() => setFilter("issues")}>Not on time</button>
          </div>
          <a className="btn sm accent" href={href("promise", "simulate")}>New order</a>
        </div>}>
        <div className="table-wrap" style={{ maxHeight: 560 }}>
          <CardTable label="Open sales orders">
            <thead><tr><th>Order</th><th>Customer</th><th>Product</th><th className="num">Priority</th><th className="num">Qty</th><th>Requested</th>
              <th>Status</th><th>Promised</th><th className="num">Value</th></tr></thead>
            <tbody>
              {rows.map((o) => {
                const [sev, label] = STATUS[o.status];
                return (
                  <PickRow key={o.order} selected={o.order === sel} onPick={() => go("promise", "orders", o.order === sel ? undefined : o.order)}>
                    <td><b>{o.order}</b>{refOf(ds, o.order) && <div className="faint small">{refOf(ds, o.order)}</div>}
                      {o.complete_delivery && <div className="faint small">all in one delivery</div>}</td>
                    <td title={o.location}>{n.loc(o.location)}</td><td title={o.product}>{n.prod(o.product)}</td><td className="num">{o.priority}</td><td className="num">{qty(o.qty)}</td>
                    <td>{day(o.requested)}</td>
                    <td><Badge sev={sev}>{label}</Badge> {o.at_risk && <Badge sev="error">at risk</Badge>}
                      {CHANGE[o.change] && o.change !== "new" && <> <Badge sev={CHANGE[o.change]}>{o.change}</Badge></>}
                      {o.substitutes.length > 0 && <div className="small" title="A substitute product is free on the date asked: open the order to ship it instead">
                        substitute: {o.substitutes.map((x) => `${qty(x.qty)} ${n.prod(x.product)}`).join(", ")}</div>}
                      {subFor(ds, o.order) && <div className="faint small">in place of {subFor(ds, o.order)}</div>}
                      {o.shipped > 1e-6 && <div className="faint small" title="Recorded as shipped (Selling shows it delivered). The plan still counts it as open until you start a new week, which books it.">
                        {o.shipped >= o.qty - 1e-6 ? "shipped" : `${qty(o.shipped)} shipped`} · booked at the next week start</div>}</td>
                    <td><div className="chips">{o.lines.map((l, i) => <LineChip key={i} l={l} />)}
                      {o.unconfirmed > 1e-6 && <span className="chip" style={{ borderColor: "var(--critical)" }}><b>{qty(o.unconfirmed)}</b>&nbsp;open</span>}</div></td>
                    <td className="num">{o.value === null || o.value === undefined ? <span className="faint">no price</span> : money(o.value, res.currency)}</td>
                  </PickRow>
                );
              })}
            </tbody>
          </CardTable>
        </div>
      </Panel>
      {sel && !cur && <Panel><Empty title={`${sel} is not open`}>It was delivered or cancelled: see <a href={href("execution", "orders")}>Stock & actuals → Goods in & out</a>.</Empty></Panel>}
      {cur && (
        <div
          className="md-drawer-backdrop"
          onClick={() => go("promise", "orders")}
          data-testid="promise-order-drawer"
          role="dialog"
          aria-modal="true"
          aria-label={`Order ${cur.order} promise details`}
        >
          <aside className="md-drawer md-drawer-wide" onClick={(e) => e.stopPropagation()}>
            <div className="md-drawer-inner">
              <div className="md-drawer-head">
                <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                  <div className="small faint">Sales order promise detail</div>
                  <h2 style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {cur.order} · {qty(cur.qty)} {n.prod(cur.product)}
                  </h2>
                  <div className="small muted">
                    Customer: <b>{n.loc(cur.location)}</b> · Requested {day(cur.requested)}
                  </div>
                </div>
                <button type="button" className="btn sm ghost" onClick={() => go("promise", "orders")} aria-label="Close order details">
                  ✕ Close
                </button>
              </div>
              <div className="md-drawer-body">
                <OrderCard o={cur} currency={res.currency} actions={<OrderActions o={cur} ds={ds} currency={res.currency} onDone={onDone} />} sooner={<Sooner key={cur.order} o={cur} ds={ds} onDone={onDone} />} embedded />
              </div>
            </div>
          </aside>
        </div>
      )}
      <Reading formula="Free to promise on a day = the least of what is left, on that day and every later one, after all supply in and all promises out. So a new promise never takes stock that an earlier promise needs later. After the usual lead time bought goods can be promised without an order for them, unless the rules say otherwise; goods made on machines with limited hours need the hours too."
        soWhat="Save the promised dates and every later check is measured against them. When there is not enough, Share out scarce stock decides who waits." />
    </div>
  );
}

function OrderCard({ o, currency, actions, sooner, embedded = false }: { o: OrderPromise; currency: string; actions?: React.ReactNode; sooner?: React.ReactNode; embedded?: boolean }) {
  const n = useNames();
  const inner = (
    <div className="stack" style={{ gap: 12 }}>
      {actions}
      <div className="grid-auto">
        <StatTile label="On time" value={qty(o.on_time)} sub={pct(o.qty ? o.on_time / o.qty : 0)} />
        <StatTile label="Promised" value={qty(o.confirmed)} sub={o.unconfirmed > 1e-6 ? `${qty(o.unconfirmed)} still open` : "In full"} />
        <StatTile label="Order value" value={o.value === null || o.value === undefined ? "—" : money(o.value, currency)}
          sub={o.price === null || o.price === undefined ? `no selling price · priority ${o.priority}` : `${unitMoney(o.price, currency)} a unit · priority ${o.priority}`} />
        {o.allocation_capped > 0 && <StatTile label="Held back by allocation" value={qty(o.allocation_capped)} sub="on the requested date" />}
      </div>
      {o.reason && <div className={`banner ${canGoSooner(o) ? "info" : "warning"}`}><Badge sev={canGoSooner(o) ? "info" : "warning"}>{canGoSooner(o) ? "Can go sooner" : "Why not"}</Badge><span>{humanize(o.reason)}</span>{canGoSooner(o) && sooner}</div>}
      {o.at_risk && <div className="banner error"><Badge sev="error">At risk</Badge>There is no longer enough for what was promised: share out the scarce stock to promise it again.</div>}
      {!actions && o.substitutes.map((x) => <div key={x.product} className="banner info" role="note" aria-label="Substitute">
        <Badge sev="info">Substitute</Badge><Offer o={o} x={x} currency={currency} /> Take the order, then ship it as the substitute from the order.</div>)}
      <div className="table-wrap">
        <table className="t nowrap">
          <thead><tr><th>Ships from</th>{o.lines.some((l) => l.goods_issue) ? <><th>There to pick</th><th>Leaves</th></> : <th>Ship date</th>}<th>Delivery</th><th className="num">Qty</th><th>Rests on</th><th>On time</th></tr></thead>
          <tbody>
            {o.lines.map((l, i) => (
              <tr key={i}><td><Loc id={l.ship_from} /></td><td>{day(l.ship_date)}</td>{o.lines.some((x) => x.goods_issue) && <td>{day(l.goods_issue ?? l.ship_date)}</td>}<td>{day(l.date)}</td><td className="num">{qty(l.qty)}</td>
                <td>{l.method === "atp" ? "Stock or supply on the way" : l.method === "rlt" ? <Badge sev="warning">After the usual lead time</Badge> : <Badge sev="info">To be made, moved or bought</Badge>}</td>
                <td>{l.on_time ? <Badge sev="ok">yes</Badge> : <Badge sev="warning">late</Badge>}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      {o.why.length > 0 && <WhyDate steps={o.why} />}
      {o.previous.length > 0 && <p className="faint small">Promised before: {o.previous.map((l) => `${qty(l.qty)} on ${day(l.date)} from ${n.loc(l.ship_from)}`).join(" · ")}</p>}
      {o.ctp.length > 0 && <><SectionBand step="CTP" title="How the new supply gets there" /><CtpTimeline steps={o.ctp} /></>}
    </div>
  );
  if (embedded) return inner;
  return (
    <Panel title={`${o.order}: ${qty(o.qty)} ${n.prod(o.product)} for ${n.loc(o.location)}, asked for ${day(o.requested)}`}
      actions={actions ? <button className="btn sm ghost" onClick={() => go("promise", "orders")}>Close</button> : undefined}>
      {inner}
    </Panel>
  );
}

const canGoSooner = (o: OrderPromise) => o.change === "kept" && !o.at_risk && !!o.reason;
/** Moves this order's promise to the day the plan has its goods. The server works it out first: the button is there only when nobody else gets later, and says so when somebody would. */
function Sooner({ o, ds, onDone }: { o: OrderPromise; ds: Dataset; onDone: (m: string) => void }) {
  const ro = useReadOnly(), n = useNames(), skip = useStore((s) => isStale(s, "promise")) || ro;
  const [out, setOut] = useState<{ from: Dataset; got: Awaited<ReturnType<typeof api.salesOrder>> | null; no: string | null } | null>(null);
  useEffect(() => {
    if (skip) return;
    let on = true;
    api.salesOrder(ds, "sooner", { id: o.order }).then((got) => on && setOut({ from: ds, got, no: null }), (e) => on && setOut({ from: ds, got: null, no: String(e).replace(/^\w*Error:\s*/, "") }));
    return () => { on = false; };
  }, [ds, o.order, skip]);
  if (skip) return null;
  if (out?.from !== ds) return <span className="faint small" role="status">Checking whether another order would get later…</span>;
  if (!out.got) return <span className="small">{humanize(n.text(out.no ?? ""))}</span>;
  const { dataset, report } = out.got, last = (report.promise?.lines ?? []).reduce((m, l) => (l.date > m ? l.date : m), "");
  return <button className="btn sm accent" title="Only this order's promise moves. No other order gets later. Undo reverts it." onClick={() => {
    store.replace(dataset, ds);
    onDone(humanize(namesOf(dataset).text(report.message)));
    void store.run("promise");
  }}>Promise it for {day(last)}</button>;
}

/** A substitute's offer in words: how many of it are free on the date asked, and at what price. */
function Offer({ o, x, currency }: { o: OrderPromise; x: SubstituteOffer; currency: string }) {
  const n = useNames();
  const short = o.qty - o.on_time;
  return <>{n.prod(x.product)} can ship {qty(x.qty)} of the {qty(short)} not on time, on the date asked, from {x.ship_from.map((l) => n.loc(l)).join(" and ")}
    {x.price !== null && x.price !== undefined && <>, at the ordered {unitMoney(x.price, currency)} a unit{x.own_price !== null && x.own_price !== undefined && x.own_price !== x.price && <> (its own price is {unitMoney(x.own_price, currency)})</>}</>}.
    {x.note && <span className="faint"> {x.note}.</span>}</>;
}

/** "Why this date": the chain behind the latest confirmed date, earliest first. */
function WhyDate({ steps }: { steps: WhyStep[] }) {
  const n = useNames();
  const say = (w: WhyStep): React.ReactNode => {
    switch (w.kind) {
      case "asked": return <>Confirmed for the date the customer asked</>;
      case "stock": return <>{qty(w.qty)} {n.prod(w.product)} in stock at {n.loc(w.location)}{w.note.endsWith("held for this order") && ", held for this order"}</>;
      case "receipt": return <>Firm receipt <b>{w.ref}</b> brings {qty(w.qty)} to {n.loc(w.location)}{w.note.endsWith("held for this order") && ", held for this order"}</>;
      case "component": return w.date ? <><b>{n.prod(w.product)}</b> is all there at {n.loc(w.location)}: <b>{w.ref}</b> waits for it</>
        : <><b>{n.prod(w.product)}</b> is not covered yet: <b>{w.ref}</b> waits for it until more is bought or made</>;
      case "planned": return <>Planned order <b>{w.ref}</b> ready with {qty(w.qty)} {n.prod(w.product)} at {n.loc(w.location)}</>;
      case "ctp": return <>{n.text(w.note)}</>;
      case "rlt": return <>Beyond the replenishment lead time of {w.qty} days: supply can be arranged by then</>;
      case "handling": return <>Leaves {n.loc(w.location)}: picking, packing and loading take {qty(w.qty)} working {w.qty === 1 ? "day" : "days"} once the goods are there</>;
      case "ship": return <>Delivered from {n.loc(w.location)} over {w.ref}</>;
    }
  };
  return <div className="why-date" style={{ marginTop: 12 }}>
    <SectionBand step="Why" title="Why this date" />
    <ol className="stack small" style={{ gap: 4, margin: 0, paddingLeft: 20 }} aria-label="Why this date">
      {steps.map((w, i) => <li key={i}><span className="mono">{w.date ? day(w.date) : "not yet"}</span> · {say(w)}</li>)}
    </ol>
  </div>;
}

// ------------------------------------------------------------------------------------------------
const STEP_COLOR: Record<CtpStep["kind"], string> = {
  stock: "var(--series-3)", component: "var(--series-5)", buy: "var(--series-2)", capacity: "var(--series-4)",
  make: "var(--series-1)", transfer: "var(--series-7)",
};

/** CTP chain as a small Gantt: each step's window, earliest at the top. */
function CtpTimeline({ steps }: { steps: CtpStep[] }) {
  const tip = useTooltip();
  const t = (d: string) => Date.parse(d + "T00:00:00Z") / 86400_000;
  const starts = steps.map((s) => t(s.start ?? s.end!));
  const ends = steps.map((s) => t(s.end ?? s.start!));
  const lo = Math.min(...starts), hi = Math.max(...ends, lo + 1);
  const W = 900, L = 230, R = 20, RH = 24, TOP = 22;
  const x = (v: number) => L + ((v - lo) / (hi - lo)) * (W - L - R);
  const H = TOP + steps.length * RH + 10;
  const ticks = Array.from({ length: Math.min(8, Math.round(hi - lo) + 1) }, (_, k) => lo + ((hi - lo) * k) / Math.max(1, Math.min(7, Math.round(hi - lo))));
  return (
    <div>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="What has to happen first">
        {ticks.map((v) => <g key={v}><line x1={x(v)} x2={x(v)} y1={TOP - 4} y2={H} className="gridline" />
          <text x={x(v) + 3} y={TOP - 8}>{new Date(v * 86400_000).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" })}</text></g>)}
        {steps.map((s, i) => {
          const y = TOP + i * RH + 4;
          const a = x(starts[i]), b = x(ends[i]);
          return (
            <g key={i} onMouseMove={(e) => tip.show(e, <div><b>{s.kind}</b> · {s.product} at {s.location}<div className="small">{qty(s.qty)} {s.kind === "capacity" ? "h" : "units"} · {s.note}</div>
              <div className="small">{s.start ?? "—"} → {s.end ?? "—"}</div></div>)} onMouseLeave={tip.hide}>
              <text x={8} y={y + 12}>{s.kind} · {s.product}</text>
              {b - a < 3 ? <circle cx={a} cy={y + 8} r={5} fill={STEP_COLOR[s.kind]} stroke="var(--surface)" strokeWidth={2} />
                : <rect x={a} y={y} width={b - a} height={16} rx={2} fill={STEP_COLOR[s.kind]} stroke="var(--surface)" strokeWidth={1} />}
            </g>
          );
        })}
      </svg>
      {tip.node}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
const WINDOWS: [string, number][] = [["4 weeks", 28], ["8 weeks", 56], ["Horizon", 400]];

function Atp({ res, sel }: { res: PromiseResult; sel?: string }) {
  const nm = useNames();
  const key = (n: AtpNode) => `${n.location}|${n.product}`;
  const cur = res.nodes.find((n) => key(n) === sel) ?? res.nodes[0];
  const [win, setWin] = useState(56);
  if (!cur) return <Panel><Empty title="No shipping locations">Sales orders need a lane from a stocking location.</Empty></Panel>;
  const n = Math.min(win, cur.dates.length);
  const labels = cur.dates.slice(0, n).map((d) => day(d).slice(0, 6));
  const moves = cur.dates.map((d, i) => ({ d, i })).filter(({ i }) => i < n && (cur.receipts[i] > 1e-6 || cur.other_demand[i] > 1e-6 || cur.promised[i] > 1e-6));
  return (
    <div className="split" style={cols("minmax(220px, 280px) minmax(0, 1fr)")}>
      <Panel flush title="Products at places">
        <div className="table-wrap">
          <table className="t">
            <tbody>
              {res.nodes.map((x) => (
                <PickRow key={key(x)} selected={key(x) === key(cur)} onPick={() => go("promise", "atp", key(x))}>
                  <td><b><Prod id={x.product} /></b><div className="faint small"><Loc id={x.location} /></div></td>
                  <td className="num">{x.shortage_date ? <Badge sev="error">short</Badge> : <span className="muted">{qty(x.available[0] ?? 0)}</span>}</td>
                </PickRow>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <div className="stack">
        <Panel title={`${nm.prod(cur.product)} at ${nm.loc(cur.location)}`} actions={<div className="row">
          {WINDOWS.map(([l, w]) => <button key={l} className={`btn sm ${win === w ? "primary" : ""}`} onClick={() => setWin(w)}>{l}</button>)}</div>}>
          <BucketChart labels={labels} height={260} series={[
            { name: "Coming in", color: "var(--series-2)", values: cur.receipts.slice(0, n), kind: "column" },
            { name: "Promised to orders", color: "var(--series-4)", values: cur.promised.slice(0, n), kind: "column" },
            { name: "Stock if nothing more is promised", color: "var(--series-1)", values: cur.cumulative.slice(0, n), kind: "step" },
            { name: "Free to promise", color: "var(--series-3)", values: cur.available.slice(0, n), kind: "step", dash: true },
          ]} divider={cur.rlt_days !== null && cur.rlt_days < n ? cur.rlt_days : undefined} dividerLabel="Usual lead time" />
          <p className="faint small" style={{ marginBottom: 0 }}>On hand {qty(cur.on_hand)} · usual lead time {cur.rlt_days === null ? "not used" : `${cur.rlt_days} days`}
            {cur.shortage_date && <> · <b style={{ color: "var(--critical)" }}>promises exceed supply by {qty(cur.shortage_qty)} from {day(cur.shortage_date)}</b></>}</p>
        </Panel>
        <Panel flush title="What comes in and what is promised">
          <div className="table-wrap" style={{ maxHeight: 360 }}>
            <CardTable label="What comes in and what is promised">
              <thead><tr><th>Date</th><th className="num">Coming in</th><th className="num">Needed inside</th><th className="num">Promised</th>
                <th className="num">Running total</th><th className="num">Free to promise</th></tr></thead>
              <tbody>
                {moves.map(({ d, i }) => (
                  <tr key={d}><td>{day(d)}</td><td className="num">{cur.receipts[i] ? qty(cur.receipts[i]) : ""}</td>
                    <td className="num">{cur.other_demand[i] ? qty(cur.other_demand[i]) : ""}</td><td className="num">{cur.promised[i] ? qty(cur.promised[i]) : ""}</td>
                    <td className="num">{qty(cur.cumulative[i])}</td><td className="num">{cur.available[i] === null ? "∞" : qty(cur.available[i])}</td></tr>
                ))}
              </tbody>
            </CardTable>
          </div>
        </Panel>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
/** The customer's own order number on a sales order, if any. */
function refOf(ds: Dataset, id: string): string {
  return ds.demand?.find((d) => d.id === id && d.kind === "sales_order")?.customer_ref ?? "";
}

/** Places an order can come from: customers first, then places that sell directly. */
function orderPlaces(ds: Dataset) {
  const order = ["customer", "store", "dc", "warehouse", "plant"];
  return (ds.locations ?? []).filter((l) => order.includes(l.type)).sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
}

const TYPE_WORD: Record<string, string> = { customer: "", store: "store", dc: "distribution centre", warehouse: "warehouse", plant: "plant" };

/** Stocking places a delivery can leave from. */
function shipPlaces(ds: Dataset) {
  return (ds.locations ?? []).filter((l) => ["plant", "dc", "warehouse", "store"].includes(l.type));
}

function subFor(ds: Dataset, order: string): string | null {
  return ds.demand?.find((d) => d.id === order && d.kind === "sales_order")?.substitute_for ?? null;
}

function listPrice(ds: Dataset, location: string, product: string): number | null {
  const cp = (ds.customer_prices ?? []).find((c) => c.customer === location && c.product === product);
  if (cp) return cp.price;
  return ds.products?.find((p) => p.id === product)?.price ?? null;
}

function OrderActions({ o, ds, currency, onDone }: { o: OrderPromise; ds: Dataset; currency: string; onDone: (m: string) => void }) {
  const rec = ds.demand?.find((d) => d.id === o.order && d.kind === "sales_order");
  const n = useNames();
  const [mode, setMode] = useState<null | "change" | "deliver" | "cancel">(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const back = takenBack(ds.movements ?? undefined), done = (ds.movements ?? []).filter((m) => m.type === "sale" && m.reference === o.order && !back.has(m.id)).reduce((a, m) => a + m.qty, 0);
  const ordered = rec ? rec.ordered_qty ?? rec.qty : o.qty;
  const open = Math.max(0, ordered - done);
  const list = listPrice(ds, o.location, o.product);
  const [ch, setCh] = useState({ qty: ordered, date: rec?.date ?? o.requested, priority: rec?.priority ?? o.priority,
    price: rec?.price ?? null as number | null, complete_delivery: !!rec?.complete_delivery, customer_ref: rec?.customer_ref ?? "" });
  const [dl, setDl] = useState({ qty: open, date: ds.settings.planning_start, final: false, from: o.lines[0]?.ship_from ?? "" });
  const [reason, setReason] = useState("");
  if (!rec) return null;
  const act = async (f: () => Promise<{ dataset: Dataset; report: { message: string } }>) => {
    setBusy(true);
    setErr(null);
    try {
      const out = await f();
      store.replace(out.dataset, ds);
      onDone(namesOf(out.dataset).text(out.report.message));
      setMode(null);
      void store.run("promise");
    } catch (e) {
      setErr(String(e).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };
  const tab = (m: typeof mode, label: string) => (
    <Edits><button className={`btn sm ${mode === m ? "primary" : ""}`} aria-pressed={mode === m} onClick={() => { setErr(null); setMode(mode === m ? null : m); }}>{label}</button></Edits>);
  return (
    <div className="stack" style={{ marginBottom: 12 }}>
      {o.substitutes.map((x) => <div key={x.product} className="banner info" role="group" aria-label={`Substitute ${n.prod(x.product)}`}>
        <Badge sev="info">Substitute</Badge><span><Offer o={o} x={x} currency={currency} /></span>
        <Edits><button className="btn sm accent" disabled={busy} onClick={() => act(() => api.salesOrder(ds, "substitute", { id: o.order, product: x.product, qty: x.qty }))}>
          Ship {qty(x.qty)} as {n.prod(x.product)}</button></Edits></div>)}
      <div className="row wrap">
        {tab("deliver", "Deliver")}{tab("change", "Change")}{tab("cancel", "Cancel")}
        <span className="faint small">{done > 0 ? `${qty(done)} of ${qty(ordered)} delivered · ` : ""}{rec.customer_ref ? `customer's number ${rec.customer_ref}` : ""}</span>
      </div>
      {mode === "deliver" && <div className="qrow" role="group" aria-label="Deliver">
        <label className="qf"><span className="qf-l">Quantity</span>
          <input className="input num" type="number" min={0} step="any" value={dl.qty} onChange={(e) => setDl({ ...dl, qty: Number(e.target.value) })} aria-label="Quantity to deliver" />
          <span className="qf-h">{qty(open)} still open</span></label>
        <label className="qf"><span className="qf-l">Ships from</span>
          <select className="select" value={dl.from} onChange={(e) => setDl({ ...dl, from: e.target.value })} aria-label="Ships from">
            <option value="">{o.lines[0] ? `Where it was promised (${n.loc(o.lines[0].ship_from)})` : "The customer's first route"}</option>
            {shipPlaces(ds).map((l) => <option key={l.id} value={l.id}>{l.name || l.id}</option>)}</select></label>
        <label className="qf"><span className="qf-l">Goods leave on</span>
          <input className="input" type="date" value={dl.date} onChange={(e) => setDl({ ...dl, date: e.target.value })} aria-label="Delivery date" /></label>
        <label className="row small"><input type="checkbox" checked={dl.final} onChange={(e) => setDl({ ...dl, final: e.target.checked })} />Last delivery (close the rest)</label>
        <button className="btn accent" disabled={busy || !(dl.qty > 0)} onClick={() => act(() => api.postActual(ds, "deliver",
          { order: o.order, qty: dl.qty, date: dl.date, final: dl.final, ship_from: dl.from || null }))}>Post the delivery</button>
      </div>}
      {mode === "change" && <div className="qrow" role="group" aria-label="Change the order">
        <label className="qf"><span className="qf-l">Ordered</span>
          <input className="input num" type="number" min={0} step="any" value={ch.qty} onChange={(e) => setCh({ ...ch, qty: Number(e.target.value) })} aria-label="Ordered quantity" />
          {done > 0 && <span className="qf-h">{qty(done)} already delivered</span>}</label>
        <label className="qf"><span className="qf-l">Wanted on</span>
          <input className="input" type="date" value={ch.date} onChange={(e) => setCh({ ...ch, date: e.target.value })} aria-label="Wanted on" /></label>
        <label className="qf"><span className="qf-l">Priority</span>
          <input className="input num" type="number" min={1} max={9} value={ch.priority} style={{ width: 70 }} onChange={(e) => setCh({ ...ch, priority: Number(e.target.value) })} aria-label="Priority" />
          <span className="qf-h">1 = first</span></label>
        <label className="qf"><span className="qf-l">Price a unit</span>
          <input className="input num" type="number" min={0} step="any" value={ch.price ?? ""} placeholder={list !== null ? String(list) : "no price"}
            onChange={(e) => setCh({ ...ch, price: e.target.value === "" ? null : Number(e.target.value) })} aria-label="Price a unit" />
          <span className="qf-h">{list !== null ? `empty = price list, ${unitMoney(list, currency)}` : "no price list for this customer"}</span></label>
        <label className="qf"><span className="qf-l">Customer's number</span>
          <input className="input" value={ch.customer_ref} maxLength={64} onChange={(e) => setCh({ ...ch, customer_ref: e.target.value })} aria-label="Customer's order number" /></label>
        <label className="row small"><input type="checkbox" checked={ch.complete_delivery} onChange={(e) => setCh({ ...ch, complete_delivery: e.target.checked })} />Complete delivery only</label>
        <button className="btn accent" disabled={busy || !(ch.qty > 0)} onClick={() => act(() => api.salesOrder(ds, "change", { id: o.order, changes: ch }))}>Save and promise again</button>
      </div>}
      {mode === "cancel" && <div className="qrow" role="group" aria-label="Cancel the order">
        <label className="qf" style={{ flex: 1 }}><span className="qf-l">Why (optional)</span>
          <input className="input" value={reason} maxLength={120} onChange={(e) => setReason(e.target.value)} placeholder="e.g. customer changed their mind" aria-label="Why" /></label>
        <button className="btn danger" disabled={busy} onClick={() => act(() => api.salesOrder(ds, "cancel", { id: o.order, reason }))}>
          {done > 0 ? `Cancel the ${qty(open)} still open` : "Cancel the order"}</button>
        <span className="faint small">{done > 0 ? "What was delivered stays on the order's record." : "Its promised stock goes back to other orders."} Undo reverses it.</span>
      </div>}
      {err && <div className="banner error" role="alert"><Badge sev="error">Not saved</Badge>{err}</div>}
    </div>
  );
}

function Simulate({ ds, onDone }: { ds: Dataset; onDone: (m: string) => void }) {
  const places = useMemo(() => orderPlaces(ds), [ds]);
  const products = useMemo(() => (ds.products ?? []).filter((p) => p.type === "FG" || p.type === "SFG"), [ds]);
  const start = ds.settings.planning_start;
  const [order, setOrder] = useDraft<DemandRecord>("promise.new.order", {
    location: places[0]?.id ?? "", product: products[0]?.id ?? "",
    date: addDays(start, 7), qty: 100, kind: "sales_order", priority: 5, complete_delivery: false, price: null, customer_ref: "",
  } as DemandRecord, (o) => places.some((p) => p.id === o.location) && products.some((p) => p.id === o.product));
  const [out, setOut] = useState<PromiseResult | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (patch: Partial<DemandRecord>) => setOrder((o) => ({ ...o, ...patch }));
  // ORDER-NEW-01/02: what is typed is kept as typed and checked here, never turned into another number (−50 into 50, an
  // empty priority into 0) nor sent for the engine to refuse; a quantity far above any order so far, or a date before
  // the plan starts, is taken only after a warning
  const [raw, setRaw] = useDraft("promise.new.raw", { qty: String(order.qty), priority: String(order.priority) });
  const problems = orderProblems(raw);
  const warnings = orderWarnings(ds, order, start);
  const key = JSON.stringify(order);
  const list = listPrice(ds, order.location, order.product);
  const nm = useNames();
  const ref = (order.customer_ref ?? "").trim();
  const twin = ref ? ds.demand?.find((d) => d.kind === "sales_order" && d.location === order.location && d.customer_ref === ref) : undefined;
  const check = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await api.promiseCheck(ds, order);
      const blocked = checkBlocked(res);
      if (blocked) setErr(namesOf(ds).text(blocked));
      else {
        setOut(res);
        setChecked(key);
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };
  const take = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.salesOrder(ds, "accept", { order });
      forgetDrafts("promise.new");
      store.replace(r.dataset, ds);
      onDone(namesOf(r.dataset).text(r.report.message));
      go("promise", "orders", r.report.order);
      void store.run("promise");
    } catch (e) {
      setErr(String(e).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };
  const c = out?.checked;
  const fresh = !!c && checked === key;
  return (
    <div className="split" style={cols("minmax(260px, 340px) minmax(0, 1fr)")}>
      <Panel title="New order">
        <div className="form">
          <label className="field"><span className="label">Customer</span>
            <select value={order.location} onChange={(e) => set({ location: e.target.value })} aria-label="Customer">
              {places.map((l) => <option key={l.id} value={l.id}>{l.name || l.id}{TYPE_WORD[l.type] ? ` (${TYPE_WORD[l.type]})` : ""}</option>)}</select></label>
          <label className="field"><span className="label">Product</span>
            <select value={order.product} onChange={(e) => set({ product: e.target.value })} aria-label="Product">
              {products.map((p) => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}</select></label>
          <label className="field"><span className="label">Quantity</span>
            <input type="number" min={0} value={raw.qty} aria-label="Quantity" aria-invalid={!!problems.qty}
              onChange={(e) => { setRaw((r) => ({ ...r, qty: e.target.value })); const n = Number(e.target.value); if (e.target.value.trim() !== "" && Number.isFinite(n) && n > 0) set({ qty: n }); }} />
            {problems.qty && <span className="small field-error" role="alert">{problems.qty}</span>}</label>
          <label className="field"><span className="label">Wanted on</span>
            <input type="date" value={order.date} onChange={(e) => set({ date: e.target.value })} aria-label="Wanted on" /></label>
          <label className="field"><span className="label">Price a unit</span>
            <input type="number" min={0} step="any" value={order.price ?? ""} placeholder={list !== null ? `${list} (price list)` : "no price"}
              onChange={(e) => set({ price: e.target.value === "" ? null : Number(e.target.value) })} aria-label="Price a unit" /></label>
          <label className="field"><span className="label">Customer's order number</span>
            <input value={order.customer_ref ?? ""} maxLength={64} onChange={(e) => set({ customer_ref: e.target.value })} aria-label="Customer's order number" /></label>
          {twin && <p className="small" role="status" style={{ color: "var(--warning-text)", margin: 0 }}>Already taken as {twin.id}: {qty(twin.qty)} {nm.prod(twin.product)} for {day(twin.date)}.
            Taking it again makes a second order.</p>}
          <label className="field"><span className="label">Priority (1 = first)</span>
            <input type="number" min={1} max={9} step={1} value={raw.priority} aria-label="Priority" aria-invalid={!!problems.priority}
              onChange={(e) => { setRaw((r) => ({ ...r, priority: e.target.value })); const n = Number(e.target.value); if (e.target.value.trim() !== "" && Number.isInteger(n) && n >= 1 && n <= 9) set({ priority: n }); }} />
            {problems.priority && <span className="small field-error" role="alert">{problems.priority}</span>}</label>
          {warnings.map((w) => <p key={w} className="small" role="status" style={{ color: "var(--warning-text)", margin: 0 }}>{w}</p>)}
          <label className="row small"><input type="checkbox" checked={!!order.complete_delivery} onChange={(e) => set({ complete_delivery: e.target.checked })} />Complete delivery only</label>
          <div className="row wrap">
            <button className="btn" onClick={check} disabled={busy || !order.qty || !order.location || !order.product || !!problems.qty || !!problems.priority}>{busy && !fresh ? "Checking…" : "Check availability"}</button>
            <Edits><button className="btn accent" onClick={take} disabled={busy || !fresh || !!problems.qty || !!problems.priority} title={fresh ? "Save it as a sales order with this promise" : "Check it first"}>Take this order</button></Edits>
          </div>
        </div>
        <p className="faint small">Checking saves nothing: it comes after every order already promised. <b>Take this order</b> saves it as a
          sales order with the promise shown, so later orders can't take its stock. An order of several lines, every line checked
          together before it is taken, or a quotation: <a href={href("selling", "new")}>Selling → New order or quotation</a>.</p>
      </Panel>
      <div className="stack">
        {err && <div className="banner error" role="alert"><Badge sev="error">Not taken</Badge>{err}</div>}
        {!c ? <Panel><Empty title="Enter an order and check it">The answer shows what can ship on the date asked, when the rest follows, and — when stock falls short — how
          new supply would get there in time.</Empty></Panel> : <>
          {!fresh && <div className="banner warning"><Badge sev="warning">Changed</Badge>The order changed since it was checked: check it again before taking it.</div>}
          <Breaks ds={ds} of={out!.breaks} />
          <div className="grid-auto">
            <StatTile label="Answer" value={STATUS[c.status][1]} sub={`${qty(c.on_time)} on ${day(c.requested)}`} tone={c.status === "on_time" ? undefined : "hl"} />
            <StatTile label="Promised" value={qty(c.confirmed)} sub={c.unconfirmed > 1e-6 ? `${qty(c.unconfirmed)} cannot be promised` : "full quantity"} />
            <StatTile label="Last delivery" value={c.lines.length ? day(c.lines[c.lines.length - 1].date) : "—"} sub={c.lines.length > 1 ? `${c.lines.length} schedule lines` : "one line"} />
            {c.allocation_capped > 0 && <StatTile label="Allocation withheld" value={qty(c.allocation_capped)} sub="on the requested date" />}
            {c.safe && <StatTile label={`High demand (${highEnd(ds)})`} value={c.safe.status === "on_time" ? "On time" : c.safe.date ? day(c.safe.date) : "—"}
              sub={c.safe.status === "on_time" ? "the date holds" : safeWords(c.safe, c.qty)} tone={c.safe.status === "on_time" ? undefined : "hl"} />}
          </div>
          {c.safe && <p className="small muted" style={{ margin: 0 }}>{c.safe.reserved > 1e-9
            ? <>The second answer first promises the {qty(c.safe.reserved)} more that other customers would order by {day(c.requested)} if they ordered at
              the high end of their forecast ({highEnd(ds)}). {c.safe.status === "on_time" ? "The date holds even then: it is safe to give." : "A date given from the first answer may cost an order later; the second is safe to give."}</>
            : <>No forecast is still to be ordered by {day(c.requested)}, so the date holds when demand runs high too.</>}</p>}
          <OrderCard o={c} currency={out!.currency} />
        </>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function Bop({ ds, busy, onCommit }: { ds: Dataset; busy: boolean; onCommit: () => void }) {
  const nm = useNames();
  const rev = useStore((s) => s.revision);
  const [, force] = useState(0);
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const cur = bopRun && bopRun.rev === rev ? bopRun.res : null;
  const own = ds.promising?.bop_segments ?? [];
  const segs = own.length ? own : CUSTOMER_GROUPS;
  const simulate = async () => {
    setRunning(true);
    setErr(null);
    try {
      bopRun = { rev, res: await api.bop(ds) };
      force((x) => x + 1);
    } catch (e) {
      setErr(String(e));
    } finally {
      setRunning(false);
    }
  };
  const out: Record<string, Severity | undefined> = { gained: "ok", lost: "error", changed: "info", unchanged: undefined };
  return (
    <div className="stack">
      <SolverIO answers="Who keeps, gains or loses a promised date when there is no longer enough for everyone."
        from="The dates promised so far, today's stock and open orders, and the customer groups below."
        feeds="New promised dates once you save them, and the list of customers to call." />
      <Panel title="Customer groups: who is served first when stock is scarce" actions={
        <div className="row"><a className="btn sm ghost" href={href("promise", "settings")}>{own.length ? "Change the groups" : "Make your own groups"}</a>
          <button className="btn sm accent" onClick={simulate} disabled={running}>{running ? "Working…" : "Re-decide who gets scarce stock"}</button></div>}>
        <ol className="group-list">
          {segs.map((s, i) => (
            <li key={i}><b>{s.name}</b> <span className="muted">{s.priorities?.length ? `priority ${s.priorities.join(", ")}` : "any priority"}{s.customers?.length ? ` · ${s.customers.map((c) => nm.loc(c)).join(", ")}` : ""}{s.products?.length ? ` · ${s.products.map((p) => nm.prod(p)).join(", ")}` : ""}</span> <Badge sev={s.strategy === "win" || s.strategy === "gain" ? "ok" : s.strategy === "lose" ? "error" : "info"}>{enumOptionLabel("strategy", s.strategy)}</Badge></li>
          ))}
        </ol>
        <p className="faint small">{own.length ? "Orders in none of these groups keep the dates they were promised." : "You have made no groups yet, so these three are used."}</p>
      </Panel>
      {err && <div className="banner error" role="alert"><Badge sev="error">Not re-decided</Badge>{err}</div>}
      {!cur ? <Panel><Empty title="Nothing re-decided yet"><i>Re-decide who gets scarce stock</i> shows each order's promise before and after; nothing is saved until you press <i>Save these new promised dates</i>.</Empty></Panel> : <>
        {cur.issues.filter((issue) => issue.code === "BOP_GROUP_STOPPED").map((issue) =>
          <div className="banner warning" key={issue.object_id}><Badge sev="warning">{issue.object_id}</Badge>{issue.message}</div>)}
        <div className="grid-auto">
          <StatTile label="Gained" value={qty(cur.bop.filter((b) => b.outcome === "gained").length)} sub="orders" />
          <StatTile label="Lost" value={qty(cur.bop.filter((b) => b.outcome === "lost").length)} sub="orders to call" />
          <StatTile label="On time after" value={`${cur.kpis.on_time_orders} / ${cur.kpis.orders}`} sub={pct(cur.kpis.qty ? cur.kpis.on_time_qty / cur.kpis.qty : 1)} />
        </div>
        <Panel flush title="Who gains and who loses" actions={<Edits><button className="btn sm accent" onClick={onCommit} disabled={busy} title="Saves the new promised dates on the orders in your data. Undo reverts it.">Save these new promised dates</button></Edits>}>
          <div className="table-wrap" style={{ maxHeight: 520 }}>
            <table className="t nowrap">
              <thead><tr><th>Order</th><th>Customer</th><th>Product</th><th className="num">Priority</th><th>Group</th><th>Its rule</th>
                <th className="num">On time before → after</th><th className="num">Confirmed before → after</th><th>Outcome</th></tr></thead>
              <tbody>
                {cur.bop.map((b) => (
                  <PickRow key={b.order} onPick={() => go("promise", "orders", b.order)}>
                    <td><b>{b.order}</b></td><td><Loc id={b.location} /></td><td><Prod id={b.product} /></td><td className="num">{b.priority}</td>
                    <td>{b.segment ?? <span className="faint">—</span>}</td><td>{b.strategy ?? <span className="faint">keep</span>}</td>
                    <td className="num">{qty(b.before_on_time)} → <b>{qty(b.after_on_time)}</b></td>
                    <td className="num">{qty(b.before_confirmed)} → <b>{qty(b.after_confirmed)}</b></td>
                    <td>{out[b.outcome] ? <Badge sev={out[b.outcome]}>{b.outcome}</Badge> : <span className="muted">{b.outcome}</span>}</td>
                  </PickRow>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </>}
      <Reading formula="Groups are served in this order. “Keep everything” orders get their full amount on time first. “May gain, never lose” orders keep at least what they were promised. “Shared out again” orders are promised afresh from what is left. “Gives way to the others” orders lose their promise and get what remains. When a group can't be served as it asks, its orders keep the promises they had."
        soWhat="Groups are a business choice: whose dates never move, who shares, and who gives way. Re-decide, read who gains and who loses, then save the new dates." />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function Allocations({ res }: { res: PromiseResult }) {
  if (!res.allocations.length) {
    return <Panel><Empty title="No product allocations">Add allocations under <a href={href("data", "allocations")}>Allocations</a> to cap what a product or customer group can be promised per period.</Empty></Panel>;
  }
  return (
    <div className="stack">
      <Panel flush title="Allocation consumption">
        <table className="t nowrap">
          <thead><tr><th>Allocation</th><th>Product</th><th>Customers</th><th>Period</th><th style={{ width: 240 }}>Used</th><th className="num">Left</th><th>When used up</th></tr></thead>
          <tbody>
            {res.allocations.map((a) => (
              <tr key={a.id}>
                <td><b>{a.id}</b>{a.carry_forward && <span className="faint small"> carries forward</span>}</td>
                <td>{a.product ? <Prod id={a.product} /> : <>family <b>{a.family}</b></>}</td>
                <td>{a.customers.join(", ") || (res.allocations.some((b) => b.customers.length && b.product === a.product && b.family === a.family)
                  ? "everyone else" : "everyone")}</td><td>{day(a.start)} – {day(a.end)}</td>
                <td><div className="row"><div className="bar-track" style={{ flex: 1, minWidth: 90 }}><div className="bar-fill" style={{ width: `${Math.min(100, (a.used / Math.max(a.qty, 1e-9)) * 100)}%`,
                  background: a.used >= a.qty - 1e-6 ? "var(--warning)" : "var(--series-1)" }} /></div><span className="num small">{qty(a.used)} / {qty(a.qty)}</span></div></td>
                <td className="num">{qty(Math.max(0, a.qty - a.used))}</td><td>{a.fallback === "next_period" ? "next period" : "reject the rest"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      <Reading formula="What can be promised = the smaller of what is free to promise and what is left of the share for the period of the ship date: a product family's share first, then the product's. At each level the customer's own shares apply, else the one for everyone else; a period that carries forward adds what earlier periods left unused. Once a customer has a share of a product, dates outside every period have none."
        soWhat="Use shares for launches and scarce supply, so that the first customers to order don't take everything. The Capacity plan shows how much there will be to share." />
    </div>
  );
}

function SettingsView({ ds }: { ds: Dataset }) {
  const schemaErrors = useStore((s) => s.schemaErrors);
  const errors: Record<string, string> = {};
  for (const e of schemaErrors) {
    const loc = e.loc[0] === "body" ? e.loc.slice(1) : e.loc;
    if (loc[0] === "promising") errors[loc.slice(1).join(".")] = e.msg;
  }
  return (
    <div className="grid-2" style={{ alignItems: "start" }}>
      <Panel title="Checking rules and customer groups">
        <SchemaForm defName="PromiseSettings" value={(ds.promising ?? {}) as unknown as Obj} errors={errors}
          onChange={(next) => store.update((d) => { d.promising = next as unknown as Dataset["promising"]; })} />
      </Panel>
      <Reading formula="A promise counts stock and orders on the way, and planned orders with what they use if that is on. The usual lead time is the time to buy the parts, make the product and move it, one after the other."
        soWhat="Turn planned orders off to promise only what is in stock or already ordered. Turn off promising after the usual lead time to see every order that supply does not cover yet." />
    </div>
  );
}
