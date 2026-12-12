// Conversion-ready Landing Page for SAPINAXIS 67 (Root Route "/").
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { Dataset, ExampleInfo } from "../api/types";
import { SapinaxisLogo } from "../components/SapinaxisLogo";
import { FontSwitch, ThemeSwitch, readTheme } from "../components/ui";
import { useFirebaseAuth } from "../lib/firebase";
import { go, href } from "../lib/router";
import {
  TWIN_CATALOG,
  TWIN_CATEGORIES,
  shortTitleForExample,
  type TwinCategory,
} from "../lib/twins";
import { setWorkspaceMode, type WorkspaceMode } from "../lib/workspaceMode";
import { store, useStore } from "../state/store";
import { CompanyList, GoogleCloudPanel, GoogleSignInButton, SignIn, useAuthConfig } from "./Account";
import { blankCompany, CompanyForm, nextMonday, type CompanyValues } from "./Company";

type ShockPresetId = "baseline" | "surge" | "delay";

interface ShockTelemetry {
  id: ShockPresetId;
  label: string;
  tag: string;
  otif: string;
  otifPct: number;
  otifDelta: string;
  otifTone: "good" | "warn" | "bad";
  workingCap: string;
  workingCapDelta: string;
  utilization: string;
  utilPct: number;
  utilTone: "good" | "warn" | "bad";
  solveMs: string;
  recommendation: string;
  ordersAtRisk: string;
}

const SHOCK_PRESETS: ShockTelemetry[] = [
  {
    id: "baseline",
    label: "Baseline",
    tag: "Normal Monsoon Window",
    otif: "96.8%",
    otifPct: 96.8,
    otifDelta: "+1.8 pts vs target",
    otifTone: "good",
    workingCap: "₹4.12 Cr",
    workingCapDelta: "29.4 days cover",
    utilization: "81.4%",
    utilPct: 81.4,
    utilTone: "good",
    solveMs: "184 ms",
    recommendation: "All 3 export lanes balanced · MEIO buffer covers 95% CSL.",
    ordersAtRisk: "0 late orders",
  },
  {
    id: "surge",
    label: "+25% Demand Surge",
    tag: "Peak Kharif Farm-Pump Spike",
    otif: "91.2%",
    otifPct: 91.2,
    otifDelta: "−5.6 pts vs base",
    otifTone: "warn",
    workingCap: "₹4.86 Cr",
    workingCapDelta: "+₹74 L inventory",
    utilization: "98.6%",
    utilPct: 98.6,
    utilTone: "warn",
    solveMs: "242 ms",
    recommendation: "HiGHS S&OP recommends +2h overtime on ASM-LINE in Wk 4–6.",
    ordersAtRisk: "2 orders tight",
  },
  {
    id: "delay",
    label: "Supplier +14d Delay",
    tag: "Chennai Port Seal Disruption",
    otif: "84.5%",
    otifPct: 84.5,
    otifDelta: "−12.3 pts vs base",
    otifTone: "bad",
    workingCap: "₹5.34 Cr",
    workingCapDelta: "+₹1.22 Cr WIP lock",
    utilization: "74.0%",
    utilPct: 74.0,
    utilTone: "bad",
    solveMs: "312 ms",
    recommendation: "Expedite 1,500 SEAL-MECH via air freight to recover +9.8 pts OTIF.",
    ordersAtRisk: "5 orders at risk",
  },
];

