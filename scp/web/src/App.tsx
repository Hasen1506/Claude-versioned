import { BackToList, forgetList } from "./components/detail";
import { Component, lazy, Suspense, useEffect, useRef, useState, type ComponentType, type ErrorInfo, type ReactNode } from "react";
import { api } from "./api/client";
import { mayLeave } from "./lib/leaving";
import { shelved, unshelve, type Shelved } from "./state/shelf";
import { SapinaxisLogo } from "./components/SapinaxisLogo";
import { Badge, FontSwitch, LookSwitch, PageSkeleton, ThemeSwitch, pickLook, readTheme, useKeepInView, useTheme } from "./components/ui";
import { setPlanYear } from "./lib/format";
import { href, go, useRoute } from "./lib/router";
import { useBackOffer } from "./lib/cameFrom";
import { NAV, PAGES, navItemFor, type NavItem } from "./lib/nav";
import { TWIN_CATALOG, TWIN_CATEGORIES } from "./lib/twins";
import { cleanCompanyDisplayName } from "./lib/safeMath";
import { Home, markVisited } from "./pages/Home";
import { LandingPage } from "./pages/LandingPage";
import { Privacy } from "./pages/Privacy";
import { Account, signOut } from "./pages/Account";
import { SignInPage, signInCovers } from "./pages/SignInPage";
import { SaveBanner, SaveChip } from "./components/SaveStatus";
import { ImpactStrip } from "./components/ImpactStrip";
import { KeysHelp, RowsSwitch } from "./components/KeysHelp";
import { LessonStrip, startLesson } from "./components/LessonStrip";
import { installKeys } from "./lib/keys";
import { CommandPalette } from "./components/CommandPalette";
import { ConfirmDialogHost } from "./components/ConfirmDialog";
import { PrintPreviewHost } from "./components/PrintPreviewModal";
import { collab, useRealtimePresence } from "./lib/realtime";
import { filterNavForMode, MODE_META, useWorkspaceMode, type WorkspaceMode } from "./lib/workspaceMode";
import {
  adaptNavForIndustry,
  resolveIndustryProfile,
  type IndustryProfile,
} from "./lib/industryProfile";
import { closestFromTarget, isEditableTarget, pageDocumentTitle } from "./lib/domGuards";
import { freshness, isModified, planFreshness, store, useStore, NO_ISSUES, type Freshness, type RunKey } from "./state/store";

/** Retry a dynamic chunk once and perform a single guarded reload if a server rebuild rotated hashed asset filenames. */
function lazyWithRetry<T extends ComponentType<any>>(factory: () => Promise<{ default: T }>) {
  return lazy(async () => {
    try {
      const mod = await factory();
      try { sessionStorage.removeItem("scm_chunk_reloaded"); } catch { /* ignore */ }
      return mod;
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      const isChunkError = /Failed to fetch dynamically imported module|Importing a module script failed|ChunkLoadError|Loading chunk/i.test(msg);
      if (isChunkError) {
        try {
          const already = sessionStorage.getItem("scm_chunk_reloaded");
          if (!already) {
            sessionStorage.setItem("scm_chunk_reloaded", "1");
            window.location.reload();
            return new Promise<{ default: T }>(() => {});
          }
          sessionStorage.removeItem("scm_chunk_reloaded");
        } catch { /* ignore */ }
      }
      throw firstErr;
    }
  });
}

