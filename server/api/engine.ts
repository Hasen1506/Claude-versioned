/** The planning calls: each reads a company's data from the request and answers what the engine works out. They keep nothing. */
import { Router } from "express";
import { CASES, datedNow, FORECAST_MODELS, getExample, getJsonSchema, listExamples, SCENARIO_EXAMPLES, SCENARIOS, SCHEDULE_CATALOGUE } from "../examples.ts";
import { buildNetworkView, runLevelPreview, runPlan, runPlanTrace, validateDataset } from "../engine/core.ts";
import { RULES } from "../engine/validate.ts";
import { buildVerticalsHub, computeExpiryAndRma, computeSupplierScorecard } from "../engine/verticals.ts";
import { applySchedule, compareSchedules, releaseForecast, releaseSop, runActuals, runForecast, runInventory, runInventoryPolicy, applyInventoryPolicy, applyPlacement, serviceFrontier, runPromise, runPurchasing, runSales, runSchedule, runSop, runValueAdd } from "../engine/planning.ts";
import { createOneOffPo, createPurchaseOrders, purchasingAction } from "../engine/buying.ts";
import { getProductionUsage, postActual, rollForward } from "../engine/execution.ts";
import { runAccounting, runAsk, runCycleCounts, runFinance, runIntercompany, runOutside, runScenarioProof, runStrategyAdvisor, runTransport, runValuation, runWarehouse } from "../engine/analytics.ts";
import { exportAccounting } from "../engine/commercial.ts";
import { salesAction } from "../engine/selling.ts";
import { getEngineCacheStats } from "../engine/cache.ts";
import { solverPool } from "../engine/scalePool.ts";
import { buildPickList, executeIntercompanyAction, executeOutsideAction, executeWarehouseAction, getOutsideParts, proposePutaway, proposeRefill } from "../engine/operations.ts";
import { executeTransportAction } from "../engine/transport.ts";
import { runMonteCarloRisk, type RiskSimConfig } from "../engine/risk.ts";
import { buildQmView, createQmLot, recordQmDecision, toggleProductInspection } from "../engine/quality.ts";
import { buildVariantsView, commitVariantOrder, configureVariant } from "../engine/variants.ts";
import { runCausalIntelligence, runDemandSensing, runHierarchicalForecast, type CausalConfig, type DemandSensingConfig, type HierarchyConfig } from "../engine/demandIntel.ts";
import { applyPortalAction, buildPortalView, generateUblOrderXml, type PortalActionBody } from "../engine/portal.ts";
import type { Dataset } from "../types.ts";
import { commitPromise, firmOrders, salesOrder, samePlan, type OrderRequest } from "../engine/orders.ts";
import { Refused } from "../refused.ts";
import { bodyOf, datasetIn, text, who } from "./request.ts";

/** What an engine function says when it won't do something is for the person who asked. A fault in the code is not. */
function refuse(e: unknown): never {
  if (e instanceof Error && e.constructor === Error) throw new Refused(e.message);
  throw e;
}

