// The client owns the planning dataset (one JSON document). Every edit goes through `update`,
// which bumps the revision, records undo history, persists locally, and schedules a
// re-validation against the engine. Every engine run (forecast, plan, …) remembers the revision it
// was computed on, so the UI can show "stale" the moment any input it reads changes — the legacy STALE
// cascade, done by construction: every result reads the whole dataset except the parts only the shop floor
// schedule reads (its settings and the changeover matrix), which leave the other results fresh.
import { useEffect, useState, useSyncExternalStore } from "react";
import { api, ApiError, COOKIE_SESSION, cookieSession, SchemaRejected, setAuth, setDataRef, setPlanningView, setWriteGuard, type DataRef } from "../api/client";
import { collab } from "../lib/realtime";
import { makePatch, patchIsSmall, type Patch } from "../lib/patch";
import { leavingScreen } from "../lib/router";
import { postedProblem, pastMoves, withStamps } from "../../../../server/engine/posted";
import { orderAfterAll, type LeftOrder } from "../../../../server/company/leftOut";
import { keepSteps, stepsFor } from "./undoStore";
import { dropCopiesOf, shelve } from "./shelf";
import { capturePlanMetrics, computeImpactDelta, type ImpactDelta, type PlanMetricsSnapshot } from "../lib/impact";
import { clearBankDetails } from "../lib/msmeModel";
import type { CompanyCommand, CompanyDoc, CompanyMeta, PlanTrace, User, ActualsView, PurchasingView, SalesView, Dataset, FinanceResult, TowerResult, ForecastResult, InventoryResult, NetworkView, PlanResult, PromiseResult, ScheduleResult, SopResult, SchemaError, ValidationResult } from "../api/types";

export interface RunResults {
  forecast: ForecastResult;
  inventory: InventoryResult;
  sop: SopResult;
  plan: PlanResult;
  schedule: ScheduleResult;
  promise: PromiseResult;
  actuals: ActualsView;
  purchasing: PurchasingView;
  sales: SalesView;
  finance: FinanceResult;
  tower: TowerResult;
}
export type RunKey = keyof RunResults;

export interface Run<T> {
  data: T | null;
  revision: number | null;   // dataset revision the result was computed on
  running: boolean;
  error: string | null;
  at: string | null;         // wall-clock time of the last successful run
  on?: Dataset | null;       // the working copy it was computed on (a trace of the plan asks about that data)
}

/** The stored version the working copy was opened from or last saved to (P8). */
export interface WorkingVersion {
  id: string;
  name: string;
  kind: string;          // base | scenario
  status: string;
  sha256?: string;       // older browser caches can predate the reviewed fingerprint
  savedRevision: number; // working-copy revision that equals the stored content
}

/** The company, account, version and revision an asynchronous action started from (even with no dataset). */
export interface WorkingContext {
  epoch: number;
  revision: number;
  version: WorkingVersion | null;
  company: string | null;
  session: string | null;
}

export interface WorkingSnapshot extends WorkingContext {
  dataset: Dataset;
}

/** Signed in to the server (Phase I). Roadmap D: `token` is a marker ("cookie:…", no secret: the session itself is
 *  in an HttpOnly cookie); a real token here was kept before the change and is swapped for the cookie once. */
export interface Session {
  token: string; user: User;
  /** The server no longer knows this sign-in: what is open stays, and signing in again saves it. */
  ended?: boolean;
}

/** The company kept on the server that the working copy belongs to. `live`: the working copy is the company's
 *  data and is saved to it as you go; not live: a plan version of the company is open instead (saved in Versions). */
export interface OpenCompany {
  id: string;
  name: string;
  role: string;           // owner | planner | viewer
  revision: number;       // the server revision the working copy is based on
  savedRevision: number;  // working-copy revision that equals the server's content
  live: boolean;
  approval?: boolean;     // master-data changes wait for a second person's approval
  pending?: number;       // changes waiting for approval
  places?: string[];      // this person's rights are limited to these places (empty: all)
  families?: string[];    // … and these product groups
  sent?: string[];        // the numbers of the saves there was no answer to yet
  leftOut?: { by: string; orders: LeftOrder[] };   // this person's orders that a merge left out: somebody had ordered the goods first
}

/** What a merge left out, with what it left out before and nobody has answered yet. */
const leftOut = (c: OpenCompany | null, r: { report: { left_out?: unknown[] }; merged_with: string }): Pick<OpenCompany, "leftOut"> => {
  const known = new Map([...(c?.leftOut?.orders ?? []), ...((r.report.left_out ?? []) as LeftOrder[])].map((l) => [JSON.stringify(l.line), l]));
  return known.size ? { leftOut: { by: r.merged_with === "you" ? "You" : r.merged_with || "Someone", orders: [...known.values()] } } : {};
};

/** What the company's meta says about approval and one's own limits. */
const fromMeta = (m: Partial<Pick<CompanyMeta, "approval" | "pending" | "places" | "families">>) =>
  ({ approval: !!m.approval, pending: m.pending ?? 0, places: m.places ?? [], families: m.families ?? [] });

const sameList = (a?: string[], b?: string[]) => {
  const x = a ?? [], y = b ?? [];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/** Fast structural equality avoiding full-collection JSON.stringify allocations on large datasets. */
function deepEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > 32 || typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    const xb = b as unknown[];
    if (a.length !== xb.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], xb[i], depth + 1)) return false;
    return true;
  }
  const oa = a as Record<string, unknown>, ob = b as Record<string, unknown>;
  const ka = Object.keys(oa), kb = Object.keys(ob);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(ob, k) || !deepEqual(oa[k], ob[k], depth + 1)) return false;
  }
  return true;
}

/** Where saving stands. "local": no server company, the working copy is kept in this browser only. */
export interface SaveState {
  status: "local" | "pending" | "saving" | "saved" | "failed" | "conflict" | "readonly";
  at: string | null;          // time of the last save
  error: string | null;
  /** Someone else saved after the working copy's revision: who, when, which revision. */
  conflict: { by: string; at: string; revision: number; cannot?: string } | null;   // `cannot`: why the two can't be merged
  /** A newer save by someone else was seen while nothing here was unsaved. */
  newer: { by: string; at: string; revision: number } | null;
  /** This browser could not keep the working copy (storage full or blocked). */
  localError: string | null;
  /** A viewer tried to change something (time of the last try, to show the notice). */
  refused: number;
  /** Why the last edit was not taken, when it is not for being a viewer: posted documents stay as they are. */
  refusedWhy?: string | null;
  /** A colleague's save was merged in on its own (nothing both changed): what the merge did, in plain words. */
  merged?: string | null;
  /** The latest change was not saved: it waits for a second person. */
  waiting?: string | null;
}

export interface State {
  session: Session | null;
  company: OpenCompany | null;
  /** Whose kept copy of a company on the server the working copy is (their user id): it stays theirs once opened. */
  copyOf: string | null;
  save: SaveState;
  dataset: Dataset | null;
  version: WorkingVersion | null;
  revision: number;
  touched: Record<string, number>;   // part of the dataset → the revision it last changed at (see isStale)
  validation: ValidationResult | null;
  schemaErrors: SchemaError[];
  network: NetworkView | null;
  runs: { [K in RunKey]: Run<RunResults[K]> };
  checking: boolean;
  engineError: string | null;
  canUndo: boolean;
  canRedo: boolean;
  /** The screen the next undo (redo) would change, when it is another screen than this one (it is then disabled). */
  undoElsewhere: string | null;
  redoElsewhere: string | null;
  /** "Plan everything" in progress: which step of how many, and what it is doing now. */
  planning: { done: number; of: number; label: string; since: number } | null;   // since: when this step began (ms)
  /** Cross-module before/after impact delta computed after an edit + recalculation. */
  impact: ImpactDelta | null;
}

/** What "Plan everything" calculates, in order. Every step only reads the dataset; none changes it. */
export const PLAN_STEPS: { key: RunKey; label: string }[] = [
  { key: "forecast", label: "Forecasting demand" },
  { key: "plan", label: "Planning supply" },
  { key: "promise", label: "Checking customer orders" },
  { key: "inventory", label: "Sizing safety stock" },
  { key: "sop", label: "Balancing capacity" },
  { key: "schedule", label: "Sequencing the shop floor" },
  { key: "purchasing", label: "Listing what to buy" },
  { key: "sales", label: "Listing what to deliver and bill" },
  { key: "actuals", label: "Reading actuals" },
  { key: "finance", label: "Costing the plan" },
  { key: "tower", label: "Measuring performance" },
];

const RUNNERS: { [K in RunKey]: (ds: Dataset) => Promise<RunResults[K]> } = {
  forecast: api.forecast,
  inventory: api.inventory,
  sop: api.sop,
  plan: api.plan,
  schedule: (ds) => api.schedule(ds),
  promise: api.promise,
  actuals: (ds) => api.actuals(ds),
  purchasing: api.purchasing,
  sales: api.sales,
  finance: api.finance,
  tower: api.tower,
};

const STORAGE_KEY = "scp.dataset.v1";
const VERSION_KEY = "scp.version.v1";
const SESSION_KEY = "scp.session.v1";
const OWNER_KEY = "scp.dataset.of.v1";   // the company the kept data belongs to
const MADE_OF_KEY = "scp.dataset.made_of.v1", OWN_COPY_KEY = "scp.dataset.own.v1";   // see keepOverReload
const PERSON_KEY = "scp.dataset.person.v1";   // the person whose kept copy the kept data is
const COMPANY_KEY = "scp.company.v1";
const BASE_KEY = "scp.company.base.v2";   // the save the working copy was made from, and its revision: saves send what
                                          // changed since it, and a merge after a conflict needs it