const PIPELINE_STAGES = [
  {
    step: "01",
    tag: "IBP Demand",
    title: "19-Model Statistical & ML Forecasting",
    body: "Cross-validated GBDT, Random Forest, SARIMA, Theta, and Croston-SBA models with promo lifts, forecast consumption, and consensus overrides.",
    metrics: ["WAPE / Bias tracking", "Promo & event lifts", "Strategy 10 / 20 / 40 / 50"],
  },
  {
    step: "02",
    tag: "Multi-Echelon MRP",
    title: "Multi-Echelon Netting & MEIO Buffers",
    body: "Live MD04 stock/requirements pegging, BOM explosion, lot sizing (L4L, POQ, EOQ, Fixed), and Graves-Willems multi-echelon safety stock.",
    metrics: ["Full pegging trace", "Z-score & Critical Ratio", "DDMRP / Days of cover"],
  },
  {
    step: "03",
    tag: "HiGHS LP & PP/DS",
    title: "Finite Capacity, S&OP & Shop-Floor Gantt",
    body: "Exact HiGHS LP/MILP optimization balancing overtime, alternate sourcing, campaign changeovers, and shadow-price CAPEX appraisals.",
    metrics: ["< 400 ms solve time", "Campaign changeovers", "CAPEX NPV & IRR"],
  },
  {
    step: "04",
    tag: "Live Execution",
    title: "Buying, ATP/CTP Promising & Control Tower",
    body: "Convert requisitions to POs in one click, promise customer orders with live ATP/CTP, and run side-by-side shock twins before committing.",
    metrics: ["1-click PO release", "Side-by-side what-if", "3-way version merge"],
  },
];

const PERSONA_CARDS: {
  mode: WorkspaceMode;
  badge: string;
  title: string;
  audience: string;
  body: string;
  route: string;
  bullets: string[];
}[] = [
  {
    mode: "msme",
    badge: "MSME",
    title: "MSME Simple Mode",
    audience: "Factory owners & lean ops teams",
    body: "Zero ERP jargon. See what to buy this week, what to make today, GST/order billing, and cash trapped in slow stock on one calm board.",
    route: "msme",
    bullets: ["Plain-English buy & make lists", "Instant order & cash board", "2-minute company setup"],
  },
  {
    mode: "executive",
    badge: "Exec",
    title: "Executive Brief",
    audience: "CXOs, VPs of Supply Chain & CFOs",
    body: "Boardroom KPIs, OTIF vs cash trade-offs, cost-to-serve margins, and one-click shock simulations with financial impact.",
    route: "home",
    bullets: ["OTIF, margin & working capital", "1-click disruption shocks", "CAPEX payback & IRR"],
  },
  {
    mode: "guided",
    badge: "Guided",
    title: "Guided Planner",
    audience: "Demand & supply planners",
    body: "A clear step-by-step workflow from Demand → Inventory → Supply Plan → Buying with inline explanations and live impact previews.",
    route: "home",
    bullets: ["Focused 8-step workspace", "Inline MRP 1–4 guidance", "Actionable exception queue"],
  },
  {
    mode: "expert",
    badge: "Expert",
    title: "Expert Workbench",
    audience: "SAP IBP / PP-DS & Kinaxis power users",
    body: "Complete control over MD04 pegging, PP/DS Gantt heuristics, HiGHS LP S&OP, MEIO buffers, WMS/TMS, and 3-way scenario branching.",
    route: "home",
    bullets: ["Full MRP 1–4 + MD04 + PP/DS", "HiGHS LP shadow prices", "3-way scenario merge & QED proof"],
  },
];

const COMPARISON_ROWS = [
  {
    capability: "Multi-echelon MRP & BOM pegging",
    spreadsheets: "Manual formulas, breaks on circular refs",
    legacy: "Batch overnight runs, opaque logs",
    sapinaxis: "Real-time < 400 ms netting & visual pegging",
  },
  {
    capability: "Finite capacity & S&OP optimization",
    spreadsheets: "No LP/MILP solver",
    legacy: "Separate add-on license (6–18 mo deploy)",
    sapinaxis: "Built-in HiGHS LP/MILP + PP/DS Gantt",
  },
  {
    capability: "What-if disruption simulation",
    spreadsheets: "Duplicate files, broken links",
    legacy: "Heavy sandbox refresh cycles",
    sapinaxis: "Instant side-by-side shocks & 3-way merge",
  },
  {
    capability: "Time to live digital twin",
    spreadsheets: "Weeks of brittle sheet wrangling",
    legacy: "9–18 months SI implementation",
    sapinaxis: "10 minutes (or 1-click from 12 twins)",
  },
  {
    capability: "Persona usability (MSME → Expert)",
    spreadsheets: "Single fragile tab layout",
    legacy: "Cryptic T-codes for specialists only",
    sapinaxis: "4 native modes: MSME, Exec, Guided, Expert",
  },
];