// Workspaces load on demand with stale-chunk auto-recovery so Landing Page first-load JS stays lean.
const Demand = lazyWithRetry(() => import("./pages/Demand").then((m) => ({ default: m.Demand })));
const Plan = lazyWithRetry(() => import("./pages/Plan").then((m) => ({ default: m.Plan })));
const Inventory = lazyWithRetry(() => import("./pages/Inventory").then((m) => ({ default: m.Inventory })));
const Promising = lazyWithRetry(() => import("./pages/Promising").then((m) => ({ default: m.Promising })));
const Capacity = lazyWithRetry(() => import("./pages/Capacity").then((m) => ({ default: m.Capacity })));
const Tower = lazyWithRetry(() => import("./pages/Tower").then((m) => ({ default: m.Tower })));
const Finance = lazyWithRetry(() => import("./pages/Finance").then((m) => ({ default: m.Finance })));
const MasterData = lazyWithRetry(() => import("./pages/MasterData").then((m) => ({ default: m.MasterData })));
const Buying = lazyWithRetry(() => import("./pages/Buying").then((m) => ({ default: m.Buying })));
const Schedule = lazyWithRetry(() => import("./pages/Schedule").then((m) => ({ default: m.Schedule })));
const MsmeHome = lazyWithRetry(() => import("./pages/MsmeHome").then((m) => ({ default: m.MsmeHome })));
const BillingStudio = lazyWithRetry(() => import("./pages/BillingStudio").then((m) => ({ default: m.BillingStudio })));
const Start = lazyWithRetry(() => import("./pages/Start").then((m) => ({ default: m.Start })));
const NewCompany = lazyWithRetry(() => import("./pages/Start").then((m) => ({ default: m.NewCompany })));
const Quality = lazyWithRetry(() => import("./pages/Quality").then((m) => ({ default: m.Quality })));
const Variants = lazyWithRetry(() => import("./pages/Variants").then((m) => ({ default: m.Variants })));
const Selling = lazyWithRetry(() => import("./pages/Selling").then((m) => ({ default: m.Selling })));
const Execution = lazyWithRetry(() => import("./pages/Execution").then((m) => ({ default: m.Execution })));
const Warehouse = lazyWithRetry(() => import("./pages/Warehouse").then((m) => ({ default: m.Warehouse })));
const Transport = lazyWithRetry(() => import("./pages/Transport").then((m) => ({ default: m.Transport })));
const Group = lazyWithRetry(() => import("./pages/Group").then((m) => ({ default: m.Group })));
const InventoryPolicy = lazyWithRetry(() => import("./pages/InventoryPolicy").then((m) => ({ default: m.InventoryPolicy })));
const Accounts = lazyWithRetry(() => import("./pages/Accounts").then((m) => ({ default: m.Accounts })));
const Outside = lazyWithRetry(() => import("./pages/Outside").then((m) => ({ default: m.Outside })));
const Scan = lazyWithRetry(() => import("./pages/Scan").then((m) => ({ default: m.Scan })));
const Versions = lazyWithRetry(() => import("./pages/Versions").then((m) => ({ default: m.Versions })));
const WhatIf = lazyWithRetry(() => import("./pages/WhatIf").then((m) => ({ default: m.WhatIf })));
const Proof = lazyWithRetry(() => import("./pages/Proof").then((m) => ({ default: m.Proof })));
const Sop = lazyWithRetry(() => import("./pages/Sop").then((m) => ({ default: m.Sop })));
const SopCycle = lazyWithRetry(() => import("./pages/SopCycle").then((m) => ({ default: m.SopCyclePage })));
const Network = lazyWithRetry(() => import("./pages/Network").then((m) => ({ default: m.Network })));
const Readiness = lazyWithRetry(() => import("./pages/Readiness").then((m) => ({ default: m.Readiness })));
const Setup = lazyWithRetry(() => import("./pages/Setup").then((m) => ({ default: m.Setup })));
const Material = lazyWithRetry(() => import("./pages/Material").then((m) => ({ default: m.Material })));
const Machines = lazyWithRetry(() => import("./pages/Machines").then((m) => ({ default: m.Machines })));
const History = lazyWithRetry(() => import("./pages/History").then((m) => ({ default: m.History })));
const Connections = lazyWithRetry(() => import("./pages/Connections").then((m) => ({ default: m.Connections })));
const SupplierPortal = lazyWithRetry(() => import("./pages/SupplierPortal").then((m) => ({ default: m.SupplierPortal })));
const ExecutiveBrief = lazyWithRetry(() => import("./pages/ExecutiveBrief").then((m) => ({ default: m.ExecutiveBrief })));