const SAVE_DELAY = 1200;       // save this long after the last change
const RETRY_DELAY = 15_000;    // try a failed save again after this
const CHECK_EVERY = 60_000;    // look for a colleague's newer save this often
const HISTORY = 100;

/** Records in a working copy beyond which this browser keeps no copy of a company the server keeps (Phase S): its
 *  storage holds a few megabytes, a large company is tens, and trying costs seconds on every change. */
const LOCAL_ROWS = 50_000;
export const rowsOf = (ds: Dataset) => Object.values(ds as unknown as Record<string, unknown>)
  .reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);

const emptyRun = <T>(): Run<T> => ({ data: null, revision: null, running: false, error: null, at: null });
const emptyRuns = (): State["runs"] => ({ forecast: emptyRun(), inventory: emptyRun(), sop: emptyRun(), plan: emptyRun(), schedule: emptyRun(), promise: emptyRun(), actuals: emptyRun(), purchasing: emptyRun(), sales: emptyRun(), finance: emptyRun(), tower: emptyRun() });

const localSave = (): SaveState => ({ status: "local", at: null, error: null, conflict: null, newer: null, localError: null, refused: 0 });

let state: State = {
  session: null, company: null, copyOf: null, save: localSave(),
  dataset: null, version: null, revision: 0, touched: {}, validation: null, schemaErrors: [], network: null, runs: emptyRuns(),
  checking: false, engineError: null, canUndo: false, canRedo: false, undoElsewhere: null, redoElsewhere: null, planning: null, impact: null,
};
let lastPlanSnapshot: { epoch: number; snap: PlanMetricsSnapshot } | null = null;
let pendingEditParts: string[] = [];
const listeners = new Set<() => void>();
const past: Dataset[] = [];
const future: Dataset[] = [];
// QA (Undo/Redo spans screens): each step remembers the screen it was made on, and Undo/Redo act only on a step of the
// screen in view, so a press on one screen never silently brings back a deletion made on another
const pastWhere: string[] = [];
const futureWhere: string[] = [];
const WHERE_KEY = "scp.undo.where";