function scrollToSection(id: string) {
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
}

export function LandingPage() {
  const [examples, setExamples] = useState<ExampleInfo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [category, setCategory] = useState<TwinCategory>("All 12");
  const [activeShock, setActiveShock] = useState<ShockPresetId>("baseline");
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [startingBlank, setStartingBlank] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [styleOpen, setStyleOpen] = useState(false);
  const [themeNow, setThemeNow] = useState(() => readTheme());
  const fileRef = useRef<HTMLInputElement>(null);
  const styleRef = useRef<HTMLDivElement>(null);
  const opening = useRef(0);

  const openDs = useStore((s) => s.dataset);
  const session = useStore((s) => s.session);
  const config = useAuthConfig();
  const { user: gUser } = useFirebaseAuth();
  const locked = !!config?.require_signin && !session;

  useEffect(() => () => { opening.current++; }, []);

  useEffect(() => {
    const syncTheme = () => setThemeNow(readTheme());
    const obs = new MutationObserver(syncTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (locked) return;
    api.examples().then(setExamples).catch((e) => setErr(String(e)));
  }, [locked, session]);

  useEffect(() => {
    if (!styleOpen) return;
    const off = (e: MouseEvent) => { if (!styleRef.current?.contains(e.target as Node)) setStyleOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setStyleOpen(false); };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", esc); };
  }, [styleOpen]);

  const shock = SHOCK_PRESETS.find((s) => s.id === activeShock) ?? SHOCK_PRESETS[0];

  const mergedTwins = useMemo(() => {
    const byId = new Map((examples ?? []).map((x) => [x.name, x]));
    return TWIN_CATALOG.map((cat) => {
      const apiItem = byId.get(cat.id);
      return {
        ...cat,
        locations: apiItem?.locations ?? 0,
        products: apiItem?.products ?? 0,
        highlights: apiItem?.highlights ?? [],
        apiItem,
      };
    });
  }, [examples]);

  const filteredTwins = useMemo(() => {
    if (category === "All 12") return mergedTwins;
    return mergedTwins.filter((t) => t.category === category);
  }, [mergedTwins, category]);

  const launchTwin = async (twinId: string, mode: WorkspaceMode = "expert", targetRoute?: string) => {
    const context = store.captureContext();
    const request = ++opening.current;
    setLaunchingId(`${twinId}:${mode}`);
    setErr(null);
    try {
      const ds = await api.example(twinId);
      if (request === opening.current && store.currentContext(context, true)) {
        setWorkspaceMode(mode);
        store.load(ds);
        go(targetRoute ?? (mode === "msme" ? "msme" : "home"));
        void store.planAll();
      }
    } catch (e) {
      if (request === opening.current && store.currentContext(context)) setErr(String(e));
    } finally {
      if (request === opening.current) setLaunchingId(null);
    }
  };

  const launchPersona = async (mode: WorkspaceMode, route: string) => {
    if (openDs) {
      setWorkspaceMode(mode);
      go(route);
      return;
    }
    await launchTwin("chennai_port_pumps", mode, route);
  };

  const blank = async (v: CompanyValues) => {
    const context = store.captureContext();
    const request = ++opening.current;
    const ds = blankCompany(v);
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

  const importJson = async (f: File) => {
    try {
      const ds = JSON.parse(await f.text()) as Dataset;
      store.load(ds);
      go("home");
      void store.planAll();
    } catch (e) {
      setErr(e instanceof Error ? `Invalid dataset JSON: ${e.message}` : "Invalid dataset JSON");
    }
  };

  const logoTheme: "dark" | "light" = themeNow === "noir" ? "dark" : "light";

  return (
    <div className="lp-root" data-testid="landing-page">
      <a className="skip-link" href="#main-content">Skip to main content</a>
      {/* 1. Sticky Top Navigation (64px) */}
      <header className="lp-nav">
        <div className="lp-nav-inner">
          <a className="lp-brand" href="#/" aria-label="SAPINAXIS 67 home">
            <SapinaxisLogo variant="lockup" theme={logoTheme} size={32} />
          </a>

          <nav className="lp-links" aria-label="Primary">
            <button type="button" className="lp-link" onClick={() => scrollToSection("pipeline")}>Pipeline</button>
            <button type="button" className="lp-link" onClick={() => scrollToSection("personas")}>Personas</button>
            <button type="button" className="lp-link" onClick={() => scrollToSection("twins")}>12 Twins</button>
            <button type="button" className="lp-link" onClick={() => scrollToSection("comparison")}>Compare</button>
            <a className="lp-link" href={href("proof")}>Proof</a>
          </nav>

          <div className="lp-nav-actions">
            <div className="menu-wrap" ref={styleRef}>
              <button
                type="button"
                className="btn ghost sm lp-style-btn"
                onClick={() => setStyleOpen((o) => !o)}
                aria-label="Color theme and font"
                data-testid="landing-style-btn"
              >
                Style
              </button>
              {styleOpen && (
                <div className="menu appearance-pop" role="dialog" aria-label="Appearance settings">
                  <div className="app-pop-group">
                    <div className="app-pop-label">Color Theme</div>
                    <ThemeSwitch />
                  </div>
                  <div className="app-pop-group">
                    <div className="app-pop-label">Font &amp; Scale</div>
                    <FontSwitch />
                  </div>
                </div>
              )}
            </div>
            <a className="btn ghost sm lp-signin-link" href={href("account")} data-testid="landing-account-link">
              {gUser ? (gUser.displayName?.split(" ")[0] || "Cloud") : session ? session.user.name.split(" ")[0] : "Sign in"}
            </a>
            {openDs ? (
              <button
                type="button"
                className="btn primary sm lp-launch-btn"
                onClick={() => go("home")}
                data-testid="landing-resume-btn"
              >
                <span className="lp-cta-full">Resume Workspace →</span>
                <span className="lp-cta-short" aria-hidden>Resume →</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn primary sm lp-launch-btn"
                disabled={!!launchingId}
                onClick={() => launchTwin("chennai_port_pumps", "expert", "home")}
                data-testid="landing-launch-nav-btn"
              >
                <span className="lp-cta-full">{launchingId ? "Launching…" : "Launch Live Twin →"}</span>
                <span className="lp-cta-short" aria-hidden>{launchingId ? "Opening…" : "Launch →"}</span>
              </button>
            )}
          </div>
        </div>
      </header>

      <main id="main-content" tabIndex={-1}>
        {/* 2. Hero + Architectural Scenario Ledger + Ruled 4-Column Benchmark Strip */}
        <section className="lp-hero" aria-labelledby="lp-hero-title">
          <div className="lp-container">
            {err && <div className="banner error" style={{ marginBottom: 20 }}>{err}</div>}
            <div className="lp-hero-grid">
              <div className="lp-hero-copy">
                <div className="lp-eyebrow">
                  Supply Chain Planning &amp; Execution OS · HiGHS LP/MILP Engine
                </div>
                <h1 id="lp-hero-title" className="lp-h1">
                  Sub-Second Supply Chain Planning &amp; Execution — Without the ERP Drag
                </h1>
                <p className="lp-lede">
                  Unite 19-model statistical &amp; ML demand forecasting, multi-echelon netting, exact HiGHS LP/MILP optimization,
                  finite shop-floor scheduling, and double-entry valuation in one web-native operating system.
                </p>
                <div className="lp-hero-cta">
                  <button
                    type="button"
                    className="btn primary lp-cta-lg"
                    disabled={!!launchingId}
                    onClick={() => launchTwin("chennai_port_pumps", "expert", "home")}
                    data-testid="hero-primary-cta"
                  >
                    {launchingId === "chennai_port_pumps:expert" ? "Opening Coromandel Pumps…" : "Launch Coromandel Pumps Twin →"}
                  </button>
                  <button
                    type="button"
                    className="btn lp-cta-lg"
                    onClick={() => scrollToSection("twins")}
                    data-testid="hero-secondary-cta"
                  >
                    Explore 12 Industry Twins
                  </button>
                  {openDs && (
                    <button
                      type="button"
                      className="btn ghost lp-cta-lg"
                      onClick={() => go("home")}
                    >
                      Resume {shortTitleForExample({ name: "", title: openDs.settings.company_name })}
                    </button>
                  )}
                </div>
                <div className="lp-trust-row">
                  <span>Zero installation · Runs live in browser</span>
                  <span aria-hidden>·</span>
                  <span>Deterministic math verified in QED Proof</span>
                </div>
              </div>

              {/* Architectural Scenario Ledger (single surface, hairline grid — no cards-within-cards) */}
              <div className="lp-telemetry-card" data-testid="hero-telemetry-card">
                <div className="lp-tel-head">
                  <div>
                    <div className="lp-tel-title">Disruption Scenario · Coromandel Pumps</div>
                    <div className="lp-tel-sub">{shock.tag}</div>
                  </div>
                  <span className="lp-tel-live">HiGHS LP · {shock.solveMs}</span>
                </div>

                <div className="lp-shock-pills" role="tablist" aria-label="Simulation shock presets">
                  {SHOCK_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      role="tab"
                      aria-selected={activeShock === p.id}
                      className={`lp-shock-pill ${activeShock === p.id ? "active" : ""}`}
                      onClick={() => setActiveShock(p.id)}
                      data-testid={`hero-shock-${p.id}`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <div className="lp-tel-metrics">
                  <div className="lp-tel-metric">
                    <div className="lp-tel-k">OTIF Service</div>
                    <div className={`lp-tel-v tone-${shock.otifTone}`} data-testid="tel-otif">{shock.otif}</div>
                    <div className="lp-tel-bar"><span className={`tone-${shock.otifTone}`} style={{ width: `${shock.otifPct}%` }} /></div>
                    <div className="lp-tel-d">{shock.otifDelta}</div>
                  </div>
                  <div className="lp-tel-metric">
                    <div className="lp-tel-k">Working Capital</div>
                    <div className="lp-tel-v" data-testid="tel-wc">{shock.workingCap}</div>
                    <div className="lp-tel-d">{shock.workingCapDelta}</div>
                  </div>
                  <div className="lp-tel-metric">
                    <div className="lp-tel-k">Plant Utilization</div>
                    <div className={`lp-tel-v tone-${shock.utilTone}`} data-testid="tel-util">{shock.utilization}</div>
                    <div className="lp-tel-bar"><span className={`tone-${shock.utilTone}`} style={{ width: `${shock.utilPct}%` }} /></div>
                    <div className="lp-tel-d">{shock.ordersAtRisk}</div>
                  </div>
                  <div className="lp-tel-metric">
                    <div className="lp-tel-k">Solver Runtime</div>
                    <div className="lp-tel-v tone-accent" data-testid="tel-solve">{shock.solveMs}</div>
                    <div className="lp-tel-d">Exact MILP optimum</div>
                  </div>
                </div>

                <div className="lp-tel-foot">
                  <div className="lp-tel-rec">
                    <span className="lp-tel-rec-label">Solver decision</span>
                    <span className="lp-tel-rec-text">{shock.recommendation}</span>
                  </div>
                  <button
                    type="button"
                    className="lp-tel-action"
                    disabled={!!launchingId}
                    onClick={() => launchTwin("chennai_port_pumps", "expert", activeShock === "baseline" ? "plan" : "whatif")}
                  >
                    Run live →
                  </button>
                </div>
              </div>
            </div>

            {/* Ruled 4-Column Benchmark Bar (clean hairline dividers, no sunken boxes) */}
            <div className="lp-kpi-strip" aria-label="Platform performance benchmarks">
              <div className="lp-kpi-item">
                <div className="lp-kpi-val">19 Models + LP</div>
                <div className="lp-kpi-lbl">Statistical &amp; ML forecasting united with exact HiGHS LP/MILP, MEIO &amp; finite PP/DS</div>
              </div>
              <div className="lp-kpi-item">
                <div className="lp-kpi-val">&lt; 400 ms</div>
                <div className="lp-kpi-lbl">Real-time multi-echelon netting &amp; HiGHS LP/MILP solve speed</div>
              </div>
              <div className="lp-kpi-item">
                <div className="lp-kpi-val">12 Twins</div>
                <div className="lp-kpi-lbl">Pre-loaded industry digital twins with BOMs, lanes &amp; sales history</div>
              </div>
              <div className="lp-kpi-item">
                <div className="lp-kpi-val">10 Min</div>
                <div className="lp-kpi-lbl">From blank Excel upload to live supply plan, POs &amp; executive brief</div>
              </div>
            </div>
          </div>
        </section>

        {/* 3. 4-Stage Planning Spine (#pipeline) — Ruled Architectural Columns */}
        <section id="pipeline" className="lp-section">
          <div className="lp-container">
            <div className="lp-sec-head">
              <div className="lp-sec-kicker">End-to-End Architecture</div>
              <h2 className="lp-h2">One Connected Spine From Statistical Forecast to Purchase Order</h2>
              <p className="lp-sec-sub">
                Every edit cascades deterministically across demand, inventory buffers, finite plant schedules, and financial margin with zero overnight batch lag.
              </p>
            </div>
            <div className="lp-pipeline-grid">
              {PIPELINE_STAGES.map((st) => (
                <article key={st.step} className="lp-pipe-card">
                  <div className="lp-pipe-meta">
                    <span className="lp-pipe-step">{st.step}</span>
                    <span className="lp-meta-sep" aria-hidden>·</span>
                    <span className="lp-pipe-tag">{st.tag}</span>
                  </div>
                  <h3>{st.title}</h3>
                  <p>{st.body}</p>
                  <ul className="lp-pipe-list">
                    {st.metrics.map((m) => <li key={m}>{m}</li>)}
                  </ul>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* 4. 4 Persona Modes (#personas) — Spacious 2x2 Elevated Showcase */}
        <section id="personas" className="lp-section lp-section-alt">
          <div className="lp-container">
            <div className="lp-sec-head">
              <div className="lp-sec-kicker">Role-Adaptive Workspace</div>
              <h2 className="lp-h2">Same Mathematical Engine, Four Purpose-Built Interfaces</h2>
              <p className="lp-sec-sub">
                Choose any role to launch directly into its tailored workspace — switch seamlessly anytime from the sidebar or ⌘K.
              </p>
            </div>
            <div className="lp-persona-grid">
              {PERSONA_CARDS.map((p) => (
                <button
                  key={p.mode}
                  type="button"
                  className="lp-persona-card"
                  disabled={!!launchingId}
                  onClick={() => launchPersona(p.mode, p.route)}
                  data-testid={`persona-card-${p.mode}`}
                >
                  <div className="lp-persona-head">
                    <span className="lp-persona-kicker">
                      <span className="lp-persona-code">{p.badge}</span>
                      <span className="lp-meta-sep" aria-hidden>·</span>
                      <span>{p.audience}</span>
                    </span>
                    <span className="lp-persona-arrow" aria-hidden>Open →</span>
                  </div>
                  <h3>{p.title}</h3>
                  <p>{p.body}</p>
                  <ul className="lp-persona-bullets">
                    {p.bullets.map((b) => <li key={b}>{b}</li>)}
                  </ul>
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* 5. 12 Industry Digital Twins Grid (#twins) */}
        <section id="twins" className="lp-section">
          <div className="lp-container">
            <div className="lp-sec-head lp-sec-head-row">
              <div>
                <div className="lp-sec-kicker">Interactive Sandbox</div>
                <h2 className="lp-h2">12 Pre-Loaded Industry Digital Twins</h2>
                <p className="lp-sec-sub">
                  Full multi-echelon networks with BOMs, machines, lanes, and 52-week sales history. Launch any twin in one click.
                </p>
              </div>
              <div className="lp-twin-actions">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setStartingBlank((s) => !s)}
                  data-testid="lp-create-blank-btn"
                >
                  {startingBlank ? "Close blank setup" : "+ Create blank company"}
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => fileRef.current?.click()}
                >
                  Import JSON
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="application/json,.json"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void importJson(f);
                    e.target.value = "";
                  }}
                />
              </div>
            </div>

            {startingBlank && (
              <div className="lp-blank-box">
                <h3>Start a blank company</h3>
                {createErr && <div className="banner warning">{createErr}</div>}
                <CompanyForm
                  ds={null}
                  initial={{
                    name: "",
                    currency: "INR",
                    start: nextMonday(),
                    horizonWeeks: 26,
                    workdays: [0, 1, 2, 3, 4, 5],
                    cover: "week",
                    fx: {},
                  }}
                  submitLabel="Create & open setup"
                  submit={blank}
                />
              </div>
            )}

            {locked ? (
              <div className="lp-blank-box">
                <SignIn config={config} />
              </div>
            ) : (
              <>
                <div className="lp-filter-bar" role="tablist" aria-label="Filter industry digital twins">
                  {TWIN_CATEGORIES.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      role="tab"
                      aria-selected={category === cat}
                      className={`lp-filter-pill ${category === cat ? "active" : ""}`}
                      onClick={() => setCategory(cat)}
                      data-testid={`twin-filter-${cat.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>

                <div className="lp-twins-grid" data-testid="twins-grid">
                  {filteredTwins.map((t) => {
                    const busy = launchingId === `${t.id}:expert`;
                    return (
                      <article key={t.id} className="lp-twin-card" data-testid={`twin-card-${t.id}`}>
                        <div className="lp-twin-top">
                          <span className="lp-twin-cat">{t.industry}</span>
                          <span className="lp-meta-sep" aria-hidden>·</span>
                          <span className="lp-twin-spec">{t.badge}</span>
                        </div>
                        <h3>{t.shortName}</h3>
                        <p>{t.tagline}</p>
                        <div className="lp-twin-foot">
                          <span className="lp-twin-meta">
                            {t.locations ? `${t.locations} sites · ${t.products} SKUs` : "Multi-echelon network"}
                          </span>
                          <button
                            type="button"
                            className="btn sm primary lp-twin-btn"
                            disabled={!!launchingId}
                            onClick={() => launchTwin(t.id, "expert", "home")}
                          >
                            {busy ? "Loading…" : "Launch →"}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </>
            )}

            {(session || gUser) && (
              <div className="lp-cloud-strip">
                {session && <CompanyList />}
                {gUser ? <GoogleCloudPanel /> : <GoogleSignInButton />}
              </div>
            )}
          </div>
        </section>

        {/* 6. Why SAPINAXIS 67 (#comparison) */}
        <section id="comparison" className="lp-section lp-section-alt">
          <div className="lp-container">
            <div className="lp-sec-head">
              <div className="lp-sec-kicker">Why Teams Switch</div>
              <h2 className="lp-h2">Built to Outpace Spreadsheets &amp; Legacy APS Alike</h2>
              <p className="lp-sec-sub">
                Get the algorithmic rigor of tier-1 supply chain suites with the speed and clarity of modern software.
              </p>
            </div>

            <div className="lp-comp-wrap">
              <table className="lp-comp-table">
                <thead>
                  <tr>
                    <th>Capability</th>
                    <th>Spreadsheets</th>
                    <th>Legacy ERP / APS</th>
                    <th className="lp-comp-hi">SAPINAXIS 67</th>
                  </tr>
                </thead>
                <tbody>
                  {COMPARISON_ROWS.map((row) => (
                    <tr key={row.capability}>
                      <td className="lp-comp-cap">{row.capability}</td>
                      <td className="lp-comp-dim">{row.spreadsheets}</td>
                      <td className="lp-comp-dim">{row.legacy}</td>
                      <td className="lp-comp-hi">
                        <span className="lp-check" aria-hidden>✓</span> {row.sapinaxis}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="lp-proof-badges">
              <div className="lp-proof-badge">
                <b>HiGHS LP / MILP Verified</b>
                <span>Exact simplex &amp; integer solver with shadow-price CAPEX proofs</span>
              </div>
              <div className="lp-proof-badge">
                <b>QED Hand-Checked Math</b>
                <span>Every netting, MEIO &amp; reconciliation step verifiable in Proof</span>
              </div>
              <div className="lp-proof-badge">
                <b>Zero Lock-In Data Model</b>
                <span>Full JSON &amp; multi-sheet Excel import/export at any time</span>
              </div>
              <div className="lp-proof-badge">
                <b>3-Way Version Control</b>
                <span>Branch what-if scenarios, diff field clashes &amp; promote safely</span>
              </div>
            </div>
          </div>
        </section>

        {/* 7. Final CTA Banner */}
        <section className="lp-cta-banner">
          <div className="lp-container lp-cta-inner">
            <div>
              <h2>Ready to Stress-Test Your Supply Chain in Real Time?</h2>
              <p>
                Open Coromandel Pumps or any of the 12 digital twins right now — run MRP, trigger a port shock, and release purchase orders in seconds.
              </p>
            </div>
            <div className="lp-cta-btns">
              <button
                type="button"
                className="btn lp-cta-white"
                disabled={!!launchingId}
                onClick={() => launchTwin("chennai_port_pumps", "expert", "home")}
              >
                Launch Flagship Twin →
              </button>
              <a className="btn lp-cta-outline" href={href("proof")}>
                Inspect QED Proof
              </a>
            </div>
          </div>
        </section>
      </main>

      {/* Quiet 4-Column Footer */}
      <footer className="lp-footer">
        <div className="lp-container">
          <div className="lp-footer-grid">
            <div className="lp-footer-brand">
              <SapinaxisLogo variant="lockup" theme="dark" size={26} />
              <p>
                Supply Chain Planning &amp; Execution OS unifying demand forecasting, multi-echelon MRP 1–4,
                HiGHS LP/MILP optimization, PP/DS scheduling, and real-time control tower execution.
              </p>
            </div>
            <div className="lp-footer-col">
              <h4>Platform</h4>
              <button type="button" onClick={() => scrollToSection("pipeline")}>4-Stage Planning Spine</button>
              <button type="button" onClick={() => scrollToSection("personas")}>Persona Modes</button>
              <button type="button" onClick={() => scrollToSection("comparison")}>Compare vs Legacy ERP</button>
              <a href={href("proof")}>QED Engine Proof</a>
            </div>
            <div className="lp-footer-col">
              <h4>Featured Twins</h4>
              <button type="button" onClick={() => launchTwin("chennai_port_pumps", "expert", "home")}>Coromandel Pumps</button>
              <button type="button" onClick={() => launchTwin("pharma_cold_chain", "expert", "home")}>Helios Biologics</button>
              <button type="button" onClick={() => launchTwin("auto_tier1_ev", "expert", "home")}>VoltaDrive EV Tier-1</button>
              <button type="button" onClick={() => launchTwin("semicon_electronics", "expert", "home")}>Apex Silicon Systems</button>
            </div>
            <div className="lp-footer-col">
              <h4>Workspace</h4>
              <button type="button" onClick={() => launchPersona("msme", "msme")}>MSME Simple Mode</button>
              <button type="button" onClick={() => launchPersona("executive", "home")}>Executive Brief</button>
              <a href={href("account")}>Sign In &amp; Cloud Sync</a>
              <button type="button" onClick={() => { setStartingBlank(true); scrollToSection("twins"); }}>Create Blank Company</button>
            </div>
          </div>
          <div className="lp-footer-bottom">
            <span>© {new Date().getFullYear()} SAPINAXIS 67.</span>
            <span>Deterministic Supply Chain Planning &amp; Execution</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