export function App() {
  const route = useRoute();
  const ds = useStore((s) => s.dataset);
  const supplier = route[0] === "portal" && !!route[1];   // a supplier on their link: no company of ours is opened
  const isAutostart = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("autostart") === "1";
  useEffect(() => {
    if (supplier) return;
    store.restore();
    if (store.get().dataset) {
      void store.planAll();
    } else if (isAutostart) {
      void api.example("chennai_port_pumps").then((ex) => {
        if (!store.get().dataset) {
          store.load(ex, null, true);
          const h = window.location.hash;
          if (!h || h === "#" || h === "#/") go("home");
          void store.planAll();
        }
      }).catch(() => { /* ignore */ });
    }
  }, [supplier, isAutostart]);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [wsMode] = useWorkspaceMode();
  const [keysOpen, setKeysOpen] = useState(false);
  useEffect(() => (supplier ? undefined : installKeys({
    help: () => setKeysOpen(true), search: () => { setNavOpen(false); setCmdOpen(true); }, plan: () => { if (store.get().dataset) void store.planAll(); },
  })), [supplier]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setNavOpen(false);
        setCmdOpen((v) => !v);
        return;
      }
      if (isEditableTarget(e.target) || !mod) return;
      if (e.key === "z" && !e.shiftKey) { e.preventDefault(); store.undo(); }
      if ((e.key === "z" && e.shiftKey) || e.key === "y") { e.preventDefault(); store.redo(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  setPlanYear(ds?.settings.planning_start);   // idempotent: dates print their year only outside the planning year
  // the S&OP cycle moved out of the capacity plan's tabs (N351): its old link opens it where it is now
  const page = route[0] === "sop" && route[1] === "cycle" ? "cycle" : route[0] || "home";
  const companyId = useStore((s) => s.company?.id);
  const signedIn = useStore((s) => !!s.session && !s.session.ended);
  const signedOut = useStore((s) => !s.session || !!s.session.ended);
  useEffect(() => { if (ds) markVisited(page); }, [page, ds]);
  useEffect(() => {
    if (supplier || !companyId || !signedIn) collab.disconnect();
    else collab.connect(`co:${companyId}`, page);
  }, [supplier, companyId, signedIn]);
  useEffect(() => {
    if (!supplier && ds) collab.updatePage(page);
  }, [supplier, ds, page]);
  const profile = resolveIndustryProfile(ds);
  const adaptedBase = ds ? adaptNavForIndustry(NAV, profile, true) : null;
  const item = ds
    ? (adaptedBase?.groups.flatMap((g) => g.items).find((it) => it.id === page || it.tabs?.some((t) => t.id === page)) ?? navItemFor(page))
    : undefined;
  const [navOpen, setNavOpen] = useState(false);   // phones: the rail opens over the page from the Menu button
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setNavOpen(false);
      document.querySelector<HTMLElement>(".nav-toggle")?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem("scp_rail_collapsed") === "1"; } catch { return false; }
  });
  const toggleRail = () => {
    setRailCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem("scp_rail_collapsed", next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  };
  const mainRef = useRef<HTMLElement>(null);
  const firstPage = useRef(true);
  // Only reset scroll when switching top-level pages (NOT when clicking a row or sub-item on the same screen!)
  useEffect(() => {
    setNavOpen(false);
    setCmdOpen(false);
    if (mainRef.current) mainRef.current.scrollTop = 0;
    forgetList();
    // A new page starts at its heading, for a keyboard or a screen reader too. The first page keeps the browser's own start.
    if (firstPage.current) { firstPage.current = false; return; }
    // A page loads in steps and may draw its heading again, so the focus is kept there until the reader does something.
    const main = mainRef.current;
    if (!main) return;
    const toHeading = () => {
      const h1 = main.querySelector<HTMLElement>("h1");
      if (h1 && (first || document.activeElement === document.body)) { first = false; h1.tabIndex = -1; h1.focus({ preventScroll: true }); }
    };
    let first = true;
    const seen = new MutationObserver(toHeading);
    const stop = () => { seen.disconnect(); clearTimeout(end); window.removeEventListener("pointerdown", stop, true); window.removeEventListener("keydown", stop, true); };
    const end = setTimeout(stop, 15_000);
    seen.observe(main, { childList: true, subtree: true });
    window.addEventListener("pointerdown", stop, true);
    window.addEventListener("keydown", stop, true);
    toHeading();
    return stop;
  }, [page, Boolean(ds)]);
  // the browser tab names the page and the company
  useEffect(() => {
    if (!ds && (page === "home" || !page)) {
      document.title = "SAPINAXIS 67: supply chain planning from Excel, with the reason for every number";   // the same as index.html, for a search engine that runs the page
      return;
    }
    document.title = pageDocumentTitle(page, PAGES, ds?.settings.company_name);
  }, [page, ds?.settings.company_name]);

  if (supplier) {
    return (
      <>
        <PageErrorBoundary resetKey={route.join("/")}>
          <Suspense fallback={<p className="faint">Opening your orders…</p>}><SupplierPortal token={route[1]} /></Suspense>
        </PageErrorBoundary>
        <ConfirmDialogHost />
        <PrintPreviewHost />
      </>
    );
  }
  // Root route ("/" or "#/") always renders the conversion-ready Landing Page unless ?autostart=1 is explicitly passed.
  const isRootRoute = route.length === 0 && !isAutostart;
  if (isRootRoute || (!ds && page !== "proof" && page !== "privacy" && page !== "account" && page !== "start" && page !== "new")) {
    return (
      <>
        <PageErrorBoundary resetKey={route.join("/")}>
          <LandingPage />
        </PageErrorBoundary>
        <ConfirmDialogHost />
        <PrintPreviewHost />
      </>
    );
  }
  if (signInCovers(route, signedOut)) {
    return (
      <>
        <PageErrorBoundary resetKey={route.join("/")}>
          <SignInPage route={route} onSignOut={() => void signOut()} />
        </PageErrorBoundary>
        <ConfirmDialogHost />
      </>
    );
  }
  return (
    <div className={`app ${navOpen ? "nav-open" : ""} ${railCollapsed ? "rail-collapsed" : ""}`}>
      <a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); mainRef.current?.focus(); }}>Skip to main content</a>
      <TopBar
        navOpen={navOpen}
        onNav={() => {
          setCmdOpen(false);
          setNavOpen((o) => !o);
        }}
        railCollapsed={railCollapsed}
        onToggleRail={toggleRail}
        onOpenCmd={() => {
          setNavOpen(false);
          setCmdOpen(true);
        }}
        onKeys={() => setKeysOpen(true)}
        page={page}
      />
      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} />
      {keysOpen && <KeysHelp onClose={() => setKeysOpen(false)} />}
      {navOpen && <div className="nav-scrim" onClick={() => setNavOpen(false)} aria-hidden />}
      {ds ? (
        <Rail
          page={page}
          route={route}
          profile={profile}
        />
      ) : (
        <nav className="rail" id="main-nav" aria-label="Main">
          <div className="rail-group">
            <a className="rail-item" href="#/">
              <RailIcon id="home" /><span className="rail-text">About</span>
            </a>
            <a className={`rail-item ${page === "start" || page === "new" ? "active" : ""}`} href={href("start")}>
              <RailIcon id="start" /><span className="rail-text">Bring your data</span>
            </a>
            <a className={`rail-item ${page === "account" ? "active" : ""}`} href={href("account")}>
              <RailIcon id="setup" /><span className="rail-text">Sign in</span>
            </a>
            <a className={`rail-item ${page === "proof" ? "active" : ""}`} href={href("proof")}>
              <RailIcon id="tower" /><span className="rail-text">Proof</span>
            </a>
          </div>
        </nav>
      )}
      <main className="main" id="main-content" tabIndex={-1} ref={mainRef}>
        {item?.tabs && wsMode !== "msme" && wsMode !== "executive" && <SectionTabs item={item} page={page} />}
        <CameBack />
        <SaveBanner />
        {ds && <LessonStrip page={page} />}
        {ds && <ImpactStrip />}
        <PageErrorBoundary resetKey={route.join("/")}>
        <Suspense fallback={<PageSkeleton />}>
        {page === "proof" ? <Proof route={route} />
          : page === "privacy" ? <Privacy />
          : page === "account" ? <Account route={route} />
          : page === "start" ? <Start key={route[1] ?? ""} ds={ds} asNew={route[1] === "new"} />
          : page === "new" ? <NewCompany />
          : !ds ? <LandingPage />
          : page === "msme" && route[1] === "billing" ? <BillingStudio ds={ds} />
          : page === "msme" ? <MsmeHome ds={ds} />
          : page === "data" ? <MasterData route={route} />
          : page === "settings" ? <MasterData route={["data", "settings"]} />
          : page === "readiness" ? <Readiness />
          : page === "setup" ? <Setup route={route} />
          : page === "material" ? <Material route={route} />
          : page === "machines" ? <Machines route={route} />
          : page === "capacity" ? <Capacity route={route} />
          : page === "network" ? <Network route={route} />
          : page === "demand" ? <Demand route={route} />
          : page === "inventory" ? <Inventory route={route} />
          : page === "sop" ? <Sop route={route} />
          : page === "cycle" ? <SopCycle />
          : page === "plan" ? <Plan route={route} />
          : page === "schedule" ? <Schedule route={route} />
          : page === "promise" ? <Promising route={route} />
          : page === "execution" ? <Execution route={route} />
          : page === "quality" ? <Quality ds={ds} />
          : page === "variants" ? <Variants ds={ds} />
          : page === "warehouse" ? <Warehouse route={route} />
          : page === "transport" ? <Transport route={route} />
          : page === "outside" ? <Outside route={route} />
          : page === "scan" ? <Scan route={route} />
          : page === "buying" ? <Buying route={route} />
          : page === "selling" ? <Selling route={route} />
          : page === "finance" ? <Finance route={route} />
          : page === "group" ? <Group route={route} />
          : page === "accounts" ? <Accounts route={route} />
          : page === "policy" ? <InventoryPolicy route={route} />
          : page === "tower" ? <Tower route={route} />
          : page === "versions" ? <Versions />
          : page === "whatif" ? <WhatIf />
          : page === "history" ? <History />
          : page === "connections" ? <Connections route={route} />
          : page === "executive" || (wsMode === "executive" && (page === "home" || !page)) ? <ExecutiveBrief ds={ds} />
          : wsMode === "msme" && (page === "home" || !page) ? <MsmeHome ds={ds} />
          : <div className="content"><Home ds={ds} /></div>}
        </Suspense>
        </PageErrorBoundary>
        <BackToList />
      </main>
      <ConfirmDialogHost />
      <PrintPreviewHost />
    </div>
  );
}

