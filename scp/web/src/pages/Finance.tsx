import { useMemo, useState } from "react";
import type { CapacityAppraisal, CashView, Dataset, FinanceResult, ServeRow } from "../api/types";
import { BucketChart } from "../components/charts";
import {
  Badge, CardTable, Empty, Panel, Provenance, Reading, SectionBand, SolverIO, StageHeader, StaleMark, StatTile, TabPanel, Tabs, RunButton, Term, PickRow } from "../components/ui";
import { day, KIND_OF_PRODUCT, TYPE_LABEL, money, pct, plural, qty, unitMoney } from "../lib/format";
import { earnings, listNames, uncosted } from "../lib/earnings";
import { Loc, Res, useNames } from "../lib/names";
import { go, href } from "../lib/router";
import { Books } from "./Books";
import { WorkList } from "../components/WorkWaiting";
import { isStale, store, useFreshResult, useStore } from "../state/store";

type View = "overview" | "cash" | "serve" | "inventory" | "books" | "capacity";

// Plan cost categories in a fixed colour order (identity follows the category, never its rank);
// stock and firm receipts consumed are already committed, so they share one neutral key.
const CATS: { id: string; label: string; color: string }[] = [
  { id: "purchase", label: "Purchase", color: "var(--series-1)" },
  { id: "production", label: "Production", color: "var(--series-2)" },
  { id: "setup", label: "Setup", color: "var(--series-3)" },
  { id: "ordering", label: "Ordering", color: "var(--series-4)" },
  { id: "transport", label: "Transport", color: "var(--series-5)" },
  { id: "handling", label: "Handling", color: "var(--series-6)" },
  { id: "holding", label: "Holding", color: "var(--series-7)" },
];
const COMMITTED = { label: "Stock & firm receipts", color: "var(--text-3)" };
const TYPE_COLORS = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)"];

export function Finance({ route }: { route: string[] }) {
  const run = useStore((s) => s.runs.finance);
  useFreshResult("finance");
  const res = run.data;
  const ds = useStore((s) => s.dataset)!;
  const stale = useStore((s) => isStale(s, "finance"));
  const view = ((route[1] as View) || "overview") as View;
  const cur = ds.settings.currency;

  const head = (
    <StageHeader title="Money" kicker="What the plan costs, what each customer and product earns, what the stock is worth, and whether extra capacity would pay."
      how={<>Every cost in the supply plan is traced to the demand it serves along the <Term t="Pegging">pegging</Term>; what no demand
        absorbs is kept separate, so the totals add up for each kind of cost. Stock is valued week by week. Extra capacity
        is judged by working out the capacity plan twice, without it and with it, and comparing the money saved with what it costs.</>}
      answer={res?.reconciliation && uncosted(ds).length > 0 ? <NoCosts ids={uncosted(ds)} /> : res?.reconciliation && <MoneyAnswer res={res} cur={cur} days={ds.settings.horizon_days} />}
      right={<>
      {res && <Provenance kind="derived" at={run.at} stale={stale} />}
      <RunButton running={run.running} has={!!res} onClick={() => store.run("finance")} /></>} />
  );
  const body = (children: React.ReactNode) => <div>{head}<div className="content">{children}</div></div>;
  const nav = (
    <Tabs<View> idPrefix="finance" label="Money views" value={view} onChange={(v) => go("finance", v)} tabs={[
      { id: "overview", label: "Summary" },
      { id: "cash", label: "Cash by week" },
      { id: "serve", label: "Cost to serve & margin", count: res?.serve.length },
      { id: "inventory", label: "Inventory value", count: res?.inventory?.locations.length },
      { id: "books", label: "Stock in the books" },
      { id: "capacity", label: "Extra capacity", count: ds.finance?.capacity_options?.length ?? 0 },
    ]} />
  );
  // the books read the journal, not the plan: no costing needed
  if (view === "books") return body(<>{nav}<TabPanel idPrefix="finance" tab="books"><Books ds={ds} /></TabPanel></>);
  if (run.error) return body(<div className="banner error" role="alert"><Badge sev="error">Could not cost the plan</Badge>{run.error}</div>);
  if (!res) {
    return body(<>
      <SolverIO answers="What the plan costs by category and whether that reconciles, what it costs to serve each customer and product and the margin left, what the stock is worth over time, and whether extra capacity pays back."
        from="The supply plan (orders, pegging, projected stock), unit values and carrying rate, selling prices, and for extra capacity the capacity plan."
        feeds="Pricing and customer decisions, the case for extra capacity, and Performance." />
      <div style={{ height: 14 }} />
      {view === "capacity" ? <>{nav}<TabPanel idPrefix="finance" tab="capacity"><OptionsEditor ds={ds} cur={cur} onReappraise={() => store.run("finance")} running={run.running} /></TabPanel></> : <Panel><Empty title="Not costed yet">
        <p>Costing runs the supply plan and follows its pegging. {ds.finance?.capacity_options?.length ?? 0} options for extra capacity are entered.</p>
      </Empty></Panel>}
    </>);
  }
  if (!res.ok || !res.reconciliation || !res.inventory) {
    return body(<div className="banner error"><Badge sev="error">No plan to cost</Badge>The supply plan is blocked by readiness errors.</div>);
  }
  return body(<>
    {stale && <StaleMark what="costing" onRerun={() => store.run("finance")} busy={run.running} />}
    {nav}
    <TabPanel idPrefix="finance" tab={view}>
      {view === "overview" && <Overview res={res} cur={cur} ds={ds} />}
      {view === "cash" && res.cash && <Cash c={res.cash} cur={cur} />}
      {view === "serve" && <Serve res={res} cur={cur} />}
      {view === "inventory" && <Inventory res={res} cur={cur} />}
      {view === "capacity" && <Capacity res={res} cur={cur} ds={ds} sel={route[2]} />}
    </TabPanel>
  </>);
}

