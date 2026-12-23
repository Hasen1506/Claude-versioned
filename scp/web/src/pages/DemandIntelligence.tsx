// Near-term demand from open orders, the price and promotion test, and forecasts that add up over every level.
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { api } from "../api/client";
import { FROM_ORDERS, type OrdersAheadResult } from "../../../../server/engine/ordersAheadTypes";
import type { PriceTestResult } from "../../../../server/engine/priceTestTypes";
import type { Dataset } from "../api/types";
import { CardTable, Edits, Panel, Reading, StatTile } from "../components/ui";
import { useWidth } from "../components/charts";
import { day, dayShort, exactMoney, money, pct, plural, qty } from "../lib/format";
import { Loc, Prod, useNames } from "../lib/names";
import { store, useStore } from "../state/store";

type SubMode = "sensing" | "causal" | "hierarchy";
type HierarchyLevelKey = "total" | "region" | "channel" | "location" | "family" | "sku";

interface HierarchyNodeRow {
  id: string;
  parent_id: string | null;
  level: HierarchyLevelKey;
  depth: number;
  label: string;
  leaf_count: number;
  base_qty: number;
  bottom_up_qty: number;
  top_down_qty: number;
  mint_qty: number;
  mint_adjustment_pct: number;
  variance_weight: number;
}

interface HierarchicalForecastResult {
  ok: boolean;
  elapsed_ms: number;
  levels: HierarchyLevelKey[];
  node_count: number;
  leaf_count: number;
  max_coherence_error: number;
  reconciliation_shift_pct: number;
  summary: {
    base_total: number;
    bottom_up_total: number;
    mint_total: number;
  };
  nodes: HierarchyNodeRow[];
}

const HIERARCHY_PRESETS: { id: string; label: string; levels: HierarchyLevelKey[] }[] = [
  { id: "full6", label: "Every level", levels: ["total", "region", "channel", "location", "family", "sku"] },
  { id: "geo4", label: "By region", levels: ["total", "region", "family", "sku"] },
  { id: "chan4", label: "By kind of place", levels: ["total", "channel", "family", "sku"] },
];
const LEVEL_NAME: Record<HierarchyLevelKey, string> = {
  total: "Company", region: "Region", channel: "Kind of place", location: "Place", family: "Family", sku: "Product",
};

const signedQty = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${qty(Math.abs(Math.round(n)))}`;
const signedPct = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(1)}%`;

function parseDriverCsv(text: string): { date: string; value: number }[] {
  const out: { date: string; value: number }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/[,\t;]/).map((s) => s.trim());
    if (parts.length < 2) continue;
    const d = parts[0];
    const v = Number(parts[1]);
    if (/^\d{4}-\d{2}-\d{2}/.test(d) && Number.isFinite(v) && v > 0) {
      out.push({ date: d.slice(0, 10), value: v });
    }
  }
  return out;
}

export function DemandIntelligence({ ds }: { ds: Dataset }) {
  const [mode, setMode] = useState<SubMode>("sensing");

  return (
    <div className="stack" data-testid="demand-intelligence-root">
      <div className="row wrap" style={{ gap: 8, alignItems: "center", justifyContent: "space-between" }}>
        <div className="row wrap" role="tablist" aria-label="What to look at" style={{ gap: 6 }}>
          <button
            role="tab"
            aria-selected={mode === "sensing"}
            className={`btn sm ${mode === "sensing" ? "primary" : ""}`}
            onClick={() => setMode("sensing")}
            data-testid="intel-tab-sensing"
          >
            Orders already taken
          </button>
          <button
            role="tab"
            aria-selected={mode === "causal"}
            className={`btn sm ${mode === "causal" ? "primary" : ""}`}
            onClick={() => setMode("causal")}
            data-testid="intel-tab-causal"
          >
            Price and promotion
          </button>
          <button
            role="tab"
            aria-selected={mode === "hierarchy"}
            className={`btn sm ${mode === "hierarchy" ? "primary" : ""}`}
            onClick={() => setMode("hierarchy")}
            data-testid="intel-tab-hierarchy"
          >
            Totals that add up
          </button>
        </div>
      </div>

      {mode === "sensing" && <OrdersAhead ds={ds} />}
      {mode === "causal" && <PriceTest ds={ds} />}
      {mode === "hierarchy" && <HierarchyWorkbench ds={ds} />}
    </div>
  );
}

