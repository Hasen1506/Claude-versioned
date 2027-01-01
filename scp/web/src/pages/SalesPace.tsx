import { useState } from "react";
import type { ActualsView, SalesPaceRow } from "../api/types";
import { BucketChart } from "../components/charts";
import { Badge, CardTable, Empty, MoreRows, Panel, PickRow, Reading, ROW_LIMIT, StatTile } from "../components/ui";
import { day, pct, plural, qty } from "../lib/format";
import { Loc, Prod, useNames } from "../lib/names";
import { go, href } from "../lib/router";

type Only = "" | "up" | "down" | "soon" | "under" | "unsold";
const SOON = 7;
const key = (r: SalesPaceRow) => `${r.location}|${r.product}`;
const signed = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${pct(Math.abs(v), 0)}`;
const soon = (r: SalesPaceRow) => r.days_left !== null && r.days_left < SOON;
/** Sold at least a fifth less than forecast for the same days. */
const under = (r: SalesPaceRow) => r.week_forecast !== null && r.week_forecast > 0 && r.week_sold < 0.8 * r.week_forecast;

function Trend({ r }: { r: SalesPaceRow }) {
  if (r.trend === "up") return <Badge sev="info">Speeding up {r.change !== null && signed(r.change)}</Badge>;
  if (r.trend === "down") return <Badge sev="warning">Slowing down {r.change !== null && signed(r.change)}</Badge>;
  if (r.trend === "stopped") return <Badge sev="warning">Stopped selling</Badge>;
  if (r.trend === "new") return <Badge>New</Badge>;
  if (r.trend === "restarted") return <Badge>Selling again</Badge>;
  if (r.trend === "unsold") return <span className="faint">Not selling</span>;
  if (r.trend === "unknown") return <span className="faint">Too early to say</span>;
  return <span className="muted">Steady</span>;
}

function Lasts({ r }: { r: SalesPaceRow }) {
  if (r.made_to_order) return <span className="faint">Made to order</span>;
  if (r.stock === null) return <span className="faint">No stock kept</span>;
  if (r.days_left === null) return <span className="faint">—</span>;
  const text = r.stock <= 1e-9 ? "None left" : r.days_left === 0 ? "Less than a day" : plural(r.days_left, "day");
  return <>{soon(r) ? <Badge sev={r.gap ? "error" : "warning"}>{text}</Badge> : <b>{text}</b>}
    {r.stock > 1e-9 && <div className="faint small">until {day(r.runs_out_on)}</div>}</>;
}

/** What really sells, against the forecast and the stock. Every figure comes from the engine (salesPace.ts). */
export function SalesPace({ res, sel }: { res: ActualsView; sel?: string }) {
  const nm = useNames();
  const [find, setFind] = useState("");
  const [only, setOnly] = useState<Only>("");
  const s = res.sales;
  if (!s.up_to || !s.week_start || !s.week_end) {
    return <Panel><Empty title="No sales entered yet">Every delivery to a customer counts as a sale here. To see how fast things sell from the first day, add what you sold before.
      <div className="row wrap" style={{ marginTop: 10, gap: 8, justifyContent: "center" }}>
        <a className="btn" href={href("selling", "deliver")}>Deliver an order</a><a className="btn" href={href("data", "history")}>Add past sales</a></div></Empty></Panel>;
  }
  const rows = s.rows, is: Record<Exclude<Only, "">, (r: SalesPaceRow) => boolean> = {
    up: (r) => r.trend === "up", down: (r) => r.trend === "down" || r.trend === "stopped", soon, under, unsold: (r) => r.trend === "unsold" };
  const n = (o: Exclude<Only, "">) => rows.filter(is[o]).length;
  const q = find.trim().toLowerCase();
  const shown = rows.filter((r) => (!only || is[only](r)) && (!q || nm.prod(r.product).toLowerCase().includes(q) || nm.loc(r.location).toLowerCase().includes(q) || r.product.toLowerCase().includes(q)));
  const cur = rows.find((r) => key(r) === sel) ?? shown[0] ?? rows[0];
  const off = s.week_forecast ? s.week_sold / s.week_forecast - 1 : null;
  const days = s.week_over ? `${day(s.week_start)} to ${day(s.week_end)}` : `${day(s.week_start)} to ${day(s.up_to)}`;
  const held = rows.filter((r) => r.was_out || r.lost > 0);
  return (
    <div className="stack" data-testid="sales-pace">
      <div className="grid-auto">
        <StatTile label={s.week_over ? "Sold in the last week" : "Sold this week so far"} value={qty(s.week_sold)} sub={`units, all products, ${days}`} />
        <StatTile label="Against the forecast" value={off === null ? "—" : signed(off)} tone={off !== null && Math.abs(off) >= 0.2 ? "hl" : undefined}
          sub={s.week_forecast === null ? "no forecast for these days" : `${qty(s.week_forecast)} were forecast for the same days`} />
        <StatTile label="Changing speed" value={`${n("up")} up, ${n("down")} down`} sub={s.weeks_before < 2 ? "needs two months of sales to tell" : "last 4 weeks against the 4 before"} />
        <StatTile label="Gone within a week" value={qty(n("soon"))} sub="at the speed they really sell" tone={n("soon") ? "hl" : undefined} />
      </div>
      {off !== null && Math.abs(off) >= 0.2 && <div className="banner warning"><Badge sev="warning">{off < 0 ? "Selling less than planned" : "Selling more than planned"}</Badge>
        <span>The plan still {off < 0 ? "buys and makes for the higher forecast" : "expects the lower forecast"}. Forecast again with these sales in it, then plan again.</span>
        <span className="spacer" /><a className="btn sm" href={href("demand", "overview")}>Forecast again</a></div>}
      {(s.weeks_now < 4 || s.spread === "month" || held.length > 0) && <div className="banner info" role="note"><span>
        {s.weeks_now < 4 && <>Only {plural(s.weeks_now, "week")} of the last four {s.weeks_now === 1 ? "has" : "have"} sales entered, so the speed is measured over {s.weeks_now === 1 ? "that one" : "those"}. </>}
        {s.spread === "month" && <>Your past sales are monthly totals, so their days are an estimate: each month is spread evenly. </>}
        {held.length > 0 && <>{plural(held.length, "product")} ran out or lost sales in the last four weeks, so {held.length === 1 ? "it" : "they"} could have sold faster than shown.</>}
      </span></div>}
      {cur && <Panel title={`${nm.prod(cur.product)} from ${nm.loc(cur.location)}: sold each week`}>
        <BucketChart labels={s.weeks.map((w) => day(w))} height={220} series={[
          { name: "Sold", color: "var(--series-1)", values: cur.weeks.map((w) => w.sold ?? NaN), kind: "column" },
          ...(cur.weeks.some((w) => w.forecast !== null) ? [{ name: "Forecast", color: "var(--series-2)", values: cur.weeks.map((w) => w.forecast ?? NaN), kind: cur.weeks.length > 1 ? "line" as const : "dots" as const, dash: true }] : []),
        ]} />
        <p className="small muted" style={{ margin: "8px 0 0" }}>
          Sells {qty(cur.pace)} a day{cur.pace_before !== null && <>, {qty(cur.pace_before)} a day in the four weeks before</>}.
          {!s.week_over && <> The last week has sales up to {day(s.up_to)}; its forecast is for the whole week.</>}</p>
      </Panel>}
      <Panel flush title="What is selling" actions={<div className="row wrap" style={{ gap: 8 }}>
        <input className="input" style={{ width: 200 }} placeholder="Product or place" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Find a product" />
        <select className="input" style={{ width: 210 }} value={only} onChange={(e) => setOnly(e.target.value as Only)} aria-label="Show">
          <option value="">Every product</option><option value="up">Speeding up ({n("up")})</option><option value="down">Slowing down ({n("down")})</option>
          <option value="soon">Gone within a week ({n("soon")})</option><option value="under">Well under forecast ({n("under")})</option><option value="unsold">Not selling ({n("unsold")})</option>
        </select></div>}>
        {shown.length === 0 ? <Empty title="No product like that" /> : <div className="table-wrap" style={{ maxHeight: 560 }}>
          <CardTable label="What is selling">
            <thead><tr><th>Product</th><th>Ships from</th><th className="num">Sold {s.week_over ? "last week" : "this week"}</th><th className="num" title="For the same days">Forecast</th>
              <th className="num" title="Over the last four weeks">A day</th><th title="The last four weeks against the four before">Speed</th><th className="num" title="Free to use, and in inspection when the plan counts it">In stock</th><th>Lasts</th><th>Next delivery</th></tr></thead>
            <tbody>
              {shown.slice(0, ROW_LIMIT).map((r) => (
                <PickRow key={key(r)} selected={cur && key(cur) === key(r)} onPick={() => go("execution", "sales", key(r))}>
                  <td><Prod id={r.product} /></td><td><Loc id={r.location} /></td>
                  <td className="num"><b>{qty(r.week_sold)}</b></td>
                  <td className="num">{r.week_forecast === null ? <span className="faint">none</span> : <>{qty(r.week_forecast)}{under(r) && <div><Badge sev="warning">{signed(r.week_sold / r.week_forecast - 1)}</Badge></div>}</>}</td>
                  <td className="num">{qty(r.pace)}</td><td><Trend r={r} /></td>
                  <td className="num">{qty(r.stock)}</td><td><Lasts r={r} /></td>
                  <td>{r.next_in ? <>{qty(r.next_in.qty)} {r.next_in.late ? <>was due {day(r.next_in.date)}</> : <>on {day(r.next_in.date)}</>}
                    {r.gap && !r.next_in.late && <div><Badge sev="warning">after it runs out</Badge></div>}</> : r.made_to_order || r.stock === null ? <span className="faint">—</span> : <span className="faint">Nothing on order</span>}</td>
                </PickRow>))}
            </tbody>
          </CardTable>
        </div>}
        <MoreRows shown={Math.min(shown.length, ROW_LIMIT)} total={shown.length} what="products" how="Find a product or place to narrow the list." />
      </Panel>
      <Reading formula="A day = sold in the last four weeks ÷ their days, less what was brought back; a week nobody entered a sale for is left out. Lasts = stock in hand ÷ that speed. Speeding up or slowing down = a fifth or more against the four weeks before, in at least three weeks out of four."
        soWhat="The plan buys to the forecast. Where the real speed is far from it, forecast again: otherwise the plan buys too much of one thing and runs out of another." />
    </div>
  );
}