/** The screen in view: the first part of the route ("data", "tower", "demand"); "" before any. */
export function screen(): string {
  const left = leavingScreen();          // a field blurred by Back/Forward/a link: its edit is the screen it was on
  if (left !== null) return left;
  return (typeof window === "undefined" ? "" : window.location.hash.replace(/^#\/?/, "").split("/")[0]) || "home";
}

function keepWhere() {
  try { localStorage.setItem(WHERE_KEY, JSON.stringify({ past: pastWhere, future: futureWhere })); } catch { /* full */ }
}

function sameScreen(where: string | undefined): boolean {
  return !where || where === screen();          // "" (a step kept before this) is any screen's
}
let timer: ReturnType<typeof setTimeout> | undefined;
/** Revision the last data check answered for (validation and set-aside records are current at it). */
let checkedRevision = -1;
/** Unfinished records the last data check set aside, by collection, as their JSON text: matched by content, so
 *  an edit elsewhere (which shifts row positions) never un-sets or wrongly sets aside a record. */
let setAside: Map<string, Set<string>> = new Map();
/** Counts datasets replaced whole (a company opened, a file or version loaded, closed): a result asked for before
 *  belongs to the data that was there, and is dropped when it arrives; a "Plan everything" of it stops. */
let loadEpoch = 0;
let planningEpoch = -1;
let planningRevision = -1;
let planQueued = false;
let companyOwner: string | null = null;
const runRequests: Partial<Record<RunKey, number>> = {};

type Coll = Record<string, unknown[] | undefined>;

setPlanningView((ds) => {
  if (!setAside.size) return { clean: ds, restore: (x) => x };
  const clean = { ...ds } as unknown as Coll;
  const dropped: [string, unknown[]][] = [];
  for (const [coll, texts] of setAside) {
    const list = clean[coll];
    if (!list) continue;
    const out = list.filter((r) => !texts.has(JSON.stringify(r)));
    if (out.length !== list.length) {
      dropped.push([coll, list.filter((r) => texts.has(JSON.stringify(r)))]);
      clean[coll] = out;
    }
  }
  return {
    clean: clean as unknown as Dataset,
    restore: (next, only) => {
      const put = only ? dropped.filter(([coll]) => only.includes(coll)) : dropped;
      if (!put.length) return next;
      const back = { ...next } as unknown as Coll;
      for (const [coll, recs] of put) back[coll] = [...(back[coll] ?? []), ...recs];
      return back as unknown as Dataset;
    },
  };
});

/** True while the undo steps kept for the reloaded working copy are read back (nothing is kept over them meanwhile). */
let restoringSteps = false;

// REFRESH-01/02: results a reload must not lose. The forecast (the workbench and consensus tabs exist only with it) and
// the performance measures (the rail's count of measures off target) are calculated again after a reload when they had
// been calculated before it; the other results recalculate when their page opens (useFreshResult) or with Plan everything.
const CALCULATED_KEY = "scp.calculated.v1";
const AFTER_RELOAD: readonly RunKey[] = ["forecast", "tower"];
let pendingCalc = new Set<RunKey>();   // asked for again after the reload, not back yet
let pendingEpoch = -1;
let calculatedKept: string | null = null;
function keepCalculated() {
  if (pendingEpoch !== loadEpoch) pendingCalc = new Set();   // another company was opened since: its results are its own
  const had = AFTER_RELOAD.filter((k) => state.runs[k].data !== null || state.runs[k].running || pendingCalc.has(k));
  const v = JSON.stringify(had);
  if (v === calculatedKept) return;
  calculatedKept = v;
  try { if (had.length) localStorage.setItem(CALCULATED_KEY, v); else localStorage.removeItem(CALCULATED_KEY); } catch { /* full */ }
}

function set(patch: Partial<State>) {
  while (pastWhere.length < past.length) pastWhere.unshift("");
  while (pastWhere.length > past.length) pastWhere.shift();
  while (futureWhere.length < future.length) futureWhere.unshift("");
  while (futureWhere.length > future.length) futureWhere.shift();
  const u = pastWhere[pastWhere.length - 1], r = futureWhere[futureWhere.length - 1];
  state = { ...state, ...patch,
    canUndo: past.length > 0 && sameScreen(u), canRedo: future.length > 0 && sameScreen(r),
    undoElsewhere: past.length > 0 && !sameScreen(u) ? u : null,
    redoElsewhere: future.length > 0 && !sameScreen(r) ? r : null };
  // not while a reload reads its undo steps back: the screens kept for them would be overwritten by the empty lists
  // of the moment before they are back (UNDO-04: after a reload every step counted as every screen's)
  if (!restoringSteps) keepWhere();
  if ("runs" in patch) keepCalculated();
  // undo survives a reload (R19); not for a company too large to keep here (thirty steps of it would be gigabytes)
  if ("dataset" in patch && !restoringSteps) keepSteps(() => state.dataset && rowsOf(state.dataset) > LOCAL_ROWS ? [null, [], []] : [state.dataset, past, future]);
  listeners.forEach((l) => l());
}

if (typeof window !== "undefined") window.addEventListener("hashchange", () => set({}));

function setRun<K extends RunKey>(key: K, patch: Partial<Run<RunResults[K]>>) {
  set({ runs: { ...state.runs, [key]: { ...state.runs[key], ...patch } } });
}

/** Whose data the working copy is: a company's, a stored version of it, or this browser's own (""). */
const ownerOf = (c: Pick<OpenCompany, "id" | "live"> | null) => (c ? `${c.id}${c.live ? "" : "/version"}` : "");
/** The load the kept copy belongs to: after a failed write, a copy of anything else is removed, not left to be
 *  opened under this company's name (DI-02). */
let keptEpoch = -1;
function persist(ds: Dataset | null, owner = ownerOf(state.company)) {
  const live = !!owner && !owner.endsWith("/version");
  const tooLarge = !!ds && rowsOf(ds) > LOCAL_ROWS;
  try {
    if (!ds || tooLarge) {
      localStorage.removeItem(STORAGE_KEY);
      if (tooLarge && !live) {
        const localError = `This dataset has more than ${LOCAL_ROWS.toLocaleString("en-US")} rows and is not kept in this browser's storage: save a copy or keep it on the server`;
        if (state.save.localError !== localError) set({ save: { ...state.save, localError } });
        keptEpoch = loadEpoch;
        return;
      }
    } else {
      localStorage.setItem(OWNER_KEY, owner);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(ds));
      madeOf = Object.fromEntries(Object.entries({ ...madeOf, [PAGE]: (madeOf[PAGE] ?? 0) + 1 }).slice(-40));
      localStorage.setItem(MADE_OF_KEY, JSON.stringify(madeOf));
    }
    keptEpoch = loadEpoch;
    if (state.save.localError) set({ save: { ...state.save, localError: null } });
  } catch (e) {
    if (live || keptEpoch !== loadEpoch) { try { localStorage.removeItem(STORAGE_KEY); } catch { /* no storage at all */ } }
    // storage unavailable (private mode, quota): the app still works in memory, but say so: a company that exists
    // only in this browser is lost on closing it. On the server the company is safe; the local copy is a cache.
    const full = e instanceof DOMException && (e.name === "QuotaExceededError" || e.code === 22);
    const localError = full ? "This browser's storage is full: the latest changes are not kept here"
      : "This browser does not let the app keep data: changes are lost when the page closes";
    if (state.save.localError !== localError) set({ save: { ...state.save, localError } });
  }
}

/** Windows of one browser share the one kept copy, and the last to write has it. Each copy says which windows' writes it was
 *  made from, so a window can tell that its own changes are not in it, and then keeps them itself while it reloads. */
const PAGE = Math.random().toString(36).slice(2, 10);
let madeOf: Record<string, number> = {};
const madeOfKept = () => { try { return JSON.parse(localStorage.getItem(MADE_OF_KEY) ?? "{}") as Record<string, number>; } catch { return {}; } };
interface OwnCopy { owner: string; user: string | null; copyOf: string | null; madeOf: Record<string, number>; dataset: Dataset }
function keepOverReload() {
  const c = state.company, ds = state.dataset, kept = madeOfKept();
  if (!ds || rowsOf(ds) > LOCAL_ROWS || (c?.live ? !unsaved(state) : untouchedExample) || Object.entries(madeOf).every(([page, n]) => (kept[page] ?? 0) >= n)) return;
  const own: OwnCopy = { owner: ownerOf(c), user: state.session?.user.id ?? null, copyOf: state.copyOf, madeOf, dataset: ds };
  try { sessionStorage.setItem(OWN_COPY_KEY, JSON.stringify(own)); } catch { /* no room: the shared copy is all there is */ }
}
/** This window's own changes from before it was reloaded, when the shared copy did not have them. */
function takeOwnCopy(open: OpenCompany | null): OwnCopy | null {
  const raw = sessionStorage.getItem(OWN_COPY_KEY);
  sessionStorage.removeItem(OWN_COPY_KEY);
  const own = raw ? JSON.parse(raw) as OwnCopy : null;
  if (!own || (own.user === (state.session?.user.id ?? null) && (!own.owner || own.owner === ownerOf(open)))) return own;
  void shelve(own.dataset, own.user ?? undefined).catch(() => undefined);   // somebody else signed in, or out, meanwhile
  return null;
}
if (typeof window !== "undefined") window.addEventListener("pagehide", keepOverReload);

/** Which company is open: this window's own, so that two windows on two companies each come back to theirs. */
function persistCompany() {
  const c = state.company, v = c && JSON.stringify({ ...c, dirty: c.savedRevision !== state.revision });
  for (const store of [() => sessionStorage, () => localStorage]) {
    try { if (v) store().setItem(COMPANY_KEY, v); else store().removeItem(COMPANY_KEY); } catch { /* ignore */ }
  }
}
function keptCompany(): (OpenCompany & { dirty?: boolean }) | null {
  const raw = sessionStorage.getItem(COMPANY_KEY) ?? localStorage.getItem(COMPANY_KEY);
  return raw ? JSON.parse(raw) as OpenCompany & { dirty?: boolean } : null;
}

function persistSession() {
  try {
    // only the marker is kept: never a token that signs in (roadmap D)
    if (state.session?.token.startsWith(COOKIE_SESSION)) localStorage.setItem(SESSION_KEY, JSON.stringify(state.session));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
}

setAuth(() => ({ token: state.session?.token ?? null, company: state.company?.id ?? null }));
setWriteGuard(() => state.company && state.company.role === "viewer"
  ? `Nothing was changed: you are a viewer of ${state.company.name}. Ask an owner to make you a planner to change it.` : null);

/** The server company's save the working copy was made from, and its revision: a save sends only what changed
 *  since it (N64), and merging after a conflict needs it. */
let baseDoc: Dataset | null = null;
let baseRev = -1;
function setBase(ds: Dataset | null, rev = -1, company = state.company?.id) {
  baseDoc = ds;
  baseRev = ds ? rev : -1;
  try {
    if (ds && rowsOf(ds) > LOCAL_ROWS) localStorage.removeItem(BASE_KEY);   // kept in memory only (see persist)
    else if (ds) localStorage.setItem(BASE_KEY, JSON.stringify({ company: company ?? "", revision: baseRev, dataset: ds }));
    else localStorage.removeItem(BASE_KEY);
  } catch {
    /* the next save then sends the whole company, and merging asks the server for the base */
  }
}

/** The working copy as the planning calls send it (Phase S): the server's save it was made from and what changed
 *  since, when the server keeps the company and this browser has that save; worked out once per edit. */
let refMemo: { ds: Dataset; rev: number; ref: DataRef } | null = null;
/** References made for earlier working copies: a result computed on one (the plan on screen, out of date) is asked
 *  about with the same reference, so the server answers from what it kept instead of working it out again. */
const refsMade = new WeakMap<Dataset, DataRef>();
/** The server did not take a reference on this save (its copy differed): send the company whole until the next. */
let refUnfitAt = -2;
setDataRef((ds) => {
  const c = state.company;
  if (!c?.live || !state.session) return null;
  if (ds !== state.dataset) return refsMade.get(ds) ?? null;
  if (!baseDoc || baseRev !== c.revision || refUnfitAt === baseRev) return null;
  if (refMemo && refMemo.ds === ds && refMemo.rev === baseRev) return refMemo.ref;
  let patch: Patch | null = null;
  if (baseDoc !== ds) {
    patch = makePatch(baseDoc as unknown as Record<string, unknown>, ds as unknown as Record<string, unknown>);
    if (!patch.lists && !patch.set && !patch.drop) patch = null;
  }
  refMemo = { ds, rev: baseRev, ref: { revision: baseRev, patch } };
  refsMade.set(ds, refMemo.ref);
  return refMemo.ref;
}, () => { refUnfitAt = baseRev; refMemo = null; });

/** What a save sends: the changes since the save it was made from when that is known and they are small, else the
 *  whole working copy. */
function whatToSend(c: OpenCompany, ds: Dataset): { dataset: Dataset } | { patch: ReturnType<typeof makePatch> } {
  if (!baseDoc || baseRev !== c.revision) return { dataset: ds };
  const patch = makePatch(baseDoc as unknown as Record<string, unknown>, ds as unknown as Record<string, unknown>);
  return patchIsSmall(patch, ds as unknown as Record<string, unknown>) ? { patch } : { dataset: ds };
}

const now = () => new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const canEdit = (c: OpenCompany | null) => !c || c.role !== "viewer";
/** The working copy has changes the server does not have yet. */
export const unsaved = (s: State) => !!s.company?.live && s.company.savedRevision !== s.revision;

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saving: Promise<void> | null = null;
let revisionBeforeNormalization = -1;

/** Save the working copy to the server company shortly (autosave). */
function scheduleSave(delay = SAVE_DELAY) {
  const c = state.company;
  if (!c?.live || !canEdit(c) || !state.session || state.save.status === "conflict") return;
  clearTimeout(saveTimer);
  if (state.save.status !== "saving") set({ save: { ...state.save, status: "pending", error: null } });
  saveTimer = setTimeout(() => { void saveNow(); }, delay);
}

/** A save gets a number of its own, kept with the working copy until the server has answered: work that is sent again, from
 *  this page or after it was closed, says which saves may have it already. The same work keeps its number. */
let numbered: { id: string; revision: number } | null = null;
function sending(): string[] {
  const c = state.company!, had = c.sent ?? [];
  if (!numbered || numbered.revision !== state.revision || had.at(-1) !== numbered.id) numbered = { id: crypto.randomUUID(), revision: state.revision };
  const sent = had.at(-1) === numbered.id ? had : [...had, numbered.id].slice(-200);
  state.company = { ...c, sent };
  persistCompany();
  return sent;
}

async function saveNow(note = "", targetRevision?: number): Promise<void> {
  clearTimeout(saveTimer);
  const forced = targetRevision !== undefined;
  if (saving) { await saving; if (!forced && unsaved(state)) scheduleSave(200); return; }
  const c = state.company;
  const ds = state.dataset;
  if (!c?.live || !ds || !state.session || !canEdit(c) || (!forced && state.save.status === "conflict")) return;
  if (!forced && c.savedRevision === state.revision) { set({ save: { ...state.save, status: "saved" } }); return; }
  const rev = state.revision;
  const epoch = loadEpoch;
  const context = store.captureContext();
  const baseRevision = forced ? targetRevision : c.revision;
  const prevConflict = state.save.conflict;
  let thrownError: unknown = null;
  set({ save: { ...state.save, status: "saving", error: null } });
  saving = (async () => {
    try {
      const what = forced ? { dataset: ds } : whatToSend(c, ds), sent = sending();
      const r = await api.saveCompany(c.id, what, baseRevision, sent, note).catch((e) => {
        // the changes did not fit the server's copy (it was not the save this copy was made from): send it whole
        if ("patch" in what && e instanceof ApiError && e.status === 409 && e.body.patch === "unfit") {
          return api.saveCompany(c.id, { dataset: ds }, baseRevision, sent, note);
        }
        throw e;
      });
      if (epoch !== loadEpoch || !store.currentContext(context) || state.company?.id !== c.id) return;
      if (r.held && r.dataset) {
        // master data waits for approval: the server kept the rest; carry on from what it saved
        if (state.revision === rev) adopt(r.dataset as unknown as Dataset, r.meta, null, heldNote(r.held.summary));
        else { setBase(r.dataset as unknown as Dataset, r.meta.revision); set({ company: { ...state.company, revision: r.meta.revision, sent: [], ...fromMeta(r.meta) },
          save: { ...state.save, status: "saved", at: now(), conflict: null, waiting: heldNote(r.held.summary) } }); }
        return;
      }
      // Posting-time metadata can be filled by the server when old company data
      // is first posted. Keep the working copy on that authoritative basis too.
      if (r.dataset && state.revision === rev) {
        revisionBeforeNormalization = rev;
        adopt(r.dataset as unknown as Dataset, r.meta, "");
        return;
      }
      setBase((r.dataset as unknown as Dataset | null) ?? ds, r.meta.revision);
      set({ company: { ...state.company, revision: r.meta.revision, name: r.meta.name, role: r.meta.role, savedRevision: rev, sent: [], ...fromMeta(r.meta) },
        save: { ...state.save, status: "saved", at: now(), error: null, conflict: null, newer: null, waiting: null } });
      persistCompany();
    } catch (failed) {
      if (epoch !== loadEpoch || !store.currentContext(context) || state.company?.id !== c.id) return;
      let e = failed, merged: boolean | string = false;
      const conflict = e instanceof ApiError && e.status === 409 && typeof e.body.revision === "number" ? e : null, saved = Number(conflict?.body.revision);
      if (conflict) {
        try { merged = await mergeQuietly(c, ds, rev); } catch (away) { e = away; }   // not merged for now: the save is tried again
        if (merged === true || !store.currentContext(context) || state.company?.id !== c.id) return;
      }
      if (conflict && e === conflict) {
        const e = conflict;
        set({ save: { ...state.save, status: "conflict", error: e.message, newer: null,
          conflict: { by: e.body.self ? "You (in another window)" : String(e.body.updated_by ?? "someone"),
            at: String(e.body.updated_at ?? ""), revision: saved, ...(merged ? { cannot: merged } : {}) } } });
      } else if (e instanceof ApiError && e.status === 401) {
        signInEnded();
      } else if (forced && prevConflict) {
        // Preserve original company.revision and conflict so a subsequent "Merge both" still merges from the common ancestor.
        const said = e instanceof ApiError ? e.message.replace(/\.$/, "") : e instanceof SchemaRejected ? "Some records are not filled in the way the server can read" : "The server could not be reached";
        set({ save: { ...state.save, status: "conflict", conflict: prevConflict, error: said } });
        thrownError = e;
      } else if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
        set({ save: { ...state.save, status: "failed", error: e.message } });
        void checkNewer();   // the role may have changed: the banner then says so
      } else {
        // the server's own reason when it gave one; what it will not take as it is, is not sent again until it is changed
        const said = e instanceof ApiError ? e.message.replace(/\.$/, "") : e instanceof SchemaRejected ? "Some records are not filled in the way the server can read" : null;
        const again = passing(e);
        set({ save: { ...state.save, status: "failed", error: `${said ?? "The server could not be reached"}${again ? `${said ? ". Trying" : "; trying"} again shortly` : ""}` } });
        clearTimeout(saveTimer);
        if (again) saveTimer = setTimeout(() => { void saveNow(); }, RETRY_DELAY);
      }
    }
  })();
  await saving;
  saving = null;
  if (thrownError) throw thrownError;
  if (state.save.status === "saved" && unsaved(state)) scheduleSave(200);
}

/** The server does not know this sign-in any more. The company and what was changed in it stay open: signing in again
 *  saves it. */
function signInEnded() {
  set({ session: state.session && { ...state.session, ended: true },
    save: { ...state.save, ...(unsaved(state) ? { status: "failed", error: "Your sign-in has ended: sign in again to save" } : {}) } });
  persistSession();
}

/** A merge needs the save the working copy was made from; one saved before every save was kept may be gone. */
function noBase(e: unknown): never {
  if (e instanceof ApiError && e.status === 409 && e.body.base === "missing") {
    throw new Error(`The save your changes were made from is no longer kept, so they cannot be merged: download them, open ${state.save.conflict?.by ?? "the latest"} save, and make them again`);
  }
  throw e;
}

/** A failure that may be over in a moment: the server or its database is not within reach. */
const passing = (e: unknown) => !(e instanceof SchemaRejected) && !(e instanceof ApiError && e.status < 500 && e.status !== 408 && e.status !== 429);

/** A save refused because a colleague saved first: merge the two when no record was changed by both (the server
 *  refuses otherwise, and the planner chooses), save that, and carry on from it. Edits made while the merge ran are
 *  merged onto its result the same way. False when it could not merge, or the reason when the two can't both be; it
 *  throws when the server could not be asked. */
async function mergeQuietly(c: OpenCompany, ds: Dataset, rev: number): Promise<boolean | string> {
  const context = store.captureContext();
  try {
    const base: Dataset | undefined = baseDoc && baseRev === c.revision ? baseDoc : undefined;
    let mine = ds, mineRev = rev;
    // only what changed goes when the server has the save it was made from (it keeps every save)
    let r = await mergeOnServer(c, base, mine, c.revision, { cleanOnly: true });
    if (!store.currentContext(context)) return true;
    for (let i = 0; i < 3 && state.company?.id === c.id && state.revision !== mineRev; i++) {
      mine = state.dataset!; mineRev = state.revision;   // the server knows the merge before it by its number
      sending();
      r = await mergeOnServer(c, base, mine, c.revision, { cleanOnly: true });
      if (!store.currentContext(context)) return true;
    }
    if (state.company?.id !== c.id) return true;
    if (state.revision !== mineRev) return false;
    const rep = r.report;
    const note = r.merged_with === "you"
      ? "You saved this company from another window too; both are kept, and where both changed a record your later change is."
      : [rep.left_out?.length ? "" : `${r.merged_with || "Someone"} saved while you were working; both sets of changes are kept (${rep.summary}).`,   // (the orders left out have a banner of their own)
        rep.also?.length ? `Both of you ordered the same goods, so check that you need both: ${rep.also.join("; ")}.` : "",
        rep.renumbered.length ? `Renumbered: ${rep.renumbered.join(", ")}.` : ""].filter(Boolean).join(" ");
    // undo would bring back a copy without the colleague's changes, and autosave would then undo them on the server
    set({ company: { ...state.company!, ...leftOut(state.company, r) } });
    adopt(r.dataset as unknown as Dataset, r.meta, note, r.held ? heldNote(r.held.summary) : null);
    return true;
  } catch (e) {
    if (passing(e)) throw e;
    return e instanceof ApiError && typeof e.body.cannot === "string" ? e.body.cannot : false;
  }
}

/** Take the company as the server saved it as the working copy (it differs from what was sent: a merge, or master
 *  data held for approval), with a note for the planner. Undo is cleared: it would bring back a copy without it. */
function adopt(ds: Dataset, meta: CompanyMeta, note: string | null, waiting: string | null = null) {
  past.length = 0;
  future.length = 0;
  setBase(ds, meta.revision);
  persist(ds);
  advance(ds);
  set({ company: { ...state.company!, revision: meta.revision, savedRevision: state.revision, sent: [], ...fromMeta(meta) },
    save: { ...state.save, status: "saved", at: now(), error: null, conflict: null, newer: null, merged: note, waiting } });
  persistCompany();
  scheduleCheck();
}

const heldNote = (summary: string) => `Your change (${summary}) waits for a second person's approval. Until then the company keeps what it had.`;

/** Merge on the server: the working copy as what changed since `base` (the save it was made from) when the server
 *  keeps that save, else whole with its base. */
async function mergeOnServer(c: OpenCompany, base: Dataset | undefined, mine: Dataset, baseRevision: number,
  o: { cleanOnly?: boolean; choose?: Record<string, "mine" | "theirs">; preview?: boolean }) {
  const context = store.captureContext(), sent = state.company?.sent ?? [];
  if (base) {
    try {
      return await api.mergeCompany(c.id, { patch: makePatch(base as unknown as Record<string, unknown>, mine as unknown as Record<string, unknown>),
        baseRevision, sent, ...o });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409 && (e.body.patch === "unfit" || e.body.base === "missing"))) throw e;
      store.assertWorking(context);
      return api.mergeCompany(c.id, { base, dataset: mine, baseRevision, sent, ...o });
    }
  }
  return api.mergeCompany(c.id, { dataset: mine, baseRevision, sent, ...o });   // the server finds the base itself
}

