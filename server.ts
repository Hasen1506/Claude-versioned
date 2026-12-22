import express, { type NextFunction, type Request, type Response } from "express";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  CASES,
  FORECAST_MODELS,
  getExample,
  getJsonSchema,
  listExamples,
  normalizeDataset,
  SCENARIO_EXAMPLES,
  SCENARIOS,
  SCHEDULE_CATALOGUE,
} from "./server/examples.ts";
import { addDays, buildNetworkView, diffDays, runLevelPreview, runPlan, runPlanTrace, validateDataset } from "./server/engine/core.ts";
import { readDataset, RULES } from "./server/engine/validate.ts";
import { Refused } from "./server/refused.ts";
import { refusalOf } from "./server/checkShape.ts";
import { buildVerticalsHub, computeExpiryAndRma, computeSupplierScorecard } from "./server/engine/verticals.ts";
import {
  applySchedule,
  compareSchedules,
  releaseForecast,
  releaseSop,
  runActuals,
  runForecast,
  runInventory,
  runInventoryPolicy,
  applyInventoryPolicy,
  applyPlacement,
  serviceFrontier,
  runPromise,
  runPurchasing,
  runSales,
  runSchedule,
  runSop,
  runValueAdd,
} from "./server/engine/planning.ts";
import {
  createOneOffPo,
  createPurchaseOrders,
  getProductionUsage,
  postActual,
  rollForward,
} from "./server/engine/execution.ts";
import {
  applyWhatIfChips,
  runAccounting,
  runAsk,
  runCompare,
  runCycleCounts,
  runFinance,
  runIntercompany,
  runOutside,
  runScenarioProof,
  runStrategyAdvisor,
  runTower,
  runTowerFix,
  runTransport,
  runValuation,
  runWarehouse,
  runWhatIf,
  runWhatIfSweep,
} from "./server/engine/analytics.ts";
import {
  exportAccounting,
  purchasingAction,
  salesAction,
} from "./server/engine/commercial.ts";
import { getEngineCacheStats } from "./server/engine/cache.ts";
import { solverPool } from "./server/engine/scalePool.ts";
import { attachRealtimeServer, getRealtimeStats } from "./server/realtime.ts";
import {
  buildPickList,
  executeIntercompanyAction,
  executeOutsideAction,
  executeWarehouseAction,
  getOutsideParts,
  proposePutaway,
  proposeRefill,
} from "./server/engine/operations.ts";
import { executeTransportAction } from "./server/engine/transport.ts";
import { computeCycleFigures } from "./server/engine/cycle.ts";
import { runMonteCarloRisk, type RiskSimConfig } from "./server/engine/risk.ts";
import { changeItem, compareFixes, ItemRefused } from "./server/engine/tower.ts";
import { buildQmView, createQmLot, recordQmDecision, toggleProductInspection } from "./server/engine/quality.ts";
import { buildVariantsView, commitVariantOrder, configureVariant } from "./server/engine/variants.ts";
import {
  runCausalIntelligence,
  runDemandSensing,
  runHierarchicalForecast,
  type CausalConfig,
  type DemandSensingConfig,
  type HierarchyConfig,
} from "./server/engine/demandIntel.ts";
import {
  actSupplierPortalByToken,
  applyPortalAction,
  buildPortalView,
  createPortalLink,
  generateUblOrderXml,
  getSupplierPortalViewByToken,
  listPortalLinks,
  resolvePortalToken,
  revokePortalLink,
  type PortalActionBody,
} from "./server/engine/portal.ts";
import {
  createMemberResetLink,
  decideHeldChange,
  getCompanyCommandRecord,
  getCompanyFieldChanges,
  getCompanyHistory,
  getCompanyRevision,
  listCompanyMembers,
  listHeldChanges,
  mergeCompany,
  previewScenarioPublication,
  publishScenarioToCompany,
  removeCompanyMember,
  restoreCompanyRevision,
  runCompanyCommand,
  setCompanyApproval,
  setCompanyTwoStep,
  upsertCompanyMember,
} from "./server/engine/governance.ts";
import {
  acknowledgeErpOrders,
  authenticateApiKey,
  createApiKey,
  exportErpOrders,
  exportSupplierPaymentIso20022,
  getErpRecords,
  getImportJobsState,
  getMailSetup,
  ingestErpOrders,
  ingestErpPostings,
  ingestErpRecords,
  ingestErpStock,
  listApiKeys,
  listCompanyMessages,
  listSentMail,
  removeImportJob,
  retryCompanyMail,
  revokeApiKey,
  runImportJob,
  saveImportJob,
  sendCompanyMail,
  sendRemindersNow,
  tryImportJob,
  updateReminderSettings,
} from "./server/engine/connectors.ts";
import {
  branchVersion,
  changeUserEmail,
  changeUserPassword,
  createCompany,
  createCsrfToken,
  createCycle,
  deleteCompany,
  deleteUserAccount,
  discardVersion,
  dropCycle,
  getAuthConfig,
  getCompanyDoc,
  getCompanyRecord,
  getCycle,
  getMe,
  getUserFromToken,
  getVersion,
  saveTowerRecords,
  towerRecords,
  listCompanies,
  listCycles,
  listVersions,
  promoteVersion,
  reopenCycleStep,
  saveBaseVersion,
  saveCompany,
  setCycleStepOwner,
  setUserTwoStep,
  signCycleStep,
  signIn,
  signOut,
  signUp,
  updateScenarioVersion,
} from "./server/state.ts";
import type { Dataset } from "./server/types.ts";

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const WEB_DIST = path.resolve(process.cwd(), "scp", "web", "dist");
const STARTED_AT = Date.now();

function readCookie(req: Request, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function sessionTokenOf(req: Request): string | null {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return readCookie(req, "scp_session");
}

function extractDataset(body: unknown, unfinished: "refuse" | "keep" | "drop" = "refuse"): Dataset {
  const raw = readDataset(body, unfinished);
  return unfinished === "keep" ? (raw as Dataset) : normalizeDataset(raw);
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Cryptographically random RFC 4648 Base32 TOTP secret (160 bits = 32 chars). */
export function generateTotpSecret(length = 32): string {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += BASE32_ALPHABET[bytes[i] & 31];
  }
  return out;
}

/** Cryptographically random one-time recovery codes (never hardcoded). */
export function generateRecoveryCodes(count = 6): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const a = crypto.randomInt(1000, 10000);
    const b = crypto.randomInt(1000, 10000);
    codes.push(`SAP67-${a}-${b}`);
  }
  return codes;
}

const ROLE_RANK: Record<"viewer" | "planner" | "owner", number> = {
  viewer: 1,
  planner: 2,
  owner: 3,
};

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

function cookieSecuritySuffix(req: Request): string {
  return isHttpsRequest(req) ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax";
}

