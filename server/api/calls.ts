/**
 * Every calculation a page can ask for, by path. Each reads a company's data from the request and answers what the
 * engine works out; none keeps anything. They run in worker threads (`worker.ts`), so a long plan stops nobody else.
 */
import { buildNetworkView, runWeekLoad, runPlan, runPlanTrace, validateDataset } from "../engine/core.ts";
import { applySchedule, compareSchedules, releaseForecast, releaseSop, runActuals, runForecast, runInventory, runInventoryPolicy, applyInventoryPolicy, applyPlacement, serviceFrontier, runPromise, runPurchasing, runSales, runSchedule, runSop, runValueAdd } from "../engine/planning.ts";
import { createOneOffPo, createPurchaseOrders, purchasingAction } from "../engine/buying.ts";
import { batchBook } from "../engine/journal.ts";
import { getProductionUsage, postActual, rollForward } from "../engine/execution.ts";
import { runAccounting, runAsk, runCycleCounts, runFinance, runIntercompany, runOutside, runCompare, runTower, runTowerFix, runWhatIf, runWhatIfSweep, runScenarioProof, runStrategyAdvisor, runTransport, runValuation, runWarehouse } from "../engine/analytics.ts";
import { exportAccounting } from "../engine/commercial.ts";
import { salesAction } from "../engine/selling.ts";
import { executeIntercompanyAction } from "../engine/intercompany.ts";
import { getOutsideParts, outsideAction } from "../engine/outside.ts";
import { buildPickList, executeWarehouseAction, proposePutaway, proposeRefill } from "../engine/operations.ts";
import { executeTransportAction } from "../engine/transport.ts";
import { runPriceTest } from "../engine/priceTest.ts";
import type { PriceTestAsk } from "../engine/priceTestTypes.ts";
import { runRisk } from "../engine/risk.ts";
import type { RiskConfig } from "../engine/riskTypes.ts";
import { buildQmView, createQmLot, recordQmDecision, toggleProductInspection } from "../engine/quality.ts";
import { buildVariantsView, commitVariantOrder, configureVariant, type VariantRequest } from "../engine/variants.ts";
import { runOrdersAhead } from "../engine/ordersAhead.ts";
import type { OrdersAheadConfig } from "../engine/ordersAheadTypes.ts";
import { runHierarchicalForecast, type HierarchyConfig } from "../engine/demandIntel.ts";
import { applyPortalAction, buildPortalView, generateUblOrderXml, type PortalActionBody } from "../engine/portal.ts";
import type { Dataset, ScheduleResult } from "../types.ts";
import { performApart, type Ordered } from "../company/actions.ts";
import { askedFor } from "../company/mergePostings.ts";
import { commitPromise, firmOrders, salesOrder, samePlan, type OrderRequest } from "../engine/orders.ts";
import { Refused } from "../refused.ts";
import { answerFor } from "../engine/reader.ts";
import { lenient } from "../engine/validate.ts";
import { normalizeDataset } from "../examples.ts";
import { datasetIn, isObject, text, type Json } from "./reading.ts";
import { keepPast } from "../engine/keepPast.ts";
import { computeCycleFigures } from "../engine/cycle.ts";
import { compareFixes, type TowerOptions } from "../engine/tower.ts";

/** What a calculation may read: the request, who asks, and what the server keeps for them. */
export interface Ask {
  b: Json;
  q: Record<string, unknown>;
  by: string;
  /** The time zone of the device that asked. */
  zone?: string;
  kept?: TowerOptions & { versions?: (Dataset | null)[] };
}
type Call = (ask: Ask) => unknown;

/** What an engine function says when it won't do something is for the person who asked. A fault in the code is not. */
function said<T>(run: () => T): T {
  try {
    return run();
  } catch (e) {
    if (e instanceof Error && e.constructor === Error) throw new Refused(e.message);
    throw e;
  }
}
/** An answer that is a file, not JSON. */
export class Xml { readonly text: string; constructor(xml: string) { this.text = xml; } }
const list = (x: unknown) => (Array.isArray(x) ? x : []);
const query = (x: unknown) => String(x || "");