/** Look for a colleague's newer save of the open company. */
async function checkNewer() {
  const c = state.company;
  if (!c?.live || !state.session || document.hidden) return;
  const context = store.captureContext();
  try {
    const m = (await api.companies()).find((x) => x.id === c.id);
    if (!m || !store.currentContext(context) || !state.company?.live) return;
    if (
      m.role !== state.company.role
      || (m.pending ?? 0) !== (state.company.pending ?? 0)
      || !!m.approval !== !!state.company.approval
      || !sameList(m.places, state.company.places)
      || !sameList(m.families, state.company.families)
    ) {
      const may = state.company.role === "viewer" && m.role !== "viewer";
      set({ company: { ...state.company, role: m.role, ...fromMeta(m) } });
      persistCompany();
      if (may && unsaved(state)) scheduleSave(100);
    }
    // made a viewer in the middle of a change: it can't be saved here, and it is the planner's to keep or drop
    if (m.role === "viewer" && unsaved(state)) return;
    if (m.revision > state.company.revision && !saving) {
      // a viewer has nothing of their own to lose: show them the latest plan, not the one they opened
      if (m.role === "viewer") {
        const doc = await api.company(c.id);
        if (store.currentContext(context, true) && state.company?.live && state.company.role === "viewer") store.openCompany(doc, context);
        return;
      }
      const newer = { by: m.updated_by, at: m.updated_at, revision: m.revision };
      // nothing unsaved here: nothing to lose, but say so rather than change the page under the planner's hands
      if (!unsaved(state)) set({ save: { ...state.save, newer } });
    }
  } catch (e) {
    // offline: the next save says so
    if (e instanceof ApiError && e.status === 401 && store.currentContext(context) && !state.session?.ended) signInEnded();
  }
}
collab.onSaved(() => { void checkNewer(); });
if (typeof window !== "undefined") setInterval(() => { void checkNewer(); }, CHECK_EVERY);
// coming back to the tab (after sending a supplier their link, say): look at once rather than at the next minute
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { if (!document.hidden) void checkNewer(); });
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (e) => {
    if (unsaved(state)) { void saveNow(); e.preventDefault(); }
  });
}

