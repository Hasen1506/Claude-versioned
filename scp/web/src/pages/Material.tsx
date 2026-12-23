// A product at a place (≈ SAP material master, MRP views 1–4, with the MD04 stock/requirements list): how it is
// planned there, how it is supplied and made, and, once a plan has run, every receipt and requirement by date
// with the stock after each. The index lists every product at every place, filterable by who plans it.
import { useMemo, useState } from "react";
import type { Dataset, LocationProduct, PlanResult, Product, ProductionSource, PurchasingSource } from "../api/types";
import { StockGrid } from "../components/StockGrid";
import { Badge, CardTable, Edits, Empty, Panel, StageHeader, Tabs, useTooltip, PickRow } from "../components/ui";
import { useWidth } from "../components/charts";
import { closestFromTarget } from "../lib/domGuards";
import { day, money, plural, qty, TYPE_LABEL } from "../lib/format";
import { useNames } from "../lib/names";
import { buildMd04Timeline, type Md04ChartPoint } from "../lib/planningViews";
import { go, href } from "../lib/router";
import { codeLabel } from "../lib/situations";
import { SchemaForm } from "../schema/SchemaForm";
import { freshness, store, usePlanTrace, useStore } from "../state/store";
import {
  computeCriticalRatio,
  STRATEGY_BEHAVIOR,
  type SafetyMethod,
} from "../lib/safetyMath";

type Tab = "stock" | "basic" | "purchasing" | "mrp1" | "mrp2" | "mrp3" | "mrp4" | "work" | "costing";
const TABS: { id: Tab; label: string }[] = [
  { id: "stock", label: "Stock and needs" },
  { id: "basic", label: "Basics" },
  { id: "purchasing", label: "Suppliers" },
  { id: "mrp1", label: "Ordering" },
  { id: "mrp2", label: "Lead times and stock" },
  { id: "mrp3", label: "Forecast, orders, safety stock" },
  { id: "mrp4", label: "Parts" },
  { id: "work", label: "Work scheduling" },
  { id: "costing", label: "Cost and value" },
];
const BASIC_FIELDS = ["name", "type", "division", "family", "material_group", "base_uom", "setup_group", "purchasing_group", "hsn_code", "storage_condition", "shelf_life_days", "weight_kg", "volume_m3"];
const COSTING_PRODUCT_FIELDS = ["standard_cost", "price"];
const COSTING_LP_FIELDS = ["unit_value", "holding_rate"];
const MRP1 = ["mrp_group", "mrp_type", "advanced_planning", "mrp_controller", "reorder_point", "lot_sizing", "max_stock", "planning_time_fence_days", "firming_type",
  "rescheduling_horizon_days", "reschedule_out_tolerance_days"];
const MRP2 = ["procurement", "phantom", "withdraw_from", "direct_production", "on_hand", "gr_processing_days", "safety_time_days",
  "float_before_workdays", "float_after_workdays", "unit_value", "discontinued_on", "follow_up"];
const MRP3 = ["strategy", "consumption_backward_days", "consumption_forward_days", "demand_time_fence_days", "holding_rate",
  "ddmrp_buffer", "max_service_days"];

const STRATEGY_SHORT: Record<string, string> = {
  MTS: "To stock, from the forecast",
  MTS_CONSUME: "To stock",
  MTO: "To order",
  ATO: "Assembled to order",
  ASSEMBLY: "Forecast on the assembly",
};

const SAFETY_METHODS: { id: SafetyMethod; title: string; short: string; modeTag: string; explain: string }[] = [
  {
    id: "none",
    title: "No buffer",
    short: "No buffer",
    modeTag: "Off",
    explain: "Order exactly what is needed. Usual for products made to order, or that arrive the same day.",
  },
  {
    id: "fixed",
    title: "Fixed units",
    short: "Fixed units",
    modeTag: "Same all year",
    explain: "Always keep the same number in reserve, 50 units say, whatever the season.",
  },
  {
    id: "days_of_supply",
    title: "Days of cover",
    short: "Days of cover",
    modeTag: "Follows demand",
    explain: "Keep enough for so many days of demand: more in peak season, less in slow weeks.",
  },
  {
    id: "service_level",
    title: "Service level (%)",
    short: "Service level",
    modeTag: "Follows demand",
    explain: "Keep enough that in this share of reorder cycles nothing runs out.",
  },
  {
    id: "fill_rate",
    title: "Unit fill rate (%)",
    short: "Fill rate",
    modeTag: "Follows demand",
    explain: "Keep enough that this share of the units customers ask for ships from stock.",
  },
];

function formatSafetyStock(lp?: LocationProduct | null): string {
  const ss = lp?.safety_stock;
  if (!ss || !ss.method || ss.method === "none") return "No buffer";
  if (ss.method === "fixed") return `Fixed ${qty(ss.qty ?? 0)}`;
  if (ss.method === "days_of_supply") return `${qty(ss.days ?? 0)} days cover`;
  if (ss.method === "service_level") return `Service level ${Math.round((ss.service_level ?? 0.95) * 100)}%`;
  if (ss.method === "fill_rate") return `Fill rate ${Math.round((ss.service_level ?? 0.98) * 100)}%`;
  return String(ss.method).replace(/_/g, " ");
}

/** Change the way safety stock is set, starting from the company's own defaults and what the plan keeps today. */
function withMethod(ds: Dataset, cur: Record<string, unknown> | undefined, method: SafetyMethod, planned: number | null) {
  const next: Record<string, unknown> = { ...(cur ?? { review_period_days: 7, distribution: "normal" }), method };
  if (method === "fixed" && !(Number(next.qty) > 0)) next.qty = planned ?? 0;
  if (method === "days_of_supply" && !(Number(next.days) > 0)) next.days = 7;
  if ((method === "service_level" || method === "fill_rate") && !(Number(next.service_level) > 0)) {
    next.service_level = ds.settings.default_service_level ?? 0.95;
  }
  if ((method === "service_level" || method === "fill_rate") && next.demand_cv == null) {
    next.demand_cv = ds.inventory?.default_demand_cv ?? 0.3;
  }
  return next;
}

function upsertLocationProduct(loc: string, prod: string, mutate: (lp: Record<string, unknown>) => void) {
  store.update((d) => {
    const list = (d.location_products ??= []);
    let idx = list.findIndex((x) => x.location === loc && x.product === prod);
    if (idx < 0) {
      list.push({
        location: loc,
        product: prod,
        mrp_controller: "",
        procurement: "any",
        phantom: false,
        float_before_workdays: 0,
        float_after_workdays: 0,
        strategy: "MTS_CONSUME",
        mrp_type: "deterministic",
        on_hand: 0,
        lot_sizing: { policy: "L4L", min_qty: 0, ordering_cost: 0 },
        safety_stock: { method: "none", review_period_days: 7, distribution: "normal" },
        safety_time_days: 0,
        planning_time_fence_days: 0,
        firming_type: 0,
        demand_time_fence_days: 0,
        gr_processing_days: 0,
        consumption_backward_days: 14,
        consumption_forward_days: 14,
        ddmrp_buffer: false,
        direct_production: false,
      } as unknown as LocationProduct);
      idx = list.length - 1;
    }
    const next = structuredClone(list[idx]) as unknown as Record<string, unknown>;
    mutate(next);
    list[idx] = next as unknown as LocationProduct;
  });
}
/** Each order covers…: the lot-size rule in plain words (L4L, POQ and EOQ are glossary terms, not labels). */
export function orderingLabel(policy?: string | null, periods?: number | null): string {
  if (!policy) return "company default";
  const n = periods ?? 1;
  return ({ L4L: "exactly what's needed", FIXED: "fixed batches", EOQ: "economic batch size", MIN_MAX: "top up to a maximum",
    PPB: "periods while holding stays within an order's cost", LUC: "periods at the least cost a unit",
    GROFF: "periods by Groff's rule",
    POQ: n === 1 ? "a period's need" : `${n} periods' need` } as Record<string, string>)[policy] ?? policy.toLowerCase();
}

export function Material({ route }: { route: string[] }) {
  const ds = useStore((s) => s.dataset);
  if (!ds) return null;
  const [, prod, loc, tab] = route;
  return prod && loc ? <MaterialPage ds={ds} prod={prod} loc={loc} tab={(TABS.some((t) => t.id === tab) ? tab : "stock") as Tab} />
    : <MaterialIndex ds={ds} />;
}

/** How a product reaches a place, from the master data alone (no plan needed). */
function supplyWays(ds: Dataset, loc: string, prod: string) {
  const makes = (ds.production_sources ?? []).filter((p) => p.location === loc && p.product === prod);
  const buys = (ds.purchasing_sources ?? []).filter((p) => p.location === loc && p.product === prod);
  const stocking = new Set((ds.locations ?? []).filter((l) => l.type !== "supplier" && l.type !== "customer").map((l) => l.id));
  const ships = (ds.lanes ?? []).filter((l) => l.destination === loc && stocking.has(l.origin) && (!l.products?.length || l.products.includes(prod)));
  const co = (ds.production_sources ?? []).filter((p) => p.location === loc && (p.co_products ?? []).some((c) => c.product === prod));
  return { makes, buys, ships, co };
}