const asShare = (text: string) => (text.trim() === "" || !Number.isFinite(Number(text)) ? null : Math.min(100, Math.max(0, Number(text))) / 100);

/** The coming weeks of the forecast against the orders already taken for them. */
function OrdersAhead({ ds }: { ds: Dataset }) {
  const me = useStore((s) => s.session?.user.email ?? "");
  const [count, setCount] = useState(4), [usual, setUsual] = useState<string[]>([]), [all, setAll] = useState(false);
  const [data, setData] = useState<OrdersAheadResult | null>(null), [err, setErr] = useState<string | null>(null), [done, setDone] = useState("");

  useEffect(() => {
    let live = true;
    const t = window.setTimeout(() => {
      api.ordersAhead(ds, { periods: count, on_order: Array.from({ length: count }, (_, i) => asShare(usual[i] ?? "")) })
        .then((r) => { if (live) { setData(r); setErr(null); } }, (e) => { if (live) setErr(e instanceof Error ? e.message : String(e)); });
    }, 150);
    return () => { live = false; window.clearTimeout(t); };
  }, [ds, count, usual]);

  const unit = data?.period ?? "week", t = data?.totals;
  const use = () => {
    if (!data) return;
    const inView = (o: { date: string }) => data.weeks.some((w) => o.date >= w.start && o.date <= w.end);
    const kept = store.update((d) => {
      d.overrides = [
        ...(d.overrides ?? []).filter((o) => !(o.reason?.startsWith(FROM_ORDERS) && inView(o))),
        ...data.changes.map((c) => ({ ...c, change: null, author: me })),
      ];
    });
    if (!kept) return;
    void store.run("forecast");
    setDone(`${plural(data.changes.length, "number")} in the forecast changed. Undo takes ${data.changes.length === 1 ? "it" : "them"} back.`);
  };
  const shown = data ? (all ? data.rows : data.rows.slice(0, 25)) : [];

  return (
    <div className="stack" data-testid="orders-ahead">
      <Panel title="How much is normally on order by now?" actions={
        <Edits><button className="btn primary sm" onClick={use} disabled={!data?.changes.length} data-testid="use-orders-ahead">
          {data?.changes.length ? `Use these numbers (${data.changes.length})` : "Nothing to change"}</button></Edits>}>
        <p className="small muted" style={{ marginTop: 0 }}>
          If customers have usually placed 70% of a {unit}'s orders by today, enter 70. The rest is then taken from the forecast. Leave a {unit} empty when you don't know: it is raised only where more is already ordered than forecast.
        </p>
        <div className="row wrap" style={{ gap: 12, alignItems: "end" }}>
          <label className="field"><span className="label">Look ahead</span>
            <select className="input" value={count} aria-label="Look ahead" onChange={(e) => setCount(Number(e.target.value))}>
              {[1, 2, 3, 4, 5, 6, 8].map((n) => <option key={n} value={n}>{plural(n, unit)}</option>)}
            </select></label>
          {(data?.weeks ?? []).slice(0, count).map((w, i) => (
            <label className="field" key={w.start} style={{ width: 128 }}><span className="label">{unit === "month" ? "Month" : "Week"} of {dayShort(w.start)}</span>
              <input className="input" type="number" min={0} max={100} inputMode="numeric" placeholder="% if known" value={usual[i] ?? ""}
                onChange={(e) => setUsual((u) => Array.from({ length: 8 }, (_, k) => (k === i ? e.target.value : u[k] ?? "")))} /></label>
          ))}
        </div>
      </Panel>

      {done && <div className="banner info" role="status">{done}</div>}
      {err && <div className="banner error" role="alert">{err}</div>}
      {data && t && (data.rows.length === 0
        ? <Panel><p className="muted" style={{ margin: 0 }}>There is no forecast yet. Add your sales history first.</p></Panel>
        : <>
          <div className="grid-auto">
            <StatTile label={`Forecast, ${plural(data.weeks.length, unit)}`} value={qty(t.forecast)} sub="Units, before this check" />
            <StatTile label="Already ordered" value={qty(t.orders)} sub={t.forecast > 0 ? `${pct(t.orders / t.forecast, 0)} of the forecast` : "No forecast"} />
            <StatTile label="Expected with the orders" value={qty(t.expected)} sub={Math.abs(t.expected - t.forecast) < 0.5 ? "Same as the forecast" : `${signedQty(t.expected - t.forecast)} units`} />
            <StatTile label="Products that change" value={t.raised + t.lowered} sub={`${t.raised} higher, ${t.lowered} lower`} />
          </div>
          {(t.kept > 0 || data.not_in_forecast > 0) && <p className="small muted" style={{ margin: 0 }}>
            {t.kept > 0 && `${plural(t.kept, "number")} you entered yourself ${t.kept === 1 ? "stays as it is" : "stay as they are"}. `}
            {data.not_in_forecast > 0 && `${plural(data.not_in_forecast, "product")} with orders ${data.not_in_forecast === 1 ? "has" : "have"} no forecast; the plan supplies those orders all the same.`}</p>}
          <Panel title={unit === "month" ? "Month by month" : "Week by week"}><AheadChart weeks={data.weeks} /></Panel>
          <Panel flush title="By product" actions={data.rows.length > 25 && <button className="btn sm" onClick={() => setAll(!all)}>{all ? "Show the largest changes" : `Show all ${data.rows.length}`}</button>}>
            <div className="table-wrap">
              <CardTable label="Forecast and orders by product">
                <thead><tr><th>Product</th><th>Place</th><th className="num">Forecast</th><th className="num">Already ordered</th><th className="num">Expected</th><th className="num">Change</th></tr></thead>
                <tbody>{shown.map((r) => (
                  <tr key={`${r.location}|${r.product}`}>
                    <td><b><Prod id={r.product} /></b></td><td><Loc id={r.location} /></td>
                    <td className="num">{qty(r.forecast)}</td><td className="num">{qty(r.orders)}</td>
                    <td className="num"><b>{qty(r.expected)}</b></td>
                    <td className="num">{Math.abs(r.expected - r.forecast) < 0.5 ? "None" : signedQty(r.expected - r.forecast)}</td>
                  </tr>
                ))}</tbody>
              </CardTable>
            </div>
          </Panel>
          <Reading
            formula={`Expected = already ordered + forecast × (100% − the share normally on order). Without a share: the larger of the forecast and what is already ordered.`}
            soWhat="Orders that have already left this week count as ordered. Overdue orders belong to weeks that are over, so they are not counted here."
          />
        </>)}
    </div>
  );
}

