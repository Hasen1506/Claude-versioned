import type {
  Cycle, CycleFigures, CycleSummary, StrategyAdvisor, ValueAdd,
  ProductionUsageInput,
  AskAnswer, Comparison, FinanceResult, FixComparison, FixResult, KeepResult, TowerResult, WorkItem, WorkItemEntry, VersionDoc, VersionMeta, ActualsView, FirmResponse, RollResponse, Dataset, DemandRecord, ExampleInfo, ForecastModels, ForecastResult, InventoryResult, PlacementResponse, PromiseCommitResponse, PromiseResult, ScheduleResult, SopReleaseResponse, SopResult, NetworkView, PlanResult, ReleaseResponse, RuleInfo,
  PlanTrace, ScenarioInfo, ScenarioReport, SchemaError, ValidationResult, ScheduleApplyResponse, LevelPreview, ScheduleCatalogue, ScheduleComparison,
  PurchasingView, CreatePoResponse, PoActionResponse, PoAction, PoActionInput, RequisitionPick, PostAction, CountInput, UsageInput, StockType, SalesOrderChange, SalesOrderResponse,
  SalesView, SalesAction, SalesActionInput, SalesActionResponse,
  AuthConfig, Session, Me, CompanyMeta, CompanyDoc, CompanyCommand, CompanyCommandResult, CompanyCommandRecord,
  SaveReport, Member, LogRow, MergeResult, HeldChange, FieldChangeRow, ResetLink,
  User, TwoStepState, TwoStepKey, DeletionPlan, Deleted,
  ApiKey, ImportJobs, JobInput, MessageRow, MailInput, MailRow, MailSetup, ReminderSettings, Tried, TryInput,
  WhatIfChip, WhatIfResult, SweepResult, CaseInfo, WarehouseView, ValuationView, PolicyView, PolicyApplyResponse, PolicyApplyInput, AccountingView, AccountingExport, IntercompanyView, IntercompanyAction, IntercompanyActionInput, IntercompanyActionResponse, CyclePlan, PutawayProposal, RefillProposal, PickList, WarehouseActionResponse,
  TransportView, TransportAction, TransportActionInput, TransportActionResponse,
  OutsideView, OutsideAction, OutsideActionInput, OutsideActionResponse,
  PortalView, PortalAction, PortalActionInput, PortalActionResponse, PortalLink,
  WarehouseAction,
  PublicationPreview,
} from "./types";
import { applyPatch, type Patch } from "../lib/patch";
import { done } from "../lib/guide";

/** Thrown when the engine rejects the dataset shape (HTTP 422). Carries field-level errors. */
export class SchemaRejected extends Error {
  constructor(public errors: SchemaError[]) {
    super(`${errors.length} schema error(s)`);
  }
}

/** Any other refusal: the engine's plain-words reason, its HTTP status and the whole answer (a save conflict says
 *  who saved and when). */
export class ApiError extends Error {
  constructor(message: string, public status: number, public body: Record<string, unknown>) {
    super(message);
  }
}

/** Who is asking and in which company: the store installs this (sign-in and the open server company). */
let authOf: () => { token: string | null; company: string | null } = () => ({ token: null, company: null });
export function setAuth(fn: typeof authOf) { authOf = fn; }

/** Why a change may not be made now (a viewer of the open company), or null: the store installs this, and every
 *  engine call that changes the company is refused before it is sent. */
let writeGuard: () => string | null = () => null;
export function setWriteGuard(fn: typeof writeGuard) { writeGuard = fn; }

/** This browser window, across reloads (a tab keeps its session storage): the server takes a save from the window
 *  whose own save it has not heard back about (a reload during a save) as that window's, not a colleague's. */
export const CLIENT_ID = (() => {
  try {
    let id = sessionStorage.getItem("scp.client");
    if (!id) { id = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem("scp.client", id); }
    return id;
  } catch {
    return Math.random().toString(36).slice(2);
  }
})();

/** This browser's own random key, kept across reloads and tabs: without an open company the server keeps this
 *  browser's plan versions and worklist under it, never in one space shared by everyone (CV-H06). */
export const BROWSER_KEY = (() => {
  const make = () => {
    const b = new Uint8Array(24);
    (globalThis.crypto ?? window.crypto).getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  };
  try {
    let k = localStorage.getItem("scp.browser-key");
    if (!k || k.length < 16) { k = make(); localStorage.setItem("scp.browser-key", k); }
    return k;
  } catch {
    return make();
  }
})();

/** A large answer comes with its lists of records as rows (`{$cols, $rows}`, scp/api/working.py pack_rows): the field
 *  names are not repeated for each of a plan's hundreds of thousands of orders, so the answer is a third as long.
 *  Put them back as records. */
export function unpackRows(x: unknown): unknown {
  if (Array.isArray(x)) {
    for (let i = 0; i < x.length; i++) x[i] = unpackRows(x[i]);
    return x;
  }
  if (x !== null && typeof x === "object") {
    const o = x as Record<string, unknown>;
    const cols = o.$cols, rows = o.$rows;
    if (Array.isArray(cols) && Array.isArray(rows) && Object.keys(o).length === 2) {
      const n = cols.length;
      return (rows as unknown[][]).map((r) => {
        const rec: Record<string, unknown> = {};
        for (let i = 0; i < n; i++) rec[cols[i] as string] = unpackRows(r[i]);
        return rec;
      });
    }
    for (const k of Object.keys(o)) o[k] = unpackRows(o[k]);
    return o;
  }
  return x;
}

const API_ORIGIN = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_API_ORIGIN || "";
const co = (id: string) => `/api/companies/${encodeURIComponent(id)}`;
/** Where the browser goes to sign in with the company's identity provider. */
export const SSO_START = `${API_ORIGIN}/api/auth/sso/start`;
/** A proof run answers only when it is done; on a small server the generated flow takes minutes. */
export const RUN_TIMEOUT_MS = 15 * 60_000;

/** Roadmap D: the browser's session lives in an HttpOnly cookie the page cannot read. The store keeps only a marker
 *  ("cookie:…", no secret) so it knows it is signed in; a real token there is one kept before the change, which
 *  `adopt` swaps for the cookie once. */