// ------------------------------------------------------------------------------------------------
function MaterialIndex({ ds }: { ds: Dataset }) {
  const plan = useStore((s) => s.runs.plan.data);
  const nm = useNames();
  const [q, setQ] = useState("");
  const [ctl, setCtl] = useState("");
  const [place, setPlace] = useState("");
  const [ppdsOnly, setPpdsOnly] = useState(false);
  const [grid, setGrid] = useState(false);
  const [inlineEdit, setInlineEdit] = useState(false);
  const kept = useMemo(() => new Set((ds.locations ?? []).filter((l) => l.type !== "supplier" && l.type !== "customer").map((l) => l.id)), [ds]);
  const rows = useMemo(() => {
    const m = new Map<string, { loc: string; prod: string; lp?: LocationProduct }>();
    const put = (loc: string, prod: string, lp?: LocationProduct) => {
      if (!kept.has(loc)) return;
      const k = `${loc}|${prod}`;
      if (!m.has(k) || lp) m.set(k, { loc, prod, lp: lp ?? m.get(k)?.lp });
    };
    for (const lp of ds.location_products ?? []) put(lp.location, lp.product, lp);
    for (const n of plan?.nodes ?? []) put(n.location, n.product);
    for (const d of ds.demand ?? []) put(d.location, d.product);
    for (const ps of ds.production_sources ?? []) {
      put(ps.location, ps.product);
      for (const c of ps.components ?? []) put(ps.location, c.product);
    }
    for (const pu of ds.purchasing_sources ?? []) if (pu.location) put(pu.location, pu.product);
    for (const ln of ds.lanes ?? []) for (const pr of ln.products ?? []) { put(ln.origin, pr); put(ln.destination, pr); }
    return [...m.values()].sort((a, b) => nm.prod(a.prod).localeCompare(nm.prod(b.prod)) || nm.loc(a.loc).localeCompare(nm.loc(b.loc)));
  }, [ds, plan, kept, nm]);
  const problems = useMemo(() => {
    const m = new Map<string, { n: number; error: boolean }>();
    for (const e of plan?.exceptions ?? []) {
      if (!e.location || !e.product || e.severity === "info") continue;
      const k = `${e.location}|${e.product}`;
      const c = m.get(k) ?? { n: 0, error: false };
      m.set(k, { n: c.n + 1, error: c.error || e.severity === "error" });
    }
    return m;
  }, [plan]);
  const controllers = [...new Set((ds.location_products ?? []).map((x) => x.mrp_controller).filter(Boolean))].sort() as string[];
  const explicitPpdsCount = useMemo(() => rows.filter((r) => Boolean(r.lp?.advanced_planning)).length, [rows]);
  const shown = rows.filter((r) => (!ctl || (ctl === "-" ? !r.lp?.mrp_controller : r.lp?.mrp_controller === ctl))
    && (!place || r.loc === place)
    && (!ppdsOnly || Boolean(r.lp?.advanced_planning))
    && (!q || `${nm.prod(r.prod)} ${r.prod} ${nm.loc(r.loc)}`.toLowerCase().includes(q.toLowerCase())));
  const ptype = (id: string) => (ds.products ?? []).find((p) => p.id === id)?.type ?? "";

  const updateMethodInline = (loc: string, prod: string, method: SafetyMethod) => {
    const node = plan?.nodes.find((n) => n.location === loc && n.product === prod);
    upsertLocationProduct(loc, prod, (obj) => {
      obj.safety_stock = withMethod(ds, obj.safety_stock as Record<string, unknown> | undefined, method,
        node ? Math.round(node.buckets[0]?.safety_stock ?? 0) : null);
    });
  };

  const updateSafetyValueInline = (loc: string, prod: string, method: SafetyMethod, raw: number) => {
    if (!Number.isFinite(raw) || raw < 0) return;
    upsertLocationProduct(loc, prod, (obj) => {
      const cur = (obj.safety_stock as Record<string, unknown> | undefined) ?? { method, review_period_days: 7, distribution: "normal" };
      const next: Record<string, unknown> = { ...cur, method };
      if (method === "fixed") next.qty = raw;
      else if (method === "days_of_supply") next.days = raw;
      else if (method === "service_level" || method === "fill_rate") {
        next.service_level = Math.min(0.999, Math.max(0.5, raw / 100));
      }
      obj.safety_stock = next;
    });
  };

  const planFresh = useStore((s) => freshness(s, "plan"));
  const planRunning = useStore((s) => s.runs.plan.running);

  return (
    <div>
      <StageHeader title="Products at places" kicker={<>Every product at every place it is kept, and how it is planned there:
        ordering, lead times, strategy, safety stock and bill of materials. Open one for everything about it, or choose <b>Edit in the table</b> to change several here.</>}
        how={<>This is each product's planning record at one place, with its stock and needs day by day on the
          same page. <b>Safety stock</b> supports five rules: No buffer, Fixed units, Days of cover, Service level and Fill rate.</>} />
      <div className="content stack">
        {plan && planFresh === "stale" && (
          <div className="impact-preview-bar has-changes" role="status" data-testid="material-index-stale-bar">
            <div className="impact-preview-top">
              <div>
                <b>Settings changed since the last plan.</b>{" "}
                <span className="muted small">Plan again to see the new orders and stock.</span>
              </div>
              <button type="button" className="btn sm primary" disabled={planRunning} onClick={() => store.run("plan")}>
                {planRunning ? "Recalculating…" : "Plan again"}
              </button>
            </div>
          </div>
        )}
        <div className="row wrap">
          <input className="input" style={{ maxWidth: 240 }} placeholder="Find a product or place…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find" />
          <select className="select" style={{ width: "auto" }} value={ctl} onChange={(e) => setCtl(e.target.value)} aria-label="Planned by">
            <option value="">Planned by: anyone</option>
            {controllers.map((c) => <option key={c} value={c}>{c}</option>)}
            <option value="-">Planned by: nobody yet</option>
          </select>
          <select className="select" style={{ width: "auto" }} value={place} onChange={(e) => setPlace(e.target.value)} aria-label="Place">
            <option value="">Every place</option>
            {[...kept].map((l) => <option key={l} value={l}>{nm.loc(l)}</option>)}
          </select>
          <button
            type="button"
            className={`btn sm ${ppdsOnly ? "primary" : ""}`}
            onClick={() => setPpdsOnly((v) => !v)}
            aria-pressed={ppdsOnly}
            data-testid="material-ppds-filter-btn"
            title="Only products marked for detailed scheduling"
          >
            Scheduled only ({explicitPpdsCount})
          </button>
          <span className="small muted">{shown.length} of {rows.length}</span>
          <span className="spacer" />
          <Edits>
            <button
              type="button"
              className={`btn sm ${inlineEdit ? "primary" : ""}`}
              onClick={() => setInlineEdit((v) => !v)}
              aria-pressed={inlineEdit}
              data-testid="material-inline-edit-btn"
            >
              {inlineEdit ? "Done editing" : "Edit in the table"}
            </button>
            <button className="btn sm" onClick={() => setGrid(!grid)} aria-expanded={grid}>Enter stock on hand as a grid</button>
          </Edits>
        </div>
        {inlineEdit && (
          <div className="banner info" role="status">
            <span>Change made to stock or to order, scheduling, ordering, safety stock and stock on hand here. Open a row for everything else.</span>
          </div>
        )}
        {grid && <StockGrid ds={ds} onClose={() => setGrid(false)} />}
        {rows.length === 0 ? <Panel><Empty title="No products at places yet">
          <p>Say where each product is kept, and how it gets there, in <a href={href("setup", "products")}>Set up → Products</a>.</p></Empty></Panel> : (
          <Panel flush>
            <div className="table-wrap">
              <CardTable label="Products at places">
                <thead><tr><th>Product</th><th>Place</th><th>Made</th><th>Scheduling</th><th>Ordering</th><th>Safety stock</th><th className="num">On hand</th><th>Plan</th></tr></thead>
                <tbody>{shown.map((r) => {
                  const w = supplyWays(ds, r.loc, r.prod);
                  const isMade = w.makes.length > 0;
                  const x = problems.get(`${r.loc}|${r.prod}`);
                  const ssMethod = (r.lp?.safety_stock?.method ?? "none") as SafetyMethod;
                  const ssVal =
                    ssMethod === "fixed"
                      ? (r.lp?.safety_stock?.qty ?? 0)
                      : ssMethod === "days_of_supply"
                      ? (r.lp?.safety_stock?.days ?? 0)
                      : ssMethod === "service_level" || ssMethod === "fill_rate"
                      ? Math.round((r.lp?.safety_stock?.service_level ?? (ssMethod === "fill_rate" ? 0.98 : 0.95)) * 1000) / 10
                      : 0;
                  const ssUnit = ssMethod === "fixed" ? "u" : ssMethod === "days_of_supply" ? "d" : "%";
                  const prodType = ptype(r.prod);
                  const isComponent = prodType === "RM" || prodType === "SFG";
                  const strat = r.lp?.strategy ?? (isComponent ? "" : "MTS_CONSUME");
                  const isPpds = Boolean(r.lp?.advanced_planning);
                  return (
                    <tr
                      key={`${r.loc}|${r.prod}`}
                      className="clickable"
                      onClick={(e) => {
                        if (closestFromTarget(e.target, "input, select, button, a")) return;
                        go("material", r.prod, r.loc);
                      }}
                    >
                      <td><a href={href("material", r.prod, r.loc)} onClick={(e) => e.stopPropagation()}><b>{nm.prod(r.prod)}</b></a> <span className="faint small">{TYPE_LABEL[prodType] ?? prodType}</span>
                        {r.lp?.phantom && <Badge sev="info">phantom</Badge>}</td>
                      <td>{nm.loc(r.loc)}{r.lp?.mrp_controller && <div className="faint small">{r.lp.mrp_controller}</div>}</td>
                      <td className="small">
                        {inlineEdit ? (
                          <select
                            className="md-inline-input"
                            aria-label={`Planning strategy for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                            value={strat || "MTS_CONSUME"}
                            onChange={(e) => {
                              const nextStrat = e.target.value;
                              upsertLocationProduct(r.loc, r.prod, (obj) => { obj.strategy = nextStrat; });
                            }}
                          >
                            <option value="MTS">To stock, from the forecast alone</option>
                            <option value="MTS_CONSUME">To stock, orders use up the forecast</option>
                            <option value="MTO">To order</option>
                            <option value="ATO">Assembled to order</option>
                            <option value="ASSEMBLY">Forecast on the assembly</option>
                          </select>
                        ) : strat ? (
                          <span>{STRATEGY_SHORT[strat] ?? strat}</span>
                        ) : (
                          <span className="faint" title="Planned from what the products it goes into need">
                            As parts need it
                          </span>
                        )}
                      </td>
                      <td className="small">
                        {inlineEdit ? (
                          <label className="row" style={{ gap: 5, cursor: "pointer" }}>
                            <input
                              type="checkbox"
                              checked={isPpds}
                              aria-label={`Detailed scheduling for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                upsertLocationProduct(r.loc, r.prod, (obj) => { obj.advanced_planning = checked; });
                              }}
                            />
                            <span>{isPpds ? "Detailed" : "Plan only"}</span>
                          </label>
                        ) : isPpds ? (
                          <div className="row nowrap" style={{ gap: 6 }}>
                            <Badge sev="ok">Detailed</Badge>
                            <a
                              className="small nowrap"
                              href={href("schedule", "board")}
                              onClick={(e) => e.stopPropagation()}
                              title="Open the shop-floor schedule"
                            >
                              Schedule →
                            </a>
                          </div>
                        ) : (
                          <span className="faint">{isMade ? "Plan only" : "—"}</span>
                        )}
                      </td>
                      <td className="small">
                        {inlineEdit ? (
                          <select
                            className="md-inline-input"
                            aria-label={`Ordering rule for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                            value={r.lp?.lot_sizing?.policy ?? "L4L"}
                            onChange={(e) => {
                              const pol = e.target.value;
                              upsertLocationProduct(r.loc, r.prod, (obj) => {
                                const ls = (obj.lot_sizing as Record<string, unknown> | undefined) ?? { min_qty: 0, ordering_cost: 0 };
                                obj.lot_sizing = { ...ls, policy: pol, periods: pol === "POQ" ? (ls.periods ?? 2) : ls.periods };
                              });
                            }}
                          >
                            <option value="L4L">Exactly what is needed</option>
                            <option value="POQ">So many weeks at once</option>
                            <option value="FIXED">Fixed batches</option>
                            <option value="EOQ">Economic batch size</option>
                            <option value="MIN_MAX">Top up to a maximum</option>
                          </select>
                        ) : (
                          r.lp ? (r.lp.mrp_type === "none" ? "not replenished" : r.lp.mrp_type === "reorder_point" ? `reorder at ${qty(r.lp.reorder_point)}` : r.lp.mrp_type === "ddmrp" ? "DDMRP buffer" : orderingLabel(r.lp.lot_sizing?.policy, r.lp.lot_sizing?.periods)) : <span className="faint">company defaults</span>
                        )}
                      </td>
                      <td className="small">
                        {inlineEdit ? (
                          <div className="row" style={{ gap: 6, flexWrap: "nowrap" }}>
                            <select
                              className="md-inline-input"
                              style={{ width: 120 }}
                              aria-label={`Safety stock method for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                              value={ssMethod}
                              onChange={(e) => updateMethodInline(r.loc, r.prod, e.target.value as SafetyMethod)}
                            >
                              {SAFETY_METHODS.map((m) => (
                                <option key={m.id} value={m.id}>{m.short}</option>
                              ))}
                            </select>
                            {ssMethod !== "none" && (
                              <span className="row" style={{ gap: 3 }}>
                                <input
                                  type="number"
                                  className="md-inline-input num"
                                  style={{ width: 60 }}
                                  defaultValue={ssVal}
                                  key={`${r.loc}|${r.prod}|${ssMethod}|${ssVal}`}
                                  aria-label={`Safety stock target for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                                  onBlur={(e) => updateSafetyValueInline(r.loc, r.prod, ssMethod, Number(e.target.value))}
                                  onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                                />
                                <span className="faint">{ssUnit}</span>
                              </span>
                            )}
                          </div>
                        ) : (
                          formatSafetyStock(r.lp)
                        )}
                      </td>
                      <td className="num">
                        {inlineEdit ? (
                          <input
                            type="number"
                            className="md-inline-input num"
                            style={{ width: 74 }}
                            defaultValue={r.lp?.on_hand ?? 0}
                            key={`${r.loc}|${r.prod}|oh|${r.lp?.on_hand ?? 0}`}
                            aria-label={`On hand for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                            onBlur={(e) => {
                              const n = Number(e.target.value);
                              if (Number.isFinite(n) && n >= 0 && n !== (r.lp?.on_hand ?? 0)) {
                                upsertLocationProduct(r.loc, r.prod, (obj) => { obj.on_hand = n; });
                              }
                            }}
                            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                          />
                        ) : (
                          qty(r.lp?.on_hand ?? 0)
                        )}
                      </td>
                      <td>
                        <div className="row" style={{ gap: 6 }}>
                          {!plan ? <span className="faint small">not planned</span> : x ? <Badge sev={x.error ? "error" : "warning"}>{x.n}</Badge> : <Badge sev="ok">OK</Badge>}
                          <a className="btn sm ghost" href={href("material", r.prod, r.loc, "mrp3")} onClick={(e) => e.stopPropagation()} title="Open all planning settings">
                            Settings
                          </a>
                        </div>
                      </td>
                    </tr>
                  );
                })}</tbody>
              </CardTable>
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}

/** Plain-English interactive Safety Stock Policy editor with Critical Ratio calculator and live σ_D + σ_L formula breakdown. */
function SafetyStockEditor({
  ds,
  loc,
  prod,
  lp,
  leadTimeDays,
  plannedSs,
}: {
  ds: Dataset;
  loc: string;
  prod: string;
  lp: LocationProduct | null;
  leadTimeDays: number;
  plannedSs: number | null;
}) {
  const plan = useStore((s) => s.runs.plan.data);
  const freshPlan = useStore((s) => freshness(s, "plan"));
  const ss = lp?.safety_stock;
  const method = (ss?.method ?? "none") as SafetyMethod;
  const prodRec = (ds.products ?? []).find((p) => p.id === prod);
  // both costs start from what the company entered, and stay empty when it entered none
  const unitCost = lp?.unit_value || lp?.unit_cost || prodRec?.standard_cost || null;
  const cents = (v: number) => Math.round(v * 100) / 100;
  const defaultCu = ss?.underage_cost ?? (unitCost !== null && (prodRec?.price ?? 0) > unitCost ? cents(prodRec!.price! - unitCost) : null);
  const annualHold = lp?.holding_rate ?? (ds.settings?.wacc ?? 0.12) + (ds.settings?.holding_spread ?? 0.08);
  const defaultCo = ss?.overage_cost ?? (unitCost !== null ? cents(unitCost * annualHold * ((leadTimeDays + (ss?.review_period_days ?? 7)) / 365)) : null);

  const [cuInput, setCuInput] = useState<string>(String(defaultCu ?? ""));
  const [coInput, setCoInput] = useState<string>(String(defaultCo ?? ""));
  const crRes = useMemo(() => computeCriticalRatio(Number(cuInput), Number(coInput)), [cuInput, coInput]);

  const setMethod = (nextMethod: SafetyMethod) => {
    upsertLocationProduct(loc, prod, (obj) => {
      obj.safety_stock = withMethod(ds, obj.safety_stock as Record<string, unknown> | undefined, nextMethod, plannedSs);
    });
  };
  const patchSs = (patch: Record<string, unknown>) => {
    upsertLocationProduct(loc, prod, (obj) => {
      const cur = (obj.safety_stock as Record<string, unknown> | undefined) ?? { method, review_period_days: 7, distribution: "normal" };
      obj.safety_stock = { ...cur, ...patch };
    });
  };

  const node = plan?.nodes.find((n) => n.location === loc && n.product === prod);
  const outOfDate = freshPlan === "stale";
  const strat = lp?.strategy ?? "MTS_CONSUME";
  const mtoHint = strat === "MTO" || strat === "ATO";

  return (
    <Panel
      title="Safety stock"
      actions={
        <div className="row wrap" style={{ gap: 8 }}>
          <Badge sev={method === "none" ? "info" : "ok"}>{formatSafetyStock(lp)}</Badge>
          <span className="small muted" data-testid="planned-safety-stock">
            {plannedSs === null ? "Plan to see the units" : <>The plan keeps <b>{qty(plannedSs)}</b>{outOfDate ? ", before your last change" : ""}</>}
          </span>
          <a className="btn sm ghost" href={href("inventory")} title="Work out where safety stock protects most across the network">
            Best placement →
          </a>
        </div>
      }
    >
      <p className="muted small" style={{ marginTop: 0, marginBottom: 12 }}>
        How much the plan keeps on top of demand, in case more is sold or supply comes late. To see where in the network it protects most, open <a href={href("inventory")}>Stock policy</a>.
        {mtoHint && <> This product is <b>{STRATEGY_SHORT[strat]}</b>, which usually needs no safety stock. Keep it on the parts instead.</>}
      </p>
      <Edits>
        <div className="safety-method-grid" role="radiogroup" aria-label="Safety stock method" data-testid="safety-method-grid">
          {SAFETY_METHODS.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={method === m.id}
              className={`safety-method-card ${method === m.id ? "on" : ""}`}
              data-testid={`safety-method-${m.id}`}
              onClick={() => setMethod(m.id)}
            >
              <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                <b>{m.title}</b>
                <span className="faint mono" style={{ fontSize: 12 }}>{m.modeTag}</span>
              </div>
              <span>{m.explain}</span>
            </button>
          ))}
        </div>

        {method === "fixed" && (
          <div className="safety-params-box" data-testid="safety-params-fixed">
            <div className="safety-param-field">
              <label htmlFor="ss-fixed-qty">Units to keep</label>
              <input
                id="ss-fixed-qty"
                type="number"
                min={0}
                className="input num"
                defaultValue={ss?.qty ?? 0}
                key={`fixed-${ss?.qty ?? 0}`}
                onBlur={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= 0) patchSs({ qty: n });
                }}
              />
              <span className="safety-param-hint">The plan orders so that stock stays at or above this number.</span>
            </div>
          </div>
        )}

        {method === "days_of_supply" && (
          <div className="safety-params-box" data-testid="safety-params-dos">
            <div className="safety-param-field">
              <label htmlFor="ss-dos-days">Days of demand to keep</label>
              <input
                id="ss-dos-days"
                type="number"
                min={0}
                step={0.5}
                className="input num"
                defaultValue={ss?.days ?? 0}
                key={`dos-${ss?.days ?? 0}`}
                onBlur={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= 0) patchSs({ days: n });
                }}
              />
              <span className="safety-param-hint">Follows demand: more before a busy season, less in slow weeks.</span>
            </div>
          </div>
        )}

        {(method === "service_level" || method === "fill_rate") && (
          <>
            <div className="safety-params-box" data-testid={`safety-params-${method}`}>
              <div className="safety-param-field">
                <label htmlFor="ss-target-pct">
                  {method === "fill_rate" ? "Units to ship from stock (%)" : "Service level (%)"}
                </label>
                <input
                  id="ss-target-pct"
                  type="number"
                  min={50}
                  max={99.9}
                  step={0.5}
                  className="input num"
                  defaultValue={Math.round((ss?.service_level ?? ds.settings.default_service_level ?? 0.95) * 1000) / 10}
                  key={`${method}-sl-${ss?.service_level ?? ""}`}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n) && n >= 50 && n <= 99.99) patchSs({ service_level: n / 100 });
                  }}
                />
                <span className="safety-param-hint">
                  {method === "fill_rate"
                    ? "Of every 100 units asked for, how many should ship at once."
                    : "Of every 100 order cycles, how many should pass without running out. The costs below can work it out for you."}
                </span>
              </div>
              <div className="safety-param-field">
                <label htmlFor="ss-demand-cv">Weekly demand varies by (%)</label>
                <input
                  id="ss-demand-cv"
                  type="number"
                  min={0}
                  max={300}
                  step={1}
                  className="input num"
                  defaultValue={ss?.demand_cv == null ? "" : Math.round(ss.demand_cv * 1000) / 10}
                  key={`${method}-cv-${ss?.demand_cv ?? ""}`}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (e.target.value !== "" && Number.isFinite(n) && n >= 0) patchSs({ demand_cv: n / 100 });
                  }}
                />
                <span className="safety-param-hint">How far a week usually is from the average: 15–25% is steady, 40% or more is erratic. The Forecast page measures it from your history.</span>
              </div>
              <div className="safety-param-field">
                <label htmlFor="ss-lt-std">Supply time varies by (days)</label>
                <input
                  id="ss-lt-std"
                  type="number"
                  min={0}
                  max={180}
                  step={0.5}
                  className="input num"
                  placeholder="As entered for the supplier"
                  defaultValue={ss?.lead_time_std_days ?? ""}
                  key={`${method}-ltstd-${ss?.lead_time_std_days ?? ""}`}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (e.target.value === "") patchSs({ lead_time_std_days: null });
                    else if (Number.isFinite(n) && n >= 0) patchSs({ lead_time_std_days: n });
                  }}
                />
                <span className="safety-param-hint">Leave empty to use what is entered for the supplier or route. 0 means it always arrives on the day.</span>
              </div>
              <div className="safety-param-field">
                <label htmlFor="ss-review-days">Days between two looks</label>
                <input
                  id="ss-review-days"
                  type="number"
                  min={0}
                  className="input num"
                  defaultValue={ss?.review_period_days ?? 7}
                  key={`${method}-rev-${ss?.review_period_days ?? 7}`}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n) && n >= 0) patchSs({ review_period_days: n });
                  }}
                />
                <span className="safety-param-hint">How often this stock is checked and ordered: 7 = weekly, 1 = daily.</span>
              </div>
              <div className="safety-param-field">
                <label htmlFor="ss-dist">Demand pattern</label>
                <select
                  id="ss-dist"
                  className="select"
                  value={ss?.distribution ?? "normal"}
                  onChange={(e) => patchSs({ distribution: e.target.value })}
                >
                  <option value="normal">Steady, sells most weeks</option>
                  <option value="gamma">Uneven, with peaks</option>
                  <option value="poisson">Slow, a few at a time</option>
                </select>
                <span className="safety-param-hint">Uneven or slow suits products that sell now and then.</span>
              </div>
            </div>

            {node && !outOfDate && node.safety_stock_method === method && (
              <div className="formula-box" data-testid="safety-stock-why">
                <b>Why {qty(plannedSs ?? 0)}:</b> {node.safety_stock_note}.
              </div>
            )}

            <div className="cr-calc-card" data-testid="critical-ratio-calculator">
              <div className="row wrap" style={{ justifyContent: "space-between", gap: 8 }}>
                <div>
                  <b className="small">Work out the service level from what a shortage and a leftover cost</b>
                  <div className="faint small">Best service level = cost of being one short ÷ (cost of being one short + cost of one too many).</div>
                </div>
                {crRes && (
                  <button
                    type="button"
                    className="btn sm primary"
                    data-testid="apply-critical-ratio-btn"
                    onClick={() =>
                      patchSs({
                        method: "service_level",
                        service_level: Math.round(crRes.criticalRatio * 1000) / 1000,
                        underage_cost: crRes.underageCost,
                        overage_cost: crRes.overageCost,
                      })
                    }
                  >
                    Use {(crRes.criticalRatio * 100).toFixed(1)}%
                  </button>
                )}
              </div>
              <div className="cr-calc-grid">
                <div className="safety-param-field">
                  <label htmlFor="cr-cu">Cost of being one short ({ds.settings.currency})</label>
                  <input
                    id="cr-cu"
                    type="number"
                    min={0.01}
                    step={1}
                    className="input num"
                    value={cuInput}
                    onChange={(e) => setCuInput(e.target.value)}
                    data-testid="cr-underage-input"
                  />
                  <span className="safety-param-hint">Starts as price minus cost; add any penalty.</span>
                </div>
                <div className="safety-param-field">
                  <label htmlFor="cr-co">Cost of one too many ({ds.settings.currency})</label>
                  <input
                    id="cr-co"
                    type="number"
                    min={0.01}
                    step={0.5}
                    className="input num"
                    value={coInput}
                    onChange={(e) => setCoInput(e.target.value)}
                    data-testid="cr-overage-input"
                  />
                  <span className="safety-param-hint">Starts as the cost of holding one unit for one cycle.</span>
                </div>
                <div className="safety-param-field">
                  <span className="label">Best service level</span>
                  <div className="mono small" style={{ padding: "8px 10px", borderRadius: 8, background: "var(--surface-2)", border: "1px solid var(--border)" }} data-testid="cr-result-readout">
                    {crRes
                      ? <><b>{(crRes.criticalRatio * 100).toFixed(1)}%</b> (z = {crRes.zScore.toFixed(2)}){crRes.rawRatio < 0.5 || crRes.rawRatio > 0.999 ? `, kept between 50% and 99.9%; the costs give ${(crRes.rawRatio * 100).toFixed(1)}%` : ""}</>
                      : <span className="faint">Enter both costs</span>}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </Edits>
    </Panel>
  );
}

