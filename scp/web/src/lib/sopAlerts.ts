// Pure, unit-tested automated discrepancy alert engine for the monthly S&OP cycle.
// Compares demand forecasts against supply capacity, bottlenecks, budgets, margins and data readiness.
import type { CycleFigures, Dataset, PlanResult, SopResult } from "../api/types";
import { money, pct, qty } from "./format";
import { href } from "./router";

export type AlertSeverity = "critical" | "warning" | "info";
export type AlertCategory = "capacity" | "demand" | "budget" | "margin" | "data";

export interface SopDiscrepancyAlert {
  id: string;
  severity: AlertSeverity;
  category: AlertCategory;
  title: string;
  detail: string;
  metric: string;
  actionLabel: string;
  actionHref: string;
}

export interface SopAlertReport {
  alerts: SopDiscrepancyAlert[];
  criticalCount: number;
  warningCount: number;
  infoCount: number;
  totalDemandUnits: number;
  totalSupplyUnits: number;
  totalShortfallUnits: number;
  totalShortfallRevenue: number;
  fillRate: number | null;
  peakUtilization: number;
  overloadedResources: number;
}

const SEV_RANK: Record<AlertSeverity, number> = { critical: 0, warning: 1, info: 2 };

export function buildSopCycleAlerts(input: {
  figures?: CycleFigures | null;
  sop?: SopResult | null;
  plan?: PlanResult | null;
  ds: Dataset;
}): SopAlertReport {
  const { figures, sop, plan, ds } = input;
  const cur = figures?.currency ?? ds.settings?.currency ?? "INR";
  const alerts: SopDiscrepancyAlert[] = [];

  // 1. Readiness / data blockers
  const blocking = figures?.blocking ?? 0;
  if (blocking > 0) {
    alerts.push({
      id: "data-blocking",
      severity: "critical",
      category: "data",
      title: `${blocking} blocking data readiness issue${blocking === 1 ? "" : "s"}`,
      detail: "The S&OP cycle cannot sign off the Data step until blocking master-data errors are resolved.",
      metric: `${blocking} blockers`,
      actionLabel: "Fix in Readiness",
      actionHref: href("readiness"),
    });
  }

  if ((ds.history?.length ?? 0) === 0 && (ds.demand?.length ?? 0) === 0) {
    alerts.push({
      id: "data-no-demand",
      severity: "critical",
      category: "data",
      title: "No demand forecast or sales history loaded",
      detail: "Upload historical sales or enter demand records so the S&OP supply-demand balance can be evaluated.",
      metric: "0 rows",
      actionLabel: "Open Demand",
      actionHref: href("demand", "overview"),
    });
  }

  // 2. Demand vs Supply capacity gap analysis (prefer CycleFigures with supply, else live SopResult, else PlanResult)
  let totalDemandUnits = 0;
  let totalSupplyUnits = 0;
  let totalShortfallUnits = 0;
  let totalShortfallRevenue = 0;
  let fillRate: number | null = null;

  const gapMonths: { label: string; demand: number; supply: number; gap: number; revGap: number }[] = [];

  if (figures && figures.months.some((m) => m.supply_qty !== null && m.supply_qty !== undefined)) {
    for (const m of figures.months) {
      const dem = m.demand_qty ?? 0;
      const sup = m.supply_qty ?? dem;
      const gap = Math.max(0, dem - sup);
      const revGap = Math.max(0, (m.demand_revenue ?? 0) - (m.supply_revenue ?? m.demand_revenue ?? 0));
      totalDemandUnits += dem;
      totalSupplyUnits += sup;
      totalShortfallUnits += gap;
      totalShortfallRevenue += revGap;
      if (gap > 0.5) {
        gapMonths.push({ label: m.label, demand: dem, supply: sup, gap, revGap });
      }
    }
    fillRate = figures.fill_rate ?? (totalDemandUnits > 0 ? totalSupplyUnits / totalDemandUnits : 1);
  } else if (sop?.ok && sop.kpis) {
    totalDemandUnits = sop.kpis.demand ?? 0;
    const unmet = Math.max(0, (sop.kpis.lost ?? 0) + (sop.kpis.backlog_end ?? 0));
    totalSupplyUnits = Math.max(0, sop.kpis.sales ?? totalDemandUnits - unmet);
    totalShortfallUnits = unmet;
    fillRate = sop.kpis.fill_rate ?? (totalDemandUnits > 0 ? totalSupplyUnits / totalDemandUnits : 1);
    const totalRev = sop.economics?.revenue ?? 0;
    const avgRevPerUnit = totalSupplyUnits > 0 && totalRev > 0 ? totalRev / totalSupplyUnits : 0;
    totalShortfallRevenue = Math.round(unmet * avgRevPerUnit);
    for (let bi = 0; bi < (sop.buckets ?? []).length; bi++) {
      const b = sop.buckets[bi];
      const bDem = (sop.demand ?? []).reduce((s, d) => s + (d.demand[bi] ?? 0), 0);
      const bLost = (sop.demand ?? []).reduce((s, d) => s + (d.lost[bi] ?? 0), 0);
      if (bLost > 0.5) {
        gapMonths.push({
          label: b.label,
          demand: bDem,
          supply: Math.max(0, bDem - bLost),
          gap: bLost,
          revGap: Math.round(bLost * avgRevPerUnit),
        });
      }
    }
  } else if (plan?.ok && plan.kpis) {
    totalDemandUnits = plan.kpis.independent_demand ?? 0;
    totalSupplyUnits = plan.kpis.on_time_qty ?? totalDemandUnits;
    totalShortfallUnits = Math.max(0, totalDemandUnits - totalSupplyUnits);
    fillRate = plan.kpis.on_time_fill_rate ?? (totalDemandUnits > 0 ? totalSupplyUnits / totalDemandUnits : 1);
  }

  if (totalShortfallUnits > 0.5 && totalDemandUnits > 0) {
    const gapPct = totalShortfallUnits / totalDemandUnits;
    const worst = [...gapMonths].sort((a, b) => b.gap - a.gap)[0];
    const sev: AlertSeverity = gapPct >= 0.05 || (fillRate !== null && fillRate < 0.92) ? "critical" : "warning";
    alerts.push({
      id: "demand-supply-shortfall",
      severity: sev,
      category: "capacity",
      title: `Demand exceeds supply capacity by ${qty(Math.round(totalShortfallUnits))} units (${pct(gapPct, 1)})`,
      detail: worst
        ? `Peak deficit in ${worst.label} (${qty(Math.round(worst.gap))} short of ${qty(Math.round(worst.demand))} units)${totalShortfallRevenue > 0 ? `, putting ${money(totalShortfallRevenue, cur)} revenue at risk` : ""}.`
        : `Supply fill rate is ${pct(fillRate ?? 0, 1)} against the 95% service target.`,
      metric: `${pct(fillRate ?? 0, 1)} supplied`,
      actionLabel: "Level capacity",
      actionHref: href("sop"),
    });
  } else if (fillRate !== null && fillRate < 0.95 && totalDemandUnits > 0) {
    alerts.push({
      id: "fill-rate-below-target",
      severity: fillRate < 0.9 ? "critical" : "warning",
      category: "demand",
      title: `Plan fill rate (${pct(fillRate, 1)}) is below 95% target`,
      detail: "Late or constrained supply leaves customer demand unfulfilled in the planning horizon.",
      metric: pct(fillRate, 1),
      actionLabel: "Inspect supply plan",
      actionHref: href("plan"),
    });
  }

  // 3. Capacity bottleneck & resource overload detection
  let peakUtilization = 0;
  let overloadedResources = 0;
  const bottleneckNames: string[] = [];

  if (sop?.ok && sop.resources?.length) {
    for (const r of sop.resources) {
      const peak = r.utilization.length ? Math.max(...r.utilization) : 0;
      const otTotal = r.overtime.reduce((s, v) => s + v, 0);
      if (peak > peakUtilization) peakUtilization = peak;
      const overloaded = peak >= 0.98 || otTotal > 0.1;
      if (overloaded) {
        overloadedResources += 1;
        bottleneckNames.push(`${r.resource} (${pct(peak, 0)})`);
      }
    }
  } else if (plan?.ok && plan.resources?.length) {
    for (const r of plan.resources) {
      const peak = r.buckets.length ? Math.max(...r.buckets.map((b) => b.utilization ?? 0)) : 0;
      const overloadedCount = r.buckets.filter((b) => (b.utilization ?? 0) > 1.001 || (b.overtime_hours ?? 0) > 0.1).length;
      if (peak > peakUtilization) peakUtilization = peak;
      if (peak >= 0.98 || overloadedCount > 0) {
        overloadedResources += 1;
        bottleneckNames.push(`${r.resource} (${pct(peak, 0)})`);
      }
    }
  }

  const limitLabels = figures?.limits ?? [];
  if (overloadedResources > 0 || limitLabels.length > 0) {
    const names = bottleneckNames.length > 0 ? bottleneckNames.slice(0, 3).join(", ") : limitLabels.slice(0, 3).join("; ");
    const sev: AlertSeverity = peakUtilization >= 1.0 || totalShortfallUnits > 0.5 ? "critical" : "warning";
    alerts.push({
      id: "capacity-bottlenecks",
      severity: sev,
      category: "capacity",
      title: `${overloadedResources || limitLabels.length} binding capacity constraint${(overloadedResources || limitLabels.length) === 1 ? "" : "s"} active`,
      detail: `Constrained resources: ${names}. Add overtime, a shift, or pre-build inventory in earlier buckets.`,
      metric: peakUtilization > 0 ? `Peak ${pct(peakUtilization, 0)}` : `${limitLabels.length} limits`,
      actionLabel: "Open Capacity Plan",
      actionHref: href("capacity"),
    });
  }

  // 4. Budget vs Plan variance (demand or supply vs annual operating budget)
  if (figures && figures.months.length > 0) {
    const budgetRev = figures.months.reduce((s, m) => s + (m.budget_revenue ?? 0), 0);
    const hasSupply = figures.months.some((m) => m.supply_revenue !== null && m.supply_revenue !== undefined);
    const planRev = figures.months.reduce(
      (s, m) => s + (hasSupply ? (m.supply_revenue ?? 0) : (m.demand_revenue ?? 0)),
      0,
    );
    if (budgetRev > 0) {
      const variance = (planRev - budgetRev) / budgetRev;
      if (variance <= -0.05) {
        alerts.push({
          id: "budget-shortfall",
          severity: variance <= -0.1 ? "critical" : "warning",
          category: "budget",
          title: `Plan revenue trails budget by ${pct(Math.abs(variance), 1)}`,
          detail: `${hasSupply ? "Supply" : "Demand"} plan projects ${money(planRev, cur)} vs ${money(budgetRev, cur)} budget (${money(planRev - budgetRev, cur)} gap).`,
          metric: `−${pct(Math.abs(variance), 1)}`,
          actionLabel: "Test What-If",
          actionHref: href("whatif"),
        });
      } else if (variance >= 0.15) {
        alerts.push({
          id: "budget-upside",
          severity: "warning",
          category: "budget",
          title: `Demand plan exceeds budget by +${pct(variance, 1)}`,
          detail: `Projected ${money(planRev, cur)} vs ${money(budgetRev, cur)} budget — verify supply and working-capital headroom.`,
          metric: `+${pct(variance, 1)}`,
          actionLabel: "Review Demand",
          actionHref: href("demand", "consensus"),
        });
      }
    } else if ((ds.budgets?.length ?? 0) === 0) {
      alerts.push({
        id: "budget-missing",
        severity: "info",
        category: "budget",
        title: "No operating budget configured for variance tracking",
        detail: "Add monthly revenue or volume budgets to automatically benchmark demand and supply reviews against financial targets.",
        metric: "No budget",
        actionLabel: "Add Budgets",
        actionHref: href("data", "budgets"),
      });
    }

    // 5. Negative margin months or unpriced demand SKUs
    const negMarginMonths = figures.months.filter((m) => m.supply_margin !== null && m.supply_margin !== undefined && m.supply_margin < 0);
    if (negMarginMonths.length > 0) {
      const worstM = [...negMarginMonths].sort((a, b) => (a.supply_margin ?? 0) - (b.supply_margin ?? 0))[0];
      alerts.push({
        id: "negative-margin",
        severity: "critical",
        category: "margin",
        title: `Negative operating margin in ${negMarginMonths.length} month${negMarginMonths.length === 1 ? "" : "s"}`,
        detail: `${worstM.label} projects ${money(worstM.supply_margin ?? 0, cur)} margin after production, purchasing, transport and overtime costs.`,
        metric: money(worstM.supply_margin ?? 0, cur),
        actionLabel: "Inspect Finance",
        actionHref: href("finance"),
      });
    }

    if ((figures.unpriced?.length ?? 0) > 0) {
      alerts.push({
        id: "unpriced-skus",
        severity: "warning",
        category: "margin",
        title: `${figures.unpriced.length} product${figures.unpriced.length === 1 ? "" : "s"} missing selling prices`,
        detail: `Revenue totals exclude ${figures.unpriced.slice(0, 4).join(", ")}${figures.unpriced.length > 4 ? ` and ${figures.unpriced.length - 4} more` : ""}.`,
        metric: `${figures.unpriced.length} unpriced`,
        actionLabel: "Set Prices",
        actionHref: href("data", "products"),
      });
    }
  }

  alerts.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity]);

  return {
    alerts,
    criticalCount: alerts.filter((a) => a.severity === "critical").length,
    warningCount: alerts.filter((a) => a.severity === "warning").length,
    infoCount: alerts.filter((a) => a.severity === "info").length,
    totalDemandUnits: Math.round(totalDemandUnits),
    totalSupplyUnits: Math.round(totalSupplyUnits),
    totalShortfallUnits: Math.round(totalShortfallUnits),
    totalShortfallRevenue: Math.round(totalShortfallRevenue),
    fillRate,
    peakUtilization,
    overloadedResources,
  };
}