/** Costs with holes in them flatter every margin on the page, so that is said before any figure. */
function NoCosts({ ids }: { ids: string[] }) {
  const n = useNames();
  return <><em>The figures below leave out cost that nobody has entered</em>, so costs are too low and margins too high: {listNames(ids, n.prod)}. <a href={href("setup", "purchasing_sources")}>Enter what you pay</a></>;
}

function MoneyAnswer({ res, cur, days }: { res: FinanceResult; cur: string; days: number }) {
  const n = useNames();
  const { revenue, margin, unpriced } = earnings(res.serve);
  return <>The plan costs {money(res.reconciliation!.total_plan, cur)} over {days} days.{revenue > 0
    && <> The demand {unpriced.length ? "with a selling price" : "it serves"} brings in {money(revenue, cur)}, leaving a margin of {money(margin, cur)} ({pct(margin / revenue, 0)}).</>}
    {unpriced.length > 0 && <> {listNames(unpriced, n.prod)} {unpriced.length === 1 ? "has" : "have"} no selling price, so {unpriced.length === 1 ? "its" : "their"} sales
      show no revenue or margin: <a href={href("setup", "products")}>set prices</a>.</>}</>;
}

// ------------------------------------------------------------------------------------------------
const CASH_KIND: Record<string, string> = {
  invoices: "customers' invoices", to_bill: "delivered, to bill", orders: "open orders", forecast: "forecast",
  supplier_invoices: "supplier invoices", to_invoice: "received, not invoiced yet", purchase_orders: "purchase orders", planned_buying: "planned buying",
  carrier_refunds: "carrier refunds",
  production: "production", transfers: "transfers", freight: "freight",
};