export const COOKIE_SESSION = "cookie:";
export const cookieSession = () => COOKIE_SESSION + Math.random().toString(36).slice(2) + Date.now().toString(36);
const isBearer = (t: string | null) => !!t && !t.startsWith(COOKIE_SESSION);
/** The double-submit token sent back on every change (header X-CSRF-Token = the scp_csrf cookie). */
let csrf: string | null = null;
export function setCsrf(t: string | null | undefined) { if (t) csrf = t; }
/** Signed out: the server cleared the cookie, so the token kept here is no longer this browser's. */
export function forgetCsrf() { csrf = null; }
function csrfCookie(): string | null {
  try {
    const m = document.cookie.match(/(?:^|;\s*)scp_csrf=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  } catch { return null; }
}
async function csrfToken(): Promise<string | null> {
  const c = csrfCookie();            // same site: the cookie itself (always the current one)
  if (c) return (csrf = c);
  if (csrf) return csrf;
  try {                              // a client served from another site cannot read it: ask
    const r = await fetch(`${API_ORIGIN}/api/auth/csrf`, { credentials: CREDENTIALS });
    if (r.ok) csrf = ((await r.json()) as { csrf: string }).csrf;
  } catch { /* offline: the change is refused and says so */ }
  return csrf;
}
const CREDENTIALS: RequestCredentials = API_ORIGIN ? "include" : "same-origin";
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** `timeoutMs`: give up (and say so) when the engine has not answered by then. */
async function call<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  const ctrl = timeoutMs ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : undefined;
  try {
    const who = authOf();
    const unsafe = UNSAFE.has((init?.method ?? "GET").toUpperCase());
    const xsrf = unsafe && who.token && !isBearer(who.token) ? await csrfToken() : null;
    const res = await fetch(`${API_ORIGIN}${path}`, {
      ...init,
      credentials: CREDENTIALS,
      signal: ctrl?.signal ?? init?.signal,
      headers: {
        "Content-Type": "application/json",
        ...(isBearer(who.token) ? { Authorization: `Bearer ${who.token}` } : {}),
        ...(xsrf ? { "X-CSRF-Token": xsrf } : {}),
        ...(who.company ? { "X-Company": who.company } : {}),
        "X-Client": CLIENT_ID,
        "X-Browser-Key": BROWSER_KEY,
        "X-Pack": "rows",
        ...(init?.headers ?? {}),
      },
    });
    if (res.status === 422) {
      const body = await res.json();
      // a refusal in plain words (an address the company does not know) rather than field errors
      if (typeof body.detail === "string") throw new ApiError(body.detail, 422, body);
      throw new SchemaRejected((body.detail ?? []) as SchemaError[]);
    }
    if (!res.ok) {
      let body: Record<string, unknown> = {};
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        /* not JSON */
      }
      const detail = typeof body.detail === "string" ? body.detail : "";
      throw new ApiError(detail || `${path}: HTTP ${res.status}`, res.status, body);
    }
    let out: unknown;
    try {
      out = await res.json();
    } catch {
      throw new Error("the engine's answer did not arrive whole: it may be larger than this browser can read");
    }
    return (res.headers.get("X-Rows") ? unpackRows(out) : out) as T;
  } catch (e) {
    if (ctrl?.signal.aborted) {
      throw new Error(`no answer after ${Math.round(timeoutMs! / 60_000)} minutes: the engine may be overloaded or restarting`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** What the engine plans: the dataset without the unfinished records the data check set aside, and a way to put
 *  them back into a dataset the engine returns (a released forecast, committed promises, …), so an engine write
 *  never loses a record the planner is still filling in; `only` puts them back into those lists alone. The store
 *  installs this. */
export interface PlanningView { clean: Dataset; restore: (next: Dataset, only?: string[]) => Dataset }
let planningViewOf: (ds: Dataset) => PlanningView = (ds) => ({ clean: ds, restore: (x) => x });
export function setPlanningView(fn: (ds: Dataset) => PlanningView) { planningViewOf = fn; }
const clean = (ds: Dataset) => planningViewOf(ds).clean;

/** The company kept on the server that a working copy stands for: the save it was made from and what changed since
 *  (none: nothing). Sent in place of the company (Phase S): the server reads its own copy, so a planning call is a
 *  few hundred bytes instead of the whole company, and sets aside unfinished records itself. */
export interface DataRef { revision: number; patch: Patch | null }
let refOf: (ds: Dataset) => DataRef | null = () => null;
let refUnfit: () => void = () => {};
/** The store installs `of` (a reference for its working copy, else null) and `unfit` (the server's copy did not
 *  match: send the company whole until the next save). */
export function setDataRef(of: typeof refOf, unfit: () => void) { refOf = of; refUnfit = unfit; }

/** `ds` as sent: a reference to the server's copy when there is one, else whole (`planning`: without the records
 *  the data check set aside). */
function sent(ds: Dataset, planning: boolean): { data: unknown; ref: boolean } {
  const r = refOf(ds);
  if (r) return { data: { $ref: r.patch ? { revision: r.revision, patch: r.patch } : { revision: r.revision } }, ref: true };
  return { data: planning ? clean(ds) : ds, ref: false };
}

/** POST `body(ds as sent)`; when the server's copy did not fit the reference, again with the company whole. */
async function send<T>(path: string, ds: Dataset, planning: boolean, body: (data: unknown) => unknown): Promise<T> {
  const s = sent(ds, planning);
  try {
    return await call<T>(path, { method: "POST", body: JSON.stringify(body(s.data)) });
  } catch (e) {
    if (!(s.ref && e instanceof ApiError && e.status === 409 && e.body.patch === "unfit")) throw e;
    refUnfit();
    return call<T>(path, { method: "POST", body: JSON.stringify(body(planning ? clean(ds) : ds)) });
  }
}

const post = <T>(path: string, ds: Dataset) => send<T>(path, ds, false, (d) => d);
const planPost = <T>(path: string, ds: Dataset) => send<T>(path, ds, true, (d) => d);

/** An engine answer that changed the company: the company whole, or what changed when it was sent by reference. */
type Changed<T> = Omit<T, "dataset" | "patch"> & { dataset: Dataset };
type ChangeAnswer = { dataset?: Dataset | null; patch?: Record<string, unknown> | null };
/** The reason in an answer that changed nothing, wherever that answer keeps it. */
function whyNot(out: unknown): string {
  const o = out as { message?: string; report?: { message?: string; skipped?: Record<string, string> }; result?: { issues?: { severity?: string; message?: string }[] } };
  return o.message || o.report?.message || Object.values(o.report?.skipped ?? {})[0] || o.result?.issues?.find((i) => i.severity === "error")?.message || "The server did not say why.";
}
export function changed<T extends ChangeAnswer>(before: Dataset, out: T): Changed<T> {
  const v = planningViewOf(before);
  const { patch, dataset, ...rest } = out;
  if (patch) {
    const p = patch as unknown as Patch;
    // the records set aside stay in the working copy, except in a list the answer sends whole
    return { ...rest, dataset: v.restore(applyPatch(before, p), Object.keys(p.set ?? {})) } as Changed<T>;
  }
  // no company in the answer: the server refused. Taking it as the new company would wipe the one on screen.
  if (!dataset) throw new Error(`Nothing was changed. ${whyNot(out)}`);
  return { ...rest, dataset: v.restore(dataset) } as Changed<T>;
}

/** POST `{ dataset, ...extra }` for a change, and put the set-aside records back into the dataset that comes back. */
async function write<T extends ChangeAnswer>(path: string, dataset: Dataset, extra: Record<string, unknown> = {}): Promise<Changed<T>> {
  const refused = writeGuard();
  if (refused) throw new Error(refused);
  return changed(dataset, await send<T>(path, dataset, true, (d) => ({ dataset: d, ...extra })));
}
const withDataset = <T>(path: string, dataset: Dataset, extra: Record<string, unknown> = {}) =>
  send<T>(path, dataset, true, (d) => ({ dataset: d, ...extra }));

/** What a posting may say besides its action (scp/api/app.py PostRequest). */
export interface PostExtra {
  review_reason?: string;
  order?: string; qty?: number | null; date?: string; final?: boolean; usage?: UsageInput[] | null; counts?: CountInput[];
  note?: string; ship_from?: string | null; batch?: string | null; expires_on?: string | null; supplier_batch?: string | null;
  serials?: string[] | null; stock_type?: StockType | null; to_type?: StockType | null; location?: string | null;
  product?: string | null; movement?: string | null; doc?: string | null; nodes?: { location: string; product: string }[] | null;
  block?: boolean; book_basis?: "frozen" | "at_count"; uncounted_zero?: boolean; classes?: ("A" | "B" | "C")[] | null;
}

/** Sign-in calls ask for the session in the HttpOnly cookie (roadmap D), prove they come from this page with the
 *  double-submit token (login CSRF), and keep the fresh token they answer with. The answer carries no session token:
 *  it lives in the cookie only. */
async function cookieSignIn(path: string, body: unknown): Promise<Session> {
  let token = csrfCookie();
  if (!token) {                      // first visit, or a client served from another site: ask for this browser's
    forgetCsrf();
    token = await csrfToken();
  }
  const s = await call<Session>(path, { method: "POST", headers: { "X-SCP-Session": "cookie", ...(token ? { "X-CSRF-Token": token } : {}) },
    body: JSON.stringify(body) });
  setCsrf((s as Session & { csrf?: string | null }).csrf);
  return s;
}

export interface FrontierPoint { service_level: number; single_ss_value: number; meio_ss_value: number; meio_cost: number }

export const api = {
  productionUsage: (dataset: Dataset, order: string, qty: number) =>
    withDataset<ProductionUsageInput[]>("/api/actuals/production-usage", dataset, { order, qty }),
  examples: () => call<ExampleInfo[]>("/api/examples"),
  example: (name: string) => call<Dataset>(`/api/examples/${encodeURIComponent(name)}`),
  schema: () => call<JsonSchema>("/api/schema"),
  rules: () => call<RuleInfo[]>("/api/rules"),
  validate: (ds: Dataset) => post<ValidationResult>("/api/validate", ds),
  network: (ds: Dataset) => post<NetworkView>("/api/network", ds),
  plan: (ds: Dataset) => planPost<PlanResult>("/api/plan?pegging=false", ds),
  /** Part of the plan's requirements and pegging: an order's chain (what it serves and depends on), or one product's
   *  at one place. */
  planTrace: (ds: Dataset, what: { order: string } | { location: string; product: string }) =>
    withDataset<PlanTrace>("/api/plan/trace", ds, what),
  sop: (ds: Dataset) => planPost<SopResult>("/api/sop", ds),
  sopRelease: async (ds: Dataset) => {
    const refused = writeGuard();
    if (refused) throw new Error(refused);
    return changed(ds, await planPost<SopReleaseResponse>("/api/sop/release", ds));
  },
  inventory: (ds: Dataset) => planPost<InventoryResult>("/api/inventory", ds),
  /** Write the multi-echelon recommendation as fixed policies; keys "location|product", null = every stage that differs. */
  applyPlacement: (dataset: Dataset, keys: string[] | null) =>
    write<PlacementResponse>("/api/inventory/apply", dataset, { keys }),
  /** Inventory policy (Enterprise 8.2): each product kept at a place with its class, rule, target and service. */
  inventoryPolicy: (ds: Dataset) => planPost<PolicyView>("/api/inventory/policy", ds),
  /** One policy for the chosen products at places, keys "location|product". */
  inventoryPolicyApply: (dataset: Dataset, input: PolicyApplyInput) =>
    write<PolicyApplyResponse>("/api/inventory/policy/apply", dataset, { ...input }),
  promise: (ds: Dataset) => planPost<PromiseResult>("/api/promise", ds),
  bop: (ds: Dataset) => planPost<PromiseResult>("/api/promise/bop", ds),
  promiseCheck: (dataset: Dataset, order: DemandRecord) =>
    withDataset<PromiseResult>("/api/promise/check", dataset, { order }).then(done("check")),
  /** The lines of one order checked together, each after the ones before it (N119). */
  promiseCheckLines: (dataset: Dataset, lines: DemandRecord[]) =>
    withDataset<PromiseResult>("/api/promise/check", dataset, { lines }).then(done("check")),
  promiseCommit: (dataset: Dataset, mode: "entry" | "bop") =>
    write<PromiseCommitResponse>("/api/promise/commit", dataset, { mode }),
  /** Detailed schedule; `sequence` (resource → operation keys) fixes the order on those resources and puts a step
   *  listed on an alternative machine there; `hold` = not-before times (clock hours) per order. */
  schedule: (dataset: Dataset, sequence?: Record<string, string[]>, hold?: Record<string, number>, optimize?: boolean) =>
    withDataset<ScheduleResult>("/api/schedule", dataset, {
      sequence: sequence ?? null,
      hold: hold ?? null,
      ...(optimize !== undefined ? { optimize } : {}),
    }),
  /** Correlated Monte Carlo stochastic risk simulation across demand, supplier, lane, and capacity shocks. */
  riskSimulate: (dataset: Dataset, config?: Record<string, unknown>) =>
    withDataset<any>("/api/risk/simulate", dataset, { config: config ?? {} }),
  /** Fix the schedule's dates on its orders (planned ones become dated production orders); `ids` = only these.
   *  Send the shown schedule's sequences and holds: the optimiser may not give the same answer twice. */
  applySchedule: (dataset: Dataset, sequence?: Record<string, string[]>, ids?: string[], hold?: Record<string, number>) =>
    write<ScheduleApplyResponse>("/api/schedule/apply", dataset, { sequence: sequence ?? null, ids: ids ?? null, hold: hold ?? null }),
  /** The scheduling heuristics and profiles (what each does, when to use it). */
  scheduleCatalogue: () => call<ScheduleCatalogue>("/api/schedule/catalogue"),
  /** Every start rule, the local search and the optimiser on the same orders and weights. */
  compareSchedules: (ds: Dataset) => planPost<ScheduleComparison>("/api/schedule/compare", ds),
  /** What planning within machine capacity would move (runs the plan both ways; changes nothing). */
  level: (ds: Dataset) => planPost<LevelPreview>("/api/capacity/level", ds),
  actuals: (dataset: Dataset, asOf?: string) =>
    withDataset<ActualsView>("/api/actuals", dataset, { as_of: asOf ?? null }),
  roll: (dataset: Dataset, asOf: string) =>
    write<RollResponse>("/api/actuals/roll", dataset, { as_of: asOf }),
  /** Post what happened: ship a transfer, receive an order (a production order issues its parts), or count stock. */
  postActual: (dataset: Dataset, action: PostAction, extra: PostExtra = {}) =>
    write<PoActionResponse>("/api/actuals/post", dataset, { action, order: extra.order ?? null, qty: extra.qty ?? null,
      date: extra.date ?? null, final: extra.final ?? false, usage: extra.usage ?? null, counts: extra.counts ?? null, note: extra.note ?? "",
      ship_from: extra.ship_from ?? null, batch: extra.batch ?? null, expires_on: extra.expires_on ?? null,
      supplier_batch: extra.supplier_batch ?? null, serials: extra.serials ?? null, stock_type: extra.stock_type ?? null,
      to_type: extra.to_type ?? null, location: extra.location ?? null, product: extra.product ?? null, movement: extra.movement ?? null,
      doc: extra.doc ?? null, nodes: extra.nodes ?? null, block: extra.block ?? true,
      book_basis: extra.book_basis ?? "frozen", uncounted_zero: extra.uncounted_zero ?? false }),
  /** Take a checked customer order (with its promise), change one (promised again), cancel what is still open, or ship
   *  part of one as a substitute product. */
  salesOrder: (dataset: Dataset, action: "accept" | "change" | "cancel" | "substitute",
    extra: { order?: DemandRecord; id?: string; changes?: Partial<SalesOrderChange>; date?: string; reason?: string;
      product?: string; qty?: number }) =>
    write<SalesOrderResponse>("/api/orders/sales", dataset, { action, order: extra.order ?? null, id: extra.id ?? null,
      changes: extra.changes ?? null, date: extra.date ?? null, reason: extra.reason ?? "",
      product: extra.product ?? null, qty: extra.qty ?? null }),
  /** Every sales order, quotation, delivery, invoice and return; what is due to deliver and bill; customers' credit. */
  sales: (ds: Dataset) => planPost<SalesView>("/api/sales", ds),
  /** One order-to-cash step: take an order, quote, deliver, invoice, record a payment, take a return back. */
  salesAct: (dataset: Dataset, action: SalesAction, extra: SalesActionInput = {}) =>
    write<SalesActionResponse>("/api/sales/act", dataset, { action, ...extra }),
  /** Stock in the books: quantity, value and price per place, the postings that moved it, the price differences. */
  valuation: (ds: Dataset, books: "entity" | "group" = "entity") =>
    planPost<ValuationView>(`/api/valuation${books === "group" ? "?books=group" : ""}`, ds),
  /** The companies of the group: transfers between them, billing, invoices and the profit in stock (Enterprise 7.3). */
  intercompany: (ds: Dataset) => planPost<IntercompanyView>("/api/intercompany", ds),
  /** The accounts: the journal made from movements, invoices and payments, balances and checks (Enterprise 7.4). */
  accounting: (ds: Dataset, start?: string, end?: string) => {
    const q = new URLSearchParams();
    if (start) q.set("period_start", start);
    if (end) q.set("period_end", end);
    return planPost<AccountingView>(`/api/accounting${q.size ? `?${q}` : ""}`, ds);
  },
  /** One company's vouchers as Tally's XML import file, GSTR-1 sales register, GST IRP E-Invoice JSON, or journal CSV. */
  accountingExport: (ds: Dataset, format: "tally" | "csv" | "gstr1" | "einvoice", company = "", start?: string, end?: string, bankDetail = false) => {
    const q = new URLSearchParams({ format: bankDetail && format === "tally" ? `${format}_bank_detail` : format, company });
    if (start) q.set("period_start", start);
    if (end) q.set("period_end", end);
    return planPost<AccountingExport>(`/api/accounting/export?${q}`, ds);
  },
  /** Quality Management (QM) inspection lots, QA KPIs, and defect pareto. */
  quality: (ds: Dataset) => planPost<QmViewClient>("/api/quality", ds),
  /** Create an inspection lot, record split Usage Decision (pass/rework/scrap/return), or toggle inspect_on_receipt. */
  qualityAct: (dataset: Dataset, action: "create_lot" | "decide" | "toggle_product", extra: Record<string, unknown> = {}) =>
    write<QmActionClientResult>("/api/quality/act", dataset, { action, ...extra }),
  /** Configurable Product Variants (ATO/CTO Super-BOMs): models, customers, and booked variant orders. */
  variants: (ds: Dataset) => planPost<VariantsViewClient>("/api/variants", ds),
  /** Live Super-BOM explosion, component ATP check, and margin calculation for a selected option configuration. */
  configureVariant: (ds: Dataset, model_id: string, selections: Record<string, string>, qty: number) =>
    withDataset<VariantConfigClientResult>("/api/variants/configure", ds, { model_id, selections, qty }),
  /** Materialize configured variant SKU + resolved Super-BOM + book MTO sales order. */
  commitVariantOrder: (
    dataset: Dataset,
    input: { model_id: string; selections: Record<string, string>; qty: number; customer: string; due_date?: string | null; note?: string },
  ) => write<CommitVariantClientResult>("/api/variants/commit", dataset, input),
  /** Bill the shipments due between companies, cancel an inter-company invoice, or settle one. */
  intercompanyAct: (dataset: Dataset, action: IntercompanyAction, extra: Partial<IntercompanyActionInput> = {}) =>
    write<IntercompanyActionResponse>("/api/intercompany/act", dataset, { action, ...extra }),
  /** Cycle counting: each stocked product's ABC class, its last count and when it is next due (Enterprise 6.2). */
  cycleCounts: (ds: Dataset, location?: string) =>
    planPost<CyclePlan>(`/api/cycle-counts${location ? `?location=${encodeURIComponent(location)}` : ""}`, ds),
  /** A place's bins with what each holds, and the stock in no bin (Enterprise 6.1). */
  /** What is waiting to load, in vehicles with the cheapest carrier, and the freight orders (Enterprise 6.3). */
  transport: (ds: Dataset) => planPost<TransportView>("/api/transport", ds),
  /** One transport step: freight orders for what is waiting, tender, accept, reject, ship, settle, cancel. */
  transportAct: (dataset: Dataset, action: TransportAction, extra: TransportActionInput = {}) =>
    write<TransportActionResponse>("/api/transport/act", dataset, { action, ...extra }),
  /** Work done outside: third-party orders suppliers ship to customers, job-work challans and ITC-04 (Enterprise 7.1). */
  outside: (ds: Dataset, asOf?: string) =>
    planPost<OutsideView>(`/api/outside${asOf ? `?as_of=${encodeURIComponent(asOf)}` : ""}`, ds),
  /** One step outside: a third-party order taken, sent, dispatched, cancelled; parts sent, back, written off. */
  outsideAct: (dataset: Dataset, action: OutsideAction, extra: Partial<OutsideActionInput> = {}) =>
    write<OutsideActionResponse>("/api/outside/act", dataset, { action, ...extra }),
  /** What a production order's bill needs for what is left to make, less what is at job workers already. */
  outsideParts: (dataset: Dataset, order: string) =>
    withDataset<{ product: string; qty: number; location: string }[]>("/api/outside/parts", dataset, { order }),
  /** What a supplier sees on their portal link: their sent, open order lines and shipping notices (Enterprise 7.2). */
  portalView: (ds: Dataset, supplier: string) => withDataset<PortalView>("/api/portal/view", ds, { supplier }),
  /** A supplier's step recorded by Buying, goods received against a shipping notice, a notice cancelled, a UBL
   *  message read in. */
  portalAct: (dataset: Dataset, action: PortalAction, extra: Partial<PortalActionInput> = {}) =>
    write<PortalActionResponse>("/api/portal/act", dataset, { action, ...extra }),
  /** A purchase order as a UBL 2.1 Order, as text. */
  orderXml: async (ds: Dataset, po: string): Promise<string> => {
    const who = authOf(), xsrf = who.token && !isBearer(who.token) ? await csrfToken() : null;
    const res = await fetch(`${API_ORIGIN}/api/portal/order-xml`, {
      method: "POST", credentials: CREDENTIALS, headers: { "Content-Type": "application/json", "X-Browser-Key": BROWSER_KEY,
        ...(isBearer(who.token) ? { Authorization: `Bearer ${who.token}` } : {}), ...(xsrf ? { "X-CSRF-Token": xsrf } : {}) },
      body: JSON.stringify({ dataset: clean(ds), po }),
    });
    if (!res.ok) throw new ApiError(((await res.json().catch(() => ({}))) as { detail?: string }).detail || `HTTP ${res.status}`, res.status, {});
    return res.text();
  },
  warehouse: (ds: Dataset, location: string) =>
    planPost<WarehouseView>(`/api/warehouse?location=${encodeURIComponent(location)}`, ds),
  /** Where the stock in no bin would be put away, by the place's rules (nothing is changed). */
  putawayProposal: (ds: Dataset, location: string) =>
    planPost<PutawayProposal>(`/api/warehouse/putaway?location=${encodeURIComponent(location)}`, ds),
  /** Which picking bins are at their refill point, and the moves from the reserve that fill them (nothing changes). */
  refillProposal: (ds: Dataset, location: string) =>
    planPost<RefillProposal>(`/api/warehouse/refill?location=${encodeURIComponent(location)}`, ds),
  /** A wave's pick list, in walk order. */
  pickList: (ds: Dataset, wave: string) => planPost<PickList>(`/api/warehouse/picks?wave=${encodeURIComponent(wave)}`, ds),
  /** One warehouse step: put-away tasks, a wave, confirm or cancel a task (bin and product as read), a bin move. */
  warehouseAct: (dataset: Dataset, action: WarehouseAction, extra: {
    location?: string; deliveries?: string[] | null; task?: string; qty?: number | null; bin?: string | null;
    product?: string | null; from_bin?: string; to_bin?: string; batch?: string | null; date?: string | null; by?: string;
  } = {}) => write<WarehouseActionResponse>("/api/warehouse/act", dataset, { action, ...extra }),
  /** Phase 9.4: FEFO shelf-life expiry risk & reverse logistics RMA control. */
  warehouseExpiryRma: (ds: Dataset) => planPost<{
    ok: true;
    currency: string;
    as_of: string;
    expiry_summary: {
      tracked_batches: number;
      expired_qty: number; expired_value: number;
      critical_14d_qty: number; critical_14d_value: number;
      watch_45d_qty: number; watch_45d_value: number;
      healthy_qty: number; healthy_value: number;
      total_at_risk_value: number;
    };
    batches: {
      batch_id: string; product: string; product_name: string; location: string; location_name: string;
      qty: number; unit_value: number; value_at_risk: number; expires_on: string; days_remaining: number;
      bucket: "expired" | "critical_14d" | "watch_45d" | "healthy"; recommended_action: string;
    }[];
    rma_summary: {
      total_rma_lines: number; total_rma_units: number; gross_rma_value: number; recoverable_value: number;
      recovery_rate: number; by_disposition: Record<string, { count: number; units: number; value: number }>;
    };
    rmas: {
      id: string; date: string; product: string; product_name: string; location: string; location_name: string;
      qty: number; value: number; reason: string; disposition: string; recovery_value: number;
    }[];
  }>("/api/warehouse/expiry-rma", ds),
  /** Requisitions from the supply plan, every purchase order and the supplier scorecard. */
  purchasing: (ds: Dataset) => planPost<PurchasingView>("/api/purchasing", ds),
  /** Phase 9.4: Supplier quality, OTIF, CAPA & ESG risk scorecard. */
  supplierScorecard: (ds: Dataset) => planPost<{
    ok: true;
    currency: string;
    as_of: string;
    summary: {
      supplier_count: number; avg_composite_score: number; avg_otif: number;
      single_sourced_skus: number; open_capa_count: number; watchlist_or_critical: number; total_annualized_spend: number;
    };
    suppliers: {
      supplier_id: string; supplier_name: string; region: string; active_skus: number; single_sourced_skus: number;
      po_count: number; total_spend: number; avg_lead_time_days: number; otif_rate: number; defect_ppm: number;
      quality_score: number; esg_score: number; composite_score: number;
      tier: "Strategic A" | "Preferred B" | "Watchlist C" | "Critical D"; open_capas: string[];
    }[];
  }>("/api/buying/scorecard", ds),
  /** 100x Unified Verticals Intelligence Hub across 6 industry lenses. */
  verticalsHub: (ds: Dataset, recallQuery?: string) =>
    withDataset<VerticalsHubClient>("/api/verticals/hub", ds, recallQuery ? { recall_query: recallQuery } : {}),
  /** Turn the reviewed requisitions into purchase orders. */
  createPurchaseOrders: (dataset: Dataset, lines: RequisitionPick[], planSha256: string, orderDate?: string) =>
    write<CreatePoResponse>("/api/purchasing/create", dataset, {
      lines, plan_sha256: planSha256, order_date: orderDate ?? null,
    }),
  /** A purchase order no requisition asked for: one line on a purchasing source (null date = as soon as it can come). */
  oneOffPo: (dataset: Dataset, sourceId: string, qty: number, dueDate?: string | null) =>
    write<CreatePoResponse>("/api/purchasing/one-off", dataset, { source_id: sourceId, qty, due_date: dueDate || null }),
  /** An action on a purchase order (approve, send, confirm, receive, change, cancel), a scheduling agreement, a
   * supplier invoice (enter, release, pay, cancel) or a return to the supplier. */
  poAction: (dataset: Dataset, action: PoAction, po: string, extra: PoActionInput = {}) =>
    write<PoActionResponse>("/api/purchasing/act", dataset, { action, po, ...extra, lines: extra.lines ?? null,
      date: extra.date ?? null, reference: extra.reference ?? "", note: extra.note ?? "" }),
  /** Firm planned orders into receipts: `ids`, or everything starting within the firm zone; `send` sends the
   * purchase orders it makes at once. */
  firm: (dataset: Dataset, ids: string[], planSha256: string, starts?: Record<string, string>) =>
    write<FirmResponse>("/api/orders/firm", dataset, { ids, plan_sha256: planSha256, starts: starts ?? null }),
  // ---- sign-in and companies kept on the server (Phase I)
  authConfig: () => call<AuthConfig>("/api/auth/config"),
  signUp: (email: string, name: string, password: string) =>
    cookieSignIn("/api/auth/signup", { email, name, password }),
  signIn: (email: string, password: string) =>
    cookieSignIn("/api/auth/signin", { email, password }),
  signOut: () => call<{ ok: boolean }>("/api/auth/signout", { method: "POST" }).finally(forgetCsrf),
  me: () => call<Me>("/api/auth/me"),
  changePassword: (old: string, next: string, code = "") =>
    call<{ ok: boolean }>("/api/auth/password", { method: "POST", body: JSON.stringify({ old, new: next, code }) }),
  /** Move the account to another address (the password, and the app's code with two steps, again). */
  changeEmail: (password: string, email: string, code = "") =>
    call<User>("/api/auth/email", { method: "POST", body: JSON.stringify({ password, email, code }) }),
  /** The second step of signing in: the ticket the password gave and the authenticator app's code. */
  signInSecond: (ticket: string, code: string) => cookieSignIn("/api/auth/signin/second", { ticket, code }),
  twoStep: () => call<TwoStepState>("/api/auth/two-step"),
  twoStepBegin: (password: string) =>
    call<TwoStepKey>("/api/auth/two-step/begin", { method: "POST", body: JSON.stringify({ password }) }),
  twoStepEnable: (code: string) =>
    call<{ codes: string[] }>("/api/auth/two-step/enable", { method: "POST", body: JSON.stringify({ code }) }),
  twoStepDisable: (password: string, code: string) =>
    call<{ ok: boolean }>("/api/auth/two-step/disable", { method: "POST", body: JSON.stringify({ password, code }) }),
  recoveryCodes: (password: string, code: string) =>
    call<{ codes: string[] }>("/api/auth/two-step/recovery", { method: "POST", body: JSON.stringify({ password, code }) }),
  /** Everything the account holds, as one JSON document (the password, and the code, again). */
  exportAccount: (o: { password?: string; code?: string; confirm?: string }) =>
    call<Record<string, unknown>>("/api/auth/account/export", { method: "POST", body: JSON.stringify(o) }),
  deletionPlan: () => call<DeletionPlan>("/api/auth/account/delete"),
  deleteAccount: (o: { password?: string; code?: string; confirm?: string; choices: Record<string, string> }) =>
    call<Deleted>("/api/auth/account/delete", { method: "POST", body: JSON.stringify(o) }).finally(forgetCsrf),
  setTwoStep: (id: string, required: boolean) =>
    call<CompanyMeta>(`/api/companies/${encodeURIComponent(id)}/two-step`, { method: "PUT", body: JSON.stringify({ required }) }),
  companies: () => call<CompanyMeta[]>("/api/companies"),
  createCompany: (dataset: Dataset, note = "") =>
    call<CompanyMeta>("/api/companies", { method: "POST", body: JSON.stringify({ dataset, note }) }),
  company: (id: string) => call<CompanyDoc>(`/api/companies/${encodeURIComponent(id)}`),
  /** Live operation: keep the same id/date/parameters when retrying a lost response. */
  companyCommand: (id: string, command: CompanyCommand) => call<CompanyCommandResult>(
    `/api/companies/${encodeURIComponent(id)}/commands`, { method: "POST", body: JSON.stringify(command) }),
  companyCommandRecord: (id: string, command: string) => call<CompanyCommandRecord>(
    `/api/companies/${encodeURIComponent(id)}/commands?id=${encodeURIComponent(command)}`),
  supplierPaymentFile: (id: string, instruction: string, routing: object) =>
    call<{ filename: string; sha256: string; xml: string }>(
      `/api/companies/${encodeURIComponent(id)}/supplier-payment-instructions/${encodeURIComponent(instruction)}/export`,
      { method: "POST", body: JSON.stringify(routing) }),
  /** Save the working copy, whole (`dataset`) or as what changed since `baseRevision` (`patch`). */
  saveCompany: (id: string, what: { dataset: Dataset } | { patch: Patch }, baseRevision: number, note = "") =>
    call<SaveReport>(`/api/companies/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ ...what, base_revision: baseRevision, note }) }),
  /** Merge the working copy (whole, or a patch on `baseRevision`) with the saves made since. `base` defaults to that
   *  revision as the server keeps it; `choose` says whose version to keep per clash; `preview` saves nothing. */
  mergeCompany: (id: string, o: { base?: Dataset; dataset?: Dataset; patch?: Patch; baseRevision: number; cleanOnly?: boolean;
    choose?: Record<string, "mine" | "theirs">; preview?: boolean }) =>
    call<MergeResult>(`/api/companies/${encodeURIComponent(id)}/merge`, { method: "POST",
      body: JSON.stringify({ base: o.base, dataset: o.dataset, patch: o.patch, base_revision: o.baseRevision, clean_only: !!o.cleanOnly,
        choose: o.choose ?? {}, preview: !!o.preview }) }),
  deleteCompany: (id: string) => call<{ ok: boolean }>(`/api/companies/${encodeURIComponent(id)}`, { method: "DELETE" }),
  companyHistory: (id: string, before?: number) =>
    call<LogRow[]>(`/api/companies/${encodeURIComponent(id)}/history${before ? `?before=${before}` : ""}`),
  companyRevision: (id: string, rev: number) => call<Dataset>(`/api/companies/${encodeURIComponent(id)}/revisions/${rev}`),
  restoreCompany: (id: string, revision: number, baseRevision: number) =>
    call<SaveReport>(`/api/companies/${encodeURIComponent(id)}/restore`, { method: "POST", body: JSON.stringify({ revision, base_revision: baseRevision }) }),
  members: (id: string) => call<Member[]>(`/api/companies/${encodeURIComponent(id)}/members`),
  setMember: (id: string, email: string, role: string, limits?: { places?: string[]; families?: string[] }) =>
    call<Member[]>(`/api/companies/${encodeURIComponent(id)}/members`, { method: "POST", body: JSON.stringify({ email, role, ...limits }) }),
  /** A link for a planner or viewer to set a new password (an owner hands it over). */
  memberResetLink: (id: string, email: string) =>
    call<ResetLink>(`/api/companies/${encodeURIComponent(id)}/members/${encodeURIComponent(email)}/reset`, { method: "POST" }),
  setApproval: (id: string, approval: boolean) =>
    call<CompanyMeta>(`/api/companies/${encodeURIComponent(id)}/approval`, { method: "PUT", body: JSON.stringify({ approval }) }),
  heldChanges: (id: string, status = "pending") => call<HeldChange[]>(`/api/companies/${encodeURIComponent(id)}/held?status=${status}`),
  decideHeld: (id: string, rid: number, decision: "approve" | "reject" | "withdraw", note = "") =>
    call<SaveReport>(`/api/companies/${encodeURIComponent(id)}/held/${rid}`, { method: "POST", body: JSON.stringify({ decision, note }) }),
  /** Change documents: every field changed, newest first; `q` finds records by (part of) their key. */
  changes: (id: string, q = "", list = "", before?: number) =>
    call<FieldChangeRow[]>(`/api/companies/${encodeURIComponent(id)}/changes?q=${encodeURIComponent(q)}&list=${encodeURIComponent(list)}${before ? `&before=${before}` : ""}`),
  resetRequest: (email: string) => call<{ ok: boolean; mail: boolean }>("/api/auth/reset/request", { method: "POST", body: JSON.stringify({ email }) }),
  resetPassword: (token: string, password: string, code = "") => cookieSignIn("/api/auth/reset", { token, password, code }),
  /** Once: swap a session token this browser kept in its storage (before roadmap D) for the HttpOnly cookie. */
  adopt: (token: string) => call<Session>("/api/auth/adopt", { method: "POST", headers: { "X-SCP-Session": "cookie", Authorization: `Bearer ${token}` } })
    .then((s) => { setCsrf((s as Session & { csrf?: string | null }).csrf); return s; }),
  /** Join a company invited to: with the invitation's link, or by its id once the address is verified (CV-C01). */
  acceptInvite: (o: { token?: string; company?: string }) =>
    call<CompanyMeta>("/api/auth/invites/accept", { method: "POST", body: JSON.stringify({ token: o.token ?? "", company: o.company ?? "" }) }),
  /** Mail a link that confirms the account's address (mail: false when the server sends none). */
  requestEmailCheck: () => call<{ ok: boolean; mail: boolean }>("/api/auth/email/request", { method: "POST" }),
  verifyEmail: (token: string) => call<User>("/api/auth/email/verify", { method: "POST", body: JSON.stringify({ token }) }),
  /** Begin binding the company's sign-on to the signed-in account: the address to open. */
  ssoLink: () => call<{ url: string }>("/api/auth/sso/link", { method: "POST" }),
  removeMember: (id: string, email: string) =>
    call<Member[]>(`/api/companies/${encodeURIComponent(id)}/members/${encodeURIComponent(email)}`, { method: "DELETE" }),

  // Phase Q: keys for other systems, scheduled imports, the message log, e-mail from the server
  keys: (id: string) => call<ApiKey[]>(`${co(id)}/keys`),
  makeKey: (id: string, name: string, role: "planner" | "viewer") =>
    call<ApiKey>(`${co(id)}/keys`, { method: "POST", body: JSON.stringify({ name, role }) }),
  revokeKey: (id: string, kid: string) => call<ApiKey[]>(`${co(id)}/keys/${encodeURIComponent(kid)}`, { method: "DELETE" }),
  /** Supplier portal links of a company kept on the server (Enterprise 7.2); a new one carries its secret once. */
  portalLinks: (id: string) => call<PortalLink[]>(`${co(id)}/portal-links`),
  makePortalLink: (id: string, supplier: string, days?: number) =>
    call<PortalLink>(`${co(id)}/portal-links`, { method: "POST", body: JSON.stringify({ supplier, ...(days ? { days } : {}) }) }),
  revokePortalLink: (id: string, lid: string) =>
    call<PortalLink[]>(`${co(id)}/portal-links/${encodeURIComponent(lid)}`, { method: "DELETE" }),
  imports: (id: string) => call<ImportJobs>(`${co(id)}/imports`),
  saveImport: (id: string, job: JobInput, jid?: string) =>
    call<ImportJobs>(`${co(id)}/imports${jid ? `/${encodeURIComponent(jid)}` : ""}`, { method: jid ? "PUT" : "POST", body: JSON.stringify(job) }),
  removeImport: (id: string, jid: string) => call<ImportJobs>(`${co(id)}/imports/${encodeURIComponent(jid)}`, { method: "DELETE" }),
  runImport: (id: string, jid: string) => call<MessageRow[]>(`${co(id)}/imports/${encodeURIComponent(jid)}/run`, { method: "POST" }, RUN_TIMEOUT_MS),
  tryImport: (id: string, body: TryInput) => call<Tried>(`${co(id)}/imports/try`, { method: "POST", body: JSON.stringify(body) }, RUN_TIMEOUT_MS),
  dryRunImport: (id: string, jid: string) => call<Tried>(`${co(id)}/imports/${encodeURIComponent(jid)}/dry-run`, { method: "POST" }, RUN_TIMEOUT_MS),
  messages: (id: string, o: { kind?: string; status?: string; before?: number } = {}) =>
    call<MessageRow[]>(`${co(id)}/messages?kind=${encodeURIComponent(o.kind ?? "")}&status=${encodeURIComponent(o.status ?? "")}${o.before ? `&before=${o.before}` : ""}`),
  mailSetup: (id: string) => call<MailSetup>(`${co(id)}/mail`),
  sendMail: (id: string, m: MailInput) => call<MailRow>(`${co(id)}/mail`, { method: "POST", body: JSON.stringify(m) }),
  mailSent: (id: string, ref = "") => call<MailRow[]>(`${co(id)}/mail/sent?ref=${encodeURIComponent(ref)}`),
  setReminders: (id: string, r: ReminderSettings) => call<MailSetup>(`${co(id)}/mail/reminders`, { method: "PUT", body: JSON.stringify(r) }),
  remindNow: (id: string) => call<MailRow[]>(`${co(id)}/mail/reminders/send`, { method: "POST" }),

  versions: () => call<VersionMeta[]>("/api/versions"),
  version: (id: string) => call<VersionDoc>(`/api/versions/${encodeURIComponent(id)}`),
  saveBase: (dataset: Dataset, name: string, note = "") =>
    call<VersionMeta>("/api/versions", { method: "POST", body: JSON.stringify({ dataset, name, note }) }),
  saveVersion: (id: string, dataset: Dataset, sha256: string) =>
    call<VersionMeta>(`/api/versions/${encodeURIComponent(id)}`, {
      method: "PUT", headers: { "If-Match": JSON.stringify(sha256) }, body: JSON.stringify(dataset),
    }),
  branch: (id: string, name: string, note = "") =>
    call<VersionMeta>(`/api/versions/${encodeURIComponent(id)}/branch`, { method: "POST", body: JSON.stringify({ name, note }) }),
  discard: (id: string, sha256: string) => call<VersionMeta>(`/api/versions/${encodeURIComponent(id)}/discard`, {
    method: "POST", headers: { "If-Match": JSON.stringify(sha256) },
  }),
  promote: (id: string, sha256: string) =>
    call<VersionMeta>(`/api/versions/${encodeURIComponent(id)}/promote`, {
      method: "POST", headers: { "If-Match": JSON.stringify(sha256) }, body: "{}",
    }),
  previewPublication: (company: string, id: string, sha256: string) =>
    call<PublicationPreview>(`${co(company)}/scenarios/${encodeURIComponent(id)}/publication-preview`, {
      method: "POST", headers: { "If-Match": JSON.stringify(sha256) },
    }),
  publishScenario: (company: string, id: string, sha256: string, preview: PublicationPreview) =>
    call<CompanyCommandResult>(`${co(company)}/scenarios/${encodeURIComponent(id)}/publish`, {
      method: "POST", headers: { "If-Match": JSON.stringify(sha256) },
      body: JSON.stringify({ base_revision: preview.base_revision, plan_sha256: preview.plan_sha256 }),
    }),
  compareVersions: (a: string, b: string) => call<Comparison>(`/api/versions/${encodeURIComponent(a)}/compare/${encodeURIComponent(b)}`).then(done("whatif")),
  /** The monthly S&OP cycle (enterprise 4.1): its steps are signed in order, each freezing the company. */
  cycles: () => call<CycleSummary[]>("/api/sop/cycles"),
  cycle: (id: string) => call<Cycle>(`/api/sop/cycles/${encodeURIComponent(id)}`),
  newCycle: (month: string) => call<Cycle>("/api/sop/cycles", { method: "POST", body: JSON.stringify({ month }) }),
  dropCycle: (id: string) => call<CycleSummary[]>(`/api/sop/cycles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  stepOwner: (id: string, step: string, owner: string) =>
    call<Cycle>(`/api/sop/cycles/${encodeURIComponent(id)}/steps/${step}/owner`, { method: "PUT", body: JSON.stringify({ owner }) }),
  signStep: (id: string, step: string, ds: Dataset, note: string) =>
    withDataset<Cycle>(`/api/sop/cycles/${encodeURIComponent(id)}/steps/${step}/sign`, ds, { note }),
  reopenStep: (id: string, step: string, note: string) =>
    call<Cycle>(`/api/sop/cycles/${encodeURIComponent(id)}/steps/${step}/reopen`, { method: "POST", body: JSON.stringify({ note }) }),
  cycleFigures: (ds: Dataset, step: string) => withDataset<CycleFigures>("/api/sop/figures", ds, { step }),
  /** Roadmap H: example cases (fictional teaching datasets) with their brief and ready-made what-if scenarios. */
  cases: () => call<CaseInfo[]>("/api/cases"),
  /** Roadmap E: plan 2–4 scenarios from one base (chips) and compare them side by side. */
  /** Keep a what-if scenario as a stored scenario of the working copy's version (stored as a base first when it has none). */
  keepWhatIf: (base: Dataset, label: string, chips: WhatIfChip[], parent: string | null, baseName = "") =>
    call<KeepResult>("/api/whatif/keep", { method: "POST", body: JSON.stringify({ base: clean(base), label, chips, parent, base_name: baseName }) }),
  whatif: (base: Dataset, scenarios: { label: string; chips: WhatIfChip[]; version?: string | null }[]) =>
    call<WhatIfResult>("/api/whatif", { method: "POST", body: JSON.stringify({ base: clean(base), scenarios }) }).then(done("whatif")),
  sweep: (base: Dataset, chip: WhatIfChip, values: number[]) =>
    call<SweepResult>("/api/whatif/sweep", { method: "POST", body: JSON.stringify({ base: clean(base), chip, values }) }).then(done("whatif")),
  compare: (a: Dataset, b: Dataset, labelA: string, labelB: string) =>
    call<Comparison>("/api/compare", { method: "POST", body: JSON.stringify({ a: clean(a), b: clean(b), label_a: labelA, label_b: labelB }) }).then(done("whatif")),
  finance: (ds: Dataset) => planPost<FinanceResult>("/api/finance", ds),
  tower: (ds: Dataset) => planPost<TowerResult>("/api/tower", ds),
  /** Try an inbox item's action on a copy of the company: money at risk before and after, and the edits (nothing kept). */
  towerFix: (ds: Dataset, key: string) => withDataset<FixResult>("/api/tower/fix", ds, { key }),
  /** Safety stock needed at each service level, calculated by the engine for each one. */
  inventoryFrontier: (ds: Dataset) => withDataset<{ points: FrontierPoint[]; currency: string }>("/api/inventory/frontier", ds),
  /** The most costly problems with every fix that can be tried, each planned again on a copy. */
  towerCompare: (ds: Dataset) => withDataset<FixComparison>("/api/tower/compare", ds),
  /** Ask the plan (enterprise plan 5.2): a question in plain words, answered from the plan with the records cited. */
  ask: (ds: Dataset, question: string) => withDataset<AskAnswer>("/api/ask", ds, { question }),
  /** Assign (owner "" = back to the rules), acknowledge / resolve / reopen, or annotate a worklist item. */
  towerItem: (id: string, patch: { owner?: string; status?: "open" | "acknowledged" | "resolved"; note?: string }) =>
    call<Pick<WorkItem, "id" | "status" | "note" | "resolved_on" | "owner" | "owner_source">>(`/api/tower/items/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify(patch) }),
  towerHistory: (id: string) => call<WorkItemEntry[]>(`/api/tower/items/${encodeURIComponent(id)}/history`),
  forecastModels: () => call<ForecastModels>("/api/forecast/models"),
  forecast: (ds: Dataset) => planPost<ForecastResult>("/api/forecast", ds),
  /** Forecast value add: each layer of the kept forecasts against the sales of the periods that have sold. */
  valueAdd: (ds: Dataset) => planPost<ValueAdd>("/api/forecast/value-add", ds),
  demandSensing: (ds: Dataset, config?: Record<string, unknown>) =>
    withDataset<unknown>("/api/demand/sensing", ds, { config }),
  demandCausal: (ds: Dataset, config?: Record<string, unknown>) =>
    withDataset<unknown>("/api/demand/causal", ds, { config }),
  demandHierarchy: (ds: Dataset, config?: Record<string, unknown>) =>
    withDataset<unknown>("/api/demand/hierarchy", ds, { config }),
  strategyAdvice: (ds: Dataset) => planPost<StrategyAdvisor>("/api/plan/strategy-advice", ds),
  release: (dataset: Dataset, keys?: string[]) =>
    write<ReleaseResponse>("/api/forecast/release", dataset, { keys: keys ?? null }),
  /** Proof: end-to-end scenarios with hand-derived answers, run against an isolated in-memory store. */
  scenarios: () => call<ScenarioInfo[]>("/api/scenarios"),
  scenarioDataset: (id: string) => call<Dataset>(`/api/scenarios/${encodeURIComponent(id)}/dataset`),
  runScenario: (id: string) => call<ScenarioReport>(`/api/scenarios/${encodeURIComponent(id)}/run`, { method: "POST" }, RUN_TIMEOUT_MS),
};

// Minimal JSON-schema shape used by the form generator.
export interface JsonSchemaNode {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: (string | number)[];
  $ref?: string;
  anyOf?: JsonSchemaNode[];
  items?: JsonSchemaNode;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: JsonSchemaNode | boolean;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  "x-unit"?: string;
  "x-ref"?: string;
  "x-multiline"?: boolean;
}

export interface JsonSchema extends JsonSchemaNode {
  $defs: Record<string, JsonSchemaNode>;
}

// Section 5A — Quality Management (QM) Client Contracts
export interface QmCharacteristicClient {
  code: string;
  name: string;
  spec: string;
  measured?: string;
  result: "pending" | "pass" | "fail";
}

export interface QmLotClient {
  id: string;
  created_on: string;
  origin: "purchase_receipt" | "production_receipt" | "stock_audit" | "customer_return";
  order_ref?: string | null;
  counterparty?: string | null;
  location: string;
  location_name: string;
  product: string;
  product_name: string;
  batch?: string | null;
  lot_qty: number;
  remaining_qty: number;
  passed_qty: number;
  rework_qty: number;
  scrapped_qty: number;
  returned_qty: number;
  status: "open" | "partial" | "closed";
  inspector?: string;
  defect_code?: string;
  unit_cost: number;
  qa_value: number;
  characteristics: QmCharacteristicClient[];
  decisions: {
    date: string;
    inspector: string;
    pass_qty: number;
    rework_qty: number;
    scrap_qty: number;
    return_qty: number;
    defect_code?: string;
    rework_order_id?: string | null;
    note?: string;
  }[];
  note?: string;
}

export interface QmViewClient {
  as_of: string;
  currency: string;
  kpis: {
    open_lots: number;
    closed_lots: number;
    units_in_qa: number;
    qa_value: number;
    blocked_rework_units: number;
    first_pass_yield_pct: number | null;
    scrap_rate_pct: number | null;
    total_inspected_units: number;
  };
  lots: QmLotClient[];
  defect_pareto: { code: string; qty: number; lots: number; share_pct: number }[];
  inspect_enabled_products: string[];
}

export interface QmActionClientResult {
  ok: boolean;
  message: string;
  lot: QmLotClient | null;
  rework_order_id?: string | null;
  movements: string[];
  dataset: Dataset;
  view: QmViewClient;
}

// Section 5B — Configurable Product Variants (Super-BOM) Client Contracts
export interface VariantOptionChoiceClient {
  id: string;
  code: string;
  label: string;
  description: string;
  price_delta: number;
  cost_delta: number;
  lead_time_delta_days: number;
  bom_scale?: number;
}

export interface VariantModelClient {
  id: string;
  base_product: string;
  base_product_name: string;
  plant_location: string;
  plant_name: string;
  description: string;
  base_price: number;
  base_cost: number;
  base_lead_time_days: number;
  option_groups: {
    id: string;
    label: string;
    choices: VariantOptionChoiceClient[];
  }[];
  inferred?: boolean;
}

export interface VariantConfigClientResult {
  ok: boolean;
  model_id: string;
  variant_sku: string;
  variant_name: string;
  plant_location: string;
  qty: number;
  unit_cost: number;
  unit_price: number;
  total_cost: number;
  total_price: number;
  gross_margin_pct: number;
  lead_time_days: number;
  promised_date: string;
  bom_lines: {
    product: string;
    product_name: string;
    qty_per_unit: number;
    required_qty: number;
    on_hand: number;
    shortage_qty: number;
    unit_cost: number;
    ext_cost: number;
    source: "base_bom" | "variant_option";
    status: "ready" | "short";
  }[];
  all_components_ready: boolean;
  short_components: number;
  selected_summary: string;
}

export interface VariantsViewClient {
  as_of: string;
  currency: string;
  models: VariantModelClient[];
  customers: { id: string; name: string }[];
  booked_variants: {
    order_id: string;
    product: string;
    product_name: string;
    customer: string;
    qty: number;
    due_date: string;
    price: number;
  }[];
}

export interface CommitVariantClientResult {
  ok: boolean;
  message: string;
  order_id: string | null;
  variant_sku: string | null;
  config: VariantConfigClientResult | null;
  dataset: Dataset;
  view: VariantsViewClient;
}

// 100x Multi-Vertical Intelligence Hub Client Contracts
export type VerticalIdClient =
  | "omnichannel"
  | "working_capital"
  | "expiry_rma"
  | "spares_mro"
  | "batch_carbon"
  | "supplier_scorecard";

export interface VerticalsHubClient {
  ok: true;
  currency: string;
  as_of: string;
  recommended_vertical: VerticalIdClient;
  recommended_reason: string;
  omnichannel: {
    summary: {
      total_revenue: number;
      blended_margin_pct: number;
      stockout_risk_value: number;
      avg_rto_pct: number;
      active_channels: number;
      promo_event_count: number;
    };
    channels: {
      channel: string; order_lines: number; units: number; revenue: number; cogs: number;
      contribution_margin_pct: number; stockout_risk_value: number; rto_return_pct: number; share_pct: number;
    }[];
    skus: {
      product: string; product_name: string; on_hand: number; weekly_demand: number; days_cover: number;
      promo_weeks: number; revenue_at_risk: number; status: "Healthy" | "Stockout Risk" | "Overstocked";
    }[];
  };
  working_capital: {
    summary: {
      dio_days: number; dso_days: number; dpo_days: number; ccc_days: number; inventory_turns: number;
      total_inventory_value: number; open_receivables: number; open_payables: number; excess_cash_release: number;
    };
    aging: { bucket: string; count: number; amount: number; share_pct: number }[];
    slow_stock: {
      location: string; location_name: string; product: string; product_name: string;
      on_hand: number; days_cover: number; inventory_value: number; excess_value: number; recommended_action: string;
    }[];
  };
  expiry_rma: {
    expiry_summary: {
      tracked_batches: number; expired_qty: number; expired_value: number; critical_14d_qty: number;
      critical_14d_value: number; watch_45d_qty: number; watch_45d_value: number;
      healthy_qty: number; healthy_value: number; total_at_risk_value: number;
    };
    batches: {
      batch_id: string; product: string; product_name: string; location: string; location_name: string;
      qty: number; unit_value: number; value_at_risk: number; expires_on: string; days_remaining: number;
      bucket: "expired" | "critical_14d" | "watch_45d" | "healthy"; recommended_action: string;
    }[];
    rma_summary: {
      total_rma_lines: number; total_rma_units: number; gross_rma_value: number;
      recoverable_value: number; recovery_rate: number;
      by_disposition: Record<string, { count: number; units: number; value: number }>;
    };
    rmas: {
      id: string; date: string; product: string; product_name: string; location: string; location_name: string;
      qty: number; value: number; reason: string; disposition: string; recovery_value: number;
    }[];
  };
  spares_mro: {
    summary: {
      tracked_skus: number; lumpy_or_intermittent: number; critical_shortfalls: number;
      total_downtime_exposure: number; fill_readiness_pct: number;
      pattern_counts: Record<"Smooth" | "Erratic" | "Intermittent" | "Lumpy", number>;
    };
    skus: {
      product: string; product_name: string; adi: number; cv2: number;
      pattern: "Smooth" | "Erratic" | "Intermittent" | "Lumpy";
      criticality: "A-Critical" | "B-Essential" | "C-Standard";
      on_hand: number; recommended_buffer: number; buffer_gap: number;
      unit_cost: number; downtime_risk_cost: number; recommended_policy: string;
    }[];
  };
  batch_carbon: {
    available_targets: { id: string; label: string }[];
    recall: {
      query: string; matched_product: string; matched_product_name: string; matched_batch: string | null;
      upstream_suppliers: { supplier_id: string; supplier_name: string; component: string; lead_days: number }[];
      production_orders: { order_id: string; plant: string; date: string; qty: number }[];
      warehouse_stock: { location: string; location_name: string; batch: string; qty: number; expires_on: string | null }[];
      downstream_customers: { customer_id: string; customer_name: string; order_id: string; date: string; qty: number }[];
      total_affected_units: number; containment_value: number;
    };
    carbon: {
      total_co2_kg: number; scope3_transport_kg: number; scope12_plant_kg: number; modal_shift_saving_kg: number;
      by_mode: { mode: string; co2_kg: number; share_pct: number }[];
      lanes: {
        lane_id: string; origin: string; destination: string; mode: string; estimated_units: number;
        co2_kg_per_unit: number; total_co2_kg: number; share_pct: number; abatement_opportunity_kg: number;
      }[];
    };
  };
  supplier_scorecard: {
    summary: {
      supplier_count: number; avg_composite_score: number; avg_otif: number;
      single_sourced_skus: number; open_capa_count: number; watchlist_or_critical: number; total_annualized_spend: number;
    };
    suppliers: {
      supplier_id: string; supplier_name: string; region: string; active_skus: number; single_sourced_skus: number;
      po_count: number; total_spend: number; avg_lead_time_days: number; otif_rate: number; defect_ppm: number;
      quality_score: number; esg_score: number; composite_score: number;
      tier: "Strategic A" | "Preferred B" | "Watchlist C" | "Critical D"; open_capas: string[];
    }[];
  };
}

