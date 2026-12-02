import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState, type ComponentType, type ErrorInfo, type ReactNode } from "react";
import { api } from "./api/client";
import type { Dataset, ExampleInfo } from "./api/types";
import { Badge, Empty, ThemeSwitch } from "./components/ui";
import { setPlanYear } from "./lib/format";
import { href, go, useRoute } from "./lib/router";
import { NAV, PAGES, navItemFor, type NavItem } from "./lib/nav";
import { Home, markVisited } from "./pages/Home";
import { blankCompany, CompanyForm, nextMonday, type CompanyValues } from "./pages/Company";
import { Account, CompanyList, SignIn, useAuthConfig } from "./pages/Account";
import { SaveBanner, SaveChip } from "./components/SaveStatus";
import { ImpactStrip } from "./components/ImpactStrip";
import { CommandPalette } from "./components/CommandPalette";
import { FlowRibbon } from "./components/FlowRibbon";
import { collab, useRealtimePresence } from "./lib/realtime";
import { filterNavForMode, MODE_META, setWorkspaceMode, useWorkspaceMode, type WorkspaceMode } from "./lib/workspaceMode";
import { freshness, isModified, planFreshness, store, useStore, NO_ISSUES } from "./state/store";

// Core high-frequency planning workspaces are bundled upfront so switching tabs is instant with zero chunk lag.
import { Demand } from "./pages/Demand";
import { Plan } from "./pages/Plan";
import { Inventory } from "./pages/Inventory";
import { Promising } from "./pages/Promising";
import { Capacity } from "./pages/Capacity";
import { Tower } from "./pages/Tower";
import { Finance } from "./pages/Finance";
import { MasterData } from "./pages/MasterData";
import { Buying } from "./pages/Buying";
import { Schedule } from "./pages/Schedule";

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

// Secondary workspaces load on demand with stale-chunk auto-recovery.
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

/** Open a dataset and calculate everything, so no page opens empty. */
function openAndPlan(ds: Dataset) {
  store.load(ds);
  go("home");
  void store.planAll();
}

