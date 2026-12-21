/**
 * Pure, deterministic planner next-steps queue for Supply Plan (MRP Live).
 *
 * Translates raw MRP KPIs, node shortages, capacity overloads, firm-zone candidates,
 * and urgent purchase requisitions into an unambiguous prioritized checklist so a planner
 * landing on Supply Plan immediately knows what to review and resolve first.
 */
import type { Dataset, PlanResult } from "../api/types";
import type { IndustryProfile } from "./industryProfile";

export type ActionSeverity = "critical" | "warning" | "info" | "ok";

export interface PlanNextAction {
  id: "shortages" | "capacity" | "firm" | "buying" | "healthy";
  step: number;
  severity: ActionSeverity;
  title: string;
  metric: string;
  reason: string;
  ctaLabel: string;
  ctaRoute: string[];
  secondaryLabel?: string;
  secondaryRoute?: string[];
}

function addIsoDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function labelFor(
  map: Map<string, string>,
  id: string | null | undefined,
): string {
  if (!id) return "";
  return map.get(id) ?? id;
}

export function buildPlanActionQueue(
  plan: PlanResult,
  ds: Dataset,
  profile?: Pick<IndustryProfile, "hasManufacturing">,
): PlanNextAction[] {
  const hasMfg = profile?.hasManufacturing ?? true;
  const prodNames = new Map((ds.products ?? []).map((p) => [p.id, p.name || p.id]));
  const locNames = new Map((ds.locations ?? []).map((l) => [l.id, l.name || l.id]));
  const resNames = new Map((ds.resources ?? []).map((r) => [r.id, r.name || r.id]));
  const customerLocs = new Set((ds.locations ?? []).filter((l) => l.type === "customer").map((l) => l.id));

  const actions: Omit<PlanNextAction, "step">[] = [];

  // 1. Late / Short Demand (highest customer impact)
  const k = plan.kpis;
  const totalInd = Number(k.independent_demand ?? 0);
  const onTimeQty = Number(k.on_time_qty ?? totalInd);
  const shortUnits = Math.max(0, Math.round(totalInd - onTimeQty));
  const fillRate = Number(k.on_time_fill_rate ?? 1);

  const nodeRisk = plan.nodes
    .map((n) => ({
      node: n,
      late: n.buckets.reduce((s, b) => s + Number(b.at_risk ?? 0), 0),
    }))
    .filter((x) => x.late > 0.5)
    .sort((a, b) => b.late - a.late);

  const shortageEx = plan.exceptions.filter(
    (e) =>
      e.severity === "error" &&
      (e.code === "SHORTAGE" || e.code === "LATE_DEMAND" || e.code === "UNCOVERED_DEMAND" || e.code === "NO_SOURCE"),
  );

  if (shortUnits > 0 || nodeRisk.length > 0 || shortageEx.length > 0) {
    const worst = nodeRisk[0];
    const worstEx = shortageEx[0];
    const targetLoc = worst?.node.location ?? worstEx?.location;
    const targetProd = worst?.node.product ?? worstEx?.product;
    const worstLabel =
      targetProd && targetLoc
        ? `${labelFor(prodNames, targetProd)} at ${labelFor(locNames, targetLoc)}`
        : "affected SKU-sites";
    const affectedCount = Math.max(nodeRisk.length, new Set(shortageEx.map((e) => `${e.location}|${e.product}`)).size);

    actions.push({
      id: "shortages",
      severity: "critical",
      title: "Resolve demand shortages & late deliveries",
      metric:
        shortUnits > 0
          ? `${shortUnits.toLocaleString()} units late (${Math.round(fillRate * 1000) / 10}% on time)`
          : `${affectedCount} SKU-site${affectedCount === 1 ? "" : "s"} flagged`,
      reason: `Biggest shortfall is ${worstLabel}. Inspect its MD04 stock/requirements pegging to see which missing part, supplier lead time, or receipt delays it.`,
      ctaLabel: targetLoc && targetProd ? "Inspect worst MD04" : "Open MD04 shortages",
      ctaRoute: targetLoc && targetProd ? ["plan", "node", targetLoc, targetProd] : ["plan", "node"],
      secondaryLabel: "Check customer promises",
      secondaryRoute: ["promise"],
    });
  }

  // 2. Capacity Overload (infinite-capacity MRP warning)
  const overloadedBuckets = plan.resources.flatMap((r) =>
    r.buckets
      .filter((b) => Number(b.utilization ?? 0) > 1.001)
      .map((b) => ({ resource: r.resource, utilization: Number(b.utilization), bucket: b.bucket })),
  );
  overloadedBuckets.sort((a, b) => b.utilization - a.utilization);
  const peak = overloadedBuckets[0];

  if (peak) {
    const overloadedResources = new Set(overloadedBuckets.map((x) => x.resource)).size;
    const peakPct = Math.round(peak.utilization * 100);
    actions.push({
      id: "capacity",
      severity: peak.utilization >= 1.25 ? "critical" : "warning",
      title: hasMfg ? "Level overloaded machines & work centers" : "Resolve warehouse / resource bottleneck",
      metric: `${peakPct}% peak load · ${overloadedResources} resource${overloadedResources === 1 ? "" : "s"} > 100%`,
      reason: `MRP Live runs on infinite capacity. ${labelFor(resNames, peak.resource)} peaks at ${peakPct}% across ${overloadedBuckets.length} overloaded week${overloadedBuckets.length === 1 ? "" : "s"} — smooth load in pMRP/S&OP${hasMfg ? " or sequence finite shop-floor runs in PP/DS" : ""}.`,
      ctaLabel: "Open capacity load",
      ctaRoute: ["plan", "capacity", peak.resource],
      secondaryLabel: hasMfg ? "Sequence in PP/DS" : "Balance in pMRP/S&OP",
      secondaryRoute: hasMfg ? ["schedule"] : ["sop"],
    });
  }

  // 3. Firm-Zone Orders Ready to Lock
  const start = ds.settings.planning_start || "2026-01-05";
  const firmLimit = addIsoDays(start, ds.execution?.firm_zone_days ?? 14);
  const firmable = plan.orders.filter(
    (o) => o.start_date < firmLimit && o.convertible && !customerLocs.has(o.location),
  );
  if (firmable.length > 0) {
    const makeCnt = firmable.filter((o) => o.kind === "make").length;
    const buyCnt = firmable.filter((o) => o.kind === "buy").length;
    const moveCnt = firmable.filter((o) => o.kind === "transfer").length;
    const breakdown = [
      makeCnt ? `${makeCnt} make` : "",
      buyCnt ? `${buyCnt} buy` : "",
      moveCnt ? `${moveCnt} transfer` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    actions.push({
      id: "firm",
      severity: "info",
      title: "Lock planned orders inside the firm zone",
      metric: `${firmable.length} order${firmable.length === 1 ? "" : "s"} (${breakdown})`,
      reason: `These orders start within the next ${ds.execution?.firm_zone_days ?? 14} days. Firming freezes quantities and dates so future MRP runs won't reschedule active work.`,
      ctaLabel: "Review & firm orders",
      ctaRoute: ["plan", "firm"],
    });
  }

  // 4. Urgent Purchase Requisitions (past due or starting within 7 days)
  const urgentLimit = addIsoDays(start, 7);
  const urgentBuys = plan.orders.filter(
    (o) => o.kind === "buy" && o.start_date <= urgentLimit,
  );
  if (urgentBuys.length > 0) {
    const pastDue = urgentBuys.filter((o) => o.start_date < start).length;
    actions.push({
      id: "buying",
      severity: pastDue > 0 ? "warning" : "info",
      title: "Release urgent supplier purchase orders",
      metric: `${urgentBuys.length} PO${urgentBuys.length === 1 ? "" : "s"} due now${pastDue > 0 ? ` (${pastDue} past-due start)` : ""}`,
      reason: pastDue > 0
        ? `${pastDue} buy proposal${pastDue === 1 ? "" : "s"} should have been placed already to arrive on time. Convert them into supplier POs in Buying.`
        : "Supplier lead times require issuing these purchase orders this week to keep production and stock on schedule.",
      ctaLabel: "Open Buying & POs",
      ctaRoute: ["buying"],
    });
  }

  // 5. Healthy fallback when no issues exist
  if (actions.length === 0) {
    actions.push({
      id: "healthy",
      severity: "ok",
      title: "Supply plan is balanced — ready to execute",
      metric: `${Math.round(fillRate * 1000) / 10}% on time · 0 overloads`,
      reason: "Every demand line is covered within regular capacity. Review your planned orders or proceed directly to Buying and Customer Promises.",
      ctaLabel: "Inspect Planned Orders",
      ctaRoute: ["plan", "orders"],
      secondaryLabel: "Open Buying & POs",
      secondaryRoute: ["buying"],
    });
  }

  return actions.map((a, idx) => ({ ...a, step: idx + 1 }));
}