const BARS = [["forecast", "Forecast", "var(--text-3)"], ["orders", "Already ordered", "var(--series-2)"], ["expected", "Expected", "var(--series-1)"]] as const;

function AheadChart({ weeks }: { weeks: OrdersAheadResult["weeks"] }) {
  const [box, W] = useWidth<SVGSVGElement>(720);
  const top = Math.max(1, ...weeks.flatMap((w) => [w.forecast, w.orders, w.expected]));
  const H = 220, left = 56, base = H - 28, tall = base - 14, group = (W - left - 8) / Math.max(1, weeks.length);
  const bar = Math.min(28, Math.max(6, (group - 14) / 3));
  return (
    <div>
      <div className="row wrap small" style={{ gap: 14, marginBottom: 8 }}>
        {BARS.map(([k, label, fill]) => <span key={k} className="row" style={{ gap: 6 }}><span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: 2, background: fill }} />{label}</span>)}
      </div>
      <svg ref={box} viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }} role="img"
        aria-label={weeks.map((w) => `${day(w.start)}: forecast ${qty(w.forecast)}, already ordered ${qty(w.orders)}, expected ${qty(w.expected)}`).join("; ")}>
        {[0, 0.5, 1].map((f) => <g key={f}>
          <line x1={left} x2={W - 8} y1={base - tall * f} y2={base - tall * f} stroke="var(--border)" />
          <text x={left - 8} y={base - tall * f + 4} textAnchor="end" fontSize="12" fill="var(--text-3)">{qty(Math.round(top * f))}</text></g>)}
        {weeks.map((w, i) => <g key={w.start}>
          {BARS.map(([k, label, fill], b) => <rect key={k} x={left + group * (i + 0.5) + (b - 1.5) * (bar + 2)} width={bar} y={base - (tall * w[k]) / top} height={(tall * w[k]) / top} rx={2} fill={fill}>
            <title>{`${day(w.start)}, ${label.toLowerCase()}: ${qty(w[k])}`}</title></rect>)}
          {(group > 44 || i % 2 === 0) && <text x={left + group * (i + 0.5)} y={H - 8} textAnchor="middle" fontSize="12" fill="var(--text-2)">{group > 104 ? day(w.start) : dayShort(w.start)}</text>}
        </g>)}
      </svg>
    </div>
  );
}