function persistVersion(v: WorkingVersion | null, modified: boolean) {
  try {
    if (v) localStorage.setItem(VERSION_KEY, JSON.stringify({ ...v, modified }));
    else localStorage.removeItem(VERSION_KEY);
  } catch {
    /* ignore */
  }
}

function scheduleCheck() {
  clearTimeout(timer);
  timer = setTimeout(check, 350);
}

async function check() {
  const ds = state.dataset;
  if (!ds) return;
  const rev = state.revision;
  set({ checking: true });
  try {
    const [validation, network] = await Promise.all([api.validate(ds), api.network(ds)]);
    if (rev !== state.revision) return; // superseded by a newer edit
    const aside = new Map<string, Set<string>>();
    for (const a of validation.set_aside ?? []) {
      if (a.rule) continue; // only that rule is left out, which the server does
      const rec = (ds as unknown as Coll)[a.collection]?.[a.index];
      if (rec === undefined) continue;
      if (!aside.has(a.collection)) aside.set(a.collection, new Set());
      aside.get(a.collection)!.add(JSON.stringify(rec));
    }
    setAside = aside;
    checkedRevision = rev;
    set({ validation, network, schemaErrors: [], engineError: null, checking: false });
  } catch (e) {
    if (rev !== state.revision) return;
    if (e instanceof SchemaRejected) set({ schemaErrors: e.errors, validation: null, checking: false, engineError: null });
    else {
      // a server that works only for signed-in people answers this too: the engine is well, the sign-in has ended
      const out = e instanceof ApiError && e.status === 401 && !!state.session;
      set({ engineError: out ? null : String(e), checking: false });
      if (out && !state.session?.ended) void checkNewer();
    }
  }
}

/** Parts of the dataset only the shop floor schedule reads (the day start hour is read by the plan and promising too). */
const SCHEDULE_ONLY = new Set(["scheduling", "changeovers"]);

/** The parts of the dataset an edit changed: top-level collections, with the day start hour on its own. */
function changedParts(a: Dataset | null, b: Dataset): string[] {
  if (!a) return ["*"];
  const x = a as unknown as Record<string, unknown>, y = b as unknown as Record<string, unknown>;
  const out = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => x[k] !== y[k] && !deepEqual(x[k], y[k]));
  if (a.scheduling?.day_start_hour !== b.scheduling?.day_start_hour) out.push("scheduling.day_start_hour");
  return out;
}

/** Move to another dataset: bump the revision and note which parts changed at it. */
function advance(next: Dataset) {
  const rev = state.revision + 1;
  const touched = { ...state.touched };
  const parts = changedParts(state.dataset, next);
  for (const k of parts) {
    touched[k] = rev;
    if (k !== "*" && !pendingEditParts.includes(k)) pendingEditParts.push(k);
  }
  set({ dataset: next, revision: rev, touched });
}

/** A viewer of a server company cannot change it: nothing is changed, and the page says why. */
function refused(): boolean {
  if (canEdit(state.company)) return false;
  set({ save: { ...state.save, refused: Date.now(), refusedWhy: null } });
  return true;
}
/** An edit by hand that would delete or rewrite what is posted is not taken, and the page says why. */
function rewrites(next: Dataset): boolean {
  const why = postedProblem(state.dataset!, next);
  if (why) set({ save: { ...state.save, refused: Date.now(), refusedWhy: why } });
  return !!why;
}

/** An example nobody has touched is the one thing that may be replaced without keeping it. */
const EXAMPLE_KEY = "scp.example";
let untouchedExample = (() => { try { return localStorage.getItem(EXAMPLE_KEY) === "1"; } catch { return false; } })();
/** The open company is an example as it came: whoever has it open is most likely looking around for the first time. */
export const onExample = () => untouchedExample;
function markExample(yes: boolean) {
  if (untouchedExample === yes) return;
  untouchedExample = yes;
  try { if (yes) localStorage.setItem(EXAMPLE_KEY, "1"); else localStorage.removeItem(EXAMPLE_KEY); } catch { /* kept for this visit only */ }
}
/** Notes whose kept copy the working copy is from now on; nobody's when it is anything else. */
function copyBelongsTo(person: string | null) {
  try { if (person) localStorage.setItem(PERSON_KEY, person); else localStorage.removeItem(PERSON_KEY); } catch { /* no storage: nothing is kept either */ }
  return { copyOf: person };
}
/** Before another company takes this one's place: what exists only in this browser goes on the shelf, be it a company or
 *  changes the server did not get. */
function keepReplaced() {
  const c = state.company, changes = !!c && (c.live ? unsaved(state) : isModified(state));
  if (state.dataset && (c ? changes : !untouchedExample)) {
    void shelve(state.dataset, changes ? state.session?.user.id : state.copyOf ?? undefined).catch(() => set({ save: { ...state.save, localError: "This browser could not keep the company that was open before" } }));
  }
}

/** A new exchange rate or cost: papers saved without their own keep what they stood at until now. The server does it when it
 *  saves a live company; for one kept in this browser it is asked what those rates were. */
function keepRates(before: Dataset, next: Dataset) {
  if (state.company?.live || !pastMoves(before, next)) return;
  const context = store.captureContext();
  const ask = () => {
    void api.keepPast(before).then(({ stamps }) => {
      if (!stamps.length || !state.dataset || !store.currentContext(context)) return;
      const kept = withStamps(state.dataset, stamps);
      persist(kept);
      advance(kept);
      scheduleCheck();
    }, (e) => { if (!(e instanceof SchemaRejected) && store.currentContext(context)) setTimeout(ask, RETRY_DELAY); });
  };
  ask();
}

function commit(next: Dataset): boolean {
  if (refused()) return false;
  markExample(false);
  past.push(state.dataset!);
  pastWhere.push(screen());
  if (past.length > HISTORY) { past.shift(); pastWhere.shift(); }
  future.length = 0;
  futureWhere.length = 0;
  persist(next);
  if (state.version) persistVersion(state.version, true);
  keepRates(past[past.length - 1], next);
  advance(next);
  persistCompany();
  scheduleCheck();
  scheduleSave();
  return true;
}

