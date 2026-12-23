// What changes in the plan while a product is edited.
import type { Dataset, LocationProduct, PlanResult } from "../../api/types";
import { Badge } from "../../components/ui";
import { money, plural, qty } from "../../lib/format";
import { freshness, store, useStore } from "../../state/store";

/** Live Impact Preview Bar so editing any MRP 1–4 setting immediately shows what changed and how it affects supply. */
export function MaterialImpactBar({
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
    if ((lp.planning_time_fence_days ?? 0) > 0 && lp.firming_type !== 0) {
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