export function App() {
  const route = useRoute();
  const ds = useStore((s) => s.dataset);
  const supplier = route[0] === "portal" && !!route[1];   // a supplier on their link: no company of ours is opened
  useEffect(() => {
    if (supplier) return;
    store.restore();
    if (store.get().dataset) void store.planAll();
  }, [supplier]);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [wsMode] = useWorkspaceMode();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
        return;
      }
      const typing = (e.target as HTMLElement)?.closest("input, textarea, select");
      if (!mod || typing) return;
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
  const userName = useStore((s) => s.session?.user.name);
  const collabState = useRealtimePresence();
  useEffect(() => { if (ds) markVisited(page); }, [page, ds]);
  useEffect(() => {
    if (supplier || !ds) {
      collab.disconnect();
      return;
    }
    const room = companyId ? `co:${companyId}` : `ds:${(ds.settings.company_name || "local").slice(0, 48)}`;
    collab.connect(room, userName || "Planner", page);
  }, [supplier, ds?.settings.company_name, companyId, userName]);
  useEffect(() => {
    if (!supplier && ds) collab.updatePage(page);
  }, [supplier, ds, page]);
  const item = ds ? navItemFor(page) : undefined;
  const [navOpen, setNavOpen] = useState(false);   // phones: the rail opens over the page from the Menu button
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
  // Only reset scroll when switching top-level pages (NOT when clicking a row or sub-item on the same screen!)
  useEffect(() => {
    setNavOpen(false);
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [page, Boolean(ds)]);
  if (supplier) {
    return <Suspense fallback={<p className="faint">Opening your orders…</p>}><SupplierPortal token={route[1]} /></Suspense>;
  }
  return (
    <div className={`app ${navOpen ? "nav-open" : ""} ${railCollapsed ? "rail-collapsed" : ""}`}>
      <TopBar navOpen={navOpen} onNav={() => setNavOpen((o) => !o)} railCollapsed={railCollapsed} onToggleRail={toggleRail} />
      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} />
      {navOpen && <div className="nav-scrim" onClick={() => setNavOpen(false)} aria-hidden />}
      {ds ? <Rail page={page} onOpenCmd={() => setCmdOpen(true)} onCollapse={toggleRail} /> : (
        <nav className="rail" id="main-nav" aria-label="Main">
          <div className="rail-group">
            <a className={`rail-item ${page !== "proof" && page !== "account" ? "active" : ""}`} href="#/">Start</a>
            <a className={`rail-item ${page === "account" ? "active" : ""}`} href={href("account")}>Sign in and companies</a>
            <a className={`rail-item ${page === "proof" ? "active" : ""}`} href={href("proof")}>Proof</a>
          </div>
        </nav>
      )}
      <main className="main" ref={mainRef}>
        {ds && <FlowRibbon page={page} />}
        {item?.tabs && <SectionTabs item={item} page={page} />}
        <SaveBanner />
        {collabState.notice && (
          <div className="banner info" role="status" data-testid="collab-notice">
            <span><b>{collabState.notice.byName}</b>: {collabState.notice.summary}</span>
            <span className="spacer" />
            <button className="btn sm ghost" onClick={() => collab.dismissNotice()} aria-label="Dismiss update notice">✕</button>
          </div>
        )}
        {ds && <ImpactStrip />}
        <PageErrorBoundary resetKey={route.join("/")}>
        <Suspense fallback={<div className="content"><p className="muted" aria-live="polite">Opening the page…</p></div>}>
        {page === "proof" ? <Proof route={route} />
          : page === "account" ? <Account route={route} />
          : !ds ? <div className="content"><Welcome /></div>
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
          : <div className="content"><Home ds={ds} /></div>}
        </Suspense>
        </PageErrorBoundary>
      </main>
    </div>
  );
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
  return (
    <button className={`btn plan-btn ${f !== "fresh" && !blocked && !empty ? "accent" : ""}`} onClick={() => store.planAll()}
      title={blocked ? "Fix the data problems first (Set up → Data check)" : empty ? "Your company isn't fully set up yet: see the Data check" : "Calculate every result from the current data. Your data is not changed."}>
      Plan<span className="plan-more">{f === "stale" ? " everything again" : " everything"}</span>
    </button>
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
      {open && <div className="menu" role="menu" onClick={(e) => { if ((e.target as HTMLElement).closest("[data-close]")) setOpen(false); }}>{children}</div>}
    </div>
  );
}