/** What a price change or a promotion would do to the open forecast. */
function PriceTest({ ds }: { ds: Dataset }) {
  const nm = useNames(), cur = ds.settings.currency;
  const [promo, setPromo] = useState(""), [price, setPrice] = useState(0), [discount, setDiscount] = useState(15), [other, setOther] = useState(0);
  const [assumed, setAssumed] = useState(1.5), [name, setName] = useState(""), [csv, setCsv] = useState(""), [open, setOpen] = useState(false);
  const [data, setData] = useState<PriceTestResult | null>(null), [err, setErr] = useState<string | null>(null);
  const series = useMemo(() => parseDriverCsv(csv), [csv]);

  useEffect(() => {
    let live = true;
    const t = window.setTimeout(() => {
      api.priceTest(ds, {
        promo_product: promo || null, price_change_pct: price, promo_discount_pct: discount, other_change_pct: other,
        assumed_response: assumed, other_name: name, ...(series.length ? { series } : {}),
      }).then((r) => { if (live) { setData(r); setErr(null); } }, (e) => { if (live) { setErr(e instanceof Error ? e.message : String(e)); setData(null); } });
    }, 150);
    return () => { live = false; window.clearTimeout(t); };
  }, [ds, promo, price, discount, other, assumed, name, series]);

  const change = (v: number | null) => (v === null ? "Not known" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${money(Math.abs(v), cur)}`);
  const t = data?.totals;
  const slider = (label: string, value: number, shown: string, min: number, max: number, set: (v: number) => void, step = 1) => (
    <label className="risk-slider">
      <span className="row between small"><span>{label}</span><b className="mono">{shown}</b></span>
      <input type="range" min={min} max={max} step={step} value={value} aria-valuetext={shown} onChange={(e) => set(Number(e.target.value))} />
    </label>
  );
  const sideText = (r: PriceTestResult["rows"][number]) => ({
    promoted: "On promotion", other_family: "Another family: not looked at", not_measured: "Too few past promotions to tell",
    no_effect: "No effect seen in past promotions", measured: `${signedPct(r.side_rate * 100)} in past promotions`,
  })[r.side];

  return (
    <div className="stack" data-testid="price-test">
      <Panel title="Change a price or run a promotion">
        <div className="risk-slider-grid">
          <label className="field">
            <span className="label">Product on promotion</span>
            <select className="input" value={data?.promo_product ?? promo} onChange={(e) => setPromo(e.target.value)}>
              {data ? data.rows.map((r) => <option key={r.product} value={r.product}>{r.name}</option>) : <option value="">…</option>}
            </select>
          </label>
          {slider("Promotion discount", discount, `${discount}%`, 0, 60, setDiscount)}
          {slider("Change of all prices", price, signedPct(price), -30, 30, setPrice)}
          {slider(series.length ? `Change of ${name.trim() || "your series"}` : "Demand change from something else", other, signedPct(other), -40, 40, setOther)}
          {slider("1% cheaper sells (if not measured)", assumed, `${assumed.toFixed(1)}% more`, 0, 4, setAssumed, 0.1)}
          <button type="button" className="btn sm" style={{ justifySelf: "start" }} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Close the outside series" : "Add an outside series"}</button>
        </div>
        {open && <div className="grid-2" style={{ marginTop: 14 }}>
          <label className="field"><span className="label">What it is</span>
            <input className="input" value={name} maxLength={80} placeholder="Rainfall, visitors, a price index" onChange={(e) => setName(e.target.value)} /></label>
          <label className="field"><span className="label">Date and value, one per line, on the dates of your sales history</span>
            <textarea className="input mono" rows={4} value={csv} placeholder={"2026-01-05,104.2\n2026-01-12,112.8"} onChange={(e) => setCsv(e.target.value)} /></label>
        </div>}
        {data?.other && <p className="small" role="status" style={{ marginBottom: 0 }}>{data.other.significant
          ? <>Over {plural(data.other.points, "date")}, sales moved {data.other.response.toFixed(2)}% for each 1% of {data.other.name}, which explains {pct(data.other.fit, 0)} of the movement. Effect here: {signedPct(data.other_effect_pct)}.</>
          : data.other.points < 8 ? <>Only {plural(data.other.points, "date")} match{data.other.points === 1 ? "es" : ""} your sales history; 8 are needed to measure an effect. None is counted.</>
            : <>Sales show no clear link with {data.other.name} over {data.other.points} dates, so no effect is counted.</>}</p>}
      </Panel>

      {err && <div className="banner error" role="alert">{err}</div>}
      {data && t && <>
        <div className={`banner ${t.measured_qty < t.qty ? "warning" : "info"}`}>{t.measured_qty >= t.qty ? "The price effect of every product is measured from your sales history."
          : t.measured_qty <= 0 ? "This is an estimate. Your sales history shows no price effect for any product, so the result rests on the assumption you set above. Sales history with the price of each sale lets the app measure it."
            : `This is partly an estimate: for ${pct(1 - t.measured_qty / t.qty, 0)} of the units the price effect is the assumption you set above.`}</div>
        <div className="grid-auto">
          <StatTile label="Units" value={signedQty(t.new_qty - t.qty)} sub={`${qty(t.qty)} to ${qty(t.new_qty)} in the open forecast`} />
          <StatTile label="Sales value" value={change(t.revenue_change)} sub={t.without_price ? `${plural(t.without_price, "product")} without a price left out` : "At the changed prices"} />
          <StatTile label="Margin" value={change(t.margin_change)} sub={t.without_price + t.without_cost ? `${plural(t.without_price + t.without_cost, "product")} without a price or cost left out` : "After the cost of the units"} />
          {discount > 0 && <StatTile label="Pays for itself at" value={data.break_even_pct === null ? "Never" : `${signedPct(data.break_even_pct)} units`}
            sub={data.break_even_pct === null ? "The lower price does not cover the cost, or one of them is not known" : "Not an estimate: worked out from price and cost"} />}
        </div>
        <Panel flush title="By product">
          <div className="table-wrap">
            <CardTable label="Effect by product">
              <thead><tr><th>Product</th><th className="num">Price</th><th className="num">1% cheaper sells</th><th>Effect of the promotion</th><th className="num">Units now</th><th className="num">Units then</th><th className="num">Sales value</th><th className="num">Margin</th></tr></thead>
              <tbody>{data.rows.map((r) => (
                <tr key={r.product}>
                  <td><b>{nm.prod(r.product)}</b></td>
                  <td className="num">{r.price === null ? "No price" : exactMoney(r.price, cur)}</td>
                  <td className="num">{(-r.response).toFixed(1)}% more<div className="small muted">{r.response_basis === "measured" ? `measured on ${r.points} sales` : "assumed"}</div></td>
                  <td>{sideText(r)}</td>
                  <td className="num">{qty(r.qty)}</td><td className="num"><b>{qty(r.new_qty)}</b></td>
                  <td className="num">{change(r.revenue_change)}</td><td className="num">{change(r.margin_change)}</td>
                </tr>
              ))}</tbody>
            </CardTable>
          </div>
        </Panel>
        <p className="small muted" style={{ margin: 0 }}>Only the open part of the forecast changes. Orders already taken keep their price and quantity. Nothing is saved; enter a promotion under Promotions to plan it.</p>
      </>}
    </div>
  );
}

/** Forecasts made at every level, and the one set of numbers that adds up over all of them. */
function HierarchyWorkbench({ ds }: { ds: Dataset }) {
  const [presetId, setPresetId] = useState<string>("full6");
  const [levelFilter, setLevelFilter] = useState<string>("all");
  const [data, setData] = useState<HierarchicalForecastResult | null>(null);
  const [err, setErr] = useState<string | null>(null), [all, setAll] = useState(false);

  const preset = HIERARCHY_PRESETS.find((p) => p.id === presetId) ?? HIERARCHY_PRESETS[0];

  const run = useCallback(async () => {
    setErr(null);
    try {
      const res = (await api.demandHierarchy(ds, { levels: preset.levels })) as HierarchicalForecastResult;
      setData(res);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [ds, preset]);

  useEffect(() => {
    void run();
  }, [run]);

  const visibleNodes = useMemo(() => {
    if (!data) return [];
    if (levelFilter === "all") return [...data.nodes].sort((a, b) => a.id.localeCompare(b.id));
    return data.nodes.filter((n) => n.level === levelFilter);
  }, [data, levelFilter]);

  return (
    <div className="stack" data-testid="demand-hierarchy-view">
      <Panel title="Totals that agree at every level">
        <p className="small muted" style={{ marginTop: 0 }}>
          A total forecast on its own rarely equals the sum of the products under it. Here every level is forecast, and the differences are shared out: levels that usually miss by less move less. Use it to check the forecast; it does not change it.
        </p>
        <div className="row wrap" style={{ gap: 12 }}>
          <span className="seg" role="group" aria-label="Levels">
            {HIERARCHY_PRESETS.map((p) => (
              <button key={p.id} type="button" className={presetId === p.id ? "on" : ""} aria-pressed={presetId === p.id} data-testid={`hierarchy-preset-${p.id}`}
                onClick={() => { setPresetId(p.id); setLevelFilter("all"); }}>{p.label}</button>
            ))}
          </span>
          {data && <label className="row small" style={{ gap: 6 }}>Show
            <select className="input" aria-label="Show level" value={levelFilter} onChange={(e) => setLevelFilter(e.target.value)}>
              <option value="all">All levels ({data.node_count})</option>
              {data.levels.map((l) => <option key={l} value={l}>{LEVEL_NAME[l]} ({data.nodes.filter((n) => n.level === l).length})</option>)}
            </select></label>}
        </div>
      </Panel>

      {err && <div className="banner error" role="alert">{err}</div>}
      {data && (data.node_count === 0 ? <Panel><p className="muted" style={{ margin: 0 }}>There is no forecast yet. Add your sales history first.</p></Panel> : <>
        <div className="grid-auto">
          <StatTile label="Total forecast on its own" value={qty(data.summary.base_total)} sub="From the sales of all products together" />
          <StatTile label="Sum of the products" value={qty(data.summary.bottom_up_total)} sub="What the plan uses" />
          <StatTile label="Agreed total" value={qty(data.summary.mint_total)} sub={`${signedPct(data.summary.bottom_up_total > 0 ? (data.summary.mint_total / data.summary.bottom_up_total - 1) * 100 : 0)} against the sum of the products`} />
          <StatTile label="Adds up at every level" value={data.max_coherence_error < 1e-6 ? "Yes" : "No"} sub={`${plural(data.leaf_count, "product and place", "products and places")} on ${data.levels.length} levels`} />
        </div>
        <Panel flush title="Level by level" actions={visibleNodes.length > 60 && <button className="btn sm" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${visibleNodes.length}`}</button>}>
          <div className="table-wrap">
            <CardTable label="Forecast by level">
              <thead><tr><th>Name</th><th>Level</th><th className="num">On its own</th><th className="num">Sum of its products</th><th className="num">Split from the total</th><th className="num">Agreed</th><th className="num">Agreed against its own</th></tr></thead>
              <tbody>{(all ? visibleNodes : visibleNodes.slice(0, 60)).map((nd) => (
                <tr key={nd.id}>
                  <td style={{ fontWeight: nd.level === "sku" ? 400 : 600 }}><span className="level-name" style={{ "--depth": levelFilter === "all" ? nd.depth : 0 } as CSSProperties}>{nd.label}</span></td>
                  <td>{LEVEL_NAME[nd.level]}</td>
                  <td className="num">{qty(Math.round(nd.base_qty))}</td><td className="num">{qty(Math.round(nd.bottom_up_qty))}</td>
                  <td className="num">{qty(Math.round(nd.top_down_qty))}</td><td className="num"><b>{qty(Math.round(nd.mint_qty))}</b></td>
                  <td className="num">{signedPct(nd.mint_adjustment_pct)}</td>
                </tr>
              ))}</tbody>
            </CardTable>
          </div>
        </Panel>
        <Reading
          formula="Agreed numbers are the set that adds up at every level and moves each forecast least, weighted by how far that forecast usually misses (weighted least squares, MinT)."
          soWhat="A large difference at one level means the products under it do not add up to what their total has been selling. Look there first."
        />
      </>)}
    </div>
  );
}
