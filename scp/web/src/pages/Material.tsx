// A product at a place (≈ SAP material master, MRP views 1–4, with the MD04 stock/requirements list): how it is
// planned there, how it is supplied and made, and, once a plan has run, every receipt and requirement by date
// with the stock after each. The index lists every product at every place, filterable by who plans it.
import { useMemo } from "react";
import type { Dataset, LocationProduct } from "../api/types";
import { Badge, Panel, StageHeader, Tabs } from "../components/ui";
import { TYPE_LABEL } from "../lib/format";
import { useNames } from "../lib/names";
import { go, href } from "../lib/router";
import { SchemaForm } from "../schema/SchemaForm";
import { store, useStore } from "../state/store";
import { STRATEGY_BEHAVIOR } from "../lib/safetyMath";
import type { Tab } from "./material/shared";
import { MaterialIndex } from "./material/MaterialIndex";
import { MaterialImpactBar } from "./material/ImpactBar";
import { StockList } from "./material/StockList";
import { BasicDataView, PurchasingView, WorkSchedulingView, CostingView } from "./material/Views";
import { Sources, Structure } from "./material/Structure";
import { SafetyStockEditor } from "./material/SafetyStock";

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
const MRP1 = ["mrp_group", "mrp_type", "advanced_planning", "mrp_controller", "reorder_point", "lot_sizing", "max_stock", "planning_time_fence_days", "firming_type",
  "rescheduling_horizon_days", "reschedule_out_tolerance_days"];
const MRP2 = ["procurement", "phantom", "withdraw_from", "direct_production", "on_hand", "gr_processing_days", "safety_time_days",
  "float_before_workdays", "float_after_workdays", "unit_value", "discontinued_on", "follow_up"];
const MRP3 = ["strategy", "consumption_backward_days", "consumption_forward_days", "demand_time_fence_days", "holding_rate",
  "ddmrp_buffer", "max_service_days"];

export function Material({ route }: { route: string[] }) {
  const ds = useStore((s) => s.dataset);
  if (!ds) return null;
  const [, prod, loc, tab] = route;
  return prod && loc ? <MaterialPage ds={ds} prod={prod} loc={loc} tab={(TABS.some((t) => t.id === tab) ? tab : "stock") as Tab} />
    : <MaterialIndex ds={ds} />;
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