/** Live Impact Preview Bar so editing any MRP 1–4 setting immediately shows what changed and how it affects supply. */
function MaterialImpactBar({
  ds,
  plan,
  lp,
  loc,
  prod,
  avgDailyDemand,
}: {
  ds: Dataset;
  plan: PlanResult | null;
  lp: LocationProduct | null;
  loc: string;
  prod: string;
  avgDailyDemand: number;
}) {
  const planFresh = useStore((s) => freshness(s, "plan"));
  const running = useStore((s) => s.runs.plan.running);
  const node = plan?.nodes.find((n) => n.location === loc && n.product === prod);
  const plannedOnHand = node?.on_hand ?? null;
  const plannedSs = node ? Math.round(node.buckets[0]?.safety_stock ?? 0) : null;
  const liveOnHand = lp?.on_hand ?? 0;
  const plannedOrdersCount = plan ? plan.orders.filter((o) => o.location === loc && o.product === prod).length : 0;
  const plannedOrdersQty = plan ? plan.orders.filter((o) => o.location === loc && o.product === prod).reduce((s, o) => s + o.qty, 0) : 0;
  const openExCount = plan ? plan.exceptions.filter((e) => e.location === loc && e.product === prod && e.severity !== "info").length : 0;

  const deltas: { label: string; oldVal?: string; newVal: string }[] = [];
  if (plannedOnHand !== null && Math.abs(liveOnHand - plannedOnHand) > 1e-6) {
    const diff = liveOnHand - plannedOnHand;
    deltas.push({
      label: "On hand",
      oldVal: qty(plannedOnHand),
      newVal: `${qty(liveOnHand)} (${diff > 0 ? "+" : ""}${qty(diff)})`,
    });
  }
  if (planFresh === "stale" && lp) {
    deltas.push({ label: "Rule", newVal: `${lp.mrp_type ?? "deterministic"} · ${lp.lot_sizing?.policy ?? "L4L"} · ${lp.strategy ?? "MTS_CONSUME"}` });
    if ((lp.firming_type ?? 0) > 0) {
      deltas.push({ label: "Fixed period", newVal: `orders in the next ${plural(lp.planning_time_fence_days ?? 0, "day")} stay as they are` });
    }
    if ((lp.safety_time_days ?? 0) > 0) {
      deltas.push({ label: "Safety time", newVal: `supply arrives ${plural(lp.safety_time_days ?? 0, "day")} early` });
    }
  }

  const hasChanges = planFresh === "stale" || deltas.length > 0;
  const coverDays = avgDailyDemand > 1e-6 ? Math.round((liveOnHand / avgDailyDemand) * 10) / 10 : null;
  const unitVal = lp?.unit_value || lp?.unit_cost || 0;

  return (
    <div
      className={`impact-preview-bar ${hasChanges ? "has-changes" : ""}`}
      data-testid="material-impact-bar"
      role="region"
      aria-label="This product in the plan"
    >
      <div className="impact-preview-top">
        <div className="row wrap" style={{ gap: 10 }}>
          <Badge sev={hasChanges ? "warning" : openExCount > 0 ? "error" : "ok"}>
            {hasChanges ? "Changed since the last plan" : openExCount > 0 ? `${openExCount} open issue${openExCount === 1 ? "" : "s"}` : "Plan up to date"}
          </Badge>
          <span className="small">
            On hand <b>{qty(liveOnHand)}</b>
            {coverDays !== null ? `, ${coverDays} days of demand` : ""}
            {plannedSs !== null && <> · Safety stock <b>{qty(plannedSs)}</b>{unitVal > 0 && plannedSs > 0 ? `, worth ${money(plannedSs * unitVal, ds.settings.currency)}` : ""}</>}
            {plan ? (
              <> · <b>{plannedOrdersCount}</b> planned order{plannedOrdersCount === 1 ? "" : "s"}, {qty(plannedOrdersQty)} units</>
            ) : (
              <> · <span className="muted">Not planned yet</span></>
            )}
          </span>
        </div>
        <button
          type="button"
          className={`btn sm ${hasChanges || !plan ? "primary" : ""}`}
          disabled={running}
          onClick={() => store.run("plan")}
          data-testid="material-recalc-plan-btn"
        >
          {running ? "Planning…" : hasChanges ? "Plan again to see the effect" : !plan ? "Plan" : "Plan again"}
        </button>
      </div>
      {deltas.length > 0 && (
        <div className="impact-delta-list" data-testid="material-impact-deltas">
          {deltas.map((d) => (
            <span key={d.label} className="impact-delta-chip">
              <span className="muted">{d.label}:</span>
              {d.oldVal && <><span className="old-v">{d.oldVal}</span><span>→</span></>}
              <span className="new-v">{d.newVal}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function MaterialPage({ ds, prod, loc, tab }: { ds: Dataset; prod: string; loc: string; tab: Tab }) {
  const nm = useNames();
  const plan = useStore((s) => s.runs.plan.data);
  const lp = (ds.location_products ?? []).find((x) => x.location === loc && x.product === prod) ?? null;
  const p = (ds.products ?? []).find((x) => x.id === prod);
  const node = plan?.nodes.find((n) => n.location === loc && n.product === prod);
  const avgDailyDemand = useMemo(() => {
    if (node && node.buckets.length > 0) {
      const total = node.buckets.reduce((s, b) => s + (b.gross_independent ?? 0) + (b.gross_dependent ?? 0), 0);
      const days = Math.max(1, ds.settings.horizon_days ?? 182);
      if (total > 0) return total / days;
    }
    const dem = (ds.demand ?? []).filter((d) => d.location === loc && d.product === prod).reduce((s, d) => s + (d.qty ?? 0), 0);
    return dem > 0 ? dem / Math.max(7, ds.settings.horizon_days ?? 182) : 0;
  }, [ds, node, loc, prod]);
  const leadTimeDays = node?.lead_time_days ?? Math.max(1, (lp?.gr_processing_days ?? 0) + 7);
  const plannedSs = node ? Math.round(node.buckets[0]?.safety_stock ?? 0) : null;
  const setLp = (next: Record<string, unknown>) => store.update((d) => {
    const list = (d.location_products ??= []);
    const i = list.findIndex((x) => x.location === loc && x.product === prod);
    if (i >= 0) list[i] = next as unknown as LocationProduct;
    else list.push(next as unknown as LocationProduct);
  });
  const places = [...new Set([...(ds.location_products ?? []).filter((x) => x.product === prod).map((x) => x.location),
    ...(plan?.nodes ?? []).filter((n) => n.product === prod).map((n) => n.location)])];
  const form = (only: string[]) => (
    <div className="stack">
      {!lp && (
        <div className="banner info small" role="status">
          <span>Using company defaults (order exact need, no buffer, 0 on hand). Change any setting below to save a custom planning record for {nm.prod(prod)} at {nm.loc(loc)}.</span>
        </div>
      )}
      <SchemaForm
        defName="LocationProduct"
        value={(lp ?? { location: loc, product: prod }) as unknown as Record<string, unknown>}
        onChange={setLp}
        only={only}
      />
    </div>
  );

  const stratSpec = STRATEGY_BEHAVIOR[lp?.strategy ?? "MTS_CONSUME"] ?? STRATEGY_BEHAVIOR.MTS_CONSUME;
  const isPpds = Boolean(lp?.advanced_planning);

  return (
    <div>
      <StageHeader title={`${nm.prod(prod)} at ${nm.loc(loc)}`}
        kicker={<>{p ? TYPE_LABEL[p.type] ?? p.type : "Unknown product"} · <b>{stratSpec.title}</b>
          {isPpds ? <> · <Badge sev="ok">Scheduled in detail</Badge></> : <> · Planned without a machine limit</>}
          {lp?.mrp_controller ? <> · planned by <b>{lp.mrp_controller}</b></> : null}
          {lp?.phantom ? <> · phantom assembly</> : null}{lp?.withdraw_from ? <> · taken from <b>{nm.loc(lp.withdraw_from)}</b>'s stock</> : null}
          {lp?.direct_production ? <> · made for each order</> : null}
          {lp?.discontinued_on ? <> · discontinued {lp.discontinued_on}{lp.follow_up ? <>, then <b>{nm.prod(lp.follow_up)}</b></> : null}</> : null}. <a href={href("material")}>All products at places</a></>}
        right={<div className="row wrap" style={{ gap: 8 }}>
          {isPpds && (
            <a className="btn sm primary" href={href("schedule", "board")} data-testid="material-jump-ppds-btn">
              Open schedule →
            </a>
          )}
          {places.length > 1 && <select className="select" style={{ width: "auto" }} value={loc} onChange={(e) => go("material", prod, e.target.value, tab)} aria-label="Place">
            {places.map((l) => <option key={l} value={l}>{nm.loc(l)}</option>)}</select>}
        </div>} />
      <div className="content stack">
        <MaterialImpactBar
          ds={ds}
          plan={plan}
          lp={lp}
          loc={loc}
          prod={prod}
          avgDailyDemand={avgDailyDemand}
        />
        <Tabs tabs={TABS} value={tab} onChange={(t) => go("material", prod, loc, t)} />
        {tab === "stock" && <StockList ds={ds} plan={plan} prod={prod} loc={loc} />}
        {tab === "basic" && <BasicDataView ds={ds} prod={prod} loc={loc} />}
        {tab === "purchasing" && <PurchasingView ds={ds} prod={prod} loc={loc} />}
        {tab === "mrp1" && <Panel
          title="Ordering, confirming and scheduling"
          actions={isPpds ? <a className="btn sm" href={href("schedule", "board")}>Open schedule →</a> : undefined}
        >
          {(() => {
            const g = (ds.mrp_groups ?? []).find((x) => x.id === lp?.mrp_group);
            const set = g ? Object.entries({ strategy: g.strategy, "lot size": g.lot_sizing?.policy, "safety time": g.safety_time_days,
              fence: g.planning_time_fence_days, "firming type": g.firming_type, "consumption back": g.consumption_backward_days, "consumption forward": g.consumption_forward_days,
              "demand time fence": g.demand_time_fence_days, controller: g.mrp_controller,
              "rescheduling horizon": g.rescheduling_horizon_days, "rescheduling tolerance": g.reschedule_out_tolerance_days }).filter(([, v]) => v !== null && v !== undefined) : [];
            return g ? <div className="banner info" style={{ marginBottom: 10 }}>Planned with the group <b>{g.name || g.id}</b>'s values where it sets one,
              instead of the values below: {set.length ? set.map(([k, v]) => `${k} ${v}`).join(", ") : "it sets none yet"}.</div> : null;
          })()}
          <div className="banner info small" style={{ marginBottom: 12 }}>
            <span>The supply plan does not limit orders to what a machine can do. Tick <b>detailed scheduling</b> below to put this product&apos;s orders in sequence on the shop-floor schedule.</span>
          </div>
          {form(MRP1)}</Panel>}
        {tab === "mrp2" && <>
          <Sources ds={ds} prod={prod} loc={loc} plan={plan} />
          <Panel title="Procurement, lead times and stock">{form(MRP2)}</Panel>
        </>}
        {tab === "mrp3" && (
          <div className="stack">
            <SafetyStockEditor
              ds={ds}
              loc={loc}
              prod={prod}
              lp={lp}
              leadTimeDays={leadTimeDays}
              plannedSs={plannedSs}
            />
            <Panel title="What the plan reacts to">
              <div className="strategy-runtime-grid" data-testid="strategy-runtime-matrix">
                <div className="strategy-runtime-cell">
                  <b>Forecast</b>
                  {stratSpec.pirRole}
                </div>
                <div className="strategy-runtime-cell">
                  <b>Sales orders</b>
                  {stratSpec.soRole}
                </div>
                <div className="strategy-runtime-cell">
                  <b>How the two are put together</b>
                  {stratSpec.consumptionRule} {stratSpec.mrpNetting}
                </div>
                <div className="strategy-runtime-cell">
                  <b>Safety stock</b>
                  {stratSpec.safetyStockGuidance}
                </div>
              </div>
              {form(MRP3)}
            </Panel>
          </div>
        )}
        {tab === "mrp4" && <Structure ds={ds} prod={prod} loc={loc} />}
        {tab === "work" && <WorkSchedulingView ds={ds} prod={prod} loc={loc} lp={lp} />}
        {tab === "costing" && <CostingView ds={ds} prod={prod} loc={loc} lp={lp} plannedSs={plannedSs} />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
/** SAP MD04 Projected Available Stock Sawtooth Curve (clean vector SVG with Safety Stock & Zero reference lines). */
function Md04SawtoothChart({
  points,
  safetyStock,
}: {
  points: Md04ChartPoint[];
  safetyStock: number;
}) {
  const tip = useTooltip();
  const [box, W] = useWidth<SVGSVGElement>(820);
  if (points.length === 0) return null;

  const H = 196;
  const PL = 58;
  const PR = 20;
  const PT = 16;
  const PB = 30;
  const plotW = W - PL - PR;
  const plotH = H - PT - PB;

  const vals = points.map((p) => p.available);
  const rawMax = Math.max(safetyStock * 1.25, ...vals, 10);
  const rawMin = Math.min(0, ...vals);
  const pad = Math.max(2, (rawMax - rawMin) * 0.1);
  const yMax = rawMax + pad;
  const yMin = rawMin < 0 ? rawMin - pad : 0;
  const ySpan = Math.max(1e-6, yMax - yMin);

  const xOf = (i: number) => (points.length === 1 ? PL + plotW / 2 : PL + (i / (points.length - 1)) * plotW);
  const yOf = (v: number) => PT + ((yMax - v) / ySpan) * plotH;

  const zeroY = yOf(0);
  const ssY = safetyStock > 0 ? yOf(safetyStock) : null;

  const stepPath = points
    .map((p, i) => {
      const x = xOf(i).toFixed(1);
      const y = yOf(p.available).toFixed(1);
      if (i === 0) return `M ${x} ${y}`;
      return `H ${x} V ${y}`;
    })
    .join(" ");

  const areaPath =
    points.length > 1
      ? `${stepPath} L ${xOf(points.length - 1).toFixed(1)} ${zeroY.toFixed(1)} L ${xOf(0).toFixed(1)} ${zeroY.toFixed(1)} Z`
      : "";

  const yTicks = [yMin, (yMin + yMax) / 2, yMax];
  if (yMin < 0 && yMax > 0) yTicks.push(0);
  const uniqTicks = [...new Set(yTicks.map((v) => Math.round(v)))].sort((a, b) => a - b);

  const xStep = Math.max(1, Math.ceil(points.length / 7));

  return (
    <div className="md04-chart-wrap" data-testid="md04-sawtooth-chart">
      <div className="md04-chart-head">
        <div>
          <span className="md04-chart-title">Projected available stock profile</span>
          <span className="faint small"> · End-of-day balance</span>
        </div>
        <div className="md04-chart-legend small muted">
          <span className="md04-leg-item"><i className="md04-leg-line stock" /> Available stock</span>
          {safetyStock > 0 && <span className="md04-leg-item"><i className="md04-leg-line safety" /> Safety stock ({qty(safetyStock)})</span>}
          <span className="md04-leg-item"><i className="md04-leg-dot danger" /> Stockout (&lt; 0)</span>
        </div>
      </div>
      <svg ref={box} viewBox={`0 0 ${W} ${H}`} className="md04-svg" role="img" aria-label="Projected available stock over time">
        {uniqTicks.map((tv) => {
          const y = yOf(tv);
          return (
            <g key={tv}>
              <line
                x1={PL}
                x2={W - PR}
                y1={y}
                y2={y}
                stroke={tv === 0 ? "var(--ink)" : "var(--border)"}
                strokeOpacity={tv === 0 ? 0.45 : 0.7}
                strokeDasharray={tv === 0 ? undefined : "2 3"}
              />
              <text x={PL - 8} y={y + 4} textAnchor="end" fontSize="12" fill="var(--text-2)" className="mono">
                {qty(tv)}
              </text>
            </g>
          );
        })}

        {ssY !== null && (
          <rect
            x={PL}
            y={Math.min(ssY, zeroY)}
            width={plotW}
            height={Math.abs(zeroY - ssY)}
            fill="var(--warning)"
            fillOpacity={0.08}
          />
        )}

        {yMin < 0 && (
          <rect
            x={PL}
            y={zeroY}
            width={plotW}
            height={Math.max(0, PT + plotH - zeroY)}
            fill="var(--critical)"
            fillOpacity={0.08}
          />
        )}

        {areaPath && <path d={areaPath} fill="var(--accent)" fillOpacity={0.11} />}

        {ssY !== null && (
          <g>
            <line x1={PL} x2={W - PR} y1={ssY} y2={ssY} stroke="var(--warning)" strokeWidth={1.5} strokeDasharray="5 4" />
            <text x={W - PR - 4} y={ssY - 4} textAnchor="end" fontSize="12" fontWeight="600" fill="var(--warning-text)">
              Safety {qty(safetyStock)}
            </text>
          </g>
        )}

        <path d={stepPath} fill="none" stroke="var(--accent)" strokeWidth={2.2} strokeLinejoin="round" />

        {points.map((pt, i) => {
          const x = xOf(i);
          const y = yOf(pt.available);
          const fill = pt.shortage ? "var(--critical)" : pt.belowSafety ? "var(--warning)" : "var(--accent)";
          return (
            <g key={pt.date}>
              <circle
                cx={x}
                cy={y}
                r={pt.shortage || pt.belowSafety ? 4.2 : 3}
                fill={fill}
                stroke="var(--surface)"
                strokeWidth={1.4}
                style={{ cursor: "pointer" }}
                onMouseMove={(e) =>
                  tip.show(
                    e,
                    <div>
                      <b>{day(pt.date)}</b>
                      <div>Available: <b>{qty(pt.available)} u</b></div>
                      {safetyStock > 0 && (
                        <div>
                          vs Safety ({qty(safetyStock)}):{" "}
                          <b>{pt.available - safetyStock >= 0 ? "+" : ""}{qty(pt.available - safetyStock)} u</b>
                        </div>
                      )}
                      {pt.shortage && <div className="neg">Stockout / shortage</div>}
                      {!pt.shortage && pt.belowSafety && <div className="warnc">Below safety stock</div>}
                    </div>,
                  )
                }
                onMouseLeave={tip.hide}
              />
              {(i % xStep === 0 || i === points.length - 1) && (
                <text x={x} y={H - 8} textAnchor="middle" fontSize="12" fill="var(--text-2)">
                  {day(pt.date)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {tip.node}
    </div>
  );
}

type Md04Filter = "all" | "supply" | "demand" | "exceptions";

function StockList({ ds, plan, prod, loc }: { ds: Dataset; plan: PlanResult | null; prod: string; loc: string }) {
  const nm = useNames();
  const fresh = useStore((s) => freshness(s, "plan"));
  const running = useStore((s) => s.runs.plan.running);
  const tr = usePlanTrace(plan ? { location: loc, product: prod } : null);
  const [filter, setFilter] = useState<Md04Filter>("all");

  const summary = useMemo(
    () => (plan && tr.data ? buildMd04Timeline(ds, plan, tr.data.requirements, prod, loc, nm) : null),
    [ds, plan, tr.data, prod, loc, nm],
  );

  if (!plan) return (
    <Panel><Empty title="Not planned yet">
      <p>This lists stock, orders on their way, planned orders and every need, day by day. Calculate the supply plan to see it.</p>
      <button className="btn primary" disabled={running} onClick={() => store.run("plan")}>{running ? "Planning…" : "Plan"}</button>
    </Empty></Panel>
  );

  const node = plan.nodes.find((n) => n.location === loc && n.product === prod);
  const planEx = plan.exceptions.filter((e) => e.location === loc && e.product === prod && e.severity !== "info");

  if (!node) {
    return (
      <Panel title="Stock and needs">
        <p className="muted">Nothing needs {nm.prod(prod)} at {nm.loc(loc)}, so the plan leaves it alone.</p>
      </Panel>
    );
  }

  if (tr.error) {
    return <div className="banner error">The list could not be read: {tr.error}</div>;
  }

  if (!tr.data || !summary) {
    return <Panel title="Stock and needs"><p className="faint" role="status">Loading…</p></Panel>;
  }

  const visibleRows = summary.rows.filter((r) => {
    if (filter === "supply") return r.kind === "stock" || r.kind === "in";
    if (filter === "demand") return r.kind === "out";
    if (filter === "exceptions") return Boolean(r.exceptionCode);
    return true;
  });

  return (
    <div className="stack" data-testid="md04-redesign">
      {fresh === "stale" && (
        <div className="banner warning">
          Data or orders changed since the last plan.{" "}
          <button className="btn sm" disabled={running} onClick={() => store.run("plan")}>Plan again</button>
        </div>
      )}

      {/* 1. Structured SAP MD04 Header KPI Strip */}
      <div className="md04-kpi-bar" data-testid="md04-kpi-bar">
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Free stock</span>
          <span className="md04-kpi-val num">{qty(summary.onHand)}</span>
          <span className="md04-kpi-sub">
            {summary.daysOfSupply != null ? `enough for ${plural(summary.daysOfSupply, "day")}` : "Nothing needs it"}
          </span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Safety stock</span>
          <span className="md04-kpi-val num">{qty(summary.safetyStock)}</span>
          <span className="md04-kpi-sub">
            {summary.safetyStock > 0
              ? summary.onHand >= summary.safetyStock ? "Stock is above it today" : "Stock is below it today"
              : "None kept"}
          </span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Lead time</span>
          <span className="md04-kpi-val num">
            {summary.leadTimeDays != null ? `${qty(Math.round(summary.leadTimeDays * 10) / 10)} d` : "—"}
          </span>
          <span className="md04-kpi-sub">with checking in</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Coming in / going out</span>
          <span className="md04-kpi-val num">
            <span className="pos">+{qty(summary.totalReceipts)}</span>{" "}
            <span className="faint">/</span>{" "}
            <span>-{qty(summary.totalRequirements)}</span>
          </span>
          <span className="md04-kpi-sub">{summary.avgDailyDemand.toFixed(1)} a day on average</span>
        </div>
        <div className={`md04-kpi ${summary.firstStockoutDate ? "bad" : summary.firstSafetyBreachDate ? "warn" : "ok"}`}>
          <span className="md04-kpi-lbl">Lowest stock ahead</span>
          <span className="md04-kpi-val num">{qty(summary.minAvailable)}</span>
          <span className="md04-kpi-sub">
            {summary.firstStockoutDate
              ? `Short from ${day(summary.firstStockoutDate)}`
              : summary.firstSafetyBreachDate
                ? `Below safety stock ${day(summary.firstSafetyBreachDate)}`
                : "Never runs out"}
          </span>
        </div>
        <div className={`md04-kpi ${summary.exceptionCount + planEx.length > 0 ? "warn" : "ok"}`}>
          <span className="md04-kpi-lbl">To look at</span>
          <span className="md04-kpi-val num">{summary.exceptionCount}</span>
          <span className="md04-kpi-sub">
            {planEx.length > 0 ? `+ ${plural(planEx.length, "message")} from the plan` : "No messages from the plan"}
          </span>
        </div>
      </div>

      {/* 2. Projected Available Stock Sawtooth Chart */}
      <Panel
        title="Stock ahead"
        actions={<a className="btn sm ghost" href={href("plan", "node", loc, prod)}>Week by week →</a>}
      >
        <Md04SawtoothChart points={summary.chartPoints} safetyStock={summary.safetyStock} />
        {planEx.length > 0 && (
          <div className="md04-alerts-strip">
            <span className="small faint" style={{ fontWeight: 700, textTransform: "uppercase" }}>From the plan</span>
            {planEx.map((e, i) => (
              <span key={i} className="md04-alert-item small">
                <Badge sev={e.severity === "error" ? "error" : "warning"}>{codeLabel(e.code)}</Badge>
                {e.date ? ` ${day(e.date)}` : ""}
                {e.qty ? ` · ${qty(e.qty)}` : ""}
              </span>
            ))}
          </div>
        )}
      </Panel>

      {/* 3. Authentic SAP MD04 7-Column Stock/Requirements Ledger */}
      <Panel
        flush
        title={`Everything that comes in and goes out (${visibleRows.length} of ${summary.rows.length})`}
        actions={
          <div className="md04-filter-bar" role="group" aria-label="Filter the list">
            {(
              [
                ["all", `All (${summary.rows.length})`],
                ["supply", "Coming in"],
                ["demand", "Requirements"],
                ["exceptions", `To look at (${summary.exceptionCount})`],
              ] as [Md04Filter, string][]
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`btn sm ${filter === k ? "primary" : "ghost"}`}
                onClick={() => setFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
        }
      >
        <div className="table-wrap">
          <table className="t md04-table" data-testid="md04-ledger-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>What</th>
                <th>Which one</th>
                <th className="num">In / out</th>
                <th className="num">Stock after</th>
                <th className="num">Above safety stock</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((r) => {
                const rowTone =
                  r.availableAfter < -1e-6
                    ? "md04-row-short"
                    : r.exceptionSeverity === "warning"
                      ? "md04-row-warn"
                      : r.kind === "stock"
                        ? "md04-row-stock"
                        : "";
                return (
                  <tr key={r.id} className={rowTone}>
                    <td className="nowrap mono small">{day(r.date)}</td>
                    <td className="nowrap">
                      <span className={`md04-el-code ${r.kind}`}>{r.elementLabel}</span>
                    </td>
                    <td>
                      {r.link ? <a href={href(...r.link)}><b>{r.dataText}</b></a> : <span>{r.dataText}</span>}
                      {r.detail && <div className="faint small">{r.detail}</div>}
                    </td>
                    <td className={`num mono ${r.qty > 0 ? "pos" : r.qty < 0 ? "" : "faint"}`}>
                      {r.kind === "stock" ? qty(r.qty) : `${r.qty > 0 ? "+" : ""}${qty(r.qty)}`}
                    </td>
                    <td className={`num mono ${r.availableAfter < -1e-6 ? "neg" : r.availableAfter < summary.safetyStock - 1e-6 ? "warnc" : ""}`}>
                      <b>{qty(r.availableAfter)}</b>
                    </td>
                    <td className={`num mono small ${r.netVsSafety < -1e-6 ? "warnc" : "faint"}`}>
                      {summary.safetyStock > 0 ? `${r.netVsSafety >= 0 ? "+" : ""}${qty(r.netVsSafety)}` : "—"}
                    </td>
                    <td className="small">
                      {r.exceptionCode ? (
                        <span className={`md04-ex-msg ${r.exceptionSeverity ?? "warning"}`}>
                          <b className="mono">{r.exceptionCode}</b> {r.exceptionText}
                        </span>
                      ) : (
                        <span className="faint">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>

      {/* 4. Individual Customer Stock Segments (MTO / Strategy 20) */}
      {summary.heldSegments.size > 0 && (
        <Panel flush title={`Kept for single orders (${summary.heldSegments.size})`}>
          <p className="small muted" style={{ margin: "10px 14px" }}>
            What is made or bought for one sales order is kept apart from the free stock above. No other customer can take it.
          </p>
          <div className="table-wrap">
            <table className="t md04-table">
              <thead>
                <tr>
                  <th>Sales order</th>
                  <th>Date</th>
                  <th>What</th>
                  <th>Which one</th>
                  <th className="num">In / out</th>
                  <th className="num">Stock after</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {[...summary.heldSegments.entries()].flatMap(([so, rows]) =>
                  rows.map((r, i) => (
                    <tr key={`${so}-${r.id}`}>
                      <td>{i === 0 ? <b className="mono">{so}</b> : ""}</td>
                      <td className="nowrap mono small">{day(r.date)}</td>
                      <td className="nowrap">
                        <span className={`md04-el-code ${r.kind}`}>{r.elementLabel}</span>
                      </td>
                      <td>
                        {r.link ? <a href={href(...r.link)}>{r.dataText}</a> : r.dataText}
                        {r.detail && <div className="faint small">{r.detail}</div>}
                      </td>
                      <td className={`num mono ${r.qty > 0 ? "pos" : ""}`}>{r.qty > 0 ? "+" : ""}{qty(r.qty)}</td>
                      <td className={`num mono ${r.availableAfter < -1e-6 ? "neg" : ""}`}><b>{qty(r.availableAfter)}</b></td>
                      <td className="small">
                        {r.exceptionCode ? <span className="md04-ex-msg error"><b className="mono">{r.exceptionCode}</b> {r.exceptionText}</span> : <span className="faint">—</span>}
                      </td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
/** SAP MM01/MM02 Basic Data 1–2 View: edits the core Product master record directly from the Material screen. */
function BasicDataView({ ds, prod, loc }: { ds: Dataset; prod: string; loc: string }) {
  const nm = useNames();
  const product = (ds.products ?? []).find((x) => x.id === prod) as Product | undefined;
  const setProd = (next: Record<string, unknown>) =>
    store.update((d) => {
      const list = (d.products ??= []);
      const idx = list.findIndex((x) => x.id === prod);
      if (idx >= 0) list[idx] = next as unknown as Product;
    });

  if (!product) {
    return (
      <Panel title="Basics">
        <p className="muted">{prod} is not in the list of products.</p>
      </Panel>
    );
  }

  const sitesUsing = (ds.location_products ?? []).filter((x) => x.product === prod);
  const bomsUsing = (ds.production_sources ?? []).filter((p) => (p.components ?? []).some((c) => c.product === prod));

  return (
    <div className="stack" data-testid="material-basic-data-view">
      <div className="md04-kpi-bar">
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Code</span>
          <span className="md04-kpi-val mono">{product.id}</span>
          <span className="md04-kpi-sub">{TYPE_LABEL[product.type] ?? product.type}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Family</span>
          <span className="md04-kpi-val" style={{ fontSize: 16 }}>{product.family || "No family"}</span>
          <span className="md04-kpi-sub">{[product.division, product.material_group].filter(Boolean).join(" · ") || "no division entered"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Unit and storage</span>
          <span className="md04-kpi-val">{product.base_uom || "EA"}</span>
          <span className="md04-kpi-sub">{product.storage_condition || "ambient"}{product.shelf_life_days ? ` · ${product.shelf_life_days}d shelf life` : ""}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Kept at</span>
          <span className="md04-kpi-val num">{sitesUsing.length} sites</span>
          <span className="md04-kpi-sub">goes into {plural(bomsUsing.length, "recipe")}</span>
        </div>
      </div>

      <Panel
        title="Basics"
        actions={<a className="btn sm ghost" href={href("data", "products", prod)}>Open in the table →</a>}
      >
        <div className="banner info small" style={{ marginBottom: 12 }}>
          <span>A change here holds for <b>{nm.prod(prod)}</b> at every place, not only {nm.loc(loc)}.</span>
        </div>
        <SchemaForm
          defName="Product"
          value={product as unknown as Record<string, unknown>}
          onChange={setProd}
          only={BASIC_FIELDS}
        />
      </Panel>
    </div>
  );
}

/** SAP Purchasing View (ME11 Info Records + ME01 Source List + MEQ1 Quotas + ME31K Contracts) for this SKU-Site. */
function PurchasingView({ ds, prod, loc }: { ds: Dataset; prod: string; loc: string }) {
  const nm = useNames();
  const [editingId, setEditingId] = useState<string | null>(null);
  const pirs = (ds.purchasing_sources ?? []).filter((r) => r.product === prod && r.location === loc) as PurchasingSource[];
  const contracts = (ds.contracts ?? []).filter(
    (c) => (!c.location || c.location === loc) && (c.lines ?? []).some((ln) => ln.product === prod),
  );
  const defaultCur = ds.settings?.currency ?? "INR";

  const totalQuotaPct = pirs
    .filter((r) => !r.blocked && (r.quota != null || r.share != null))
    .reduce((sum, r) => sum + Number(r.quota ?? r.share ?? 0) * 100, 0);

  const addInfoRecord = () => {
    // supplier, price and lead time are the planner's to enter
    const suppliers = (ds.locations ?? []).filter((l) => l.type === "supplier");
    const existing = ds.purchasing_sources ?? [];
    let n = existing.length + 1;
    while (existing.some((x) => x.id === `PIR-${n}`)) n++;
    const newId = `PIR-${n}`;
    store.update((d) => {
      const list = (d.purchasing_sources ??= []);
      list.push({
        id: newId,
        supplier: suppliers.length === 1 ? suppliers[0].id : "",
        location: loc,
        product: prod,
        priority: list.filter((x) => x.product === prod && x.location === loc).length + 1,
      } as unknown as PurchasingSource);
    });
    setEditingId(newId);
  };

  const activePir = pirs.find((r) => r.id === editingId) ?? null;

  return (
    <div className="stack" data-testid="material-purchasing-view">
      <Panel
        title={`Suppliers of ${nm.prod(prod)} at ${nm.loc(loc)}`}
        actions={
          <div className="row" style={{ gap: 6 }}>
            <a className="btn sm ghost" href={href("data", "purchasing_sources")}>All purchase prices →</a>
            <Edits>
              <button type="button" className="btn sm primary" onClick={addInfoRecord} data-testid="material-add-pir-btn">
                + Add supplier
              </button>
            </Edits>
          </div>
        }
      >
        {pirs.length > 1 && Math.abs(totalQuotaPct - 100) > 0.5 && (
          <div className="banner warning small" style={{ marginBottom: 10 }}>
            The shares of the {pirs.length} suppliers add up to <b>{Math.round(totalQuotaPct)} %</b>, not 100 %.
          </div>
        )}
        {pirs.length === 0 ? (
          <Empty title="No supplier here">
            <p>No supplier sells this to {nm.loc(loc)}. If it is made here or comes from another place, see Lead times and stock.</p>
            <Edits>
              <button type="button" className="btn sm primary" onClick={addInfoRecord}>+ Add a supplier</button>
            </Edits>
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  <th>Price record</th>
                  <th>Supplier</th>
                  <th className="num">Price</th>
                  <th className="num">Lead time</th>
                  <th className="num">Smallest order / pack</th>
                  <th>Rules and share</th>
                  <th>Valid</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {pirs.map((r) => {
                  const qPct = r.quota ?? r.share;
                  return (
                    <tr key={r.id} className={editingId === r.id ? "selected" : ""}>
                      <td className="mono small"><b>{r.id}</b></td>
                      <td>
                        <b>{nm.loc(r.supplier)}</b>
                                              </td>
                      <td className="num mono">{qty(r.price)} {r.currency || defaultCur}</td>
                      <td className="num mono">{qty(r.lead_time_days)} d</td>
                      <td className="num mono small">{qty(r.min_order_qty ?? r.moq ?? 0)} / {qty(r.order_multiple ?? r.rounding_qty ?? 1)}</td>
                      <td className="small">
                        P{r.priority ?? 1}
                        {qPct != null ? ` · ${Math.round(Number(qPct) * 100)}%` : ""}
                        {r.fixed_vendor ? " · Fixed" : ""}
                        {r.blocked ? <span className="neg"> · Blocked</span> : ""}
                      </td>
                      <td className="small">{validity(r.valid_from, r.valid_to)}</td>
                      <td className="nowrap">
                        <button
                          type="button"
                          className={`btn sm ${editingId === r.id ? "primary" : "ghost"}`}
                          onClick={() => setEditingId(editingId === r.id ? null : r.id)}
                        >
                          {editingId === r.id ? "Done" : "Edit"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {activePir && (
        <Panel
          title={`Purchase price ${activePir.id}`}
          actions={<button type="button" className="btn sm ghost" onClick={() => setEditingId(null)}>Close</button>}
        >
          <SchemaForm
            defName="PurchasingSource"
            value={activePir as unknown as Record<string, unknown>}
            onChange={(next) =>
              store.update((d) => {
                const list = d.purchasing_sources ?? [];
                const idx = list.findIndex((x) => x.id === activePir.id);
                if (idx >= 0) list[idx] = next as unknown as PurchasingSource;
              })
            }
          />
        </Panel>
      )}

      <Panel title={`Contracts (${contracts.length})`}>
        {contracts.length === 0 ? (
          <p className="muted small">No contract covers {nm.prod(prod)} at {nm.loc(loc)}.</p>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Contract</th><th>Supplier</th><th>Valid</th><th className="num">Price</th><th className="num">Agreed quantity</th></tr></thead>
              <tbody>
                {contracts.map((c) => {
                  const line = (c.lines ?? []).find((ln) => ln.product === prod);
                  return (
                    <tr key={c.id}>
                      <td className="mono"><a href={href("data", "contracts", c.id)}>{c.id}</a></td>
                      <td>{nm.loc(c.supplier)}</td>
                      <td className="small">{validity(c.valid_from, c.valid_to)}</td>
                      <td className="num mono">{line ? `${qty(line.price)} ${c.currency || defaultCur}` : "—"}</td>
                      <td className="num mono">{line?.target_qty != null ? qty(line.target_qty) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

/** SAP Work Scheduling / PP/DS Routing & Setup Matrix View. */
function WorkSchedulingView({ ds, prod, loc, lp }: { ds: Dataset; prod: string; loc: string; lp: LocationProduct | null }) {
  const nm = useNames();
  const product = (ds.products ?? []).find((x) => x.id === prod);
  const setupGroup = product?.setup_group || "";
  const versions = (ds.production_sources ?? []).filter((p) => p.location === loc && p.product === prod);
  const changeovers = (ds.changeovers ?? []).filter(
    (c) => setupGroup && (c.from_group === setupGroup || c.to_group === setupGroup),
  );
  const isPpds = Boolean(lp?.advanced_planning);

  return (
    <div className="stack" data-testid="material-work-scheduling-view">
      <div className="md04-kpi-bar">
        <div className={`md04-kpi ${isPpds ? "ok" : ""}`}>
          <span className="md04-kpi-lbl">Scheduling Mode</span>
          <span className="md04-kpi-val" style={{ fontSize: 16 }}>{isPpds ? "In detail" : "In the plan only"}</span>
          <span className="md04-kpi-sub">{isPpds ? "On the shop-floor schedule" : "Turn on under Ordering"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Setup Group</span>
          <span className="md04-kpi-val mono" style={{ fontSize: 16 }}>{setupGroup || "None"}</span>
          <span className="md04-kpi-sub">{changeovers.length} changeover rule{changeovers.length === 1 ? "" : "s"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Pre / Post Float</span>
          <span className="md04-kpi-val num">{lp?.float_before_workdays ?? 0}d / {lp?.float_after_workdays ?? 0}d</span>
          <span className="md04-kpi-sub">Opening &amp; post-prod workdays</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Production Versions (PDS)</span>
          <span className="md04-kpi-val num">{versions.length}</span>
          <span className="md04-kpi-sub">Active routings at {nm.loc(loc)}</span>
        </div>
      </div>

      <Panel
        title="Routing steps"
        actions={<a className="btn sm primary" href={href("schedule", "board")}>Open schedule →</a>}
      >
        {versions.length === 0 ? (
          <p className="muted">No in-house routing steps at {nm.loc(loc)} — this material is purchased or transferred.</p>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  <th>Version</th>
                  <th className="num">Seq</th>
                  <th>Machine</th>
                  <th className="num">Setup (h)</th>
                  <th className="num">Run (h/unit)</th>
                  <th>Overlap / Outside</th>
                </tr>
              </thead>
              <tbody>
                {versions.flatMap((v) =>
                  (v.operations ?? []).map((op, i) => (
                    <tr key={`${v.id}-${op.seq}-${i}`}>
                      <td className="mono small"><a href={href("data", "production_sources", v.id)}>{v.id}</a></td>
                      <td className="num mono">{op.seq}</td>
                      <td>
                        {op.resource ? <a href={href("machines", op.resource)}><b>{nm.res(op.resource)}</b></a> : <span className="faint">Outside / none</span>}
                        {op.labor_resource && <span className="faint small"> + {nm.res(op.labor_resource)}</span>}
                      </td>
                      <td className="num mono">{qty(op.setup_hours ?? 0)}</td>
                      <td className="num mono">{op.run_hours_per_unit ?? 0}</td>
                      <td className="small">
                        {op.subcontract ? "Subcontracted" : op.send_ahead_qty ? `Send-ahead ${qty(op.send_ahead_qty)}` : "Sequential"}
                      </td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title={`Sequence-Dependent Setup Matrix Transitions (${changeovers.length})`}
        actions={<a className="btn sm ghost" href={href("data", "changeovers")}>Edit Setup Matrix →</a>}
      >
        {changeovers.length === 0 ? (
          <p className="muted small">
            {setupGroup
              ? `No changeover matrix rows mention setup group "${setupGroup}".`
              : "Give it a setup group under Basics to plan changeovers in the schedule."}
          </p>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Machine</th><th>From Setup Group</th><th>To Setup Group</th><th className="num">Changeover (h)</th></tr></thead>
              <tbody>
                {changeovers.map((c, idx) => (
                  <tr key={idx}>
                    <td>{c.resource ? nm.res(c.resource) : "All resources"}</td>
                    <td className="mono small">{c.from_group}</td>
                    <td className="mono small">{c.to_group}</td>
                    <td className="num mono"><b>{qty(c.hours)} h</b></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

/** SAP Accounting 1 & Costing 1 View: standard cost, valuation class, margin, inventory value, and safety buffer capital. */
function CostingView({
  ds,
  prod,
  loc,
  lp,
  plannedSs,
}: {
  ds: Dataset;
  prod: string;
  loc: string;
  lp: LocationProduct | null;
  plannedSs: number | null;
}) {
  const product = (ds.products ?? []).find((x) => x.id === prod) as Product | undefined;
  const cur = ds.settings?.currency ?? "INR";
  const stdCost = Number(lp?.unit_value ?? lp?.unit_cost ?? product?.standard_cost ?? 0);
  const sellPrice = Number(product?.price ?? 0);
  const marginPct = sellPrice > 0 ? Math.round(((sellPrice - stdCost) / sellPrice) * 1000) / 10 : null;
  const onHandVal = Math.round((lp?.on_hand ?? 0) * stdCost);
  const carryingRate = Number(lp?.holding_rate ?? ((ds.settings?.wacc ?? 0.12) + (ds.settings?.holding_spread ?? 0.08)));

  const setProd = (next: Record<string, unknown>) =>
    store.update((d) => {
      const list = (d.products ??= []);
      const idx = list.findIndex((x) => x.id === prod);
      if (idx >= 0) list[idx] = next as unknown as Product;
    });

  const setLp = (next: Record<string, unknown>) =>
    store.update((d) => {
      const list = (d.location_products ??= []);
      const idx = list.findIndex((x) => x.location === loc && x.product === prod);
      if (idx >= 0) list[idx] = next as unknown as LocationProduct;
      else list.push(next as unknown as LocationProduct);
    });

  return (
    <div className="stack" data-testid="material-costing-view">
      <div className="md04-kpi-bar">
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Cost of one</span>
          <span className="md04-kpi-val num">{qty(stdCost)} {cur}</span>
          <span className="md04-kpi-sub">{lp?.unit_value || lp?.unit_cost ? "entered for this place" : product?.standard_cost ? "the product's standard cost" : "no cost entered"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Selling price</span>
          <span className="md04-kpi-val num">{sellPrice > 0 ? `${qty(sellPrice)} ${cur}` : "—"}</span>
          <span className="md04-kpi-sub">{marginPct != null ? `${marginPct}% gross margin` : "no selling price entered"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Stock value</span>
          <span className="md04-kpi-val num">{qty(onHandVal)} {cur}</span>
          <span className="md04-kpi-sub">{qty(lp?.on_hand ?? 0)} units on hand</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Safety stock value</span>
          <span className="md04-kpi-val num">{plannedSs === null ? "—" : money(plannedSs * stdCost, cur)}</span>
          <span className="md04-kpi-sub">{plannedSs === null ? "plan to see it" : `${qty(plannedSs)} units; holding costs ${(carryingRate * 100).toFixed(1)}% a year`}</span>
        </div>
      </div>

      {product && (
        <Panel title="Costing">
          <SchemaForm
            defName="Product"
            value={product as unknown as Record<string, unknown>}
            onChange={setProd}
            only={COSTING_PRODUCT_FIELDS}
          />
        </Panel>
      )}

      <Panel title="Plant-Specific Valuation & Carrying Rate">
        <SchemaForm
          defName="LocationProduct"
          value={(lp ?? { location: loc, product: prod }) as unknown as Record<string, unknown>}
          onChange={setLp}
          only={COSTING_LP_FIELDS}
        />
      </Panel>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function Sources({ ds, prod, loc, plan }: { ds: Dataset; prod: string; loc: string; plan: PlanResult | null }) {
  const nm = useNames();
  const w = supplyWays(ds, loc, prod);
  const node = plan?.nodes.find((n) => n.location === loc && n.product === prod);
  const none = !w.makes.length && !w.buys.length && !w.ships.length && !w.co.length;
  return (
    <Panel title="How it is got here" actions={<a className="btn sm" href={href("setup", "product", prod, loc)}>Change in the setup wizard</a>}>
      {none ? <p className="muted">It is not made, bought or shipped here yet.</p> : (
        <div className="table-wrap">
          <table className="t">
            <thead><tr><th>Way</th><th>Details</th><th>Lead time</th><th>Priority · share</th><th>Valid</th></tr></thead>
            <tbody>
              {w.makes.map((ps) => <tr key={ps.id}><td><a href={href("data", "production_sources", ps.id)}>Made here</a> <span className="faint small">{ps.id}</span></td>
                <td className="small">{ps.components?.length ?? 0} parts, {ps.operations?.length ?? 0} steps{ps.co_products?.length ? `, yields ${ps.co_products.map((c) => nm.prod(c.product)).join(", ")}` : ""}</td>
                <td className="small">{ps.fixed_lead_time_workdays != null ? `${qty(ps.fixed_lead_time_workdays)} working days` : "from the steps"}</td>
                <td className="small">{ps.priority ?? 1}{ps.quota != null ? ` · ${qty(ps.quota * 100)}%` : ""}</td>
                <td className="small">{validity(ps.valid_from, ps.valid_to)}</td></tr>)}
              {w.co.map((ps) => <tr key={`co-${ps.id}`}><td>Comes out of making {nm.prod(ps.product)}</td>
                <td className="small">{qty(ps.co_products!.find((c) => c.product === prod)!.qty)} per {qty(ps.output_qty ?? 1)} made ({ps.id})</td>
                <td className="small">with the run</td><td /><td /></tr>)}
              {w.buys.map((pu) => <tr key={pu.id}><td><a href={href("data", "purchasing_sources", pu.id)}>Bought from {nm.loc(pu.supplier)}</a></td>
                <td className="small">{qty(pu.price)} {pu.currency ?? ds.settings.currency} each{pu.moq ? `, at least ${qty(pu.moq)}` : ""}{pu.rounding_qty ? `, in multiples of ${qty(pu.rounding_qty)}` : ""}</td>
                <td className="small">{qty(pu.lead_time_days)} days + transit</td>
                <td className="small">{pu.priority ?? 1}{pu.quota != null ? ` · ${qty(pu.quota * 100)}%` : ""}</td>
                <td className="small">{validity(pu.valid_from, pu.valid_to)}</td></tr>)}
              {w.ships.map((ln) => <tr key={ln.id}><td><a href={href("data", "lanes", ln.id)}>Shipped from {nm.loc(ln.origin)}</a></td>
                <td className="small">{ln.products?.length ? `carries ${ln.products.length} product${ln.products.length === 1 ? "" : "s"}` : "carries every product"}</td>
                <td className="small">{qty(ln.modes?.[0]?.transit_days ?? 0)} days in transit</td>
                <td className="small">{ln.priority ?? 1}{ln.quota != null ? ` · ${qty(ln.quota * 100)}%` : ""}</td><td /></tr>)}
            </tbody>
          </table>
        </div>
      )}
      {node?.lead_time_days != null && <p className="small muted">The plan uses about {qty(Math.round(node.lead_time_days * 10) / 10)} days to get more (first way, including goods-receipt time).</p>}
    </Panel>
  );
}

const validity = (a?: string | null, b?: string | null) => !a && !b ? "always" : `${a ? `from ${day(a)}` : ""}${a && b ? " " : ""}${b ? `to ${day(b)}` : ""}`;

// ------------------------------------------------------------------------------------------------
interface TreeRow {
  key: string; depth: number; product: string; perUnit: number; perOrder: number; scrap: number; step?: number | null;
  how: string; tone?: "error" | "info"; valid: boolean; change?: string; phantom: boolean;
}

function explode(ds: Dataset, ps: ProductionSource, on: string, levels: number): TreeRow[] {
  const out: TreeRow[] = [];
  const lpOf = (l: string, p: string) => (ds.location_products ?? []).find((x) => x.location === l && x.product === p);
  const walk = (src: ProductionSource, depth: number, mult: number, path: string[], keyp: string) => {
    for (const [i, c] of (src.components ?? []).entries()) {
      const valid = (!c.valid_from || c.valid_from <= on) && (!c.valid_to || on <= c.valid_to);
      const loss = 1 - (c.scrap ?? 0);
      const perUnit = c.fixed_qty ? 0 : (mult * c.qty) / (src.output_qty ?? 1) / loss;
      const perOrder = c.fixed_qty ? c.qty / loss : 0;
      const w = supplyWays(ds, src.location, c.product);
      const phantom = !!lpOf(src.location, c.product)?.phantom && w.makes.length > 0;
      const how = phantom ? "phantom: its parts go straight in"
        : w.makes.length ? "made here" : w.co.length ? "comes out of another run"
        : w.buys.length ? `bought from ${w.buys.map((b) => ds.locations?.find((l) => l.id === b.supplier)?.name || b.supplier).join(", ")}`
        : w.ships.length ? `shipped from ${w.ships.map((s) => ds.locations?.find((l) => l.id === s.origin)?.name || s.origin).join(", ")}`
        : "no way to get it here";
      const key = `${keyp}/${i}`;
      out.push({ key, depth, product: c.product, perUnit, perOrder, scrap: c.scrap ?? 0, step: c.operation, how, valid,
        tone: how === "no way to get it here" ? "error" : phantom ? "info" : undefined, change: c.change || undefined, phantom });
      const sub = [...w.makes].sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1))[0];
      if (valid && sub && depth + 1 < levels && !path.includes(c.product)) walk(sub, depth + 1, c.fixed_qty ? 1 : perUnit, [...path, c.product], key);
    }
  };
  walk(ps, 0, 1, [ps.product], ps.id);
  return out;
}

function Structure({ ds, prod, loc }: { ds: Dataset; prod: string; loc: string }) {
  const nm = useNames();
  const versions = (ds.production_sources ?? []).filter((p) => p.location === loc && p.product === prod)
    .sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1) || a.id.localeCompare(b.id));
  const [vid, setVid] = useState<string>(versions[0]?.id ?? "");
  const [on, setOn] = useState<string>(ds.settings.planning_start);
  const [levels, setLevels] = useState(9);
  const ps = versions.find((v) => v.id === vid) ?? versions[0];
  const rows = useMemo(() => (ps ? explode(ds, ps, on, levels) : []), [ds, ps, on, levels]);
  const used = (ds.production_sources ?? []).flatMap((p) => (p.components ?? []).filter((c) => c.product === prod).map((c) => ({ p, c })));
  return (
    <div className="stack">
      <Panel title="How it is made" actions={<a className="btn sm" href={href("setup", "product", prod, loc)}>Add or change</a>}>
        {!versions.length ? <p className="muted">It is not made here (no Production Version defined).</p> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Recipe</th><th>Makes per run</th><th>Parts and steps</th><th>Also yields</th><th>Priority · share</th><th>Batch size</th><th>Valid</th></tr></thead>
              <tbody>{versions.map((v) => (
                <PickRow key={v.id} selected={ps?.id === v.id} onPick={() => setVid(v.id)}>
                  <td>{v.id} <a className="small" href={href("data", "production_sources", v.id)} onClick={(e) => e.stopPropagation()}>edit</a></td>
                  <td className="num">{qty(v.output_qty ?? 1)}</td>
                  <td className="small">{v.components?.length ?? 0} · {v.operations?.length ?? 0}
                    {v.operations?.some((o) => o.subcontract) && <div className="faint">a step done outside</div>}
                    {v.operations?.some((o) => o.send_ahead_qty) && <div className="faint">overlapped steps</div>}</td>
                  <td className="small">{v.co_products?.length ? v.co_products.map((c) => `${nm.prod(c.product)} (${c.cost_share ? `${qty(c.cost_share * 100)}% of cost` : "by-product"})`).join(", ") : "—"}</td>
                  <td className="small">{v.priority ?? 1}{v.quota != null ? ` · ${qty(v.quota * 100)}%` : ""}</td>
                  <td className="small">{v.min_lot ? `min ${qty(v.min_lot)}` : ""}{v.max_lot ? ` max ${qty(v.max_lot)}` : ""}{!v.min_lot && !v.max_lot ? "any size" : ""}</td>
                  <td className="small">{validity(v.valid_from, v.valid_to)}</td>
                </PickRow>))}</tbody>
            </table>
          </div>
        )}
      </Panel>
      {ps && <Panel flush title={<h3>What one {nm.prod(prod)} is made from</h3>} actions={<div className="row wrap">
        <label className="small muted">On <input className="input" type="date" value={on} onChange={(e) => setOn(e.target.value || ds.settings.planning_start)} style={{ width: 150 }} aria-label="Parts on this day" /></label>
        <select className="select" style={{ width: "auto" }} value={levels} onChange={(e) => setLevels(Number(e.target.value))} aria-label="Levels">
          <option value={1}>1 level</option><option value={2}>2 levels</option><option value={3}>3 levels</option><option value={9}>All levels</option></select></div>}>
        {!rows.length ? <p className="muted" style={{ padding: "0 14px" }}>No parts: it is made from nothing.</p> : (
          <div className="table-wrap">
            <table className="t bom">
              <thead><tr><th>Part</th><th className="num">Per {nm.prod(prod)}</th><th className="num">Per run</th><th className="num">Scrap</th><th>Step</th><th>How it is got</th></tr></thead>
              <tbody>{rows.map((r) => (
                <tr key={r.key} className={r.valid ? "" : "struck"} title={r.valid ? undefined : "Not used on this date (engineering change)"}>
                  <td style={{ paddingLeft: 12 + r.depth * 18 }}>{r.depth > 0 && <span className="faint">└ </span>}
                    <a href={href("material", r.product, loc)}>{nm.prod(r.product)}</a>
                    {r.change && <span className="chip small" title="Engineering change">{r.change}</span>}
                    {!r.valid && <span className="faint small"> not used on this date</span>}</td>
                  <td className="num">{r.perUnit ? qty(r.perUnit) : ""}</td>
                  <td className="num">{r.perOrder ? qty(r.perOrder) : ""}</td>
                  <td className="num">{r.scrap ? `${qty(r.scrap * 100)}%` : ""}</td>
                  <td>{r.step ?? ""}</td>
                  <td className="small">{r.tone ? <Badge sev={r.tone}>{r.how}</Badge> : r.how}</td>
                </tr>))}</tbody>
            </table>
          </div>
        )}
        <p className="faint small" style={{ padding: "0 14px" }}>Per {nm.prod(prod)}: including each part's scrap. Per run: a fixed quantity used once per production run, whatever its size.</p>
      </Panel>}
      <Panel title="Where it is used">
        {!used.length ? <p className="muted">No product uses it as a part.</p> : (
          <ul style={{ margin: 0, paddingLeft: 18 }}>{used.map(({ p, c }, i) => <li key={i}>
            <a href={href("material", p.product, p.location, "mrp4")}>{nm.prod(p.product)}</a> at {nm.loc(p.location)}: {qty(c.qty)}{c.fixed_qty ? " per run" : ` per ${qty(p.output_qty ?? 1)}`}
            {(c.valid_from || c.valid_to) && <span className="faint small"> ({validity(c.valid_from, c.valid_to)})</span>}</li>)}</ul>
        )}
      </Panel>
    </div>
  );
}