export const CALLS: Record<string, Call> = {
  // ---- checks and the network
  "/validate": ({ b }) => {
    const raw = isObject(b) && "dataset" in b ? b.dataset : b;
    return isObject(raw) ? validateDataset(raw as unknown as Dataset) : validateDataset(datasetIn(b, "keep"));
  },
  "/network": ({ b }) => buildNetworkView(datasetIn(b, "drop")),

  // ---- supply plan and capacity
  "/plan": ({ b, q }) => runPlan(datasetIn(b), q.pegging !== "false"),
  "/plan/trace": ({ b }) => runPlanTrace(datasetIn(b), b as Parameters<typeof runPlanTrace>[1]),
  "/plan/strategy-advisor": ({ b }) => runStrategyAdvisor(datasetIn(b)),
  "/plan/strategy-advice": ({ b }) => runStrategyAdvisor(datasetIn(b)),
  "/capacity/load": ({ b }) => runWeekLoad(datasetIn(b)),

  // ---- demand
  "/forecast": ({ b }) => runForecast(datasetIn(b)),
  "/forecast/release": ({ b }) => releaseForecast(datasetIn(b)),
  "/forecast/value-add": ({ b }) => runValueAdd(datasetIn(b)),
  "/demand/orders-ahead": ({ b }) => runOrdersAhead(datasetIn(b), b.config as OrdersAheadConfig | undefined),
  "/demand/price-test": ({ b }) => runPriceTest(datasetIn(b), b.config as PriceTestAsk | undefined),
  "/demand/hierarchy": ({ b }) => runHierarchicalForecast(datasetIn(b), b.config as HierarchyConfig | undefined),

  // ---- stock targets
  "/inventory": ({ b }) => runInventory(datasetIn(b)),
  "/inventory/frontier": ({ b }) => serviceFrontier(datasetIn(b)),
  "/inventory/apply": ({ b }) => ({ patch: null, ...applyPlacement(datasetIn(b), (b as { keys?: string[] | null }).keys ?? null) }),
  "/inventory/policy": ({ b }) => runInventoryPolicy(datasetIn(b)),
  "/inventory/policy/apply": ({ b }) => ({ patch: null, ...applyInventoryPolicy(datasetIn(b), b as Parameters<typeof applyInventoryPolicy>[1]) }),

  // ---- S&OP
  "/sop": ({ b }) => runSop(datasetIn(b)),
  "/sop/release": ({ b }) => releaseSop(datasetIn(b)),
  "/sop/figures": ({ b }) => computeCycleFigures(datasetIn(b), text(b.step) || "data"),

  // ---- the machine schedule and risk
  "/schedule": ({ b }) => runSchedule(datasetIn(b), { sequence: (b.sequence ?? null) as Record<string, string[]> | null, hold: (b.hold ?? null) as Record<string, number> | null, asRun: (b.as_run ?? null) as ScheduleResult["as_run"] | null, forceRule: (b.rule ?? null) as "edd" | null, forceOptimize: (b.optimize ?? null) as boolean | null }),
  "/schedule/compare": ({ b }) => compareSchedules(datasetIn(b)),
  "/schedule/apply": ({ b }) => applySchedule(datasetIn(b), { sequence: (b.sequence ?? null) as Record<string, string[]> | null, hold: (b.hold ?? null) as Record<string, number> | null, asRun: (b.as_run ?? null) as ScheduleResult["as_run"] | null, ids: (b.ids ?? null) as string[] | null }),
  "/risk/simulate": ({ b }) => runRisk(datasetIn(b), b.config as Partial<RiskConfig> | undefined),

  // ---- promising and sales
  "/promise": ({ b }) => runPromise(datasetIn(b), "entry"),
  "/promise/bop": ({ b }) => runPromise(datasetIn(b), "bop"),
  "/promise/check": ({ b }) => runPromise(datasetIn(b), "check", (b.lines ?? (b.order ? [b.order] : [])) as NonNullable<Dataset["demand"]>),
  "/promise/commit": ({ b }) => commitPromise(datasetIn(b), b.mode === "bop" ? "bop" : "entry"),
  "/orders/sales": ({ b }) => salesOrder(datasetIn(b), b as unknown as OrderRequest),
  "/sales": ({ b }) => runSales(datasetIn(b)),
  "/sales/act": ({ b }) => {
    const ds = datasetIn(b), out = salesAction(ds, b as unknown as Parameters<typeof salesAction>[1]);
    return { ...out, view: runSales(out.dataset ?? ds) };
  },

  // ---- purchasing and firm orders
  "/purchasing": ({ b }) => runPurchasing(datasetIn(b)),
  "/purchasing/create": ({ b }) => {
    const ds = datasetIn(b);
    samePlan(ds, b.plan_sha256);
    return createPurchaseOrders(ds, list(b.lines) as Parameters<typeof createPurchaseOrders>[1], text(b.order_date) || null);
  },
  "/purchasing/one-off": ({ b }) => createOneOffPo(datasetIn(b), String(b.source_id ?? ""), Number(b.qty ?? 0), (b.due_date ?? null) as string | null),
  "/purchasing/act": ({ b, by }) => {
    // whoever is signed in is the one who releases; signed out, nobody is named
    const ds = datasetIn(b), out = purchasingAction(ds, { ...b, by } as unknown as Parameters<typeof purchasingAction>[1]);
    return { ...out, view: runPurchasing(out.dataset ?? ds) };
  },
  "/orders/firm": ({ b }) => firmOrders(datasetIn(b), b),

  // ---- what happened, and the books
  "/actuals": ({ b }) => runActuals(datasetIn(b), (b as { as_of?: string | null }).as_of ?? undefined),
  "/actuals/batches": ({ b }) => batchBook(datasetIn(b)),
  "/actuals/roll": ({ b }) => rollForward(datasetIn(b), String(b.as_of ?? "")),
  "/actuals/post": ({ b }) => postActual(datasetIn(b), b as unknown as Parameters<typeof postActual>[1]),
  "/accounting/keep-past": ({ b }) => ({ stamps: keepPast(datasetIn(b)) }),
  "/actuals/production-usage": ({ b }) => getProductionUsage(datasetIn(b), String(b.order ?? ""), (b.qty ?? null) as number | null),
  "/valuation": ({ b, q }) => runValuation(datasetIn(b), q.books === "group" ? "group" : "entity"),
  "/accounting": ({ b, q }) => runAccounting(datasetIn(b), query(q.period_start) || undefined, query(q.period_end) || undefined),
  "/accounting/export": ({ b, q }) => exportAccounting(datasetIn(b), query(q.format) || "csv", query(q.period_start) || undefined, query(q.period_end) || undefined, query(q.company) || undefined),
  "/finance": ({ b }) => runFinance(datasetIn(b)),

  // ---- quality
  "/quality": ({ b }) => buildQmView(datasetIn(b)),
  "/quality/act": ({ b }) => said(() => {
    const ds = datasetIn(b), action = String(b.action ?? "");
    if (action === "create_lot") return createQmLot(ds, b as unknown as Parameters<typeof createQmLot>[1]);
    if (action === "decide") return recordQmDecision(ds, b as unknown as Parameters<typeof recordQmDecision>[1]);
    if (action === "toggle_product") return toggleProductInspection(ds, String(b.product ?? ""), Boolean(b.enabled));
    throw new Refused(`Unknown QM action '${action}'`);
  }),

  // ---- made-to-order variants
  "/variants": ({ b }) => buildVariantsView(datasetIn(b)),
  "/variants/configure": ({ b }) => configureVariant(datasetIn(b), b as VariantRequest),
  "/variants/commit": ({ b }) => commitVariantOrder(datasetIn(b), b as VariantRequest),

  // ---- group companies, work outside, warehouse, transport
  "/intercompany": ({ b }) => runIntercompany(datasetIn(b)),
  "/intercompany/act": ({ b }) => ({ patch: null, ...executeIntercompanyAction(datasetIn(b), String(b.action ?? ""), b) }),
  "/outside": ({ b, q }) => runOutside(datasetIn(b), query(q.as_of) || undefined),
  "/outside/act": ({ b }) => ({ patch: null, ...outsideAction(datasetIn(b), String(b.action ?? ""), b) }),
  "/outside/parts": ({ b, q }) => getOutsideParts(datasetIn(b), query(q.order || b.order)),
  "/cycle-counts": ({ b, q }) => runCycleCounts(datasetIn(b), query(q.location) || undefined),
  "/warehouse": ({ b, q }) => runWarehouse(datasetIn(b), query(q.location)),
  "/warehouse/putaway": ({ b, q }) => proposePutaway(datasetIn(b), query(q.location)),
  "/warehouse/refill": ({ b, q }) => proposeRefill(datasetIn(b), query(q.location)),
  "/warehouse/picks": ({ b, q }) => buildPickList(datasetIn(b), query(q.wave)),
  "/warehouse/act": ({ b }) => said(() => executeWarehouseAction(datasetIn(b), String(b.action ?? ""), b)),
  "/transport": ({ b }) => runTransport(datasetIn(b)),
  "/transport/act": ({ b }) => said(() => executeTransportAction(datasetIn(b), String(b.action ?? ""), b)),

  // ---- the control tower, what-if and questions
  "/tower": ({ b, kept }) => runTower(datasetIn(b), kept),
  "/tower/fix": ({ b, kept }) => runTowerFix(datasetIn(b), text(b.key), kept?.records),
  "/tower/compare": ({ b, kept }) => compareFixes(datasetIn(b), 4, kept?.records),
  "/compare": ({ b }) => runCompare(datasetIn(b.a), datasetIn(b.b), text(b.label_a) || "Plan A", text(b.label_b) || "Plan B"),
  "/whatif": ({ b, kept }) => runWhatIf(datasetIn(b.base), list(b.scenarios).filter(isObject).map((x, i) => ({
    label: text(x.label), chips: list(x.chips), dataset: kept?.versions?.[i] ? datasetIn(kept.versions[i], "drop") : null }))),
  "/whatif/sweep": ({ b }) => runWhatIfSweep(datasetIn(b.base), isObject(b.chip) ? b.chip : {}, list(b.values).map(Number).filter(Number.isFinite)),
  "/ask": ({ b }) => runAsk(datasetIn(b), String(b.question ?? "")),
  "/scenarios/:id/run": ({ q }) => runScenarioProof(String(q.id)) ?? (() => { throw new Refused("Scenario not found", 404); })(),

  // ---- what a supplier sees, tried out on the company open here
  "/portal/view": ({ b }) => buildPortalView(datasetIn(b), String(b.supplier ?? ""), (b.date ?? null) as string | null),
  "/portal/act": ({ b }) => said(() => applyPortalAction(datasetIn(b), b as unknown as PortalActionBody)),
  "/portal/order-xml": ({ b }) => said(() => new Xml(generateUblOrderXml(datasetIn(b), String(b.po ?? "")))),
};

/** What the server itself has worked out on a thread while it keeps a company. No address leads here. */
export const INSIDE: Record<string, Call> = {
  "inside:command": ({ b }) => performApart(b.dataset as Dataset, b.command as Ordered, b.by as { id: string; email: string }),
  "inside:backorders": ({ b }) => commitPromise(b.dataset as Dataset, "bop"),
  "inside:asked-for": ({ b }) => [...askedFor(b.dataset as Json)],
  "inside:question": ({ b }) => answerFor(normalizeDataset(lenient(b.dataset).clean), text(b.name), b.args as Json),
};