/** After a link inside a page opened another page: the way back to what was being done. */
function CameBack() {
  const from = useBackOffer();
  if (!from) return null;
  const label = from.page === "home" ? "Home" : from.page === "start" ? "your files" : from.page === "account" ? "your account"
    : PAGES.find((p) => p.id === from.page)?.label;
  return <a className="cameback" href={from.hash} data-testid="back-to-page"><span aria-hidden>←</span> Back to {label ?? "where you were"}</a>;
}

class PageErrorBoundary extends Component<
  { resetKey: string; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Page render error:", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    const isChunk = /Failed to fetch dynamically imported module|Importing a module script failed|ChunkLoadError|Loading chunk/i.test(this.state.error.message || "");
    return (
      <div className="content">
        <div className="banner error" role="alert" data-testid="page-error-boundary">
          <Badge sev="error">{isChunk ? "App updated" : "View error"}</Badge>
          <span>
            {isChunk
              ? <>A newer version of this screen is ready. Reload once to sync the latest assets. Your dataset is safe.</>
              : <>This screen hit an unexpected error: <b>{this.state.error.message || "Render failed"}</b>. Your dataset is safe.</>}
          </span>
          <span className="spacer" />
          {isChunk
            ? <button className="btn sm primary" onClick={() => window.location.reload()}>Reload app</button>
            : <button className="btn sm" onClick={() => this.setState({ error: null })}>Retry view</button>}
          <a className="btn sm ghost" href={href("home")}>Back to Home</a>
        </div>
      </div>
    );
  }
}

/** The one button that calculates everything. Yellow only when something needs calculating. */
function PlanButton() {
  const planning = useStore((s) => s.planning);
  const f = useStore(planFreshness);
  const blocked = useStore((s) => !!s.validation?.blocking || s.schemaErrors.length > 0);
  // nothing worth calculating yet: no places, or the checklist still has things to do (e.g. no demand at all)
  const empty = useStore((s) => !s.dataset?.locations?.length || (s.validation?.setup ?? []).some((i) => i.status === "todo"));
  if (planning) {
    return <button className="btn plan-btn" disabled aria-live="polite">
      <span className="spin" aria-hidden />Planning… {planning.done + 1}/{planning.of}</button>;
  }
  const isStalePlan = f === "stale" && !blocked && !empty;
  const isUnplanned = f === "none" && !blocked && !empty;
  return (
    <button
      className={`btn plan-btn ${isStalePlan ? "accent" : isUnplanned ? "primary" : ""}`}
      onClick={() => store.planAll()}
      data-freshness={f}
      title={
        blocked
          ? "Fix the data problems first (Set up → Data check)"
          : empty
            ? "Your company isn't fully set up yet: see the Data check"
            : isStalePlan
              ? "Your data changed — click to recalculate Demand, MRP, Capacity, Buying & Finance."
              : "All modules are up to date. Click to re-run every engine."
      }
    >
      <span>{isStalePlan ? "Recalculate all" : "Plan"}<span className="plan-more">{isStalePlan ? "" : " everything"}</span></span>
    </button>
  );
}

