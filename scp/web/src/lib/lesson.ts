// One week's work on the pump maker's example, taught by doing it. A step is done when the app's own state says it was
// done (the page is open, the switch is on, the plan is calculated, the orders exist), never by pressing "next".
import type { Dataset, PlanResult } from "../api/types";
import { overtimeOn } from "./overtime";

export const LESSON_EXAMPLE = "chennai_port_pumps";
const KEY = "scp.lesson.v1";

export interface Outcome { late: number; cost: number }
export interface Lesson { company: string; step: number; bought: number; sold: number; before?: Outcome; after?: Outcome }
export interface Moment { page: string; overtime: boolean; bought: number; sold: number; outcome: Outcome | null }   // outcome: only of a plan that is up to date

export interface Step { title: string; how: string; page: string[]; done: (now: Moment, l: Lesson) => boolean }
export const STEPS: Step[] = [
  { title: "See what needs you", how: "Home lists the week: what to make, buy and send. Some pumps will be late. Press “See which, and why”.", page: ["home"],
    done: (n) => n.page === "plan" },
  { title: "Find out why", how: "The first line under “Needs you” is the cause: the assembly line is asked for more hours than it has. Press “See the weekly load”.", page: ["plan"],
    done: (n) => n.page === "capacity" },
  { title: "Give it more hours", how: "Under the weekly load, tick “Let runs that would be late use the machines' overtime”.", page: ["capacity"],
    done: (n) => n.overtime },
  { title: "Plan again", how: "Your change is in the data, not yet in the plan. Press “Recalculate all” at the top.", page: ["capacity"],
    done: (n, l) => n.overtime && !!l.after },
  { title: "Order what must be ordered", how: "Press a quantity to see why it is that many. Then press “Create purchase orders”.", page: ["buying"],
    done: (n, l) => n.bought > l.bought },
  { title: "Answer a customer", how: "Someone asks for pumps. Choose the customer, product and quantity: the date you can promise is worked out before you press “Take the order”.", page: ["selling", "new"],
    done: (n, l) => n.sold > l.sold },
];

export const lateUnits = (plan: PlanResult) => plan.nodes.reduce((a, n) => a + n.buckets.reduce((x, b) => x + b.at_risk, 0), 0);

export function momentOf(page: string, ds: Dataset, plan: PlanResult | null, fresh: boolean): Moment {
  return {
    page, overtime: overtimeOn(ds), sold: (ds.sales_orders ?? []).length,
    bought: (ds.receipts ?? []).filter((r) => r.kind === "purchase").length,
    outcome: plan?.ok && fresh ? { late: lateUnits(plan), cost: plan.kpis.total_cost ?? 0 } : null,
  };
}

/** The lesson after this moment. It only moves forward, and the same object comes back when nothing changed. */
export function advance(l: Lesson, now: Moment): Lesson {
  let next = l;
  if (now.outcome && !now.overtime && (l.before?.late !== now.outcome.late || l.before.cost !== now.outcome.cost) && l.step < 4) next = { ...next, before: now.outcome };
  if (now.outcome && now.overtime && !l.after) next = { ...next, after: now.outcome };
  while (next.step < STEPS.length && STEPS[next.step].done(now, next)) next = { ...next, step: next.step + 1 };
  return next;
}

const heard = new Set<() => void>();
let current: Lesson | null | undefined;
export const readLesson = (): Lesson | null => {
  if (current === undefined) { try { current = JSON.parse(localStorage.getItem(KEY) ?? "null") as Lesson | null; } catch { current = null; } }
  return current ?? null;
};
export function saveLesson(l: Lesson | null) {
  current = l;
  try { if (l) localStorage.setItem(KEY, JSON.stringify(l)); else localStorage.removeItem(KEY); } catch { /* kept for this visit only */ }
  heard.forEach((f) => f());
}
export const onLesson = (f: () => void) => { heard.add(f); return () => { heard.delete(f); }; };
export const beginLesson = (ds: Dataset): Lesson => ({ company: ds.settings.company_name ?? "", step: 0, bought: momentOf("", ds, null, false).bought, sold: (ds.sales_orders ?? []).length });