export function engineRoutes(): Router {
  const r = Router();
  r.get("/examples", (_req, res) => res.json(listExamples()));
  r.get("/cases", (_req, res) => res.json(Object.values(CASES)));
  r.get("/examples/:name", (req, res) => {
    const ds = getExample(String(req.params.name));
    if (!ds) return res.status(404).json({ detail: `No example '${req.params.name}'` });
    return res.json(datedNow(ds));
  });
  r.get("/rules", (_req, res) => res.json(RULES));
  r.get("/schema", (_req, res) => res.json(getJsonSchema()));

  // ---- Validation & Network ----
  r.post("/validate", (req, res) => res.json(validateDataset(datasetIn(req.body, "keep"))));
  r.post("/network", (req, res) => res.json(buildNetworkView(datasetIn(req.body, "drop"))));

  // ---- Supply Plan & Capacity ----
  r.post("/plan", async (req, res) => {
    const pegging = req.query.pegging !== "false";
    const ds = datasetIn(req.body);
    const out = await solverPool.enqueue("plan", () => runPlan(ds, pegging));
    res.json(out);
  });
  r.post("/plan/trace", (req, res) => {
    const body = bodyOf(req) as unknown as { dataset?: Dataset; order?: string; location?: string; product?: string };
    res.json(runPlanTrace(datasetIn(body), body));
  });
  r.post("/plan/strategy-advisor", (req, res) => res.json(runStrategyAdvisor(datasetIn(req.body))));
  r.post("/capacity/level", (req, res) => res.json(runLevelPreview(datasetIn(req.body))));
  r.post("/buying/scorecard", (req, res) => res.json(computeSupplierScorecard(datasetIn(req.body))));
  r.post("/warehouse/expiry-rma", (req, res) => res.json(computeExpiryAndRma(datasetIn(req.body))));
  r.post("/verticals/hub", (req, res) => {
    const b = bodyOf(req) as unknown as { recall_query?: string };
    res.json(buildVerticalsHub(datasetIn(b), b.recall_query));
  });

  // ---- Demand & Forecasting ----
  r.get("/forecast/models", (_req, res) => res.json(FORECAST_MODELS));
  r.post("/forecast", async (req, res) => {
    const ds = datasetIn(req.body);
    const out = await solverPool.enqueue("forecast", () => runForecast(ds));
    res.json(out);
  });
  r.post("/forecast/release", (req, res) => res.json(releaseForecast(datasetIn(req.body))));
  r.post("/forecast/value-add", (req, res) => res.json(runValueAdd(datasetIn(req.body))));
  r.post("/demand/sensing", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; config?: DemandSensingConfig };
    res.json(runDemandSensing(datasetIn(b), b.config));
  });
  r.post("/demand/causal", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; config?: CausalConfig };
    res.json(runCausalIntelligence(datasetIn(b), b.config));
  });
  r.post("/demand/hierarchy", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; config?: HierarchyConfig };
    res.json(runHierarchicalForecast(datasetIn(b), b.config));
  });

  // ---- Inventory & Policy ----
  r.post("/inventory", (req, res) => res.json(runInventory(datasetIn(req.body))));
  r.post("/inventory/frontier", (req, res) => res.json(serviceFrontier(datasetIn(req.body))));
  r.post("/inventory/apply", (req, res) =>
    res.json({ patch: null, ...applyPlacement(datasetIn(req.body), (req.body as { keys?: string[] | null }).keys ?? null) }));
  r.post("/inventory/policy", (req, res) => res.json(runInventoryPolicy(datasetIn(req.body))));
  r.post("/inventory/policy/apply", (req, res) =>
    res.json({ patch: null, ...applyInventoryPolicy(datasetIn(req.body), req.body as Parameters<typeof applyInventoryPolicy>[1]) }));

  // ---- S&OP & Cycles ----
  r.post("/sop", (req, res) => res.json(runSop(datasetIn(req.body))));
  r.post("/sop/release", (req, res) => {
    res.json(releaseSop(datasetIn(req.body)));
  });

  // ---- Scheduling ----
  r.get("/schedule/catalogue", (_req, res) => res.json(SCHEDULE_CATALOGUE));
  r.post("/schedule", (req, res) => {
    const b = bodyOf(req) as unknown as {
      dataset?: Dataset;
      sequence?: Record<string, string[]> | null;
      hold?: Record<string, number> | null;
      optimize?: boolean | null;
    };
    res.json(
      runSchedule(datasetIn(b), {
        sequence: b.sequence ?? null,
        hold: b.hold ?? null,
        forceOptimize: b.optimize ?? null,
      }),
    );
  });
  r.post("/risk/simulate", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; config?: RiskSimConfig };
    res.json(runMonteCarloRisk(datasetIn(b), b.config));
  });
  r.post("/schedule/compare", (req, res) => res.json(compareSchedules(datasetIn(req.body))));
  r.post("/schedule/apply", (req, res) => {
    const b = bodyOf(req) as unknown as {
      dataset?: Dataset;
      sequence?: Record<string, string[]> | null;
      hold?: Record<string, number> | null;
      ids?: string[] | null;
    };
    res.json(applySchedule(datasetIn(b), { sequence: b.sequence ?? null, hold: b.hold ?? null, ids: b.ids ?? null }));
  });

  // ---- Order Promising & Sales ----
  r.post("/promise", (req, res) => res.json(runPromise(datasetIn(req.body), "entry")));
  r.post("/promise/bop", (req, res) => res.json(runPromise(datasetIn(req.body), "bop")));
  r.post("/promise/check", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; order?: NonNullable<Dataset["demand"]>[number]; lines?: NonNullable<Dataset["demand"]> };
    const lines = b.lines ?? (b.order ? [b.order] : []);
    res.json(runPromise(datasetIn(b), "check", lines));
  });
  r.post("/promise/commit", (req, res) => { res.json(commitPromise(datasetIn(req.body), bodyOf(req).mode === "bop" ? "bop" : "entry")); });
  r.post("/orders/sales", (req, res) => { res.json(salesOrder(datasetIn(req.body), bodyOf(req) as unknown as OrderRequest)); });
  r.post("/sales", (req, res) => res.json(runSales(datasetIn(req.body))));
  r.post("/sales/act", (req, res) => {
    const ds = datasetIn(req.body);
    const out = salesAction(ds, bodyOf(req) as unknown as Parameters<typeof salesAction>[1]);
    res.json({ ...out, view: runSales(out.dataset ?? ds) });
  });

  // ---- Purchasing & Firming ----
  r.post("/purchasing", (req, res) => res.json(runPurchasing(datasetIn(req.body))));
  r.post("/purchasing/create", (req, res) => {
    const b = bodyOf(req), ds = datasetIn(b);
    samePlan(ds, b.plan_sha256);
    res.json(createPurchaseOrders(ds, (Array.isArray(b.lines) ? b.lines : []) as Parameters<typeof createPurchaseOrders>[1], text(b.order_date) || null));
  });
  r.post("/purchasing/one-off", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; source_id?: string; qty?: number; due_date?: string | null };
    res.json(createOneOffPo(datasetIn(b), String(b.source_id ?? ""), Number(b.qty ?? 0), b.due_date ?? null));
  });
  r.post("/purchasing/act", (req, res) => {
    const ds = datasetIn(req.body);
    // whoever is signed in is the one who releases; signed out, nobody is named
    const out = purchasingAction(ds, { ...bodyOf(req), by: who(req).user?.email ?? "" } as unknown as Parameters<typeof purchasingAction>[1]);
    res.json({ ...out, view: runPurchasing(out.dataset ?? ds) });
  });
  r.post("/orders/firm", (req, res) => { res.json(firmOrders(datasetIn(req.body), bodyOf(req))); });

  // ---- Actuals, Valuation, Accounting, Group, Warehouse, Transport, Outside ----
  r.post("/actuals", (req, res) => {
    const asOf = (req.body as { as_of?: string | null })?.as_of ?? undefined;
    res.json(runActuals(datasetIn(req.body), asOf));
  });
  r.post("/actuals/roll", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; as_of?: string };
    res.json(rollForward(datasetIn(b), String(b.as_of ?? "")));
  });
  r.post("/actuals/post", (req, res) => {
    const b = bodyOf(req) as unknown as Parameters<typeof postActual>[1] & { dataset?: Dataset };
    res.json(postActual(datasetIn(b), b));
  });
  r.post("/actuals/production-usage", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; order?: string; qty?: number | null };
    res.json(getProductionUsage(datasetIn(b), String(b.order ?? ""), b.qty ?? null));
  });
  r.post("/plan/strategy-advice", (req, res) => {
    res.json(runStrategyAdvisor(datasetIn(req.body)));
  });
  r.get("/engine/cache", (_req, res) => {
    res.json(getEngineCacheStats());
  });
  r.post("/valuation", (req, res) => {
    const books = req.query.books === "group" ? "group" : "entity";
    res.json(runValuation(datasetIn(req.body), books));
  });
  r.post("/accounting", (req, res) => res.json(runAccounting(datasetIn(req.body))));
  r.post("/accounting/export", (req, res) => {
    const format = String(req.query.format || "csv");
    const start = req.query.period_start ? String(req.query.period_start) : undefined;
    const end = req.query.period_end ? String(req.query.period_end) : undefined;
    res.json(exportAccounting(datasetIn(req.body), format, start, end));
  });

  // ---- Quality Management (QM) Inspection Lots & Usage Decisions ----
  r.post("/quality", (req, res) => res.json(buildQmView(datasetIn(req.body))));
  r.post("/quality/act", (req, res) => {
    try {
      const b = bodyOf(req) as unknown as Record<string, unknown>;
      const ds = datasetIn(b);
      const action = String(b.action ?? "");
      if (action === "create_lot") {
        return res.json(createQmLot(ds, b as unknown as Parameters<typeof createQmLot>[1]));
      }
      if (action === "decide") {
        return res.json(recordQmDecision(ds, b as unknown as Parameters<typeof recordQmDecision>[1]));
      }
      if (action === "toggle_product") {
        return res.json(toggleProductInspection(ds, String(b.product ?? ""), Boolean(b.enabled)));
      }
      return res.status(400).json({ detail: `Unknown QM action '${action}'` });
    } catch (e) {
      return refuse(e);
    }
  });

  // ---- Configurable Product Variants / Super-BOMs (ATO/CTO) ----
  r.post("/variants", (req, res) => res.json(buildVariantsView(datasetIn(req.body))));
  r.post("/variants/configure", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; model_id?: string; selections?: Record<string, string>; qty?: number };
    res.json(configureVariant(datasetIn(b), { model_id: String(b.model_id ?? ""), selections: b.selections, qty: b.qty }));
  });
  r.post("/variants/commit", (req, res) => {
    try {
      const b = bodyOf(req) as unknown as {
        dataset?: Dataset;
        model_id?: string;
        selections?: Record<string, string>;
        qty?: number;
        customer?: string;
        due_date?: string | null;
        note?: string;
      };
      res.json(
        commitVariantOrder(datasetIn(b), {
          model_id: String(b.model_id ?? ""),
          selections: b.selections ?? {},
          qty: Number(b.qty ?? 1),
          customer: String(b.customer ?? ""),
          due_date: b.due_date ?? null,
          note: b.note,
        }),
      );
    } catch (e) {
      refuse(e);
    }
  });

  r.post("/intercompany", (req, res) => res.json(runIntercompany(datasetIn(req.body))));
  r.post("/intercompany/act", (req, res) => {
    try {
      const b = bodyOf(req) as unknown as Record<string, unknown>;
      const ds = datasetIn(b);
      res.json(executeIntercompanyAction(ds, String(b.action ?? ""), b));
    } catch (e) {
      refuse(e);
    }
  });
  r.post("/cycle-counts", (req, res) => res.json(runCycleCounts(datasetIn(req.body), String(req.query.location || "") || undefined)));
  r.post("/warehouse", (req, res) => res.json(runWarehouse(datasetIn(req.body), String(req.query.location || ""))));
  r.post("/warehouse/putaway", (req, res) => res.json(proposePutaway(datasetIn(req.body), String(req.query.location || ""))));
  r.post("/warehouse/refill", (req, res) => res.json(proposeRefill(datasetIn(req.body), String(req.query.location || ""))));
  r.post("/warehouse/picks", (req, res) => res.json(buildPickList(datasetIn(req.body), String(req.query.wave || ""))));
  r.post("/warehouse/act", (req, res) => {
    try {
      const b = bodyOf(req) as unknown as Record<string, unknown>;
      const ds = datasetIn(b);
      res.json(executeWarehouseAction(ds, String(b.action ?? ""), b));
    } catch (e) {
      refuse(e);
    }
  });
  r.post("/transport", (req, res) => res.json(runTransport(datasetIn(req.body))));
  r.post("/transport/act", (req, res) => {
    try {
      const b = bodyOf(req) as unknown as Record<string, unknown>;
      const ds = datasetIn(b);
      res.json(executeTransportAction(ds, String(b.action ?? ""), b));
    } catch (e) {
      refuse(e);
    }
  });
  r.post("/outside", (req, res) => res.json(runOutside(datasetIn(req.body), String(req.query.as_of || "") || undefined)));
  r.post("/outside/act", (req, res) => {
    try {
      const b = bodyOf(req) as unknown as Record<string, unknown>;
      const ds = datasetIn(b);
      res.json(executeOutsideAction(ds, String(b.action ?? ""), b));
    } catch (e) {
      refuse(e);
    }
  });
  r.post("/outside/parts", (req, res) => {
    const b = bodyOf(req) as unknown as Record<string, unknown>;
    const order = String(req.query.order || b.order || "");
    res.json(getOutsideParts(datasetIn(b), order));
  });

  // ---- Finance, Control Tower & Ask ----
  r.post("/finance", (req, res) => res.json(runFinance(datasetIn(req.body))));
  r.post("/ask", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; question?: string };
    res.json(runAsk(datasetIn(b), String(b.question ?? "")));
  });

  // ---- Proof / Scenarios ----
  r.get("/scenarios", (_req, res) => res.json(SCENARIOS));
  r.get("/scenarios/:id/dataset", (req, res) => {
    const ds = getExample(SCENARIO_EXAMPLES[String(req.params.id)] || "single_product_plant");
    if (!ds) return res.status(404).json({ detail: "Scenario not found" });
    return res.json(ds);
  });
  r.post("/scenarios/:id/run", (req, res) => {
    const report = runScenarioProof(String(req.params.id));
    if (!report) return res.status(404).json({ detail: "Scenario not found" });
    return res.json(report);
  });

  // ---- What a supplier sees, tried out on the company open here ----
  r.post("/portal/view", (req, res) => {
    const b = bodyOf(req) as unknown as { dataset?: Dataset; supplier?: string; date?: string | null };
    return res.json(buildPortalView(datasetIn(b), String(b.supplier ?? ""), b.date ?? null));
  });
  r.post("/portal/act", (req, res) => {
    try {
      const b = bodyOf(req) as unknown as PortalActionBody & { dataset?: Dataset };
      return res.json(applyPortalAction(datasetIn(b), b));
    } catch (e) {
      return refuse(e);
    }
  });
  r.post("/portal/order-xml", (req, res) => {
    try {
      const b = bodyOf(req) as unknown as { dataset?: Dataset; po?: string };
      const xml = generateUblOrderXml(datasetIn(b), String(b.po ?? ""));
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      return res.send(xml);
    } catch (e) {
      return refuse(e);
    }
  });
  return r;
}