function AppearanceMenu({ page }: { page: string }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useWorkspaceMode();
  const water = useTheme() === "water";
  const hasData = useStore((s) => !!s.dataset);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div className="menu-wrap" ref={ref}>
      <button
        type="button"
        className="btn ghost sm"
        aria-label="Style: look, colours and font"
        aria-expanded={open}
        title="Look, colour theme and font"
        data-testid="appearance-btn"
        onClick={() => setOpen((o) => !o)}
        style={{ gap: 6, height: 32, padding: "0 10px" }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor" opacity="0.22" />
          <path d="M12 3v18" />
        </svg>
        <span>Style</span>
      </button>
      {open && (
        <div className="menu appearance-pop" role="dialog" aria-label="Appearance settings" data-testid="appearance-popover">
          <div className="app-pop-group">
            <div className="app-pop-label">Look</div>
            <LookSwitch />
          </div>
          {!water && <>
            <div className="app-pop-group">
              <div className="app-pop-label">Color Theme</div>
              <ThemeSwitch />
            </div>
            <div className="app-pop-group">
              <div className="app-pop-label">Font &amp; Scale</div>
              <FontSwitch />
            </div>
          </>}
          {hasData && (
            <div className="app-pop-group">
              <div className="app-pop-label">Rows</div>
              <RowsSwitch />
            </div>
          )}
          {hasData && (
            <div className="app-pop-group">
              <div className="app-pop-label">View</div>
              <div className="seg" role="group" aria-label="View">
                {(["guided", "expert", "executive", "msme"] as WorkspaceMode[]).map((m) => (
                  <button key={m} type="button" className={mode === m ? "on" : ""} aria-pressed={mode === m}
                    title={`${MODE_META[m].label}: ${MODE_META[m].summary}`} data-testid={`mode-btn-${m}`}
                    onClick={() => {
                      setMode(m);
                      if (m === "msme") go("msme");
                      else if (m === "executive" || page === "msme") go("home");
                    }}>
                    {MODE_META[m].short}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Quick Twin Switcher dropdown in the workspace header for all 12 Industry Digital Twins. */
function TwinSwitcher({ activeCompany }: { activeCompany: string }) {
  const [open, setOpen] = useState(false);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [mine, setMine] = useState<Shelved[]>([]);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setFailed(null);
    void shelved(store.get().session?.user.id).then(setMine, () => setMine([]));
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", esc); };
  }, [open]);

  const display = cleanCompanyDisplayName(activeCompany);

  const pickTwin = async (id: string) => {
    if (!(await mayLeave("the example"))) return;
    setLoadingId(id);
    try {
      const ds = await api.example(id);
      store.load(ds, null, true);
      void store.planAll();
      setOpen(false);
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingId(null);
    }
  };

  const pickMine = async (it: Shelved) => {
    if (!(await mayLeave(it.name))) return;
    setLoadingId(it.id);
    try {
      const ds = await unshelve(it.id);
      if (!ds) throw new Error(`${it.name} is no longer kept in this browser.`);
      store.load(ds, null, false, it.of ?? null);
      void store.planAll();
      setOpen(false);
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingId(null);
    }
  };

  return (
    <div className="menu-wrap twin-switcher-wrap" ref={ref}>
      <button
        type="button"
        className="twin-switcher-btn"
        aria-expanded={open}
        aria-haspopup="menu"
        title={`${activeCompany}: open another company`}
        onClick={() => setOpen((o) => !o)}
        data-testid="twin-switcher-btn"
      >
        <span className="twin-switcher-name">{loadingId ? "Switching…" : display}</span>
        <span className="twin-switcher-caret" aria-hidden>▾</span>
      </button>
      {open && (
        <div className="menu twin-switcher-menu" role="menu" aria-label="Open another company" data-testid="twin-switcher-menu">
          <div className="twin-menu-head">
            <span>Companies</span>
            <a href={href("account")} onClick={() => setOpen(false)}>Companies on the server</a>
          </div>
          <div className="twin-menu-create-bar">
            <a
              href={href("setup", "company")}
              className="twin-menu-create-link"
              onClick={() => setOpen(false)}
              data-testid="twin-menu-company-settings"
            >
              Company settings
            </a>
            <a
              href={href("start", "new")}
              className="twin-menu-create-link"
              onClick={() => setOpen(false)}
              data-testid="twin-menu-new-company"
            >
              + New company from your files
            </a>
          </div>
          {failed && <div className="banner error" role="alert">{failed}</div>}
          {mine.length > 0 && <div className="twin-menu-group">
            <div className="twin-menu-cat">Kept in this browser</div>
            {mine.map((it) => <button key={it.id} type="button" role="menuitem" className="twin-menu-item" disabled={!!loadingId} onClick={() => void pickMine(it)}>
              <span className="twin-menu-item-name"><b>{it.name}</b><span className="faint small">{it.products.toLocaleString()} {it.products === 1 ? "product" : "products"}, {it.of ? "with your unsaved changes, kept" : "closed"} {new Date(it.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span></span>
            </button>)}
          </div>}
          {TWIN_CATEGORIES.map((cat) => (
            <div key={cat} className="twin-menu-group">
              <div className="twin-menu-cat">Examples: {cat}</div>
              {TWIN_CATALOG.filter((t) => t.category === cat).map((t) => {
                const isCurrent = display.toLowerCase().includes(t.shortName.toLowerCase());
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="menuitem"
                    disabled={!!loadingId}
                    className={`twin-menu-item ${isCurrent ? "active" : ""}`}
                    onClick={() => void pickTwin(t.id)}
                    data-testid={`switch-twin-${t.id}`}
                  >
                    <span className="twin-menu-item-name">
                      <b>{t.shortName}</b>
                      <span className="faint small">{t.industry}</span>
                    </span>
                    {isCurrent && <span className="twin-menu-item-badge">Open</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Menu({ children, label }: { children: React.ReactNode; label: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div className="menu-wrap" ref={ref}>
      <button className="btn ghost icon-btn" aria-label={label} aria-expanded={open} title={label} onClick={() => setOpen(!open)}>⋯</button>
      {open && <div className="menu" role="menu" onClick={(e) => { if (closestFromTarget(e.target, "[data-close]")) setOpen(false); }}>{children}</div>}
    </div>
  );
}

function RailIcon({ id }: { id: string }) {
  const key = id.split("/")[0];
  const props = { width: 15, height: 15, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, className: "rail-icon", "aria-hidden": true as const };
  switch (id) {
    case "msme/billing":
      return <svg {...props}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M8 13h8" /><path d="M8 17h5" /></svg>;
    case "start":
      return <svg {...props}><path d="M12 15V3" /><path d="m7 8 5-5 5 5" /><path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" /></svg>;
    default:
      break;
  }
  switch (key) {
    case "home":
    case "msme":
      return <svg {...props}><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /></svg>;
    case "demand":
      return <svg {...props}><path d="M3 17l6-6 4 4 7-7" /><path d="M15 8h5v5" /></svg>;
    case "plan":
      return <svg {...props}><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" /><path d="M3.27 6.96 12 12.01l8.73-5.05" /><path d="M12 22.08V12" /></svg>;
    case "cycle":
      return <svg {...props}><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" /></svg>;
    case "promise":
      return <svg {...props}><path d="M9 11l3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>;
    case "selling":
      return <svg {...props}><path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2z" /><path d="M9 8h6" /><path d="M9 12h6" /></svg>;
    case "buying":
      return <svg {...props}><circle cx="9" cy="20" r="1.5" /><circle cx="18" cy="20" r="1.5" /><path d="M2 3h3l2.4 12.2a2 2 0 0 0 2 1.6h9.4a2 2 0 0 0 2-1.6L22 7H6" /></svg>;
    case "execution":
      return <svg {...props}><path d="M2 20h20" /><path d="M4 20V8l6 4V8l6 4V4h4v16" /></svg>;
    case "finance":
      return <svg {...props}><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M2 10h20" /><path d="M6 15h4" /></svg>;
    case "tower":
      return <svg {...props}><path d="M12 20V10" /><path d="M18 20V4" /><path d="M6 20v-4" /></svg>;
    case "network":
      return <svg {...props}><circle cx="6" cy="18" r="3" /><circle cx="18" cy="6" r="3" /><circle cx="18" cy="18" r="3" /><path d="M8.6 16.6 15.4 7.4" /><path d="M9 18h6" /></svg>;
    case "whatif":
      return <svg {...props}><path d="M9 3h6" /><path d="M10 3v5.4a2 2 0 0 1-.4 1.2L5 16a3 3 0 0 0 2.4 4.8h9.2A3 3 0 0 0 19 16l-4.6-6.4a2 2 0 0 1-.4-1.2V3" /></svg>;
    default:
      return <svg {...props}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" /></svg>;
  }
}

function TopBar({
  navOpen,
  onNav,
  railCollapsed,
  onToggleRail,
  onOpenCmd,
  onKeys,
  page,
}: {
  navOpen: boolean;
  onNav: () => void;
  railCollapsed: boolean;
  onToggleRail: () => void;
  onOpenCmd: () => void;
  onKeys: () => void;
  page: string;
}) {
  const ds = useStore((s) => s.dataset);
  const canUndo = useStore((s) => s.canUndo);
  const canRedo = useStore((s) => s.canRedo);
  const undoElsewhere = useStore((s) => s.undoElsewhere);
  const redoElsewhere = useStore((s) => s.redoElsewhere);
  const where = (id: string) => PAGES.find((p) => p.id === id)?.label ?? (id === "data" ? "Master data" : id);
  const engineError = useStore((s) => s.engineError);
  const schemaBad = useStore((s) => s.schemaErrors.length > 0);
  const version = useStore((s) => s.version);
  const modified = useStore(isModified);
  const company = useStore((s) => s.company);
  const session = useStore((s) => s.session);

  const water = useTheme() === "water";
  const [themeNow, setThemeNow] = useState(() => readTheme());
  useEffect(() => {
    const syncTheme = () => setThemeNow(readTheme());
    const obs = new MutationObserver(syncTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  const logoTheme: "dark" | "light" = themeNow === "noir" ? "dark" : "light";

  const exportJson = () => {
    if (!ds) return;
    const blob = new Blob([JSON.stringify(ds, null, 1)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(ds.settings.company_name || "network").replace(/[^\w-]+/g, "_")}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  return (
    <header className="topbar">
      <button className="btn ghost nav-toggle" aria-expanded={navOpen} aria-controls="main-nav" onClick={onNav}>{navOpen ? "✕ Close" : "☰ Menu"}</button>
      <button
        type="button"
        className="btn ghost icon-btn rail-collapse-btn"
        onClick={onToggleRail}
        aria-label={railCollapsed ? "Show navigation menu" : "Hide navigation menu"}
        aria-expanded={!railCollapsed}
        title={railCollapsed ? "Show left navigation menu" : "Hide left navigation menu for wider workspace"}
        data-testid="toggle-left-rail"
      >
        {railCollapsed ? "☰" : "«"}
      </button>
      <a className="brand" href="#/" data-testid="topbar-brand-logo">
        <SapinaxisLogo variant="lockup" theme={logoTheme} size={26} />
      </a>
      {ds && (
        <nav className="crumb-trail" aria-label="Company">
          <TwinSwitcher activeCompany={ds.settings.company_name} />
        </nav>
      )}
      {ds && <SaveChip />}
      {ds && version && (!company || company.live) && <a className="version-chip" href={href("versions")} title="Versions and what-ifs: save, branch and compare">
        {version.name} · {version.kind}{modified && <span className="mod"> · unsaved</span>}</a>}
      {ds && engineError && <Badge sev="error">Engine not answering</Badge>}
      {ds && !engineError && schemaBad && <a href={href("readiness")}><Badge sev="error">Invalid values</Badge></a>}
      <span className="spacer" />
      {ds && (
        <button
          type="button"
          className="topbar-search"
          onClick={onOpenCmd}
          data-testid="topbar-search-btn"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <span>Search…</span>
          <kbd>⌘K</kbd>
        </button>
      )}
      {ds && <PresenceAvatars />}
      {ds && <>
        <PlanButton />
        <button className="btn ghost icon-btn" aria-label="Undo" disabled={!canUndo} onClick={() => store.undo()}
          title={undoElsewhere ? `The last change was made on ${where(undoElsewhere)}: open it to undo it` : "Undo the last change on this screen (Ctrl+Z)"}>↶</button>
        <button className="btn ghost icon-btn" aria-label="Redo" disabled={!canRedo} onClick={() => store.redo()}
          title={redoElsewhere ? `The change to redo was made on ${where(redoElsewhere)}: open it to redo it` : "Redo on this screen (Ctrl+Shift+Z)"}>↷</button>
      </>}
      <AppearanceMenu page={page} />
      <Menu label="More">
        {ds && <>
          <a role="menuitem" data-close href={href("start")}>Bring in files…</a>
          <button role="menuitem" data-close onClick={exportJson}>Save a copy as a file</button>
          <a role="menuitem" data-close href={href("versions")}>Versions and what-ifs</a>
          <a role="menuitem" data-close href={href("whatif")}>What if… side by side</a>
          {company && <a role="menuitem" data-close href={href("history")}>History: who changed what</a>}
          {company?.live && <a role="menuitem" data-close href={href("connections")}>Connections: ERP, imports, e-mail</a>}
          <a role="menuitem" data-close href={href("proof")}>Proof: check the numbers</a>
          <button role="menuitem" data-close onClick={() => void startLesson()}>Learn by doing one week</button>
          <button role="menuitem" data-close onClick={onKeys}>Keyboard</button>
          <hr />
        </>}
        <button role="menuitem" data-close className="phone-only" onClick={() => pickLook(!water)}>{water ? "Use the current look" : "Use the Water look"}</button>
        <a role="menuitem" data-close href={href("account")}>{session ? `${session.user.name}: account and companies` : "Sign in"}</a>
        {ds && <>
          <hr />
          <button
            role="menuitem"
            data-close
            data-testid="close-dataset-btn"
            onClick={async () => {
              if (!(await mayLeave())) return;
              store.clear();
              go();
            }}
          >
            {company ? "Close company & return to start" : "Close dataset"}
          </button>
        </>}
      </Menu>
    </header>
  );
}

/** Connected collaborator badges in the top bar (only visible when real peers are online in the same company/plan). */
function PresenceAvatars() {
  const { connected, peers, clientId } = useRealtimePresence();
  const others = peers.filter((p) => p.clientId !== clientId);
  if (!connected || others.length === 0) return null;
  const shown = others.slice(0, 3);
  const extra = others.length - shown.length;
  const summary = others.map((p) => `${p.name} (${p.page || "home"})`).join(", ");
  return (
    <div
      className="presence-bar"
      data-testid="presence-avatars"
      title={`Live viewers in this plan: ${summary}`}
      aria-label={`${others.length} other ${others.length === 1 ? "session" : "sessions"} viewing this plan`}
    >
      <span className="presence-live-dot" aria-hidden />
      <span className="presence-label">{others.length} live</span>
      {shown.map((p) => {
        const initials = p.name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "P";
        return (
          <span
            key={p.clientId}
            className="presence-avatar"
            style={{ background: p.color }}
            title={`${p.name} · viewing ${p.page || "home"}`}
          >
            {initials}
          </span>
        );
      })}
      {extra > 0 && <span className="presence-extra">+{extra}</span>}
    </div>
  );
}

/** The rail: one link per question, grouped, for the chosen view and the company's industry. */
function Rail({
  page,
  route,
  profile,
}: {
  page: string;
  route: string[];
  profile: IndustryProfile;
}) {
  const [mode, setMode] = useWorkspaceMode();
  const { groups: navGroups } = adaptNavForIndustry(filterNavForMode(NAV, mode), profile, true); // the industry's words, never fewer pages
  const errors = useStore((s) => (s.validation?.issues ?? NO_ISSUES).filter((i) => i.severity === "error").length + s.schemaErrors.length);
  const offTrack = useStore((s) => {
    const tower = s.runs.tower.data;
    return tower?.ok && freshness(s, "tower") !== "none" ? tower.kpis.filter((k) => k.status === "critical").length : 0;
  });
  const planning = useStore((s) => !!s.planning);
  const hasLocs = useStore((s) => !!s.dataset?.locations?.length);
  const live = useStore((s) => !!s.company?.live);
  const hasSession = useStore((s) => !!s.session);
  const runItems = navGroups.flatMap((g) => g.items).filter((it): it is NavItem & { run: RunKey } => !!it.run);
  const freshSig = useStore((s) => runItems.map((it) => `${it.id}:${freshness(s, it.run)}`).join("|"));
  const freshMap = new Map(freshSig ? freshSig.split("|").map((p) => { const i = p.lastIndexOf(":"); return [p.slice(0, i), p.slice(i + 1) as Freshness] as const; }) : []);
  const active = navItemFor(page);
  const fullRoute = route.slice(0, 2).join("/") || "home";
  const isItemActive = (id: string) => {
    if (id.includes("/")) return fullRoute === id;
    if (id === "msme") return (page === "msme" && !route[1]) || (mode === "msme" && (page === "home" || !page));
    if (id === "home") return active?.id === "home" || page === "executive";
    return active?.id === id || page === id;
  };
  const right = (it: NavItem) => {
    if (it.id === "setup" && errors) return <Badge sev="error">{errors}</Badge>;
    if (it.id === "tower" && offTrack) return <span className="rail-count" title={`${offTrack} measures off target`}>{offTrack}</span>;
    if (!it.run || planning || !hasLocs) return null;
    const f = freshMap.get(it.id) ?? "none";
    if (f === "fresh") return null;
    return <span className={`rail-dot ${f}`} title={f === "stale" ? "Out of date: the data changed after this was calculated" : "Not calculated yet"}>
      <span className="sr">{f === "stale" ? "out of date" : "not calculated"}</span></span>;
  };
  return (
    <nav className="rail" id="main-nav" aria-label="Main">
      {navGroups.map((g, i) => (
        <div className="rail-group" key={g.label ?? i}>
          {g.label && <div className="rail-label">{g.label}</div>}
          {g.items.map((it) => {
            const on = isItemActive(it.id);
            return (
              <a key={it.id} className={`rail-item ${on ? "active" : ""}`} href={href(...it.id.split("/"))} title={it.question}
                aria-current={on ? "page" : undefined} data-fresh={it.run ? (freshMap.get(it.id) ?? "none") : undefined}>
                <RailIcon id={it.id} />
                <span className="rail-text">{it.label}</span>{right(it)}
              </a>
            );
          })}
        </div>
      ))}
      {(mode === "guided" || mode === "expert") && <div className="rail-hidden-toggle">
        <button type="button" className="linkish small" data-testid="rail-mode" title={MODE_META[mode === "guided" ? "expert" : "guided"].summary}
          onClick={() => setMode(mode === "guided" ? "expert" : "guided")}>{mode === "guided" ? "Show all pages" : "Show fewer pages"}</button>
      </div>}
      <div className="rail-foot">
        <a className={page === "account" || page === "history" ? "active" : ""} href={href("account")}>{hasSession ? "Account" : "Sign in"}</a>
        {live && <a className={page === "connections" ? "active" : ""} href={href("connections")}>Connections</a>}
        <a className={page === "proof" ? "active" : ""} href={href("proof")}>Proof</a>
      </div>
    </nav>
  );
}

/** Tabs across the top of a section with more than one page (Supply, Customer orders, Set up). */
function SectionTabs({ item, page }: { item: NavItem; page: string }) {
  const errors = useStore((s) => (s.validation?.issues ?? NO_ISSUES).filter((i) => i.severity === "error").length + s.schemaErrors.length);
  const planning = useStore((s) => !!s.planning);
  const tabs = item.tabs!;
  const freshSig = useStore((s) => tabs.map((t) => `${t.id}:${t.run ? freshness(s, t.run) : ""}`).join("|"));
  const freshMap = new Map(freshSig ? freshSig.split("|").map((p) => { const i = p.lastIndexOf(":"); return [p.slice(0, i), p.slice(i + 1) as Freshness | ""] as const; }) : []);
  const bar = useRef<HTMLElement>(null);
  useKeepInView(bar, "a.on", page);
  return (
    <nav ref={bar} className="section-tabs" aria-label={`${item.label} pages`}>
      {tabs.map((t) => {
        const rawF = freshMap.get(t.id);
        const f = rawF ? (rawF as Freshness) : undefined;
        return (
          <a key={t.id} href={href(t.id)} className={t.id === page ? "on" : ""} aria-current={t.id === page ? "page" : undefined}
            title={t.question} data-fresh={f}>
            {t.label}
            {t.id === "readiness" && errors > 0 && <Badge sev="error">{errors}</Badge>}
            {f === "stale" && !planning && <span className="rail-dot stale" title="Out of date: the data changed after this was calculated"><span className="sr">out of date</span></span>}
          </a>
        );
      })}
    </nav>
  );
}