/** What comes in and goes out week by week, each on the payment terms of whoever pays or is paid. */
function Cash({ c, cur }: { c: CashView; cur: string }) {
  const words = (by: Record<string, number>, out: boolean) => Object.entries(by).filter(([, v]) => (v < 0) === out)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, v]) => `${CASH_KIND[k] ?? k} ${money(Math.abs(v), cur)}`).join(" · ");
  return (<div className="stack">
    <div className="grid-auto">
      <StatTile label="Most cash needed" value={c.lowest < 0 ? money(-c.lowest, cur) : "none"} tone={c.lowest < 0 ? "hl" : undefined}
        sub={c.lowest_week ? `in the week of ${day(c.lowest_week)}, on top of the bank` : "the plan pays its way every week"} />
      <StatTile label="Coming in" value={money(c.receipts, cur)} sub={`over ${plural(c.weeks.length, "week")}`} />
      <StatTile label="Going out" value={money(c.payments, cur)} sub={`over ${plural(c.weeks.length, "week")}`} />
      <StatTile label="Overdue" value={money(c.overdue_in - c.overdue_out, cur)} sub={`${money(c.overdue_in, cur)} owed to us, ${money(c.overdue_out, cur)} by us`} />
    </div>
    {c.notes.map((n) => <div key={n} className="banner info" role="note"><span>{n}</span></div>)}
    <Panel flush title="Cash by week" actions={<span className="faint small">with the tax that is billed</span>}>
      <div className="table-wrap"><table className="t" aria-label="Cash by week">
        <thead><tr><th>Week of</th><th className="num">In</th><th className="num">Out</th><th className="num">Net</th><th className="num">Running total</th><th>What</th></tr></thead>
        <tbody>{c.weeks.map((w) => <tr key={w.start} className={w.cumulative < 0 ? "warn" : ""}>
          <td>{day(w.start)}</td><td className="num">{money(w.receipts, cur)}</td><td className="num">{money(w.payments, cur)}</td>
          <td className="num">{money(w.net, cur)}</td><td className="num"><b>{money(w.cumulative, cur)}</b></td>
          <td className="small">{words(w.by, false) && <div>in: {words(w.by, false)}</div>}{words(w.by, true) && <div className="faint">out: {words(w.by, true)}</div>}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="small muted" style={{ padding: "0 14px 12px", margin: 0 }}>Customers pay on their payment terms after the date they want the goods; suppliers are paid on theirs after the goods arrive; production and transfers when they start; carriers on their terms after loading. After the last week: {money(c.later_in, cur)} in, {money(c.later_out, cur)} out.</p>
    </Panel>
  </div>);
}

function Overview({ res, cur, ds }: { res: FinanceResult; cur: string; ds: Dataset }) {
  const rec = res.reconciliation!;
  const inv = res.inventory!;
  const blind = uncosted(ds);
  const { revenue, margin, unpriced } = earnings(res.serve);
  const servedCost = res.serve.reduce((a, r) => a + r.total_cost, 0);
  const used = res.serve.reduce((a, r) => a + (r.price == null ? 0 : (r.costs.stock ?? 0) + (r.costs.firm ?? 0)), 0);
  const horizon = Number(ds.settings.horizon_days);
  const hasHorizon = Number.isFinite(horizon) && horizon > 0;
  const turns = !blind.length && inv.avg > 0 && hasHorizon ? (servedCost * 365) / horizon / inv.avg : null;
  const maxPlan = Math.max(1, ...rec.lines.map((l) => l.plan));
  const reasons = Object.entries(rec.unabsorbed_reasons).sort((a, b) => b[1] - a[1]);
  return (
    <div className="stack">
      <Panel title="To collect and pay" actions={<a className="btn sm ghost" href={href("accounts", "parties")}>Who owes what</a>}>
        <WorkList ds={ds} only={["accounts"]} />
      </Panel>
      <div className="grid-auto">
        <StatTile label="Plan cost" value={blind.length ? "not known" : money(rec.total_plan, cur)}
          sub={blind.length ? `${plural(blind.length, "product")} without a cost` : hasHorizon ? `${horizon} days` : "—"} tone="ink" />
        <StatTile label="Spent on demand" value={blind.length ? "not known" : money(rec.total_served, cur)}
          sub={blind.length ? "cost incomplete" : rec.total_plan > 0 ? `${pct(rec.total_served / rec.total_plan, 1)} of plan cost` : "—"} />
        <StatTile label="Serves no demand yet" value={blind.length ? "not known" : money(rec.total_unabsorbed, cur)}
          sub={blind.length ? "cost incomplete" : "larger batches, safety stock, stock left at the end"} />
        <StatTile label="Sales delivered" value={revenue > 0 || !unpriced.length ? money(revenue, cur) : "—"}
          sub={unpriced.length ? `${plural(unpriced.length, "product")} without a price left out` : `${res.serve.length} demand points`} />
        <StatTile label="Margin"
          value={blind.length ? "not known" : revenue > 0 || !unpriced.length ? money(margin, cur) : "—"}
          sub={blind.length ? "cost incomplete"
            : revenue > 0 ? `${pct(margin / revenue, 1)} of revenue${used >= 1 ? `, after ${money(used, cur)} of stock and open orders used` : ""}`
            : unpriced.length > 0 ? "no prices set"
            : "no sales delivered"} />
        <StatTile label="Avg inventory value" value={blind.length ? "not known" : money(inv.avg, cur)}
          sub={turns !== null && Number.isFinite(turns) ? `${turns.toFixed(1)} turns a year` : "—"} />
      </div>
      {rec.reconciled
        ? <div className="banner ok"><Badge sev="ok">Books balance</Badge>Every cost in the plan is accounted for, either against the demand it serves or as serving no demand yet.</div>
        : <div className="banner error"><Badge sev="error">Does not add up</Badge>The parts of one kind of cost don't add up to the plan. This is a fault in the app: please report it.</div>}
      <div className="grid-2" style={{ alignItems: "start" }}>
        <Panel flush title="Where the plan's cost goes">
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Cost</th><th className="num">In the plan</th><th className="num">Order by order</th><th className="num">For demand</th>
                <th className="num">No demand yet</th><th className="num">Difference</th><th style={{ width: "30%" }}>For demand, then the rest</th></tr></thead>
              <tbody>
                {rec.lines.map((l) => {
                  const c = CATS.find((x) => x.id === l.category) ?? { id: l.category, label: l.category, color: "var(--text-3)" };
                  const diffText = Math.abs(l.difference) < 0.005 ? "0" : l.difference.toFixed(2);
                  const diffBad = diffText !== "0" && Math.abs(l.difference) > 1e-6 * Math.max(1, l.plan);
                  return (
                    <tr key={l.category}>
                      <td style={{ whiteSpace: "nowrap" }}><span className="key-sq" style={{ background: c.color }} />{c.label}</td>
                      <td className="num">{money(l.plan, cur)}</td>
                      <td className="num">{money(l.sources, cur)}</td>
                      <td className="num">{money(l.served, cur)}</td>
                      <td className="num">{money(l.unabsorbed, cur)}</td>
                      <td className={`num ${diffBad ? "neg" : "faint"}`}>{diffText}</td>
                      <td>
                        <div className="split-bar" style={{ width: `${(l.plan / maxPlan) * 100}%` }} title={`${pct(l.plan > 0 ? l.served / l.plan : 0, 1)} served`}>
                          <span style={{ flex: Math.max(0, l.served), background: c.color }} />
                          <span style={{ flex: Math.max(0, l.unabsorbed), background: c.color, opacity: 0.35 }} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
                <tr className="total">
                  <td>Total</td><td className="num">{money(rec.total_plan, cur)}</td><td className="num" />
                  <td className="num">{money(rec.total_served, cur)}</td><td className="num">{money(rec.total_unabsorbed, cur)}</td><td /><td />
                </tr>
              </tbody>
            </table>
          </div>
        </Panel>
        <div className="stack">
          <Panel title="What the rest is for">
            {reasons.length === 0 ? <p className="faint small">Every unit of plan cost reaches a demand.</p> : (
              <div className="bar-list">
                {reasons.map(([why, v]) => (
                  <div key={why} className="bar-row">
                    <span>{why}</span>
                    <div className="bar-track"><div className="bar-fill" style={{ width: `${(v / Math.max(1, reasons[0][1])) * 100}%` }} /></div>
                    <span className="num">{money(v, cur)}</span>
                  </div>
                ))}
              </div>
            )}
          </Panel>
          <Reading formula={<>order full cost = own cost + Σ its input requirements; requirement cost = Σ pegs × (peg qty ÷ order qty) × supplying order's full cost
            + holding share (qty × days held); stock and firm receipts pegged at unit value.</>}
            soWhat="The rest is money spent that no demand in the plan asked for: batches larger than needed, safety stock, stock left at the end. Look there first for savings." />
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
type GroupBy = "customer" | "region" | "product";

function Composition({ costs, total }: { costs: Record<string, number>; total: number }) {
  const committed = (costs.stock ?? 0) + (costs.firm ?? 0);
  if (total <= 0) return <span className="faint">—</span>;
  return (
    <div className="split-bar" title={CATS.map((c) => `${c.label} ${pct((costs[c.id] ?? 0) / total, 0)}`).join(" · ") + ` · ${COMMITTED.label} ${pct(committed / total, 0)}`}>
      {CATS.map((c) => (costs[c.id] ?? 0) > 0 && <span key={c.id} style={{ flex: costs[c.id], background: c.color }} />)}
      {committed > 0 && <span style={{ flex: committed, background: COMMITTED.color }} />}
    </div>
  );
}

function Serve({ res, cur }: { res: FinanceResult; cur: string }) {
  const [by, setBy] = useState<GroupBy>("customer");
  const groups = useMemo(() => {
    const m = new Map<string, { key: string; sub: string; rows: ServeRow[]; costs: Record<string, number> }>();
    for (const r of res.serve) {
      const key = by === "customer" ? r.location : by === "region" ? r.region || "(no region)" : r.product;
      const sub = by === "customer" ? `${r.location_type}${r.region ? ` · ${r.region}` : ""}` : "";
      const g = m.get(key) ?? { key, sub, rows: [], costs: {} };
      g.rows.push(r);
      for (const [k, v] of Object.entries(r.costs)) g.costs[k] = (g.costs[k] ?? 0) + v;
      m.set(key, g);
    }
    return [...m.values()].map((g) => {
      const sum = (f: (r: ServeRow) => number) => g.rows.reduce((a, r) => a + f(r), 0);
      const revenue = sum((r) => r.revenue);
      const total = sum((r) => r.total_cost);
      const served = sum((r) => r.served);
      const noPrice = g.rows.some((r) => r.margin === null);
      // a margin only where every row has a price: part-priced groups would understate it
      return { ...g, demand: sum((r) => r.demand), served, revenue, plan: sum((r) => r.plan_cost), total,
        margin: noPrice ? null : revenue - total, unit: served > 0 ? total / served : 0, noPrice };
    }).sort((a, b) => (b.margin ?? -Infinity) - (a.margin ?? -Infinity));
  }, [res.serve, by]);
  const { revenue, margin, unpriced } = earnings(res.serve);
  const n = useNames(), name = (key: string) => by === "customer" ? n.loc(key) : by === "product" ? n.prod(key) : key;
  const priced = groups.filter((g) => g.margin !== null);
  const worst = priced.length ? priced[priced.length - 1] : null;
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="Sales delivered" value={revenue > 0 || !unpriced.length ? money(revenue, cur) : "—"}
          sub={unpriced.length ? `${plural(unpriced.length, "product")} without a price left out` : undefined} />
        <StatTile label="Cost to serve" value={money(groups.reduce((a, g) => a + g.total, 0), cur)} sub="plan cost, and the stock and open orders used" />
        <StatTile label="Margin" value={revenue > 0 || !unpriced.length ? money(margin, cur) : "—"} sub={revenue > 0 ? `${pct(margin / revenue, 1)}${unpriced.length ? " on priced sales" : ""}` : "no prices set"} />
        {worst && <StatTile label={`Thinnest ${by}`} value={name(worst.key)} sub={worst.revenue > 0 ? `margin ${pct(worst.margin! / worst.revenue, 1)}` : "no revenue"} />}
      </div>
      <SectionBand title="Cost to serve and margin" right={
        <div className="seg" role="group" aria-label="Group by">
          {(["customer", "region", "product"] as GroupBy[]).map((g) => (
            <button key={g} className={by === g ? "on" : ""} aria-pressed={by === g} onClick={() => setBy(g)}>By {g}</button>
          ))}
        </div>} />
      <Panel flush>
        <div className="legend" style={{ padding: "8px 12px" }}>
          {CATS.map((c) => <span key={c.id}><span className="key box" style={{ background: c.color, height: 10 }} />{c.label}</span>)}
          <span><span className="key box" style={{ background: COMMITTED.color, height: 10 }} />{COMMITTED.label}</span>
        </div>
        <div className="table-wrap" style={{ maxHeight: 620 }}>
          <table className="t">
            <thead><tr><th>{by[0].toUpperCase() + by.slice(1)}</th><th className="num">Demand</th><th className="num">Served</th>
              <th className="num">Revenue</th><th className="num">Plan cost</th><th className="num">Total cost</th><th className="num">Cost / unit</th>
              <th className="num">Margin</th><th className="num">Margin %</th><th style={{ width: "22%" }}>Cost composition</th></tr></thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.key}>
                  <td><b>{name(g.key)}</b>{g.sub && <div className="faint small">{g.sub}</div>}</td>
                  <td className="num">{qty(g.demand)}</td>
                  <td className={`num ${g.served < g.demand - 1e-6 ? "neg" : ""}`}>{qty(g.served)}</td>
                  <td className="num">{g.noPrice && g.revenue === 0 ? <span className="faint">no price</span> : <>{money(g.revenue, cur)}{g.noPrice && <div className="faint small">some without a price</div>}</>}</td>
                  <td className="num">{money(g.plan, cur)}</td>
                  <td className="num">{money(g.total, cur)}</td>
                  <td className="num">{unitMoney(g.unit, cur)}</td>
                  <td className={`num ${(g.margin ?? 0) < 0 ? "neg" : ""}`}>{g.margin === null ? <span className="faint">no price</span> : money(g.margin, cur)}</td>
                  <td className={`num ${(g.margin ?? 0) < 0 ? "neg" : ""}`}>{g.margin !== null && g.revenue > 0 ? pct(g.margin / g.revenue, 1) : "—"}</td>
                  <td><Composition costs={g.costs} total={g.total} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Reading formula="margin = served qty × selling price − (plan cost pegged to it + stock and firm receipts it consumes at unit value)."
        soWhat="Cost to serve differs by customer because of the route, the batch sizes and the stock kept for them. A thin margin can be a matter of price, supplier or promised service, not only of cost." />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function Inventory({ res, cur }: { res: FinanceResult; cur: string }) {
  const inv = res.inventory!;
  const peak = inv.buckets.reduce((a, b) => (b.value > a.value ? b : a), inv.buckets[0]);
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="At start" value={money(inv.start, cur)} />
        <StatTile label="Average" value={money(inv.avg, cur)} tone="ink" />
        <StatTile label="At the end" value={money(inv.end, cur)} />
        {peak && <StatTile label="Highest" value={money(peak.value, cur)} sub={peak.label} />}
      </div>
      <Panel title="Stock value by kind of product, at the end of each week">
        <BucketChart labels={inv.buckets.map((b) => b.label)} format={(v) => money(v, cur)} height={260}
          series={[
            ...inv.types.slice(0, 4).map((t, i) => ({ name: KIND_OF_PRODUCT[t] ?? t, color: TYPE_COLORS[i], kind: "column" as const, values: inv.buckets.map((b) => b.by_type[t] ?? 0) })),
            { name: "Total", color: "var(--text)", kind: "line" as const, values: inv.buckets.map((b) => b.value) },
          ]} />
      </Panel>
      <Panel flush title="By location">
        <div className="table-wrap">
          <table className="t">
            <thead><tr><th>Location</th><th>Type</th><th className="num">Start</th><th className="num">Average</th><th className="num">End</th>
              <th className="num">Holding cost</th><th className="num">Share of average</th></tr></thead>
            <tbody>
              {inv.locations.map((l) => (
                <tr key={l.location}>
                  <td><b><Loc id={l.location} /></b></td><td>{TYPE_LABEL[l.type] ?? l.type}</td>
                  <td className="num">{money(l.start, cur)}</td><td className="num">{money(l.avg, cur)}</td><td className="num">{money(l.end, cur)}</td>
                  <td className="num">{money(l.holding, cur)}</td><td className="num">{pct(inv.avg ? l.avg / inv.avg : 0, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Reading formula="value = stock expected at the end of the week × unit value, for every product at every place; average = value × days, added up ÷ days in the plan"
        soWhat="Keeping stock costs this value × the yearly rate (cost of capital, storage, insurance, ageing) × days ÷ 365. That is what safety stock and large batches cost." />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function Capacity({ res, cur, ds, sel }: { res: FinanceResult; cur: string; ds: Dataset; sel?: string }) {
  const opts = res.capacity;
  const cur_ = opts.find((o) => o.id === sel) ?? opts[0];
  const running = useStore((s) => s.runs.finance.running);
  const stale = useStore((s) => isStale(s, "finance"));
  return (
    <div className="stack">
      <OptionsEditor ds={ds} cur={cur} onReappraise={() => store.run("finance")} running={running} stale={stale} />
      {opts.length === 0 ? <Panel><Empty title="Nothing to compare yet">
        <p>Add an extra shift or machine above, enter the hours it gives and what it costs, then compare.</p>
      </Empty></Panel> : <>
        <Panel flush title="Does it pay?" actions={<span className="faint small">The capacity plan is worked out twice for each: without the extra hours and with them.</span>}>
          <div className="table-wrap">
            <CardTable label="Does it pay?">
              <thead><tr><th>Option</th><th>Machine</th><th className="num">Extra hours a week</th><th className="num">Saved a year</th>
                <th className="num">Left after running cost</th><th className="num">Price</th><th className="num">Gain over its life</th>
                <th className="num">Return a year</th><th className="num">Paid back in</th><th>Result</th></tr></thead>
              <tbody>
                {opts.map((o) => (
                  <PickRow key={o.id} selected={cur_?.id === o.id} onPick={() => go("finance", "capacity", o.id)}>
                    <td><b>{o.name}</b></td>
                    <td><Res id={o.resource} /></td>
                    <td className="num">{qty(o.added_hours_per_week)}</td>
                    <td className="num">{money(o.annual_cash, cur)}</td>
                    <td className={`num ${o.annual_net < 0 ? "neg" : ""}`}>{money(o.annual_net, cur)}</td>
                    <td className="num">{money(o.capex, cur)}</td>
                    <td className={`num ${o.npv < 0 ? "neg" : ""}`}><b>{money(o.npv, cur)}</b></td>
                    <td className="num">{o.irr !== null ? pct(o.irr, 1) : "—"}</td>
                    <td className="num">{o.payback_years !== null ? `${o.payback_years.toFixed(1)} years` : "never"}</td>
                    <td>{o.npv > 0 ? <Badge sev="ok">Pays</Badge> : <Badge sev="warning">Doesn't pay</Badge>}</td>
                  </PickRow>
                ))}
              </tbody>
            </CardTable>
          </div>
        </Panel>
        {cur_ && <div data-detail className="stack"><OptionDetail o={cur_} cur={cur} /></div>}
      </>}
    </div>
  );
}

function OptionDetail({ o, cur }: { o: CapacityAppraisal; cur: string }) {
  const short = o.buckets.filter((b) => Math.abs(b.shadow_price) > 1e-9), n = useNames();
  return (
    <>
      <SectionBand title={o.name} right={<span className="faint small">{n.res(o.resource)} · {qty(o.added_hours_per_week)} more hours a week · {plural(o.life_years, "year")} at {pct(o.discount_rate, 1)}</span>} />
      <p className="small" style={{ margin: 0 }}>{short.length
        ? <>These hours are short in {short.length} of {plural(o.buckets.length, "period")}. One more hour is worth up to {unitMoney(Math.max(...short.map((b) => Math.abs(b.shadow_price))), cur)} there.</>
        : <>These hours are not short in any of the {plural(o.buckets.length, "period")} of the plan. The plan would not use more, so this only adds cost. Try it with more demand in <a href={href("whatif")}>What-if scenarios</a>.</>}
        {" "}Demand served: {pct(o.fill_rate_before, 1)} without it, {pct(o.fill_rate_after, 1)} with it.</p>
      <Panel title="Money in and out, year by year" actions={<span className="faint small">Year 0 is the price paid.</span>}>
        <BucketChart labels={o.cash_flows.map((_, y) => `Year ${y}`)} format={(v) => money(v, cur)} height={200}
          series={[{ name: "Money in less money out", color: "var(--series-1)", kind: "column", values: o.cash_flows }]} />
      </Panel>
      {short.length > 0 && (
        <Panel flush title="Where the hours are short">
          <div className="table-wrap" style={{ maxHeight: 300 }}>
            <CardTable>
              <thead><tr><th>Period</th><th className="num">Hours there are</th><th className="num">Extra hours</th><th className="num">Worth of one more hour</th>
                <th className="num">For up to</th></tr></thead>
              <tbody>
                {short.map((b) => (
                  <tr key={b.bucket}>
                    <td>{b.label}</td><td className="num">{qty(b.capacity)}</td><td className="num">{qty(b.added)}</td>
                    <td className="num">{unitMoney(Math.abs(b.shadow_price), cur)}</td>
                    <td className="num">{b.valid_headroom === null ? "any number" : `${qty(b.valid_headroom)} hours`}</td>
                  </tr>
                ))}
              </tbody>
            </CardTable>
          </div>
        </Panel>
      )}
      <Reading formula={<>saved a year = (result of the plan with the hours − without them) × 365 ÷ {o.horizon_days} days in the plan;
        gain over its life = − price + Σ<sub>years 1 to {o.life_years}</sub> (saved a year − running cost) ÷ (1 + {pct(o.discount_rate, 1)})<sup>year</sup></>}
        soWhat="It assumes every year looks like the period planned. After the hours given under “For up to”, one more hour is worth less." />
    </>
  );
}

type CapOptItem = NonNullable<NonNullable<Dataset["finance"]>["capacity_options"]>[number];

function OptionsEditor({
  ds,
  cur = ds.settings.currency,
  onReappraise,
  running = false,
  stale = false,
}: {
  ds: Dataset;
  cur?: string;
  onReappraise?: () => void;
  running?: boolean;
  stale?: boolean;
}) {
  const resources = ds.resources ?? [];
  const options = ds.finance?.capacity_options ?? [];
  const discountRate = ds.finance?.discount_rate;
  const wacc = ds.settings.wacc ?? 0.12;

  const updateFinance = (mutate: (f: NonNullable<Dataset["finance"]>) => void) => {
    store.update((d) => {
      const f: NonNullable<Dataset["finance"]> = {
        ...d.finance,
        control_roles: d.finance?.control_roles ?? {},
        separate_payments: d.finance?.separate_payments ?? false,
        tally_company: d.finance?.tally_company ?? "",
        capacity_options: [...(d.finance?.capacity_options ?? [])],
      };
      mutate(f);
      d.finance = f;
    });
  };

  const addOption = () => {
    const firstRes = resources[0];
    const nextNum = options.length + 1;
    const id = `CAP-${String(nextNum).padStart(2, "0")}`;
    const item: CapOptItem = {
      id,
      name: firstRes ? `Extra shift on ${firstRes.name || firstRes.id}` : `Option ${nextNum}`,
      resource: firstRes?.id ?? "",
      added_hours_per_week: 40,
      capex: 0,
      fixed_cost_per_year: 0,
      life_years: 5,
    };
    updateFinance((f) => {
      f.capacity_options = [...(f.capacity_options ?? []), item];
    });
  };

  const patchOption = (idx: number, patch: Partial<CapOptItem>) => {
    updateFinance((f) => {
      const list = [...(f.capacity_options ?? [])];
      if (!list[idx]) return;
      list[idx] = { ...list[idx], ...patch };
      f.capacity_options = list;
    });
  };

  const removeOption = (idx: number) => {
    updateFinance((f) => {
      f.capacity_options = (f.capacity_options ?? []).filter((_, i) => i !== idx);
    });
  };

  const duplicateOption = (idx: number) => {
    const src = options[idx];
    if (!src) return;
    updateFinance((f) => {
      const list = [...(f.capacity_options ?? [])];
      list.splice(idx + 1, 0, {
        ...src,
        id: `${src.id}-B`,
        name: `${src.name} (copy)`,
      });
      f.capacity_options = list;
    });
  };

  return (
    <Panel
      title="Extra shifts and machines to compare"
      actions={
        <div className="row wrap" style={{ gap: 8 }}>
          <button type="button" className="btn sm" onClick={addOption} data-testid="capex-add-option-btn">
            Add an option
          </button>
          {onReappraise && (
            <button
              type="button"
              className={`btn sm ${stale ? "accent" : "primary"}`}
              disabled={running}
              onClick={onReappraise}
              data-testid="capex-appraise-btn"
            >
              {running ? "Comparing…" : stale ? "Compare again" : "Compare"}
            </button>
          )}
        </div>
      }
    >
      <div className="stack" style={{ gap: 14 }} data-testid="capacity-options-editor">
        <div className="row wrap" style={{ gap: 14, alignItems: "flex-end", justifyContent: "space-between" }}>
          <label className="stack-field" style={{ maxWidth: 260 }}>
            <span className="small"><b>Yearly rate to judge by, %</b> <span className="faint">empty: cost of capital, {(wacc * 100).toFixed(1)}%</span></span>
            <input
              type="number"
              className="input num"
              min={0}
              max={100}
              step={0.5}
              placeholder={`${(wacc * 100).toFixed(1)}`}
              value={discountRate !== null && discountRate !== undefined ? Math.round(discountRate * 1000) / 10 : ""}
              data-testid="capex-discount-rate"
              onChange={(e) => {
                const raw = e.target.value.trim();
                updateFinance((f) => {
                  f.discount_rate = raw === "" ? null : Math.max(0, Math.min(1, Number(raw) / 100));
                });
              }}
            />
          </label>
          <span className="small muted" style={{ maxWidth: 560 }}>
            The price is paid once. The running cost is what it costs every year: staff, rent, upkeep.
          </span>
        </div>

        {options.length === 0 ? (
          <div className="banner info">
            <span>Nothing to compare yet. Add an extra shift or a machine to see whether it would pay.</span>
          </div>
        ) : (
          <div className="table-wrap">
            <CardTable label="Extra shifts and machines">
              <thead>
                <tr>
                  <th style={{ minWidth: 180 }}>Option</th>
                  <th style={{ minWidth: 160 }}>Machine or crew</th>
                  <th className="num" style={{ width: 110 }}>Extra hours a week</th>
                  <th className="num" style={{ minWidth: 130 }}>Price ({cur})</th>
                  <th className="num" style={{ minWidth: 130 }}>Running cost a year ({cur})</th>
                  <th className="num" style={{ width: 90 }}>Years of use</th>
                  <th style={{ width: 120 }}><span className="sr">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {options.map((opt, idx) => (
                  <tr key={`${opt.id}-${idx}`} data-testid={`capex-row-${idx}`}>
                    <td>
                      <input
                        className="input"
                        value={opt.name ?? ""}
                        aria-label={`Option name ${idx + 1}`}
                        onChange={(e) => patchOption(idx, { name: e.target.value })}
                      />
                    </td>
                    <td>
                      <select
                        className="select"
                        value={opt.resource ?? ""}
                        aria-label={`Machine for ${opt.name || idx + 1}`}
                        onChange={(e) => patchOption(idx, { resource: e.target.value })}
                      >
                        {!resources.some((r) => r.id === opt.resource) && opt.resource && (
                          <option value={opt.resource}>{opt.resource}</option>
                        )}
                        <option value="">Choose a machine…</option>
                        {resources.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name || r.id}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        type="number"
                        className="input num"
                        min={1}
                        max={168}
                        value={opt.added_hours_per_week ?? 0}
                        aria-label={`Added hours per week for ${opt.name || idx + 1}`}
                        onChange={(e) => patchOption(idx, { added_hours_per_week: Math.max(0, Number(e.target.value) || 0) })}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        className="input num"
                        min={0}
                        step={10000}
                        value={opt.capex ?? 0}
                        aria-label={`Price of ${opt.name || idx + 1}`}
                        onChange={(e) => patchOption(idx, { capex: Math.max(0, Number(e.target.value) || 0) })}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        className="input num"
                        min={0}
                        step={5000}
                        value={opt.fixed_cost_per_year ?? 0}
                        aria-label={`Running cost a year of ${opt.name || idx + 1}`}
                        onChange={(e) => patchOption(idx, { fixed_cost_per_year: Math.max(0, Number(e.target.value) || 0) })}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        className="input num"
                        min={1}
                        max={30}
                        value={opt.life_years ?? 5}
                        aria-label={`Years of use of ${opt.name || idx + 1}`}
                        onChange={(e) => patchOption(idx, { life_years: Math.max(1, Math.min(30, Math.round(Number(e.target.value) || 1))) })}
                      />
                    </td>
                    <td>
                      <div className="row" style={{ gap: 4, justifyContent: "flex-end" }}>
                        <button type="button" className="btn sm ghost" title="Make a copy" onClick={() => duplicateOption(idx)}>Copy</button>
                        <button type="button" className="btn sm ghost" title="Remove option" onClick={() => removeOption(idx)} aria-label={`Remove ${opt.name || idx + 1}`} data-testid={`capex-delete-${idx}`}>×</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </CardTable>
          </div>
        )}
      </div>
    </Panel>
  );
}