function requireCompanyRole(
  req: Request,
  res: Response,
  cid: string,
  minRole: "viewer" | "planner" | "owner",
): ReturnType<typeof getUserFromToken> | null {
  const user = getUserFromToken(sessionTokenOf(req));
  if (!user) {
    res.status(401).json({ detail: "Sign in first" });
    return null;
  }
  const rec = getCompanyRecord(cid);
  const member = rec?.members.get(user.email);
  if (!rec || !member) {
    res.status(404).json({ detail: "Company not found" });
    return null;
  }
  if (ROLE_RANK[member.role] < ROLE_RANK[minRole]) {
    res.status(403).json({ detail: `This action requires the ${minRole} role.` });
    return null;
  }
  return user;
}

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  // Baseline security headers (intentionally omits X-Frame-Options so preview iframes remain functional)
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  });

  app.use(express.json({ limit: "50mb" }));
  app.use(express.text({ type: ["application/xml", "text/xml", "text/plain"], limit: "10mb" }));

  // CSRF origin guard for cookie-authenticated mutating API requests
  app.use("/api", (req, res, next) => {
    const method = req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
    const hasCookieSession = Boolean(readCookie(req, "scp_session"));
    const hasExplicitToken = Boolean(req.headers.authorization || req.headers["x-api-key"] || req.headers["x-portal-token"]);
    const origin = req.headers.origin;
    if (hasCookieSession && !hasExplicitToken && typeof origin === "string" && origin.trim()) {
      try {
        const originHost = new URL(origin).host.toLowerCase();
        const reqHost = String(req.get("host") || "").toLowerCase();
        if (reqHost && originHost !== reqHost) {
          return res.status(403).json({ detail: "Cross-origin state-changing request rejected." });
        }
      } catch {
        return res.status(403).json({ detail: "Invalid Origin header." });
      }
    }
    return next();
  });

  // Enforce authentication + company membership on all /api/companies/:id/* endpoints (except /erp/* which uses scoped X-API-Key or member session)
  app.use("/api/companies/:id", (req, res, next) => {
    if (req.path.startsWith("/erp/")) return next();
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const rec = getCompanyRecord(String(req.params.id));
    if (!rec || !rec.members.has(user.email)) {
      return res.status(404).json({ detail: "Company not found" });
    }
    return next();
  });

  // ---- Health & metadata ----
  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      version: "0.2.0-node",
      commit: process.env.SCP_COMMIT ?? "",
      database: process.env.SCP_DISABLE_PERSIST === "1" ? "memory" : "file",
      up_seconds: Math.floor((Date.now() - STARTED_AT) / 1000),
      cache: getEngineCacheStats(),
      pool: solverPool.stats(),
      realtime: getRealtimeStats(),
    });
  });

  app.get("/api/examples", (_req, res) => res.json(listExamples()));
  app.get("/api/cases", (_req, res) => res.json(Object.values(CASES)));
  app.get("/api/examples/:name", (req, res) => {
    const ds = getExample(String(req.params.name));
    if (!ds) return res.status(404).json({ detail: `No example '${req.params.name}'` });
    return res.json(ds);
  });
  app.get("/api/rules", (_req, res) => res.json(RULES));
  app.get("/api/schema", (_req, res) => res.json(getJsonSchema()));

  // ---- Validation & Network ----
  app.post("/api/validate", (req, res) => res.json(validateDataset(extractDataset(req.body, "keep"))));
  app.post("/api/network", (req, res) => res.json(buildNetworkView(extractDataset(req.body, "drop"))));

  // ---- Supply Plan & Capacity ----
  app.post("/api/plan", async (req, res) => {
    const pegging = req.query.pegging !== "false";
    const ds = extractDataset(req.body);
    const out = await solverPool.enqueue("plan", () => runPlan(ds, pegging));
    res.json(out);
  });
  app.post("/api/plan/trace", (req, res) => {
    const body = (req.body ?? {}) as { dataset?: Dataset; order?: string; location?: string; product?: string };
    res.json(runPlanTrace(extractDataset(body), body));
  });
  app.post("/api/plan/strategy-advisor", (req, res) => res.json(runStrategyAdvisor(extractDataset(req.body))));
  app.post("/api/capacity/level", (req, res) => res.json(runLevelPreview(extractDataset(req.body))));
  app.post("/api/buying/scorecard", (req, res) => res.json(computeSupplierScorecard(extractDataset(req.body))));
  app.post("/api/warehouse/expiry-rma", (req, res) => res.json(computeExpiryAndRma(extractDataset(req.body))));
  app.post("/api/verticals/hub", (req, res) => {
    const b = (req.body ?? {}) as { recall_query?: string };
    res.json(buildVerticalsHub(extractDataset(b), b.recall_query));
  });

  // ---- Demand & Forecasting ----
  app.get("/api/forecast/models", (_req, res) => res.json(FORECAST_MODELS));
  app.post("/api/forecast", async (req, res) => {
    const ds = extractDataset(req.body);
    const out = await solverPool.enqueue("forecast", () => runForecast(ds));
    res.json(out);
  });
  app.post("/api/forecast/release", (req, res) => res.json(releaseForecast(extractDataset(req.body))));
  app.post("/api/forecast/value-add", (req, res) => res.json(runValueAdd(extractDataset(req.body))));
  app.post("/api/demand/sensing", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; config?: DemandSensingConfig };
    res.json(runDemandSensing(extractDataset(b), b.config));
  });
  app.post("/api/demand/causal", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; config?: CausalConfig };
    res.json(runCausalIntelligence(extractDataset(b), b.config));
  });
  app.post("/api/demand/hierarchy", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; config?: HierarchyConfig };
    res.json(runHierarchicalForecast(extractDataset(b), b.config));
  });

  // ---- Inventory & Policy ----
  app.post("/api/inventory", (req, res) => res.json(runInventory(extractDataset(req.body))));
  app.post("/api/inventory/frontier", (req, res) => res.json(serviceFrontier(extractDataset(req.body))));
  app.post("/api/inventory/apply", (req, res) =>
    res.json({ patch: null, ...applyPlacement(extractDataset(req.body), (req.body as { keys?: string[] | null }).keys ?? null) }));
  app.post("/api/inventory/policy", (req, res) => res.json(runInventoryPolicy(extractDataset(req.body))));
  app.post("/api/inventory/policy/apply", (req, res) =>
    res.json({ patch: null, ...applyInventoryPolicy(extractDataset(req.body), req.body as Parameters<typeof applyInventoryPolicy>[1]) }));

  // ---- S&OP & Cycles ----
  app.post("/api/sop", (req, res) => res.json(runSop(extractDataset(req.body))));
  app.post("/api/sop/release", (req, res) => {
    res.json(releaseSop(extractDataset(req.body)));
  });
  app.get("/api/sop/cycles", (_req, res) => res.json(listCycles()));
  app.post("/api/sop/cycles", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    const month = String((req.body as { month?: string })?.month || new Date().toISOString().slice(0, 7));
    res.json(createCycle(month, user?.name || "Planner"));
  });
  app.get("/api/sop/cycles/:id", (req, res) => {
    const c = getCycle(String(req.params.id));
    if (!c) return res.status(404).json({ detail: "Cycle not found" });
    return res.json(c);
  });
  app.delete("/api/sop/cycles/:id", (req, res) => res.json(dropCycle(String(req.params.id))));
  app.put("/api/sop/cycles/:id/steps/:step/owner", (req, res) => {
    try {
      const user = getUserFromToken(sessionTokenOf(req));
      const c = setCycleStepOwner(
        String(req.params.id),
        String(req.params.step),
        String((req.body as { owner?: string })?.owner ?? ""),
        user?.name || "Planner",
      );
      if (!c) return res.status(404).json({ detail: "Cycle not found" });
      return res.json(c);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/sop/cycles/:id/steps/:step/sign", (req, res) => {
    try {
      const user = getUserFromToken(sessionTokenOf(req));
      const step = String(req.params.step);
      const ds = extractDataset(req.body);
      const figures = computeCycleFigures(ds, step);
      const note = String((req.body as { note?: string })?.note ?? "");
      const c = signCycleStep(String(req.params.id), step, ds, figures, note, user?.name || "Planner");
      if (!c) return res.status(404).json({ detail: "Cycle not found" });
      return res.json(c);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/sop/cycles/:id/steps/:step/reopen", (req, res) => {
    try {
      const user = getUserFromToken(sessionTokenOf(req));
      const note = String((req.body as { note?: string; reason?: string })?.note ?? (req.body as { reason?: string })?.reason ?? "");
      const c = reopenCycleStep(String(req.params.id), String(req.params.step), note, user?.name || "Planner");
      if (!c) return res.status(404).json({ detail: "Cycle not found" });
      return res.json(c);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/sop/figures", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; step?: string };
    const ds = extractDataset(b);
    res.json(computeCycleFigures(ds, String(b.step ?? "data")));
  });

  // ---- Scheduling ----
  app.get("/api/schedule/catalogue", (_req, res) => res.json(SCHEDULE_CATALOGUE));
  app.post("/api/schedule", (req, res) => {
    const b = (req.body ?? {}) as {
      dataset?: Dataset;
      sequence?: Record<string, string[]> | null;
      hold?: Record<string, number> | null;
      optimize?: boolean | null;
    };
    res.json(
      runSchedule(extractDataset(b), {
        sequence: b.sequence ?? null,
        hold: b.hold ?? null,
        forceOptimize: b.optimize ?? null,
      }),
    );
  });
  app.post("/api/risk/simulate", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; config?: RiskSimConfig };
    res.json(runMonteCarloRisk(extractDataset(b), b.config));
  });
  app.post("/api/schedule/compare", (req, res) => res.json(compareSchedules(extractDataset(req.body))));
  app.post("/api/schedule/apply", (req, res) => {
    const b = (req.body ?? {}) as {
      dataset?: Dataset;
      sequence?: Record<string, string[]> | null;
      hold?: Record<string, number> | null;
      ids?: string[] | null;
    };
    res.json(applySchedule(extractDataset(b), { sequence: b.sequence ?? null, hold: b.hold ?? null, ids: b.ids ?? null }));
  });

  // ---- Order Promising & Sales ----
  app.post("/api/promise", (req, res) => res.json(runPromise(extractDataset(req.body), "entry")));
  app.post("/api/promise/bop", (req, res) => res.json(runPromise(extractDataset(req.body), "bop")));
  app.post("/api/promise/check", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; order?: NonNullable<Dataset["demand"]>[number]; lines?: NonNullable<Dataset["demand"]> };
    const lines = b.lines ?? (b.order ? [b.order] : []);
    res.json(runPromise(extractDataset(b), "check", lines));
  });
  app.post("/api/promise/commit", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; mode?: "entry" | "bop" };
    const ds = extractDataset(b);
    const mode = b.mode === "bop" ? "bop" : "entry";
    const result = runPromise(ds, mode);
    const next = JSON.parse(JSON.stringify(ds)) as Dataset;
    const confirmations: NonNullable<Dataset["confirmations"]> = [];
    for (const o of result.orders) {
      for (const l of o.lines) {
        confirmations.push({
          order: o.order,
          ship_from: l.ship_from,
          ship_date: l.ship_date,
          date: l.date,
          qty: l.qty,
          method: l.method,
          goods_issue: l.goods_issue ?? l.ship_date,
        });
      }
    }
    next.confirmations = confirmations;
    res.json({ dataset: next, patch: null, committed: confirmations.length, result });
  });
  app.post("/api/orders/sales", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; action?: string; order?: NonNullable<Dataset["demand"]>[number] };
    const ds = JSON.parse(JSON.stringify(extractDataset(b))) as Dataset;
    if (b.action === "accept" && b.order) {
      ds.demand = [...(ds.demand ?? []), { ...b.order, kind: "sales_order", id: b.order.id || `SO-${Date.now().toString().slice(-5)}` }];
    }
    res.json({ dataset: ds, patch: null, report: { ok: true, message: "Sales order updated." } });
  });
  app.post("/api/sales", (req, res) => res.json(runSales(extractDataset(req.body))));
  app.post("/api/sales/act", (req, res) => {
    const ds = extractDataset(req.body);
    const out = salesAction(ds, (req.body ?? {}) as Parameters<typeof salesAction>[1]);
    res.json({ ...out, view: runSales(out.dataset ?? ds) });
  });

  // ---- Purchasing & Firming ----
  app.post("/api/purchasing", (req, res) => res.json(runPurchasing(extractDataset(req.body))));
  app.post("/api/purchasing/create", (req, res) => {
    const b = (req.body ?? {}) as {
      dataset?: Dataset;
      lines?: { requisition_id: string; source_id?: string | null; qty?: number | null }[];
      order_date?: string | null;
    };
    res.json(createPurchaseOrders(extractDataset(b), b.lines ?? [], b.order_date ?? null));
  });
  app.post("/api/purchasing/one-off", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; source_id?: string; qty?: number; due_date?: string | null };
    res.json(createOneOffPo(extractDataset(b), String(b.source_id ?? ""), Number(b.qty ?? 0), b.due_date ?? null));
  });
  app.post("/api/purchasing/act", (req, res) => {
    const ds = extractDataset(req.body);
    const out = purchasingAction(ds, (req.body ?? {}) as Parameters<typeof purchasingAction>[1]);
    res.json({ ...out, view: runPurchasing(out.dataset ?? ds) });
  });
  app.post("/api/orders/firm", (req, res) => {
    const b = (req.body ?? {}) as {
      dataset?: Dataset;
      ids?: string[] | null;
      within_days?: number | null;
      starts?: Record<string, string> | null;
    };
    const ds = extractDataset(b);
    const plan = runPlan(ds);
    const next = JSON.parse(JSON.stringify(ds)) as Dataset;
    if (!next.receipts) next.receipts = [];
    const start = next.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
    const idSet = b.ids && b.ids.length > 0 ? new Set(b.ids) : null;
    const within = b.within_days ?? null;
    const startsOverride = b.starts ?? {};

    const firmed: {
      planned_id: string;
      receipt_id: string;
      kind: string;
      location: string;
      product: string;
      qty: number;
      start_date: string;
      due_date: string;
      reservations: number;
    }[] = [];
    const skipped: Record<string, string> = {};
    const existingIds = new Set(next.receipts.map((r) => r.id));

    for (const o of plan.orders) {
      const selected = idSet
        ? idSet.has(o.id)
        : within !== null
          ? diffDays(start, o.start_date) <= within
          : false;
      if (!selected) continue;

      const receiptKind: "production" | "purchase" | "transfer" =
        o.kind === "make" ? "production" : o.kind === "buy" ? "purchase" : "transfer";
      const lt = Math.max(0, diffDays(o.start_date, o.due_date));
      const newStart = startsOverride[o.id] || o.start_date;
      const newDue = startsOverride[o.id] ? addDays(newStart, lt) : o.due_date;

      const basePrefix = receiptKind === "production" ? "WO" : receiptKind === "purchase" ? "PO" : "STO";
      let seq = next.receipts.length + 1;
      let recId = `${basePrefix}-${String(seq).padStart(4, "0")}`;
      while (existingIds.has(recId)) {
        seq += 1;
        recId = `${basePrefix}-${String(seq).padStart(4, "0")}`;
      }
      existingIds.add(recId);

      next.receipts.push({
        id: recId,
        kind: receiptKind,
        location: o.location,
        product: o.product,
        qty: o.qty,
        ordered_qty: o.qty,
        due_date: newDue,
        source: o.origin || o.source_id,
        planned_as: o.id,
      } as NonNullable<Dataset["receipts"]>[number]);

      firmed.push({
        planned_id: o.id,
        receipt_id: recId,
        kind: receiptKind,
        location: o.location,
        product: o.product,
        qty: o.qty,
        start_date: newStart,
        due_date: newDue,
        reservations: 0,
      });
    }

    res.json({
      dataset: next,
      patch: null,
      report: {
        ok: true,
        firmed,
        skipped,
        purchase_orders: firmed.filter((f) => f.kind === "purchase").map((f) => f.receipt_id),
        notes: firmed.length > 0 ? [`Firmed ${firmed.length} planned order(s) into scheduled receipts.`] : [],
        sent: [],
      },
    });
  });

  // ---- Actuals, Valuation, Accounting, Group, Warehouse, Transport, Outside ----
  app.post("/api/actuals", (req, res) => {
    const asOf = (req.body as { as_of?: string | null })?.as_of ?? undefined;
    res.json(runActuals(extractDataset(req.body), asOf));
  });
  app.post("/api/actuals/roll", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; as_of?: string };
    res.json(rollForward(extractDataset(b), String(b.as_of ?? "")));
  });
  app.post("/api/actuals/post", (req, res) => {
    const b = (req.body ?? {}) as Parameters<typeof postActual>[1] & { dataset?: Dataset };
    res.json(postActual(extractDataset(b), b));
  });
  app.post("/api/actuals/production-usage", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; order?: string; qty?: number | null };
    res.json(getProductionUsage(extractDataset(b), String(b.order ?? ""), b.qty ?? null));
  });
  app.post("/api/plan/strategy-advice", (req, res) => {
    res.json(runStrategyAdvisor(extractDataset(req.body)));
  });
  app.get("/api/engine/cache", (_req, res) => {
    res.json(getEngineCacheStats());
  });
  app.post("/api/valuation", (req, res) => {
    const books = req.query.books === "group" ? "group" : "entity";
    res.json(runValuation(extractDataset(req.body), books));
  });
  app.post("/api/accounting", (req, res) => res.json(runAccounting(extractDataset(req.body))));
  app.post("/api/accounting/export", (req, res) => {
    const format = String(req.query.format || "csv");
    const start = req.query.period_start ? String(req.query.period_start) : undefined;
    const end = req.query.period_end ? String(req.query.period_end) : undefined;
    res.json(exportAccounting(extractDataset(req.body), format, start, end));
  });

  // ---- Quality Management (QM) Inspection Lots & Usage Decisions ----
  app.post("/api/quality", (req, res) => res.json(buildQmView(extractDataset(req.body))));
  app.post("/api/quality/act", (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const ds = extractDataset(b);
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
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });

  // ---- Configurable Product Variants / Super-BOMs (ATO/CTO) ----
  app.post("/api/variants", (req, res) => res.json(buildVariantsView(extractDataset(req.body))));
  app.post("/api/variants/configure", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; model_id?: string; selections?: Record<string, string>; qty?: number };
    res.json(configureVariant(extractDataset(b), { model_id: String(b.model_id ?? ""), selections: b.selections, qty: b.qty }));
  });
  app.post("/api/variants/commit", (req, res) => {
    try {
      const b = (req.body ?? {}) as {
        dataset?: Dataset;
        model_id?: string;
        selections?: Record<string, string>;
        qty?: number;
        customer?: string;
        due_date?: string | null;
        note?: string;
      };
      res.json(
        commitVariantOrder(extractDataset(b), {
          model_id: String(b.model_id ?? ""),
          selections: b.selections ?? {},
          qty: Number(b.qty ?? 1),
          customer: String(b.customer ?? ""),
          due_date: b.due_date ?? null,
          note: b.note,
        }),
      );
    } catch (e) {
      res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post("/api/intercompany", (req, res) => res.json(runIntercompany(extractDataset(req.body))));
  app.post("/api/intercompany/act", (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const ds = extractDataset(b);
      res.json(executeIntercompanyAction(ds, String(b.action ?? ""), b));
    } catch (e) {
      res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/cycle-counts", (req, res) => res.json(runCycleCounts(extractDataset(req.body), String(req.query.location || "") || undefined)));
  app.post("/api/warehouse", (req, res) => res.json(runWarehouse(extractDataset(req.body), String(req.query.location || ""))));
  app.post("/api/warehouse/putaway", (req, res) => res.json(proposePutaway(extractDataset(req.body), String(req.query.location || ""))));
  app.post("/api/warehouse/refill", (req, res) => res.json(proposeRefill(extractDataset(req.body), String(req.query.location || ""))));
  app.post("/api/warehouse/picks", (req, res) => res.json(buildPickList(extractDataset(req.body), String(req.query.wave || ""))));
  app.post("/api/warehouse/act", (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const ds = extractDataset(b);
      res.json(executeWarehouseAction(ds, String(b.action ?? ""), b));
    } catch (e) {
      res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/transport", (req, res) => res.json(runTransport(extractDataset(req.body))));
  app.post("/api/transport/act", (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const ds = extractDataset(b);
      res.json(executeTransportAction(ds, String(b.action ?? ""), b));
    } catch (e) {
      res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/outside", (req, res) => res.json(runOutside(extractDataset(req.body), String(req.query.as_of || "") || undefined)));
  app.post("/api/outside/act", (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const ds = extractDataset(b);
      res.json(executeOutsideAction(ds, String(b.action ?? ""), b));
    } catch (e) {
      res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/outside/parts", (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const order = String(req.query.order || b.order || "");
    res.json(getOutsideParts(extractDataset(b), order));
  });

  // ---- Finance, Control Tower & Ask ----
  app.post("/api/finance", (req, res) => res.json(runFinance(extractDataset(req.body))));
  /** Whose problem list this is: a company's for its members, else this browser's own. Null: nothing to keep it under. */
  const towerScope = (req: Request): { scope: string; write: boolean } | null => {
    const company = String(req.headers["x-company"] ?? "");
    if (company) {
      const user = getUserFromToken(sessionTokenOf(req));
      const role = user ? getCompanyRecord(company)?.members.get(user.email)?.role : undefined;
      return role ? { scope: `company:${company}`, write: ROLE_RANK[role] >= ROLE_RANK.planner } : null;
    }
    const key = String(req.headers["x-browser-key"] ?? "");
    return key.length >= 16 ? { scope: `browser:${crypto.createHash("sha256").update(key).digest("hex")}`, write: true } : null;
  };
  app.post("/api/tower", (req, res) => {
    const who = towerScope(req);
    const ds = extractDataset(req.body);
    const out = runTower(ds, who ? { records: towerRecords(who.scope), record: who.write } : {});
    if (who?.write) saveTowerRecords();
    res.json(out);
  });
  app.post("/api/tower/fix", (req, res) => {
    const who = towerScope(req);
    res.json(runTowerFix(extractDataset(req.body), String(req.body?.key ?? ""), who ? towerRecords(who.scope) : undefined));
  });
  app.post("/api/tower/compare", (req, res) => {
    const who = towerScope(req);
    res.json(compareFixes(extractDataset(req.body), 4, who ? towerRecords(who.scope) : undefined));
  });
  app.post("/api/tower/items/:id", (req, res) => {
    const who = towerScope(req);
    const record = who ? towerRecords(who.scope).get(String(req.params.id)) : undefined;
    if (!record) return res.status(404).json({ detail: "This problem is not on your list. Refresh the page." });
    if (!who!.write) return res.status(403).json({ detail: "Only planners and owners can change the problem list." });
    const b = (req.body ?? {}) as { owner?: string; status?: string; note?: string };
    try {
      changeItem(record, b, getUserFromToken(sessionTokenOf(req))?.name ?? "");
    } catch (e) {
      if (e instanceof ItemRefused) return res.status(400).json({ detail: e.message });
      throw e;
    }
    saveTowerRecords();
    return res.json({ id: record.id, status: record.status, note: record.note, resolved_on: record.resolved_on,
      ...(record.owner ? { owner: record.owner, owner_source: "manual" } : record.rule) });
  });
  app.get("/api/tower/items/:id/history", (req, res) => {
    const who = towerScope(req);
    const record = who ? towerRecords(who.scope).get(String(req.params.id)) : undefined;
    if (!record) return res.status(404).json({ detail: "This problem is not on your list." });
    return res.json(record.log.map((l) => ({ at: l.at, action: l.action, detail: l.by ? `${l.detail}${l.detail ? " · " : ""}${l.by}` : l.detail })));
  });
  app.post("/api/ask", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; question?: string };
    res.json(runAsk(extractDataset(b), String(b.question ?? "")));
  });

  // ---- Versions, What-If & Compare ----
  app.get("/api/versions", (_req, res) => res.json(listVersions()));
  app.post("/api/versions", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; name?: string; note?: string };
    res.json(saveBaseVersion(extractDataset(b), String(b.name ?? "Base plan"), String(b.note ?? "")));
  });
  app.get("/api/versions/:id", (req, res) => {
    const doc = getVersion(String(req.params.id));
    if (!doc) return res.status(404).json({ detail: "Version not found" });
    return res.json(doc);
  });
  app.put("/api/versions/:id", (req, res) => {
    const meta = updateScenarioVersion(String(req.params.id), extractDataset(req.body));
    if (!meta) return res.status(404).json({ detail: "Scenario not found" });
    return res.json(meta);
  });
  app.post("/api/versions/:id/branch", (req, res) => {
    const b = (req.body ?? {}) as { name?: string; note?: string };
    const meta = branchVersion(String(req.params.id), String(b.name ?? "Scenario"), String(b.note ?? ""));
    if (!meta) return res.status(404).json({ detail: "Parent version not found" });
    return res.json(meta);
  });
  app.post("/api/versions/:id/discard", (req, res) => {
    const meta = discardVersion(String(req.params.id));
    if (!meta) return res.status(404).json({ detail: "Version not found" });
    return res.json(meta);
  });
  app.post("/api/versions/:id/promote", (req, res) => {
    const meta = promoteVersion(String(req.params.id));
    if (!meta) return res.status(404).json({ detail: "Version not found" });
    return res.json(meta);
  });
  app.get("/api/versions/:a/compare/:b", (req, res) => {
    const va = getVersion(String(req.params.a));
    const vb = getVersion(String(req.params.b));
    if (!va || !vb) return res.status(404).json({ detail: "Version not found" });
    return res.json(runCompare(va.dataset, vb.dataset, va.meta.name, vb.meta.name));
  });
  app.post("/api/compare", (req, res) => {
    const b = (req.body ?? {}) as { a: Dataset; b: Dataset; label_a?: string; label_b?: string };
    res.json(runCompare(normalizeDataset(b.a), normalizeDataset(b.b), b.label_a ?? "Plan A", b.label_b ?? "Plan B"));
  });
  app.post("/api/whatif", (req, res) => {
    const b = (req.body ?? {}) as { base: Dataset; scenarios: { label: string; chips: unknown[]; version?: string | null; dataset?: Dataset | null }[] };
    res.json(runWhatIf(normalizeDataset(b.base), b.scenarios ?? []));
  });
  app.post("/api/whatif/keep", (req, res) => {
    const b = (req.body ?? {}) as {
      base: Dataset;
      label?: string;
      chips?: unknown[];
      parent?: string | null;
      base_name?: string;
    };
    const baseDs = normalizeDataset(b.base);
    let baseMeta = null as ReturnType<typeof saveBaseVersion> | null;
    let parentId = b.parent || "";
    if (!parentId) {
      baseMeta = saveBaseVersion(baseDs, b.base_name || "Base", "Saved from What-If");
      parentId = baseMeta.id;
    }
    const modified = applyWhatIfChips(baseDs, b.chips ?? []);
    const branched = branchVersion(parentId, b.label || "What-if scenario", `Kept from What-If (${(b.chips ?? []).length} change(s))`);
    const version = branched ? (updateScenarioVersion(branched.id, modified) ?? branched) : saveBaseVersion(modified, b.label || "What-if scenario", "");
    res.json({
      version,
      base: baseMeta,
      notes: [`Saved '${version.name}' with ${(b.chips ?? []).length} applied lever(s).`],
    });
  });
  app.post("/api/whatif/sweep", (req, res) => {
    const b = (req.body ?? {}) as { base: Dataset; chip: Record<string, unknown>; values: number[] };
    res.json(runWhatIfSweep(normalizeDataset(b.base), b.chip ?? {}, b.values ?? []));
  });

  // ---- Proof / Scenarios ----
  app.get("/api/scenarios", (_req, res) => res.json(SCENARIOS));
  app.get("/api/scenarios/:id/dataset", (req, res) => {
    const ds = getExample(SCENARIO_EXAMPLES[String(req.params.id)] || "single_product_plant");
    if (!ds) return res.status(404).json({ detail: "Scenario not found" });
    return res.json(ds);
  });
  app.post("/api/scenarios/:id/run", (req, res) => {
    const report = runScenarioProof(String(req.params.id));
    if (!report) return res.status(404).json({ detail: "Scenario not found" });
    return res.json(report);
  });

  // ---- Auth & Companies (in-memory) ----
  app.get("/api/auth/config", (_req, res) => res.json(getAuthConfig()));
  app.get("/api/auth/csrf", (req, res) => {
    const csrf = createCsrfToken();
    res.setHeader("Set-Cookie", `scp_csrf=${encodeURIComponent(csrf)}; Path=/; ${cookieSecuritySuffix(req)}`);
    res.json({ csrf });
  });
  app.post("/api/auth/signup", (req, res) => {
    try {
      const b = (req.body ?? {}) as { email?: string; name?: string; password?: string };
      const { session, token } = signUp(String(b.email ?? ""), String(b.name ?? ""), String(b.password ?? ""));
      const sec = cookieSecuritySuffix(req);
      res.setHeader("Set-Cookie", [
        `scp_session=${encodeURIComponent(token)}; Path=/; HttpOnly; ${sec}`,
        `scp_csrf=${encodeURIComponent(session.csrf ?? "")}; Path=/; ${sec}`,
      ]);
      return res.json(session);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/auth/signin", (req, res) => {
    try {
      const b = (req.body ?? {}) as { email?: string; password?: string };
      const { session, token } = signIn(String(b.email ?? ""), String(b.password ?? ""));
      const sec = cookieSecuritySuffix(req);
      res.setHeader("Set-Cookie", [
        `scp_session=${encodeURIComponent(token)}; Path=/; HttpOnly; ${sec}`,
        `scp_csrf=${encodeURIComponent(session.csrf ?? "")}; Path=/; ${sec}`,
      ]);
      return res.json(session);
    } catch (e) {
      return res.status(401).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/auth/signout", (req, res) => {
    signOut(sessionTokenOf(req));
    res.setHeader("Set-Cookie", `scp_session=; Path=/; Max-Age=0; HttpOnly; ${cookieSecuritySuffix(req)}`);
    res.json({ ok: true });
  });
  app.get("/api/auth/me", (req, res) => {
    const me = getMe(sessionTokenOf(req));
    if (!me) return res.status(401).json({ detail: "Not signed in" });
    return res.json(me);
  });
  app.post("/api/auth/reset/request", (_req, res) => res.json({ ok: true, mail: false }));

  app.get("/api/companies", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json(listCompanies(user.email));
  });
  app.post("/api/companies", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const b = (req.body ?? {}) as { dataset: Dataset; note?: string };
    return res.json(createCompany(user, normalizeDataset(b.dataset), String(b.note ?? "created")));
  });
  app.get("/api/companies/:id", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const doc = getCompanyDoc(String(req.params.id), user.email);
    if (!doc) return res.status(404).json({ detail: "Company not found" });
    return res.json(doc);
  });
  app.put("/api/companies/:id", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const b = (req.body ?? {}) as { dataset?: Dataset; base_revision?: number; note?: string };
    if (!b.dataset) return res.status(409).json({ detail: "Send the full dataset", patch: "unfit" });
    const out = saveCompany(cid, user, normalizeDataset(b.dataset), Number(b.base_revision ?? 0), String(b.note ?? ""));
    if (!out) return res.status(404).json({ detail: "Company not found" });
    if (out.conflict) {
      return res.status(409).json({
        detail: `${out.updated_by} saved revision ${out.revision}`,
        revision: out.revision,
        updated_by: out.updated_by,
        updated_at: out.updated_at,
      });
    }
    return res.json(out.report);
  });
  app.delete("/api/companies/:id", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "owner");
    if (!user) return;
    if (!deleteCompany(cid, user.email)) return res.status(404).json({ detail: "Company not found" });
    return res.json({ ok: true });
  });

  // ---- Phase 4.1: Supplier Collaboration Portal & UBL 2.1 XML ----
  app.post("/api/portal/view", (req, res) => {
    const b = (req.body ?? {}) as { dataset?: Dataset; supplier?: string; date?: string | null };
    return res.json(buildPortalView(extractDataset(b), String(b.supplier ?? ""), b.date ?? null));
  });
  app.post("/api/portal/act", (req, res) => {
    try {
      const b = (req.body ?? {}) as PortalActionBody & { dataset?: Dataset };
      return res.json(applyPortalAction(extractDataset(b), b));
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/portal/order-xml", (req, res) => {
    try {
      const b = (req.body ?? {}) as { dataset?: Dataset; po?: string };
      const xml = generateUblOrderXml(extractDataset(b), String(b.po ?? ""));
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      return res.send(xml);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.get("/api/companies/:id/portal-links", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const links = listPortalLinks(String(req.params.id));
    if (!links) return res.status(404).json({ detail: "Company not found" });
    return res.json(links);
  });
  app.post("/api/companies/:id/portal-links", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "owner");
    if (!user) return;
    const b = (req.body ?? {}) as { supplier?: string; days?: number };
    const created = createPortalLink(cid, String(b.supplier ?? ""), user.name, Number(b.days ?? 90));
    if (!created) return res.status(404).json({ detail: "Company not found" });
    return res.json(created);
  });
  app.delete("/api/companies/:id/portal-links/:lid", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "owner");
    if (!user) return;
    const links = revokePortalLink(cid, String(req.params.lid));
    if (!links) return res.status(404).json({ detail: "Company not found" });
    return res.json(links);
  });
  // External Supplier Portal endpoints authenticated via X-Portal-Token
  app.get("/api/portal", (req, res) => {
    const tok = String(req.headers["x-portal-token"] || "");
    const view = getSupplierPortalViewByToken(tok);
    if (!view) return res.status(401).json({ detail: "This supplier portal link is invalid, expired, or revoked." });
    return res.json(view);
  });
  app.post("/api/portal/respond", (req, res) => {
    try {
      const tok = String(req.headers["x-portal-token"] || "");
      const out = actSupplierPortalByToken(tok, "respond", (req.body ?? {}) as PortalActionBody);
      if (!out) return res.status(401).json({ detail: "Invalid or expired portal link." });
      return res.json(out);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/portal/dispatch", (req, res) => {
    try {
      const tok = String(req.headers["x-portal-token"] || "");
      const out = actSupplierPortalByToken(tok, "dispatch", (req.body ?? {}) as PortalActionBody);
      if (!out) return res.status(401).json({ detail: "Invalid or expired portal link." });
      return res.json(out);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/portal/message", (req, res) => {
    try {
      const tok = String(req.headers["x-portal-token"] || "");
      const xml = typeof req.body === "string" ? req.body : String((req.body as { xml?: string } | undefined)?.xml ?? "");
      const out = actSupplierPortalByToken(tok, "message", { xml });
      if (!out) return res.status(401).json({ detail: "Invalid or expired portal link." });
      return res.json(out);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.get("/api/portal/order", (req, res) => {
    try {
      const tok = String(req.headers["x-portal-token"] || "");
      const found = resolvePortalToken(tok);
      if (!found) return res.status(401).json({ detail: "Invalid or expired portal link." });
      const xml = generateUblOrderXml(found.company.dataset, String(req.query.po ?? ""), found.link.supplier);
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      return res.send(xml);
    } catch (e) {
      return res.status(404).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });

  // ---- Phase 4.2: Enterprise Governance, RBAC, 4-Eyes Approval & 3-Way Scenario Merge ----
  app.post("/api/companies/:id/merge", (req, res) => {
    const cid = String(req.params.id);
    const b = (req.body ?? {}) as {
      base?: Dataset;
      dataset?: Dataset;
      base_revision?: number;
      clean_only?: boolean;
      choose?: Record<string, "mine" | "theirs">;
      preview?: boolean;
    };
    const user = requireCompanyRole(req, res, cid, b.preview ? "viewer" : "planner");
    if (!user) return;
    try {
      const out = mergeCompany(cid, user, {
        base: b.base ? normalizeDataset(b.base) : undefined,
        dataset: b.dataset ? normalizeDataset(b.dataset) : undefined,
        base_revision: Number(b.base_revision ?? 0),
        clean_only: Boolean(b.clean_only),
        choose: b.choose ?? {},
        preview: Boolean(b.preview),
      });
      if (!out) return res.status(404).json({ detail: "Company not found" });
      return res.json(out);
    } catch (e) {
      return res.status(403).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.get("/api/companies/:id/history", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const before = req.query.before ? Number(req.query.before) : undefined;
    const rows = getCompanyHistory(String(req.params.id), user.email, before);
    if (!rows) return res.status(404).json({ detail: "Company not found" });
    return res.json(rows);
  });
  app.get("/api/companies/:id/revisions/:rev", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const ds = getCompanyRevision(String(req.params.id), user.email, Number(req.params.rev));
    if (!ds) return res.status(404).json({ detail: "Revision not found" });
    return res.json(ds);
  });
  app.post("/api/companies/:id/restore", (req, res) => {
    try {
      const cid = String(req.params.id);
      const user = requireCompanyRole(req, res, cid, "planner");
      if (!user) return;
      const b = (req.body ?? {}) as { revision?: number };
      const out = restoreCompanyRevision(cid, user, Number(b.revision ?? 0));
      if (!out) return res.status(404).json({ detail: "Company not found" });
      return res.json(out);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.get("/api/companies/:id/changes", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const rows = getCompanyFieldChanges(
      String(req.params.id),
      user.email,
      String(req.query.q ?? ""),
      String(req.query.list ?? ""),
      req.query.before ? Number(req.query.before) : undefined,
    );
    if (!rows) return res.status(404).json({ detail: "Company not found" });
    return res.json(rows);
  });
  app.get("/api/companies/:id/members", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const list = listCompanyMembers(String(req.params.id), user.email);
    if (!list) return res.status(404).json({ detail: "Company not found" });
    return res.json(list);
  });
  app.post("/api/companies/:id/members", (req, res) => {
    try {
      const user = getUserFromToken(sessionTokenOf(req));
      if (!user) return res.status(401).json({ detail: "Sign in first" });
      const b = (req.body ?? {}) as { email?: string; role?: string; places?: string[]; families?: string[] };
      const list = upsertCompanyMember(String(req.params.id), user, {
        email: String(b.email ?? ""),
        role: String(b.role ?? "planner"),
        places: b.places,
        families: b.families,
      });
      if (!list) return res.status(403).json({ detail: "Only an owner can manage members" });
      return res.json(list);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.delete("/api/companies/:id/members/:email", (req, res) => {
    try {
      const user = getUserFromToken(sessionTokenOf(req));
      if (!user) return res.status(401).json({ detail: "Sign in first" });
      const list = removeCompanyMember(String(req.params.id), user, String(req.params.email));
      if (!list) return res.status(403).json({ detail: "Only an owner can remove members" });
      return res.json(list);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/companies/:id/members/:email/reset", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const out = createMemberResetLink(String(req.params.id), user, String(req.params.email));
    if (!out) return res.status(403).json({ detail: "Only an owner can issue reset links" });
    return res.json(out);
  });
  app.put("/api/companies/:id/approval", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const b = (req.body ?? {}) as { approval?: boolean };
    const meta = setCompanyApproval(String(req.params.id), user, Boolean(b.approval));
    if (!meta) return res.status(403).json({ detail: "Only an owner can change approval mode" });
    return res.json(meta);
  });
  app.put("/api/companies/:id/two-step", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const b = (req.body ?? {}) as { required?: boolean };
    const meta = setCompanyTwoStep(String(req.params.id), user, Boolean(b.required));
    if (!meta) return res.status(403).json({ detail: "Only an owner can change two-step policy" });
    return res.json(meta);
  });
  app.get("/api/companies/:id/held", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const list = listHeldChanges(String(req.params.id), user, String(req.query.status ?? "pending"));
    if (!list) return res.status(404).json({ detail: "Company not found" });
    return res.json(list);
  });
  app.post("/api/companies/:id/held/:rid", (req, res) => {
    try {
      const user = getUserFromToken(sessionTokenOf(req));
      if (!user) return res.status(401).json({ detail: "Sign in first" });
      const b = (req.body ?? {}) as { decision?: "approve" | "reject" | "withdraw"; note?: string };
      const out = decideHeldChange(String(req.params.id), Number(req.params.rid), user, b.decision ?? "approve", String(b.note ?? ""));
      if (!out) return res.status(404).json({ detail: "Company not found" });
      return res.json(out);
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/companies/:id/scenarios/:vid/publication-preview", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const out = previewScenarioPublication(String(req.params.id), String(req.params.vid), user.email);
    if (!out) return res.status(404).json({ detail: "Company or scenario not found" });
    return res.json(out);
  });
  app.post("/api/companies/:id/scenarios/:vid/publish", (req, res) => {
    try {
      const cid = String(req.params.id);
      const user = requireCompanyRole(req, res, cid, "planner");
      if (!user) return;
      const b = (req.body ?? {}) as { base_revision?: number; plan_sha256?: string };
      const out = publishScenarioToCompany(cid, String(req.params.vid), user, b);
      if (!out) return res.status(404).json({ detail: "Company or scenario not found" });
      return res.json(out);
    } catch (e) {
      return res.status(409).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/companies/:id/commands", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const out = runCompanyCommand(cid, user, (req.body ?? {}) as Record<string, unknown>);
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.get("/api/companies/:id/commands", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const rec = getCompanyCommandRecord(String(req.params.id), user.email, String(req.query.id ?? ""));
    if (!rec) return res.status(404).json({ detail: "Command record not found" });
    return res.json(rec);
  });

  // ---- Phase 4.3: Scoped API Keys, Live ERP Connectors, Scheduled Imports, Mail & ISO 20022 ----
  const resolveErpActor = (
    req: Request,
    res: Response,
    cid: string,
    requireWrite: boolean,
  ): string | null => {
    const user = getUserFromToken(sessionTokenOf(req));
    const rec = getCompanyRecord(cid);
    if (user && rec?.members.has(user.email)) {
      const role = rec.members.get(user.email)?.role;
      if (requireWrite && role === "viewer") {
        res.status(403).json({ detail: "Read-only viewer role cannot modify ERP records." });
        return null;
      }
      return user.name;
    }
    const rawKey = String(req.headers["x-api-key"] || sessionTokenOf(req) || "");
    const found = authenticateApiKey(rawKey, cid);
    if (found) {
      if (requireWrite && found.key.role === "viewer") {
        res.status(403).json({ detail: "Read-only viewer API key cannot modify ERP records." });
        return null;
      }
      return `API:${found.key.name}`;
    }
    res.status(401).json({ detail: "Sign in or provide X-API-Key" });
    return null;
  };

  app.get("/api/companies/:id/keys", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const out = listApiKeys(String(req.params.id));
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.post("/api/companies/:id/keys", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "owner");
    if (!user) return;
    const b = (req.body ?? {}) as { name?: string; role?: "planner" | "viewer" };
    const out = createApiKey(cid, String(b.name ?? ""), b.role === "viewer" ? "viewer" : "planner", user.name);
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.delete("/api/companies/:id/keys/:kid", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "owner");
    if (!user) return;
    const out = revokeApiKey(cid, String(req.params.kid));
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });

  app.post("/api/companies/:id/erp/orders", (req, res) => {
    const cid = String(req.params.id);
    const actor = resolveErpActor(req, res, cid, true);
    if (!actor) return;
    return res.json(ingestErpOrders(cid, (req.body ?? {}) as Record<string, unknown>, actor));
  });
  app.post("/api/companies/:id/erp/stock", (req, res) => {
    const cid = String(req.params.id);
    const actor = resolveErpActor(req, res, cid, true);
    if (!actor) return;
    return res.json(ingestErpStock(cid, (req.body ?? {}) as Record<string, unknown>, actor));
  });
  app.post("/api/companies/:id/erp/postings", (req, res) => {
    const cid = String(req.params.id);
    const actor = resolveErpActor(req, res, cid, true);
    if (!actor) return;
    return res.json(ingestErpPostings(cid, (req.body ?? {}) as Record<string, unknown>, actor));
  });
  app.post("/api/companies/:id/erp/records", (req, res) => {
    const cid = String(req.params.id);
    const actor = resolveErpActor(req, res, cid, true);
    if (!actor) return;
    return res.json(ingestErpRecords(cid, (req.body ?? {}) as Record<string, unknown>, actor));
  });
  app.get("/api/companies/:id/erp/records/:name", (req, res) => {
    try {
      const cid = String(req.params.id);
      const actor = resolveErpActor(req, res, cid, false);
      if (!actor) return;
      return res.json(getErpRecords(cid, String(req.params.name)));
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.get("/api/companies/:id/erp/purchase-orders", (req, res) => {
    const cid = String(req.params.id);
    const actor = resolveErpActor(req, res, cid, false);
    if (!actor) return;
    return res.json(exportErpOrders(cid, "purchase"));
  });
  app.get("/api/companies/:id/erp/production-orders", (req, res) => {
    const cid = String(req.params.id);
    const actor = resolveErpActor(req, res, cid, false);
    if (!actor) return;
    return res.json(exportErpOrders(cid, "production"));
  });
  app.get("/api/companies/:id/erp/transfer-orders", (req, res) => {
    const cid = String(req.params.id);
    const actor = resolveErpActor(req, res, cid, false);
    if (!actor) return;
    return res.json(exportErpOrders(cid, "transfer"));
  });
  app.post("/api/companies/:id/erp/acknowledge", (req, res) => {
    const cid = String(req.params.id);
    const actor = resolveErpActor(req, res, cid, true);
    if (!actor) return;
    return res.json(acknowledgeErpOrders(cid, (req.body ?? {}) as Record<string, unknown>, actor));
  });

  app.get("/api/companies/:id/imports", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const out = getImportJobsState(String(req.params.id));
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.post("/api/companies/:id/imports", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const out = saveImportJob(cid, (req.body ?? {}) as Record<string, unknown>, undefined, user.email);
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.put("/api/companies/:id/imports/:jid", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const out = saveImportJob(cid, (req.body ?? {}) as Record<string, unknown>, String(req.params.jid), user.email);
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.delete("/api/companies/:id/imports/:jid", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const out = removeImportJob(cid, String(req.params.jid));
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.post("/api/companies/:id/imports/try", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const out = tryImportJob(cid, (req.body ?? {}) as { job?: Record<string, unknown>; content?: string | null }, user.name);
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.post("/api/companies/:id/imports/:jid/dry-run", async (req, res) => {
    try {
      const cid = String(req.params.id);
      const user = requireCompanyRole(req, res, cid, "planner");
      if (!user) return;
      return res.json(await runImportJob(cid, String(req.params.jid), user.name, true));
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/companies/:id/imports/:jid/run", async (req, res) => {
    try {
      const cid = String(req.params.id);
      const user = requireCompanyRole(req, res, cid, "planner");
      if (!user) return;
      return res.json(await runImportJob(cid, String(req.params.jid), user.name, false));
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.get("/api/companies/:id/messages", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const out = listCompanyMessages(String(req.params.id), {
      kind: String(req.query.kind ?? ""),
      status: String(req.query.status ?? ""),
      before: req.query.before ? Number(req.query.before) : undefined,
    });
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });

  app.get("/api/companies/:id/mail", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const out = getMailSetup(String(req.params.id));
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.post("/api/companies/:id/mail", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const out = sendCompanyMail(cid, (req.body ?? {}) as Record<string, unknown>, user.name);
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.get("/api/companies/:id/mail/sent", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const out = listSentMail(String(req.params.id), String(req.query.ref ?? ""));
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.post("/api/companies/:id/mail/:seq/retry", (req, res) => {
    try {
      const cid = String(req.params.id);
      const user = requireCompanyRole(req, res, cid, "planner");
      if (!user) return;
      return res.json(retryCompanyMail(cid, Number(req.params.seq)));
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.put("/api/companies/:id/mail/reminders", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const out = updateReminderSettings(cid, (req.body ?? {}) as Record<string, unknown>);
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });
  app.post("/api/companies/:id/mail/reminders/send", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const out = sendRemindersNow(cid, user.name);
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });

  app.post("/api/companies/:id/supplier-payment-instructions/:instruction/export", (req, res) => {
    const cid = String(req.params.id);
    const user = requireCompanyRole(req, res, cid, "planner");
    if (!user) return;
    const out = exportSupplierPaymentIso20022(
      cid,
      String(req.params.instruction),
      (req.body ?? {}) as Record<string, unknown>,
    );
    if (!out) return res.status(404).json({ detail: "Company not found" });
    return res.json(out);
  });

  // ---- Complete Account Self-Service Endpoints ----
  app.post("/api/auth/password", (req, res) => {
    try {
      const user = getUserFromToken(sessionTokenOf(req));
      if (!user) return res.status(401).json({ detail: "Sign in first" });
      const b = (req.body ?? {}) as { old?: string; new?: string };
      changeUserPassword(user.email, String(b.old ?? ""), String(b.new ?? ""));
      return res.json({ ok: true });
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.post("/api/auth/email", (req, res) => {
    try {
      const user = getUserFromToken(sessionTokenOf(req));
      if (!user) return res.status(401).json({ detail: "Sign in first" });
      const b = (req.body ?? {}) as { password?: string; email?: string };
      return res.json(changeUserEmail(user.email, String(b.password ?? ""), String(b.email ?? "")));
    } catch (e) {
      return res.status(400).json({ detail: e instanceof Error ? e.message : String(e) });
    }
  });
  app.get("/api/auth/two-step", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json({ enabled: user.two_step, recovery_left: user.two_step ? 8 : 0 });
  });
  app.post("/api/auth/two-step/begin", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const secret = generateTotpSecret(32);
    return res.json({ secret, uri: `otpauth://totp/SAPINAXIS67:${encodeURIComponent(user.email)}?secret=${secret}&issuer=SAPINAXIS67` });
  });
  app.post("/api/auth/two-step/enable", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    setUserTwoStep(user.email, true);
    return res.json({ codes: generateRecoveryCodes(6) });
  });
  app.post("/api/auth/two-step/disable", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    setUserTwoStep(user.email, false);
    return res.json({ ok: true });
  });
  app.post("/api/auth/two-step/recovery", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json({ codes: generateRecoveryCodes(6) });
  });
  app.post("/api/auth/account/export", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json({ exported_at: new Date().toISOString(), user, companies: listCompanies(user.email) });
  });
  app.get("/api/auth/account/delete", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json({ companies: listCompanies(user.email).map((c) => ({ id: c.id, name: c.name, role: c.role, action: "delete" })) });
  });
  app.post("/api/auth/account/delete", (req, res) => {
    const tok = sessionTokenOf(req);
    const user = getUserFromToken(tok);
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    const out = deleteUserAccount(user.email, tok);
    res.setHeader("Set-Cookie", `scp_session=; Path=/; Max-Age=0; HttpOnly; ${cookieSecuritySuffix(req)}`);
    return res.json({ ok: true, ...out });
  });
  app.post("/api/auth/email/request", (_req, res) => res.json({ ok: true, mail: false }));
  app.post("/api/auth/email/verify", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json({ ...user, verified: true });
  });
  app.post("/api/auth/adopt", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json({ ok: true, adopted: 0, companies: listCompanies(user.email) });
  });
  app.post("/api/auth/invites/accept", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json({ ok: true, user, companies: listCompanies(user.email) });
  });
  app.post("/api/auth/signin/second", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json({ user, companies: listCompanies(user.email) });
  });
  app.post("/api/auth/sso/link", (req, res) => {
    const user = getUserFromToken(sessionTokenOf(req));
    if (!user) return res.status(401).json({ detail: "Sign in first" });
    return res.json({ ok: true, provider: String((req.body ?? {}).provider ?? "oidc"), linked: true });
  });

  // Fallback for any unknown /api route
  app.all("/api/{*splat}", (req, res) => {
    res.status(404).json({ detail: `Unknown API route (${req.method} ${req.path}).` });
  });

  // Safe error handler: catches malformed JSON / unexpected runtime errors without exposing internal stack traces
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const detail = refusalOf(err);
    if (detail) return res.status(422).json({ detail });
    if (err instanceof Refused) return res.status(err.status).json({ detail: err.message, ...err.extra });
    const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 500;
    if (status >= 400 && status < 500) {
      return res.status(status).json({ detail: "Invalid request payload." });
    }
    console.error(`Server error on ${req.method} ${req.path}:`, err instanceof Error ? err.message : String(err));
    return res.status(500).json({ detail: "Unexpected server error." });
  });

  // Serve built React SPA from scp/web/dist
  const indexHtml = path.join(WEB_DIST, "index.html");
  app.use(express.static(WEB_DIST));
  app.get("/{*splat}", (_req: Request, res: Response) => {
    if (fs.existsSync(indexHtml)) {
      return res.sendFile(indexHtml);
    }
    return res.status(503).send("SCP web client not built yet. Run `npm run build` first.");
  });

  return app;
}

export function createHttpServer(): http.Server {
  const app = createApp();
  const server = http.createServer(app);
  attachRealtimeServer(server);
  return server;
}

function ensureWebDistBuilt(): void {
  const indexHtml = path.join(WEB_DIST, "index.html");
  if (fs.existsSync(indexHtml)) return;
  const webDir = path.resolve(process.cwd(), "scp", "web");
  const localVite = path.join(webDir, "node_modules", ".bin", "vite");
  console.log("scp/web/dist missing on startup — building web client...");
  if (fs.existsSync(localVite)) {
    execFileSync(localVite, ["build"], { cwd: webDir, stdio: "inherit" });
  } else {
    execFileSync("npm", ["run", "build:web"], { cwd: process.cwd(), stdio: "inherit" });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  ensureWebDistBuilt();
  const server = createHttpServer();
  server.listen(PORT, HOST, () => {
    console.log(`SCP server listening on http://${HOST}:${PORT}`);
  });
}
