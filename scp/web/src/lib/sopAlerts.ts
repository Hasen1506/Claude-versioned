// What needs settling before the month's plan is signed: demand the plan doesn't supply or supplies late, full
// machines, distance from the budget, months that lose money. Everything comes from the cycle's own figures and the
// supply plan; nothing is estimated here.
import type { CycleFigures, Dataset, PlanResult } from "../api/types";
import { money, pct, plural, qty } from "./format";
import { href } from "./router";

export type AlertSeverity = "critical" | "warning" | "info";

export interface SopDiscrepancyAlert {
  id: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  actionLabel: string;
  actionHref: string;
}

export interface SopAlertReport {
  alerts: SopDiscrepancyAlert[];
  criticalCount: number;
  warningCount: number;
  totalDemandUnits: number;
  totalSupplyUnits: number;
  /** Never supplied inside the horizon. */
  totalShortfallUnits: number;
  /** Supplied, but at the worst month's end this many were still owed. */
  lateUnits: number;
  fillRate: number | null;
}

const RANK: Record<AlertSeverity, number> = { critical: 0, warning: 1, info: 2 };
const some = (names: string[], n = 4) => `${names.slice(0, n).join(", ")}${names.length > n ? ` and ${names.length - n} more` : ""}`;

export function buildSopCycleAlerts({ figures: f, plan, ds }: { figures?: CycleFigures | null; plan?: PlanResult | null; ds: Dataset }): SopAlertReport {
  const alerts: SopDiscrepancyAlert[] = [], months = f?.months ?? [], cur = f?.currency ?? ds.settings.currency;
  const total = (get: (m: CycleFigures["months"][number]) => number | null | undefined) => months.reduce((s, m) => s + (get(m) ?? 0), 0);
  const supplied = months.some((m) => m.supply_qty != null);
  const demand = total((m) => m.demand_qty), supply = supplied ? total((m) => m.supply_qty) : 0, short = supplied ? Math.max(0, demand - supply) : 0;

  if (f?.blocking) alerts.push({
    id: "data-blocking", severity: "critical", title: `${plural(f.blocking, "mistake")} in the data`,
    detail: "The first step can't be signed, and nothing can be planned, until this is put right.", actionLabel: "Put it right", actionHref: href("readiness"),
  });
  if (!ds.history?.length && !ds.demand?.length) alerts.push({
    id: "data-no-demand", severity: "critical", title: "There is no demand to plan",
    detail: "Bring in past sales or open orders first.", actionLabel: "Add demand", actionHref: href("data", "demand"),
  });

  // what was asked for by each month's end and hasn't left yet; what never leaves is short, the rest is late
  let owed = 0, worst = { units: 0, label: "" };
  for (const m of months) {
    owed += (m.demand_qty ?? 0) - (m.supply_qty ?? 0);
    if (owed > worst.units) worst = { units: owed, label: m.label };
  }
  const late = supplied ? Math.max(0, worst.units - short) : 0;
  if (short > 0.5) {
    const revenue = Math.max(0, total((m) => m.demand_revenue) - total((m) => m.supply_revenue));
    alerts.push({
      id: "demand-supply-shortfall", severity: short / demand >= 0.05 ? "critical" : "warning",
      title: `${qty(Math.round(short))} of ${qty(Math.round(demand))} units can't be supplied`,
      detail: `${revenue > 0 ? `That is ${money(revenue, cur)} of sales. ` : ""}Most are owed at the end of ${worst.label}.`, actionLabel: "See what limits it", actionHref: href("sop", "prices"),
    });
  }
  if (late > 0.5) alerts.push({
    id: "supplied-late", severity: "warning", title: `Up to ${qty(Math.round(late))} units leave after the month they were asked for`,
    detail: `The most are owed at the end of ${worst.label}.`, actionLabel: "See by product", actionHref: href("sop", "demand"),
  });

  if (f?.limits.length) alerts.push({
    id: "capacity-bottlenecks", severity: short > 0.5 ? "critical" : "warning", title: `${plural(f.limits.length, "limit")} reached`,
    detail: `${some(f.limits, 3)}. More hours, a second source or building earlier would help.`, actionLabel: "See what limits it", actionHref: href("sop", "prices"),
  });
  const over = (plan?.ok ? plan.resources : []).map((r) => ({ id: r.resource, load: Math.max(0, ...r.buckets.map((b) => b.utilization ?? 0)) })).filter((r) => r.load > 1.0001).sort((a, b) => b.load - a.load);
  if (over.length) alerts.push({
    id: "busy-weeks", severity: "warning", title: `${plural(over.length, "machine has", "machines have")} a week with more work than hours`,
    detail: `${some(over.map((r) => `${ds.resources?.find((x) => x.id === r.id)?.name || r.id} ${pct(r.load, 0)}`), 3)}. The month as a whole may still have room.`,
    actionLabel: "See machine load", actionHref: href("capacity"),
  });

  const budget = total((m) => m.budget_revenue), planned = total((m) => (supplied ? m.supply_revenue : m.demand_revenue));
  if (budget > 0) {
    const gap = (planned - budget) / budget;
    if (Math.abs(gap) >= (gap < 0 ? 0.05 : 0.15)) alerts.push({
      id: gap < 0 ? "budget-shortfall" : "budget-upside", severity: gap <= -0.1 ? "critical" : "warning",
      title: `Planned sales are ${pct(Math.abs(gap), 1)} ${gap < 0 ? "below" : "above"} the budget`,
      detail: `${money(planned, cur)} planned against ${money(budget, cur)}.`,
      actionLabel: gap < 0 ? "Try a change" : "Check the demand", actionHref: gap < 0 ? href("whatif") : href("demand", "consensus"),
    });
  } else if (f && !ds.budgets?.length) alerts.push({
    id: "budget-missing", severity: "info", title: "There is no budget to compare with",
    detail: "With monthly budgets entered, each step shows how far the plan is from them.", actionLabel: "Add budgets", actionHref: href("data", "budgets"),
  });

  const losing = months.filter((m) => (m.supply_margin ?? 0) < 0);
  if (losing.length) {
    const all = total((m) => m.supply_margin);
    alerts.push({
      id: "negative-margin", severity: all < 0 ? "critical" : "info", title: all < 0 ? "The plan costs more than it brings in" : `${some(losing.map((m) => m.label))}: more spent than sold`,
      detail: all < 0 ? `${money(all, cur)} over the whole plan.` : "Usually stock bought or made ahead for a later month; the plan as a whole earns money.",
      actionLabel: "See the money", actionHref: href("finance"),
    });
  }
  if (f?.unpriced.length) alerts.push({
    id: "unpriced-skus", severity: "warning", title: `${plural(f.unpriced.length, "product has", "products have")} no selling price`,
    detail: `${some(f.unpriced)}: the units count, the sales value doesn't.`, actionLabel: "Set prices", actionHref: href("data", "products"),
  });

  alerts.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const count = (s: AlertSeverity) => alerts.filter((a) => a.severity === s).length;
  return {
    alerts, criticalCount: count("critical"), warningCount: count("warning"),
    totalDemandUnits: Math.round(demand), totalSupplyUnits: Math.round(supply), totalShortfallUnits: Math.round(short), lateUnits: Math.round(late),
    fillRate: f?.fill_rate ?? (supplied && demand > 0 ? supply / demand : null),
  };
}