function TopBar({ navOpen, onNav, railCollapsed, onToggleRail }: { navOpen: boolean; onNav: () => void; railCollapsed: boolean; onToggleRail: () => void }) {
  const ds = useStore((s) => s.dataset);
  const canUndo = useStore((s) => s.canUndo);
  const canRedo = useStore((s) => s.canRedo);
  const undoElsewhere = useStore((s) => s.undoElsewhere);
  const redoElsewhere = useStore((s) => s.redoElsewhere);
  const where = (id: string) => PAGES.find((p) => p.id === id)?.label ?? (id === "data" ? "Master data" : id);
  const engineError = useStore((s) => s.engineError);
  const schemaBad = useStore((s) => s.schemaErrors.length > 0);
  const file = useRef<HTMLInputElement>(null);
  const version = useStore((s) => s.version);
  const modified = useStore(isModified);
  const company = useStore((s) => s.company);
  const session = useStore((s) => s.session);

  const exportJson = () => {
    if (!ds) return;
    const blob = new Blob([JSON.stringify(ds, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(ds.settings.company_name || "network").replace(/[^\w-]+/g, "_")}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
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
      <a className="brand" href={ds ? href("home") : "#/"} aria-label="SCM Home"><span className="brand-mark">S</span><span className="brand-name">SCM</span></a>
      {ds && <span className="company" title={ds.settings.company_name}>{ds.settings.company_name}</span>}
      {ds && <SaveChip />}
      {ds && version && (!company || company.live) && <a className="version-chip" href={href("versions")} title="Versions and what-ifs: save, branch and compare">
        {version.name} · {version.kind}{modified && <span className="mod"> · unsaved changes</span>}</a>}
      {ds && engineError && <Badge sev="error">Engine not answering</Badge>}
      {ds && !engineError && schemaBad && <a href={href("readiness")}><Badge sev="error">Invalid values</Badge></a>}
      <span className="spacer" />
      {ds && <PresenceAvatars />}
      {ds && <>
        <PlanButton />
        <button className="btn ghost icon-btn" aria-label="Undo" disabled={!canUndo} onClick={() => store.undo()}
          title={undoElsewhere ? `The last change was made on ${where(undoElsewhere)}: open it to undo it` : "Undo the last change on this screen (Ctrl+Z)"}>↶</button>
        <button className="btn ghost icon-btn" aria-label="Redo" disabled={!canRedo} onClick={() => store.redo()}
          title={redoElsewhere ? `The change to redo was made on ${where(redoElsewhere)}: open it to redo it` : "Redo on this screen (Ctrl+Shift+Z)"}>↷</button>
      </>}
      {!ds && <button className="btn" onClick={() => file.current?.click()}>Import a file</button>}
      <Menu label="More">
        {ds && <>
          <button role="menuitem" data-close onClick={() => file.current?.click()}>Import a dataset file…</button>
          <button role="menuitem" data-close onClick={exportJson}>Export this dataset</button>
          <a role="menuitem" data-close href={href("versions")}>Versions and what-ifs</a>
          <a role="menuitem" data-close href={href("whatif")}>What if… side by side</a>
          {company && <a role="menuitem" data-close href={href("history")}>History: who changed what</a>}
          {company?.live && <a role="menuitem" data-close href={href("connections")}>Connections: ERP, imports, e-mail</a>}
          <a role="menuitem" data-close href={href("proof")}>Proof: check the numbers</a>
          <hr />
        </>}
        <a role="menuitem" data-close href={href("account")}>{session ? `${session.user.name}: companies and people` : "Sign in"}</a>
        <div className="menu-row"><span>Theme</span><ThemeSwitch /></div>
        {ds && <>
          <hr />
          <button role="menuitem" data-close onClick={() => {
            const ask = company ? `Close ${company.name} on this browser? It stays on the server.` : "Close this dataset? Export it first if you want to keep it.";
            if (window.confirm(ask)) { store.clear(); go(); }
          }}>{company ? "Close the company" : "Close dataset"}</button>
        </>}
      </Menu>
      <input ref={file} type="file" accept="application/json,.json" hidden onChange={async (e) => {
        const f = e.target.files?.[0];
        e.target.value = "";
        if (!f) return;
        try {
          openAndPlan(JSON.parse(await f.text()) as Dataset);
        } catch {
          window.alert("That file is not valid JSON.");
        }
      }} />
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

/** The rail: one link per question, grouped. Adapts cleanly to Executive / Guided / Expert persona. */
function Rail({ page, onOpenCmd, onCollapse }: { page: string; onOpenCmd: () => void; onCollapse: () => void }) {
  const s = useStore((x) => x);
  const [mode, setMode] = useWorkspaceMode();
  const issues = s.validation?.issues ?? NO_ISSUES;
  const errors = issues.filter((i) => i.severity === "error").length + s.schemaErrors.length;
  const tower = s.runs.tower.data;
  const offTrack = tower?.ok ? tower.kpis.filter((k) => k.status === "critical").length : 0;
  const active = navItemFor(page);
  const live = !!s.company?.live;
  const navGroups = filterNavForMode(NAV, mode);
  const right = (it: NavItem) => {
    if (it.id === "setup" && errors) return <Badge sev="error">{errors}</Badge>;
    if (it.id === "tower" && offTrack && freshness(s, "tower") !== "none") return <span className="rail-count" title={`${offTrack} measures off target`}>{offTrack}</span>;
    if (!it.run || s.planning || !s.dataset?.locations?.length) return null;
    const f = freshness(s, it.run);
    if (f === "fresh") return null;
    return <span className={`rail-dot ${f}`} title={f === "stale" ? "Out of date: the data changed after this was calculated" : "Not calculated yet"}>
      <span className="sr">{f === "stale" ? "out of date" : "not calculated"}</span></span>;
  };
  return (
    <nav className="rail" id="main-nav" aria-label="Main">
      <div className="rail-tools">
        <div className="row" style={{ gap: 6 }}>
          <button
            type="button"
            className="rail-cmdk-btn"
            onClick={onOpenCmd}
            aria-label="Open quick jump command palette"
            data-testid="rail-cmdk-trigger"
          >
            <span>Jump to…</span>
            <kbd>⌘K</kbd>
          </button>
          <button
            type="button"
            className="btn sm ghost"
            onClick={onCollapse}
            title="Hide left navigation menu"
            aria-label="Hide navigation menu"
            style={{ padding: "0 7px", height: 30 }}
          >
            «
          </button>
        </div>
        <div className="rail-mode-bar" role="group" aria-label="Workspace mode">
          {(["executive", "guided", "expert"] as WorkspaceMode[]).map((m) => (
            <button
              key={m}
              type="button"
              className={`rail-mode-btn ${mode === m ? "on" : ""}`}
              title={`${MODE_META[m].label}: ${MODE_META[m].summary}`}
              onClick={() => {
                setMode(m);
                if (m === "executive") go("home");
              }}
              data-testid={`mode-btn-${m}`}
            >
              {MODE_META[m].short}
            </button>
          ))}
        </div>
      </div>
      {navGroups.map((g, i) => (
        <div className="rail-group" key={g.label ?? i}>
          {g.label && <div className="rail-label">{g.label}</div>}
          {g.items.map((it) => (
            <a key={it.id} className={`rail-item ${active?.id === it.id || (it.id === "home" && page === "executive") ? "active" : ""}`} href={href(it.id)} title={it.question}
              aria-current={active?.id === it.id ? "page" : undefined} data-fresh={it.run ? freshness(s, it.run) : undefined}>
              <span className="rail-text">{it.label}</span>{right(it)}
            </a>
          ))}
        </div>
      ))}
      <div className="rail-foot">
        <a className={page === "versions" ? "active" : ""} href={href("versions")}>Versions and what-ifs</a>
        <a className={page === "whatif" ? "active" : ""} href={href("whatif")}>What if… side by side</a>
        <a className={page === "account" || page === "history" ? "active" : ""} href={href("account")}>Sign in, companies, people</a>
        {live && <a className={page === "connections" ? "active" : ""} href={href("connections")}>Connections</a>}
        <a className={page === "proof" ? "active" : ""} href={href("proof")}>Proof</a>
      </div>
    </nav>
  );
}

/** Tabs across the top of a section with more than one page (Supply, Customer orders, Set up). */
function SectionTabs({ item, page }: { item: NavItem; page: string }) {
  const s = useStore((x) => x);
  const errors = (s.validation?.issues ?? NO_ISSUES).filter((i) => i.severity === "error").length + s.schemaErrors.length;
  return (
    <nav className="section-tabs" aria-label={`${item.label} pages`}>
      {item.tabs!.map((t) => {
        const f = t.run ? freshness(s, t.run) : undefined;
        return (
          <a key={t.id} href={href(t.id)} className={t.id === page ? "on" : ""} aria-current={t.id === page ? "page" : undefined}
            title={t.question} data-fresh={f}>
            {t.label}{t.optional && <span className="opt">optional</span>}
            {t.id === "readiness" && errors > 0 && <Badge sev="error">{errors}</Badge>}
            {f === "stale" && !s.planning && <span className="rail-dot stale" title="Out of date: the data changed after this was calculated"><span className="sr">out of date</span></span>}
          </a>
        );
      })}
    </nav>
  );
}

function Welcome() {
  const [examples, setExamples] = useState<ExampleInfo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const session = useStore((s) => s.session);
  const config = useAuthConfig();
  const locked = !!config?.require_signin && !session;
  useEffect(() => {
    if (locked || !config) return;
    api.examples().then(setExamples).catch((e) => setErr(String(e)));
  }, [locked, config, session]);
  const [starting, setStarting] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const opening = useRef(0);
  useEffect(() => () => { opening.current++; }, []);
  const blank = async (v: CompanyValues) => {
    const context = store.captureContext();
    const request = ++opening.current;
    const ds = blankCompany(v);
    // signed in: the company is kept on the server from the start (R28), not first in this browser only
    if (session) {
      setCreateErr(null);
      try {
        const m = await api.createCompany(ds, "created");
        if (request !== opening.current || !store.currentContext(context, true)) return;
        const doc = await api.company(m.id);
        if (request !== opening.current) return;
        store.openCompany(doc, context);
        go("setup");
        return;
      } catch (e) {
        if (request !== opening.current || !store.currentContext(context, true)) return;
        setCreateErr(`Not kept on the server (${e instanceof Error ? e.message : String(e)}): it is in this browser only for now.`);
      }
    }
    if (request !== opening.current || !store.currentContext(context, true)) return;
    store.load(ds);
    go("setup");
  };
  const [indFilter, setIndFilter] = useState<string>("All");
  const [launchMode, setLaunchMode] = useState<WorkspaceMode>("expert");
  const industries = useMemo(() => {
    const set = new Set<string>();
    for (const x of examples ?? []) set.add(x.industry || "Manufacturing");
    return ["All", ...set];
  }, [examples]);
  const filteredExamples = useMemo(
    () => (examples ?? []).filter((x) => indFilter === "All" || (x.industry || "Manufacturing") === indFilter),
    [examples, indFilter],
  );
  const openExample = async (x: ExampleInfo) => {
    const context = store.captureContext();
    const request = ++opening.current;
    try {
      const ds = await api.example(x.name);
      if (request === opening.current && store.currentContext(context, true)) {
        setWorkspaceMode(launchMode);
        openAndPlan(ds);
      }
    } catch (e) {
      if (request === opening.current && store.currentContext(context)) setErr(String(e));
    }
  };
  return (
    <div className="welcome animate-in" style={{ maxWidth: 1220 }}>
      <h1>Plan your supply chain, from forecast to delivery</h1>
      <p className="lede">One mathematical &amp; machine-learning twin across demand, MILP S&amp;OP, multi-echelon inventory, scheduling,
        warehouse bins, and freight—adapted for executives, ops teams, and expert planners across every industry.</p>
      <ul className="welcome-points">
        <li><b>For executives:</b> plain-English Boardroom Brief with 1-click what-if shock simulations.</li>
        <li><b>For planners:</b> 19 statistical + ML forecast models, MILP S&amp;OP, MEIO, PP/DS, WMS &amp; TMS.</li>
        <li><b>For analysts:</b> every formula, shadow price, and proof check is transparent and auditable.</li>
      </ul>
      {(session || config?.require_signin) && <div className="welcome-grid" style={{ marginBottom: 16 }}>
        <section className="hcard">
          <h2 className="q">{session ? `Your companies, ${session.user.name}` : "Sign in to open your company"}</h2>
          {session ? <CompanyList /> : <SignIn config={config} />}
        </section>
      </div>}
      {!locked && (
        <div className="stack" style={{ gap: 16 }}>
          <section className="hcard" data-testid="industry-gallery">
            <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 10 }}>
              <div>
                <h2 className="q" style={{ margin: 0 }}>Cross-industry digital twin gallery</h2>
                <p className="muted small" style={{ margin: "4px 0 0" }}>
                  8 production-ready supply chain blueprints—each pre-built with 52-week history, BOMs, lanes, and capacity. Pick an industry and click to launch planned.
                </p>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <span className="faint small">Open as:</span>
                <div className="mode-seg" role="group" aria-label="Launch workspace mode">
                  {(["executive", "guided", "expert"] as WorkspaceMode[]).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`mode-seg-btn ${launchMode === m ? "on" : ""}`}
                      onClick={() => setLaunchMode(m)}
                      data-testid={`launch-mode-${m}`}
                    >
                      {MODE_META[m].short}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {industries.length > 2 && (
              <div className="row wrap" style={{ gap: 6, marginBottom: 12 }} role="tablist" aria-label="Filter by industry">
                {industries.map((ind) => {
                  const count = ind === "All" ? (examples?.length ?? 0) : (examples ?? []).filter((e) => (e.industry || "Manufacturing") === ind).length;
                  return (
                    <button
                      key={ind}
                      type="button"
                      role="tab"
                      aria-selected={indFilter === ind}
                      className={`btn sm ${indFilter === ind ? "primary" : ""}`}
                      onClick={() => setIndFilter(ind)}
                      data-testid={`ind-filter-${ind.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}
                    >
                      {ind} ({count})
                    </button>
                  );
                })}
              </div>
            )}

            {err && <div className="banner error">The planning engine isn't answering: {err}.</div>}
            {!examples && !err && <div className="faint">Loading industry twins…</div>}
            <div className="ind-grid">
              {filteredExamples.map((x) => (
                <button
                  key={x.name}
                  type="button"
                  className="ind-card"
                  data-testid={`example-card-${x.name}`}
                  onClick={() => void openExample(x)}
                >
                  <div className="row" style={{ justifyContent: "space-between", alignItems: "center", width: "100%", gap: 8 }}>
                    <span className="ind-tag">{x.industry || "Manufacturing"}</span>
                    <span className="faint small mono">{x.locations} sites · {x.products} SKUs</span>
                  </div>
                  <div className="ind-title">{x.title}</div>
                  <p className="ind-desc">{x.tagline || x.brief}</p>
                  {x.highlights && x.highlights.length > 0 && (
                    <div className="ind-chips">
                      {x.highlights.map((h) => <span key={h} className="ind-chip">{h}</span>)}
                    </div>
                  )}
                </button>
              ))}
            </div>
            {examples && filteredExamples.length === 0 && <Empty title="No matching industry twins" />}
          </section>

          <section className="hcard">
            <h2 className="q">Start your own company</h2>
            <p className="muted">Name your company, its currency and working week, then import your ERP spreadsheets in one shot or build places, products and demand step by step.</p>
            {starting ? <CompanyForm ds={null} submit={blank} submitLabel="Create the company" cancel={() => setStarting(false)}
              initial={{ name: "", currency: "INR", start: nextMonday(), workdays: [0, 1, 2, 3, 4], cover: "week", fx: {} }} />
              : <div><button className="btn" onClick={() => setStarting(true)}>Start with an empty company</button></div>}
            <p className="muted small">Or open a file you exported earlier with <b>Import a file</b>, top right.</p>
            {!session && <p className="muted small">To work on it with colleagues and keep it safe on the server, <a href={href("account")}>sign in</a>.</p>}
            {session && <p className="muted small">Signed in as {session.user.name}: the company is kept on the server, and you are its owner.</p>}
            {createErr && <div className="banner warning">{createErr}</div>}
          </section>
        </div>
      )}
      <p className="welcome-proof">Can you trust the numbers? Eight companies were worked out by hand and checked against the engine
        step by step, and one more flow runs over many generated companies. <a href={href("proof")}>See the proof</a></p>
    </div>
  );
}