export const store = {
  get: () => state,
  getLoadEpoch: () => loadEpoch,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },

  captureContext(): WorkingContext {
    return { epoch: loadEpoch, revision: state.revision, version: state.version,
      company: state.company?.id ?? null, session: state.session?.user.id ?? null };
  },

  captureWorking(): WorkingSnapshot {
    if (!state.dataset) throw new Error("No working copy is open");
    return { ...store.captureContext(), dataset: state.dataset };
  },

  currentContext(before: WorkingContext, unchanged = false) {
    return before.epoch === loadEpoch && before.version === state.version && before.company === (state.company?.id ?? null)
      && before.session === (state.session?.user.id ?? null) && (!unchanged || before.revision === state.revision);
  },

  /** A completed action must still belong to this working copy; opening a version also requires no new edits. */
  assertWorking(before: WorkingContext, unchanged = false) {
    if (!store.currentContext(before)) {
      throw new Error("The open company, account or version changed while this action was running. Your current working copy was kept. Review the original company's saved data before retrying.");
    }
    if (unchanged && before.revision !== state.revision) {
      throw new Error("The working copy was edited while this action was running. Your edits were kept. Review the saved data before retrying.");
    }
  },

  loadVersion(ds: Dataset, version: Omit<WorkingVersion, "savedRevision">, before: WorkingSnapshot) {
    store.assertWorking(before, true);
    store.load(ds, version);
  },

  /** Replace the whole dataset (load example, import file, open a version). Clears history and every
   *  result; `version` names the stored version it came from (none for an example or a file). An example, a file
   *  or a blank company leaves the open server company (the working copy is then this browser's own); a plan
   *  version of the open company keeps it, but is not its live data. `copyOf`: the person whose kept copy it is. */
  load(ds: Dataset, version: Omit<WorkingVersion, "savedRevision"> | null = null, example = false, copyOf: string | null = null) {
    if (!version) keepReplaced();
    markExample(example);
    loadEpoch++;
    past.length = 0;
    future.length = 0;
    persist(ds, state.company && version ? ownerOf({ id: state.company.id, live: false }) : "");
    const rev = state.revision + 1;
    const v = version ? { ...version, savedRevision: rev } : null;
    persistVersion(v, false);
    setAside = new Map();
    clearTimeout(saveTimer);
    const company = state.company && version ? { ...state.company, live: false } : null;
    if (!company) { setBase(null); companyOwner = null; }
    lastPlanSnapshot = null;
    pendingEditParts = [];
    set({ dataset: ds, version: v, revision: rev, runs: emptyRuns(), validation: null, network: null, company, impact: null,
      ...copyBelongsTo(company ? null : version ? state.copyOf : copyOf),
      save: company ? { ...state.save, status: "saved", conflict: null, newer: null } : { ...localSave(), localError: state.save.localError } });
    persistCompany();
    scheduleCheck();
  },

  // ---- sign-in and the company on the server (Phase I) --------------------------------------------------------
  signedIn(session: { user: User; token?: string }) {
    const was = state.session?.user.id;
    // Check company ownership unconditionally even when `was` is undefined (e.g. after an adopt 401 cleared `session`).
    if (state.company && ((was && was !== session.user.id) || (state.company.live && companyOwner !== session.user.id))) {
      store.clear();   // somebody else's company (or unknown owner), not this person's
    }
    // the session itself is in the HttpOnly cookie the sign-in set; the store keeps a marker (roadmap D)
    if (state.copyOf && state.copyOf !== session.user.id) store.clear();   // back on the shelf, for its own person only
    if (state.company?.live) companyOwner = session.user.id;
    set({ session: { token: cookieSession(), user: session.user } });
    persistSession();
    if (state.company?.live && unsaved(state)) scheduleSave(100);
    scheduleCheck();   // what the server would not check while signed out
  },

  /** The server answered that this sign-in is over. */
  signInEnded() { if (state.session && !state.session.ended) signInEnded(); },

  /** Sign out. The company open from the server is closed on this browser (it stays on the server). */
  async signOut() {
    const prevUserId = state.session?.user.id;
    try { await api.signOut(); } catch { /* signed out here anyway */ }
    if (state.company || state.copyOf) store.clear(false);
    // another window of this browser may have their copy open
    try { if (prevUserId && localStorage.getItem(PERSON_KEY) === prevUserId) { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(PERSON_KEY); } } catch { /* nothing kept */ }
    clearBankDetails(prevUserId);
    if (prevUserId) void dropCopiesOf(prevUserId).catch(() => undefined);
    companyOwner = null;
    set({ session: null });
    persistSession();
  },

  /** Open a company kept on the server: its latest save becomes the working copy. */
  openCompany(doc: CompanyDoc, before: WorkingContext, moved = false) {
    store.assertWorking(before, true);
    if (!moved && state.company?.id !== doc.meta.id) keepReplaced();   // not when it is this very company: just put on the server, or read again
    markExample(false);
    loadEpoch++;
    past.length = 0;
    future.length = 0;
    const ds = doc.dataset as unknown as Dataset;
    persist(ds, doc.meta.id);
    persistVersion(null, false);
    const rev = state.revision + 1;
    setAside = new Map();
    clearTimeout(saveTimer);
    const m = doc.meta;
    setBase(ds, m.revision, m.id);
    companyOwner = state.session?.user.id ?? null;
    lastPlanSnapshot = null;
    pendingEditParts = [];
    set({ dataset: ds, version: null, revision: rev, runs: emptyRuns(), validation: null, network: null, impact: null, ...copyBelongsTo(null),
      company: { id: m.id, name: m.name, role: m.role, revision: m.revision, savedRevision: rev, live: true, ...(state.company?.id === m.id ? { leftOut: state.company.leftOut } : {}), ...fromMeta(m) },
      save: { ...localSave(), status: m.role === "viewer" ? "readonly" : "saved", at: null, localError: state.save.localError } });
    persistCompany();
    scheduleCheck();
    setTimeout(() => { void store.planAll(); }, 0);   // no page opens empty
  },

  /** The server saved the company differently from this working copy (an approval made here): carry on from it. */
  async adoptServerSave(meta: CompanyMeta, ds: Record<string, unknown>) {
    if (!state.company?.live || state.company.id !== meta.id) return;
    const epoch = loadEpoch;
    if (unsaved(state)) await saveNow();
    if (epoch !== loadEpoch || state.company?.id !== meta.id || !state.company.live || unsaved(state)) return;
    adopt(ds as unknown as Dataset, meta, null);
  },

  /** What a company's meta says now (approval, changes waiting). */
  noteCompany(meta: CompanyMeta) {
    if (state.company?.id === meta.id) set({ company: { ...state.company, ...fromMeta(meta) } });
  },

  /** The planner has read what an automatic merge did. */
  clearMerged() { if (state.save.merged || state.save.waiting) set({ save: { ...state.save, merged: null, waiting: null } }); },

  /** Orders a merge left out: ordered after all, or left out for good. */
  answerLeftOut(orders: LeftOrder[], order: boolean) {
    const c = state.company, ds = state.dataset;
    if (!c?.leftOut || !ds) return;
    if (order && !commit(orderAfterAll(ds, orders))) return;
    const rest = c.leftOut.orders.filter((l) => !orders.includes(l));
    set({ company: { ...state.company!, leftOut: rest.length ? { ...c.leftOut, orders: rest } : undefined } });
    persistCompany();
  },

  /** Save now (and wait): before signing out, or when the planner asks. */
  saveNow: (note = "") => saveNow(note),

  /** Start an operation after any earlier edits have reached the live company. */
  async savedWorkingCopy(): Promise<WorkingSnapshot> {
    const before = store.captureWorking();
    if (!unsaved(state)) return before;
    await saveNow();
    // An older save may have been in flight. Save the clicked copy if it is still queued and intact.
    if (store.currentContext(before, true) && state.save.status === "pending") await saveNow();
    store.assertWorking(before);
    const normalized = revisionBeforeNormalization === before.revision && state.revision === before.revision + 1;
    if (!normalized) store.assertWorking(before, true);
    if (unsaved(state)) throw new Error(state.save.error ?? "Save the preceding changes to the company before continuing.");
    return store.captureWorking();
  },

  async postCompanyCommand(companyId: string, command: Omit<CompanyCommand, "base_revision">) {
    const before = await store.savedWorkingCopy();
    store.assertWorking(before, true);
    const company = state.company;
    if (!company?.live || company.id !== companyId) throw new Error("Open the original live company to post this transaction.");
    const result = await api.companyCommand(company.id, { ...command, base_revision: company.revision });
    if (store.currentContext(before, true) && !unsaved(state) && state.company?.revision === company.revision) {
      adopt(result.company.dataset as unknown as Dataset, result.company.meta, null);
    } else if (store.currentContext(before)) {
      void checkNewer();
    }
    return result;
  },

  /** Made a viewer with changes unsaved: put them on this browser's shelf as a copy of one's own. */
  async keepOwnCopy() {
    if (state.dataset) await shelve(state.dataset, state.session?.user.id);
  },

  /** After a conflict: save the working copy over the colleague's save (theirs stays in the history). */
  async keepMine() {
    const c = state.company;
    const x = state.save.conflict;
    if (!c || !x) return;
    await saveNow(`kept over ${x.by}'s save`, x.revision);
  },

  /** After a conflict: what merging would do, without saving: each record both changed, side by side (N65). */
  async previewMerge() {
    const c = state.company;
    const ds = state.dataset;
    if (!c || !ds) throw new Error("Nothing to merge");
    const context = store.captureContext();
    const result = await mergeOnServer(c, baseDoc && baseRev === c.revision ? baseDoc : undefined, ds, c.revision, { preview: true }).catch(noBase);
    store.assertWorking(context, true);
    return result.report;
  },

  /** After a conflict: merge the working copy with the saves made since, record by record (a record both changed
   *  keeps the version `choose` names, else theirs), and open the result. Returns what the merge did, in plain words. */
  async mergeMine(choose: Record<string, "mine" | "theirs"> = {}): Promise<string> {
    const c = state.company;
    const ds = state.dataset;
    if (!c || !ds) throw new Error("Nothing to merge");
    const context = store.captureContext();
    sending();
    const r = await mergeOnServer(c, baseDoc && baseRev === c.revision ? baseDoc : undefined, ds, c.revision, { choose }).catch(noBase);
    const left = leftOut(c, r);
    store.openCompany({ meta: r.meta, dataset: r.dataset }, context);
    set({ company: { ...state.company!, ...left }, save: { ...state.save, status: "saved", at: now() } });
    persistCompany();
    const rep = r.report;
    const lines = [`Merged with ${r.merged_with || "the latest save"}: ${rep.summary}.`];
    const named = (x: { list: string; record: string }) => `${x.list}${x.record ? ` ${x.record.replace(/ \| /g, " · ").replace(/_/g, " ")}` : ""}`;
    const theirs = (rep.clashes ?? []).filter((x) => x.kept === "theirs").map(named);
    const mine = (rep.clashes ?? []).filter((x) => x.kept === "mine").map(named);
    const few = (xs: string[]) => `${xs.slice(0, 6).join("; ")}${xs.length > 6 ? "; …" : ""}`;
    if (theirs.length) lines.push(`Changed on both sides, their version kept: ${few(theirs)}.`);
    if (mine.length) lines.push(`Changed on both sides, your version kept: ${few(mine)}.`);
    return lines.join(" ");
  },

  /** The captured revision was saved; edits made during the request still differ from the stored version. */
  saved(version: Omit<WorkingVersion, "savedRevision">, before: WorkingSnapshot) {
    store.assertWorking(before);
    const v = { ...version, savedRevision: before.revision };
    persistVersion(v, v.savedRevision !== state.revision);
    set({ version: v });
  },

  /** The working copy was saved as a scenario of its own and is that scenario from here: later edits are the
   *  scenario's, not the company's. */
  becameScenario(version: Omit<WorkingVersion, "savedRevision">, before: WorkingSnapshot) {
    store.saved(version, before);
    if (!state.company?.live) return;
    clearTimeout(saveTimer);
    set({ company: { ...state.company, live: false }, save: { ...state.save, status: "saved", error: null, conflict: null, newer: null } });
    persist(state.dataset);
    persistCompany();
  },

  /** A status change did not save the working copy's data. */
  noteVersion(version: Omit<WorkingVersion, "savedRevision">, before: WorkingSnapshot) {
    store.assertWorking(before);
    if (state.version?.id !== version.id) return;
    const v = { ...version, sha256: state.version.sha256, savedRevision: state.version.savedRevision };
    persistVersion(v, v.savedRevision !== state.revision);
    set({ version: v });
  },

  clear(keep = true) {
    if (keep) keepReplaced();
    markExample(false);
    loadEpoch++;
    clearTimeout(saveTimer);
    setAside = new Map();
    past.length = 0;
    future.length = 0;
    persist(null);
    persistVersion(null, false);
    lastPlanSnapshot = null;
    pendingEditParts = [];
    companyOwner = null;
    set({ dataset: null, version: null, revision: state.revision + 1, runs: emptyRuns(), validation: null, network: null, impact: null,
      schemaErrors: [], company: null, ...copyBelongsTo(null), save: localSave() });
    persistCompany();
    setBase(null);
  },

  /** Apply an edit to a deep copy of the dataset. False: it was not taken, and the banner says why. */
  update(mutate: (draft: Dataset) => void): boolean {
    if (!state.dataset) return false;
    // the edit gets a copy of each part it reads or writes, the rest stays shared: a large company's two years of
    // sales history are not copied, nor compared, for a change to one product (Phase S)
    const base = state.dataset as unknown as Record<string, unknown>;
    const next: Record<string, unknown> = { ...base };
    const parts = new Set<string>();
    const draft = new Proxy(next, {
      get(t, k) {
        if (typeof k === "string" && !parts.has(k) && k in base) {
          parts.add(k);
          if (base[k] !== null && typeof base[k] === "object") t[k] = structuredClone(base[k]);
        }
        return Reflect.get(t, k);
      },
      set(t, k, v) { if (typeof k === "string") parts.add(k); return Reflect.set(t, k, v); },
      deleteProperty(t, k) { if (typeof k === "string") parts.add(k); return Reflect.deleteProperty(t, k); },
    });
    mutate(draft as unknown as Dataset);
    // a part read but not changed keeps the one it was; a no-op edit (the same value committed on Enter and again on
    // blur) must not create history
    let changed = false;
    for (const k of parts) {
      if (k in base && k in next && deepEqual(next[k], base[k])) next[k] = base[k];
      else changed = true;
    }
    if (!changed) return true;
    if (rewrites(next as unknown as Dataset)) return false;
    return commit(next as unknown as Dataset);
  },

  /** Replace the dataset with an engine-produced version (e.g. a released forecast), undoable. */
  replace(next: Dataset, before: Dataset) {
    if (state.dataset !== before) {
      throw new Error("Nothing was changed: the working data changed while this action was running. Review the current company and try again.");
    }
    if (!state.dataset) return;
    if (!commit(next)) throw new Error("Nothing was changed: you can read this company, not change it.");
  },

  undo() {
    if (!state.dataset || !past.length || !sameScreen(pastWhere[pastWhere.length - 1]) || refused()) return;
    // on the server a posting is in everybody's books: it is cancelled or reversed, not undone
    if (state.company?.live && rewrites(past[past.length - 1])) return;
    const prev = past.pop()!;
    futureWhere.push(pastWhere.pop() ?? "");
    future.push(state.dataset);
    persist(prev);
    advance(prev);
    persistCompany();
    scheduleCheck();
    scheduleSave();
  },

  redo() {
    if (!state.dataset || !future.length || !sameScreen(futureWhere[futureWhere.length - 1]) || refused()) return;
    const next = future.pop()!;
    pastWhere.push(futureWhere.pop() ?? "");
    past.push(state.dataset);
    persist(next);
    advance(next);
    persistCompany();
    scheduleCheck();
    scheduleSave();
  },

  async run<K extends RunKey>(key: K) {
    if (!state.dataset) return;
    // plan on what the data check has seen, so unfinished records are set aside and not sent to the engine
    if (checkedRevision !== state.revision) { clearTimeout(timer); await check(); }
    const ds = state.dataset;
    if (!ds) return;
    const rev = state.revision;
    const epoch = loadEpoch;
    const request = (runRequests[key] ?? 0) + 1;
    runRequests[key] = request;
    setRun(key, { running: true, error: null });
    try {
      const data = await RUNNERS[key](ds);
      if (epoch !== loadEpoch || runRequests[key] !== request) return;
      pendingCalc.delete(key);
      setRun(key, { data, revision: rev, on: ds, running: false, at: new Date().toLocaleTimeString("en-GB") } as Partial<Run<RunResults[K]>>);
    } catch (e) {
      if (epoch !== loadEpoch || runRequests[key] !== request) return;
      pendingCalc.delete(key);
      if (e instanceof SchemaRejected) {
        set({ schemaErrors: e.errors });
        setRun(key, { running: false, error: "The dataset has invalid values." });
      } else setRun(key, { running: false, error: String(e) });
    }
  },

  /** "Plan everything": check the data, then calculate every result in order. Stops at the data check
   *  when something blocks planning; nothing it does changes the dataset. */
  async planAll() {
    if (!state.dataset) return;
    if (state.planning) {
      // Queue a rerun if either the loaded company/epoch OR the dataset revision changed mid-run.
      if (planningEpoch !== loadEpoch || planningRevision !== state.revision) planQueued = true;
      return;
    }
    const epoch = planningEpoch = loadEpoch;
    const startRev = planningRevision = state.revision;
    const beforeSnap = lastPlanSnapshot?.epoch === epoch
      ? lastPlanSnapshot.snap
      : capturePlanMetrics(state.runs, state.dataset, startRev);
    const editParts = [...pendingEditParts];
    const of = PLAN_STEPS.length + 1;
    const done = () => {
      set({ planning: null });
      if (planQueued) { planQueued = false; void store.planAll(); }
    };
    set({ planning: { done: 0, of, label: "Checking your data", since: Date.now() } });
    clearTimeout(timer);
    await check();
    if (epoch !== loadEpoch || !state.dataset || state.engineError || state.schemaErrors.length || !state.validation
        || state.validation.blocking) {
      done();
      return;
    }
    for (const [i, st] of PLAN_STEPS.entries()) {
      if (!state.dataset || epoch !== loadEpoch) break;
      if (state.revision !== startRev) { planQueued = true; break; }
      set({ planning: { done: i + 1, of, label: st.label, since: Date.now() } });
      await store.run(st.key);
    }
    if (epoch === loadEpoch && state.dataset) {
      if (state.revision !== startRev) {
        planQueued = true;
      } else {
        const afterSnap = capturePlanMetrics(state.runs, state.dataset, state.revision);
        if (beforeSnap && afterSnap && (editParts.length > 0 || beforeSnap.revision !== afterSnap.revision)) {
          const delta = computeImpactDelta(beforeSnap, afterSnap, editParts);
          if (delta) set({ impact: delta });
        }
        if (afterSnap) lastPlanSnapshot = { epoch, snap: afterSnap };
      }
      // Clear only edit parts that were captured before this run started and not touched again during it.
      const captured = new Set(editParts);
      pendingEditParts = pendingEditParts.filter((k) => !captured.has(k) || (state.touched[k] ?? 0) > startRev);
    }
    done();
  },

  /** Store a result computed outside `run` (e.g. a schedule with a hand-edited sequence). It supersedes a `run` of
   *  the same key still in flight: that answer was asked for before this one and is dropped when it arrives, so a
   *  hand move made while "Recalculate" is still running is not overwritten by the older, profile-made schedule.
   *  Pass `expectedEpoch` (from `store.getLoadEpoch()`) so stale async responses from another company are dropped. */
  put<K extends RunKey>(key: K, data: RunResults[K], rev: number, expectedEpoch?: number): boolean {
    if (expectedEpoch !== undefined && expectedEpoch !== loadEpoch) return false;
    const beforeSnap = key === "schedule"
      ? (lastPlanSnapshot?.epoch === loadEpoch ? lastPlanSnapshot.snap : capturePlanMetrics(state.runs, state.dataset, state.revision))
      : null;
    runRequests[key] = (runRequests[key] ?? 0) + 1;
    pendingCalc.delete(key);
    setRun(key, { data, revision: rev, on: rev === state.revision ? state.dataset : null, running: false, error: null,
      at: new Date().toLocaleTimeString("en-GB") } as Partial<Run<RunResults[K]>>);
    if (key === "schedule" && beforeSnap && state.dataset) {
      const afterSnap = capturePlanMetrics(state.runs, state.dataset, state.revision);
      const delta = computeImpactDelta(beforeSnap, afterSnap, ["scheduling"]);
      if (delta?.hasChanges) set({ impact: delta });
    }
    return true;
  },

  dismissImpact() {
    if (state.impact) set({ impact: null });
  },

  restore() {
    try {
      const sr = localStorage.getItem(SESSION_KEY);
      if (sr) {
        const kept = JSON.parse(sr) as Session;
        set({ session: kept });
        if (kept.token && !kept.token.startsWith(COOKIE_SESSION)) {
          // kept before roadmap D: swap it for the HttpOnly cookie, once; the token in storage then stops working
          void api.adopt(kept.token).then((s) => {
            if (state.session?.token === kept.token) { set({ session: { token: cookieSession(), user: s.user } }); persistSession(); }
          }, (e) => {
            if (state.session?.token === kept.token && e instanceof ApiError && e.status === 401) {
              // Shelve unsaved edits under the prior user's id before clearing workspace and session.
              store.clear(true);
              clearBankDetails(kept.user.id);
              set({ session: null });
              persistSession();
            }
          });
          try { localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
        }
      }
    } catch {
      /* ignore */
    }
    try {
      const last = state.session ? keptCompany() : null, own = takeOwnCopy(last), open = own && !own.owner ? null : last;
      let raw = own ? JSON.stringify(own.dataset) : localStorage.getItem(STORAGE_KEY);
      madeOf = own ? own.madeOf : madeOfKept();
      if (raw && !own && open?.live) {
        // the kept data is another company's (this one did not fit, or another window opened a second company)
        const owner = localStorage.getItem(OWNER_KEY);
        const same = owner === null ? (JSON.parse(raw) as Dataset).settings?.company_name === open.name : owner === ownerOf(open);
        if (!same) raw = null;
      }
      const person = own ? own.copyOf : localStorage.getItem(PERSON_KEY);
      if (raw && person && person !== state.session?.user.id) {   // somebody's kept copy, and they are not here: back on the shelf
        void shelve(JSON.parse(raw) as Dataset, person).catch(() => undefined);
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(PERSON_KEY);
        raw = null;
      }
      if (!raw && state.session) {
        // not kept in this browser (persist): open the company's latest save from the server
        const c = open;
        const context = store.captureContext();
        if (c?.live) void api.company(c.id).then((doc) => { if (store.currentContext(context, true) && !state.dataset) store.openCompany(doc, context); }, (e) => {
          // deleted, or no longer this person's: forget it (the company list offers the others); offline: open by hand
          if (store.currentContext(context) && e instanceof ApiError && (e.status === 403 || e.status === 404)) { try { sessionStorage.removeItem(COMPANY_KEY); localStorage.removeItem(COMPANY_KEY); } catch { /* ignore */ } }
        });
      }
      if (raw) {
        const ds = JSON.parse(raw) as Dataset;
        const rev = state.revision + 1;
        const vr = localStorage.getItem(VERSION_KEY);
        const v = vr ? (JSON.parse(vr) as WorkingVersion & { modified?: boolean }) : null;
        // a reload keeps the link to the stored version; "modified" survives as a revision mismatch
        const version = v ? { id: v.id, name: v.name, kind: v.kind, status: v.status, sha256: v.sha256,
          savedRevision: v.modified ? -1 : rev } : null;
        restoringSteps = true;
        set({ dataset: ds, version, revision: rev, copyOf: person });
        // the undo steps kept for exactly this working copy come back with it
        void stepsFor(ds).then((st) => {
          restoringSteps = false;
          if (!st || state.dataset !== ds || past.length || future.length) return;
          past.push(...(st.past as Dataset[]));
          future.push(...(st.future as Dataset[]));
          try {
            const w = JSON.parse(localStorage.getItem(WHERE_KEY) ?? "{}") as { past?: string[]; future?: string[] };
            // the steps kept across a reload are the latest few: their screens are the latest as many
            if (w.past && w.past.length >= past.length) pastWhere.splice(0, pastWhere.length, ...w.past.slice(w.past.length - past.length));
            if (w.future && w.future.length >= future.length) futureWhere.splice(0, futureWhere.length, ...w.future.slice(w.future.length - future.length));
          } catch { /* unreadable: the steps count as any screen's */ }
          set({});
        });
        const c = open;
        if (c) {
          try {
            const br = localStorage.getItem(BASE_KEY);
            const kept = br ? (JSON.parse(br) as { company?: string; revision: number; dataset: Dataset }) : null;
            const b = kept?.company === c.id ? kept : null;   // another company's save would turn edits into its data
            baseDoc = b?.dataset ?? null;
            baseRev = b?.revision ?? -1;
          } catch { baseDoc = null; baseRev = -1; }
          companyOwner = c.live ? (state.session?.user.id ?? null) : null;
          set({ company: { id: c.id, name: c.name, role: c.role, revision: c.revision, live: c.live, savedRevision: c.dirty ? -1 : rev, sent: c.sent, leftOut: c.leftOut, ...fromMeta(c) },
            save: { ...localSave(), status: c.role === "viewer" ? "readonly" : c.dirty ? "pending" : "saved" } });
          void store.refreshCompany();
        }
        scheduleCheck();
        // what had been calculated before the reload is calculated again (REFRESH-01/02)
        let again: RunKey[] = [];
        try { again = (JSON.parse(localStorage.getItem(CALCULATED_KEY) ?? "[]") as RunKey[]).filter((k) => AFTER_RELOAD.includes(k)); }
        catch { again = []; }
        pendingCalc = new Set(again);
        pendingEpoch = loadEpoch;
        for (const k of again) void store.run(k);
      }
    } catch {
      /* ignore unreadable storage */
    }
  },

  /** After a reload: open the company's latest save when nothing here is unsaved, else save what is. */
  async refreshCompany() {
    const c = state.company;
    if (!c || !state.session) return;
    if (!c.live) return;
    if (unsaved(state)) { scheduleSave(100); return; }
    const context = store.captureContext();
    try {
      const doc = await api.company(c.id);
      if (!store.currentContext(context, true) || !state.company?.live || state.company.revision !== c.revision || unsaved(state)) return;
      if (doc.meta.revision !== c.revision) store.openCompany(doc, context);
      else {
        setBase(doc.dataset as unknown as Dataset, doc.meta.revision);
        set({ company: { ...state.company, role: doc.meta.role, name: doc.meta.name, ...fromMeta(doc.meta) } });
        persistCompany();
      }
    } catch (e) {
      if (!store.currentContext(context) || !state.company?.live) return;
      if (e instanceof ApiError && (e.status === 401 || e.status === 404)) {
        if (e.status === 401) signInEnded();
        else set({ save: { ...state.save, status: "failed", error: `${c.name} is no longer yours to open: it was deleted or you were removed from it` } });
      }
    }
  },
};

export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(state));
}

/** Part of the plan's requirements and pegging (Phase S: the plan comes without them): an order's chain, or one
 *  product's at one place, asked about the data the plan on screen was computed on. `data` is null while it comes. */
export function usePlanTrace(what: { order: string } | { location: string; product: string } | null) {
  const run = useStore((s) => s.runs.plan);
  const key = what && run.data ? `${JSON.stringify(what)}@${run.revision}` : "";
  const [got, setGot] = useState<{ key: string; data: PlanTrace | null; error: string | null }>({ key: "", data: null, error: null });
  useEffect(() => {
    const on = run.on ?? state.dataset;
    if (!key || !what || !on) return;
    let live = true;
    api.planTrace(on, what).then((data) => { if (live) setGot({ key, data, error: null }); },
      (e) => { if (live) setGot({ key, data: null, error: String(e) }); });
    return () => { live = false; };
  }, [key]);    
  return got.key === key ? got : { key, data: null, error: null };
}

/** A viewer of the open company: controls that change data are shown disabled (N62). */
export const useReadOnly = () => useStore((s) => s.company?.role === "viewer" && s.company.live);

/** Results that take a moment to rebuild: a page showing one calculates it when it opens out of date (N56) or not
 * calculated at all (N71, e.g. after reopening the browser), instead of showing the earlier result behind an "out of
 * date" mark, or an empty page waiting for *Calculate*. */
const QUICK: ReadonlySet<RunKey> = new Set<RunKey>(["actuals", "purchasing", "sales", "finance", "promise"]);

export function useFreshResult(key: RunKey) {
  useEffect(() => {
    const r = state.runs[key];
    if (!QUICK.has(key) || r.running || r.error || !state.dataset) return;
    const missing = r.data === null && !state.schemaErrors.length && !state.validation?.blocking;
    if (missing || isStale(state, key)) void store.run(key);
  }, [key]);   // on opening the page only: edits made on it keep their "out of date" mark until recalculated
}

/** A result exists but a part of the dataset it reads changed after it was computed. */
export function isStale(s: State, key: RunKey): boolean {
  const run = s.runs[key];
  if (run.data === null || run.revision === s.revision) return false;
  const since = run.revision ?? -1;
  return Object.entries(s.touched).some(([part, rev]) => rev > since && (key === "schedule" || !SCHEDULE_ONLY.has(part)));
}

/** Where a result stands: up to date, out of date (the data changed after it ran), or not calculated. */
export type Freshness = "fresh" | "stale" | "none";
export const freshness = (s: State, key: RunKey): Freshness => !s.runs[key].data ? "none" : isStale(s, key) ? "stale" : "fresh";

/** The whole plan's state, for the top bar: "none" until something ran, "stale" when any result is out of date. */
export function planFreshness(s: State): Freshness {
  const f = PLAN_STEPS.map((p) => freshness(s, p.key));
  if (f.every((x) => x === "none")) return "none";
  return f.some((x) => x !== "fresh") ? "stale" : "fresh";
}

/** Stable empty values for selectors: a fresh `[]` per call would re-render forever. */
export const NO_ISSUES: NonNullable<State["validation"]>["issues"] = [];

/** The working copy differs from the stored version it came from. */
export const isModified = (s: State) => s.version !== null && s.version.savedRevision !== s.revision;

