// Full-bleed SEO-optimized editorial Landing Page for SAPINAXIS 67 (first-time / no-dataset view).
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { Dataset, ExampleInfo } from "../api/types";
import { Empty, FontSwitch, ThemeSwitch } from "../components/ui";
import { useFirebaseAuth } from "../lib/firebase";
import { go, href } from "../lib/router";
import { MODE_META, setWorkspaceMode, type WorkspaceMode } from "../lib/workspaceMode";
import { store, useStore } from "../state/store";
import { CompanyList, GoogleCloudPanel, GoogleSignInButton, SignIn, useAuthConfig } from "./Account";
import { blankCompany, CompanyForm, nextMonday, type CompanyValues } from "./Company";

function scrollToSection(id: string) {
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
}

export function LandingPage() {
  const [examples, setExamples] = useState<ExampleInfo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [indFilter, setIndFilter] = useState<string>("All");
  const [launchMode, setLaunchMode] = useState<WorkspaceMode>("expert");
  const [starting, setStarting] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [styleOpen, setStyleOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const styleRef = useRef<HTMLDivElement>(null);
  const opening = useRef(0);

  const session = useStore((s) => s.session);
  const config = useAuthConfig();
  const { user: gUser } = useFirebaseAuth();
  const locked = !!config?.require_signin && !session;

  useEffect(() => () => { opening.current++; }, []);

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
        store.load(ds);
        go(launchMode === "msme" ? "msme" : "home");
        void store.planAll();
      }
    } catch (e) {
      if (request === opening.current && store.currentContext(context)) setErr(String(e));
    }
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

  return (
    <div className="lp-root" data-testid="landing-page">
      {/* Strict 3-Zone Top Navigation Bar */}
      <header className="lp-nav">
        <div className="lp-nav-inner">
          <a className="brand lp-brand" href="#/" aria-label="SAPINAXIS 67">
            <span className="brand-mark">67</span>
            <span className="brand-name">SAPINAXIS 67</span>
          </a>

          <nav className="lp-links" aria-label="Primary">
            <button type="button" className="lp-link" onClick={() => scrollToSection("lp-capabilities")}>Platform</button>
            <button type="button" className="lp-link" onClick={() => scrollToSection("lp-twins")}>Industry Twins</button>
            <button type="button" className="lp-link" onClick={() => scrollToSection("lp-compare")}>Compare</button>
            <a className="lp-link" href={href("proof")}>Proof</a>
          </nav>

          <div className="lp-nav-actions">
            <div className="menu-wrap" ref={styleRef}>
              <button
                type="button"
                className="btn ghost sm"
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
            <a className="btn ghost sm" href={href("account")} data-testid="landing-account-link">
              {gUser ? (gUser.displayName?.split(" ")[0] || "Cloud") : session ? session.user.name.split(" ")[0] : "Sign in"}
            </a>
            <button
              type="button"
              className="btn accent sm"
              onClick={() => scrollToSection("lp-twins")}
              data-testid="landing-launch-cta"
            >
              Launch Twin
            </button>
          </div>
        </div>
      </header>

      <main className="lp-main">
        {/* Hero Section */}
        <section className="lp-hero">
          <div className="lp-hero-grid">
            <div className="lp-hero-copy">
              <div className="lp-kicker">SUPPLY CHAIN PLANNING &amp; EXECUTION OS · MRP 1–4 · HiGHS MILP</div>
              <h1 className="lp-h1">One supply chain brain from demand forecast to factory floor.</h1>
              <p className="lp-lede">
                SAPINAXIS 67 unites 19-model statistical forecasting, multi-echelon inventory optimization, HiGHS MILP S&amp;OP, finite-capacity PP/DS scheduling, live ATP order promising, WMS, TMS, and GST invoicing in one transparent browser workspace.
              </p>
              <div className="lp-hero-ctas">
                <button
                  type="button"
                  className="btn accent lp-cta-main"
                  onClick={() => scrollToSection("lp-twins")}
                  data-testid="hero-explore-twins"
                >
                  Explore 12 Industry Twins
                </button>
                <button
                  type="button"
                  className="btn lp-cta-sec"
                  onClick={() => go("msme", "onboarding")}
                  data-testid="welcome-msme-wizard"
                >
                  10-Min MSME Setup
                </button>
                {!gUser && (
                  <GoogleSignInButton
                    label="Continue with Google"
                    className="lp-cta-sec"
                    onSignedIn={() => go("account")}
                  />
                )}
              </div>
              <div className="lp-proof-line" aria-label="Core capabilities summary">
                <span>19 Forecast Models</span>
                <span aria-hidden>·</span>
                <span>HiGHS MILP Optimizer</span>
                <span aria-hidden>·</span>
                <span>12 Live Digital Twins</span>
                <span aria-hidden>·</span>
                <span>Cloud Sync via Firestore</span>
              </div>
            </div>

            <div className="lp-hero-media">
              <figure className="lp-frame lp-frame-hero">
                <img
                  src="/images/hero-supply-control.jpg"
                  alt="Architectural view of an illuminated automated supply chain distribution and logistics hub at twilight"
                  referrerPolicy="no-referrer"
                  loading="eager"
                />
              </figure>
            </div>
          </div>
        </section>

        {/* Signed-in Google Cloud or Team Server Companies */}
        {(gUser || session || config?.require_signin) && (
          <section className="lp-section lp-section-tight">
            <div className="lp-container stack" style={{ gap: 16 }}>
              {gUser && <GoogleCloudPanel />}
              {(session || config?.require_signin) && (
                <div className="hcard">
                  <h2 className="q">{session ? `Team server companies · ${session.user.name}` : "Sign in to open your company"}</h2>
                  {session ? <CompanyList /> : <SignIn config={config} />}
                </div>
              )}
            </div>
          </section>
        )}

        {/* Asymmetric Bento Capabilities Grid */}
        <section id="lp-capabilities" className="lp-section">
          <div className="lp-container">
            <div className="lp-sec-head">
              <div className="lp-kicker">END-TO-END ARCHITECTURE</div>
              <h2 className="lp-h2">Built on the exact mathematical core of enterprise supply chains — stripped of six-month consulting bloat.</h2>
            </div>

            <div className="lp-bento">
              <article className="lp-bento-card lp-bento-wide">
                <div className="lp-bento-body">
                  <div className="lp-step-meta">01 · Demand &amp; Consensus</div>
                  <h3 className="lp-h3">19-model forecasting with live consensus overrides</h3>
                  <p className="muted">
                    Run Holt-Winters, ETS, SARIMA, Croston/SBA intermittent models, and demand sensing across every SKU-site. Edit overrides directly or roundtrip through Excel CSV before releasing demand to MRP.
                  </p>
                  <div className="lp-meta-line">WLS-MinT reconciliation · Promotional elasticity · NPI curves · Forecast accuracy WAPE</div>
                </div>
                <div className="lp-bento-img">
                  <img
                    src="/images/bento-precision-line.jpg"
                    alt="Precision robotic manufacturing line operating with finite-capacity scheduling"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                  />
                </div>
              </article>

              <article className="lp-bento-card">
                <div className="lp-step-meta">02 · Supply MRP 1–4 &amp; PP/DS</div>
                <h3 className="lp-h3">Material master control meets finite shop-floor Gantt</h3>
                <p className="muted">
                  Configure SAP-aligned MRP 1–4 fields (planning strategy, firming types 0–4, lot sizing, safety time, scrap) with inline definitions, explode multi-level BOMs in MD04, and sequence machines with Simulated Annealing.
                </p>
                <div className="lp-meta-line">MEIO buffer placement · Capacity levelling · Pegging &amp; root-cause trace</div>
              </article>

              <article className="lp-bento-card">
                <div className="lp-step-meta">03 · HiGHS MILP S&amp;OP &amp; Scenarios</div>
                <h3 className="lp-h3">Side-by-side shock lab, Monte Carlo &amp; Capex NPV</h3>
                <p className="muted">
                  Compare up to four shock scenarios side by side with exact cost-per-service-point math, test 500-trial Monte Carlo VaR95 disruptions, and appraise machine investments with editable hurdle rates and NPV payback.
                </p>
                <div className="lp-meta-line">Discrete setup &amp; MOQ MILP · Scope-3 carbon cap · Branch &amp; promote versions</div>
              </article>

              <article className="lp-bento-card lp-bento-wide">
                <div className="lp-bento-body">
                  <div className="lp-step-meta">04 · Execution, WMS, TMS &amp; Billing</div>
                  <h3 className="lp-h3">Close the loop from order promise to cash collected</h3>
                  <p className="muted">
                    Promise orders with real-time ATP/CTP and Backorder Processing (BOP), configure custom ATO/CTO Super-BOM variants, run QM inspection lots, pick warehouse bins, optimize freight loads, and issue GST E-Invoices with Tally Prime XML.
                  </p>
                  <div className="lp-meta-line">6 Industry Verticals Hub · Supplier Portal links · Cash-to-cash working capital</div>
                </div>
                <div className="lp-bento-img">
                  <img
                    src="/images/bento-global-network.jpg"
                    alt="Intermodal freight port and global distribution logistics network"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                  />
                </div>
              </article>
            </div>
          </div>
        </section>

        {/* Interactive 12-Industry Digital Twin Gallery */}
        {!locked && (
          <section id="lp-twins" className="lp-section lp-section-surface" data-testid="industry-gallery">
            <div className="lp-container">
              <div className="lp-twins-head">
                <div>
                  <div className="lp-kicker">INSTANT SANDBOX · ZERO SETUP REQUIRED</div>
                  <h2 className="lp-h2">Launch any of {examples?.length ?? 12} live industry digital twins</h2>
                  <p className="muted" style={{ margin: "6px 0 0", maxWidth: 640 }}>
                    Every blueprint ships with 52 weeks of demand history, multi-level BOMs, supplier lead times, transport lanes, and machine shifts. Pick your workspace depth and click a twin to run the entire engine live.
                  </p>
                </div>
                <div className="lp-mode-picker">
                  <span className="faint small">Launch as:</span>
                  <div className="mode-seg" role="group" aria-label="Launch workspace mode">
                    {(["msme", "executive", "guided", "expert"] as WorkspaceMode[]).map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`mode-seg-btn ${launchMode === m ? "on" : ""}`}
                        onClick={() => setLaunchMode(m)}
                        data-testid={`launch-mode-${m}`}
                        title={`${MODE_META[m].label}: ${MODE_META[m].summary}`}
                      >
                        {MODE_META[m].short}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {industries.length > 2 && (
                <div className="row wrap" style={{ gap: 6, marginBottom: 16 }} role="tablist" aria-label="Filter by industry">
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
              {!examples && !err && <div className="faint">Loading live industry twins…</div>}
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

              {/* Start Your Own Company Strip */}
              <div className="lp-start-card">
                <div className="lp-start-head">
                  <div>
                    <h3 className="lp-h3" style={{ margin: 0 }}>Bring your own company data</h3>
                    <p className="muted small" style={{ margin: "4px 0 0" }}>
                      Use our 10-minute plain-English MSME wizard, start from a clean blank company, or import an exported JSON / ERP spreadsheet.
                    </p>
                  </div>
                  {!starting && (
                    <div className="row wrap" style={{ gap: 8 }}>
                      <button type="button" className="btn primary" onClick={() => go("msme", "onboarding")}>
                        10-Min MSME Setup Wizard
                      </button>
                      <button type="button" className="btn" onClick={() => setStarting(true)}>
                        Start blank company
                      </button>
                      <button type="button" className="btn ghost" onClick={() => fileRef.current?.click()}>
                        Import JSON file
                      </button>
                    </div>
                  )}
                </div>
                {starting && (
                  <div style={{ marginTop: 14 }}>
                    <CompanyForm
                      ds={null}
                      submit={blank}
                      submitLabel="Create company"
                      cancel={() => setStarting(false)}
                      initial={{ name: "", currency: "INR", start: nextMonday(), workdays: [0, 1, 2, 3, 4], cover: "week", fx: {} }}
                    />
                  </div>
                )}
                {createErr && <div className="banner warning" style={{ marginTop: 10 }}>{createErr}</div>}
                <input
                  ref={fileRef}
                  type="file"
                  accept="application/json,.json"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) void importJson(f);
                  }}
                />
              </div>
            </div>
          </section>
        )}

        {/* Transparent Benchmark vs Legacy Giants */}
        <section id="lp-compare" className="lp-section">
          <div className="lp-container">
            <div className="lp-sec-head">
              <div className="lp-kicker">HONEST BENCHMARK</div>
              <h2 className="lp-h2">Where SAPINAXIS 67 matches the giants — and where it intentionally stays lean.</h2>
            </div>

            <div className="panel" style={{ padding: 0, overflow: "hidden" }}>
              <div className="table-wrap">
                <table className="t" aria-label="Platform comparison">
                  <thead>
                    <tr>
                      <th>Dimension</th>
                      <th>SAP IBP / S/4HANA</th>
                      <th>Kinaxis RapidResponse</th>
                      <th>SAPINAXIS 67</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td><b>Time to First Live Plan</b></td>
                      <td className="muted">6–18 months + SI consultants</td>
                      <td className="muted">4–9 months implementation</td>
                      <td><b>Under 10 minutes</b> (MSME wizard or Excel import)</td>
                    </tr>
                    <tr>
                      <td><b>Optimization &amp; Math Core</b></td>
                      <td className="muted">IBP S&amp;OP + PP/DS + MEIO (separate SKUs)</td>
                      <td className="muted">Concurrent MRP &amp; heuristics</td>
                      <td><b>Unified engine:</b> 19 forecast models, HiGHS MILP S&amp;OP, MEIO, MRP 1–4, PP/DS Gantt &amp; Monte Carlo</td>
                    </tr>
                    <tr>
                      <td><b>Non-Technical &amp; MSME Mode</b></td>
                      <td className="muted">Heavy T-codes &amp; Excel add-in required</td>
                      <td className="muted">Enterprise planner workbooks</td>
                      <td><b>4 adaptive modes:</b> MSME Simple, Exec Brief, Guided Ops &amp; Expert Planner + GST Billing</td>
                    </tr>
                    <tr>
                      <td><b>Formula &amp; Proof Transparency</b></td>
                      <td className="muted">Opaque solver logs</td>
                      <td className="muted">Proprietary algorithms</td>
                      <td><b>Verifiable Proof Suite</b> checking every equation against live runs (<a href={href("proof")}>Open Proof →</a>)</td>
                    </tr>
                    <tr>
                      <td><b>Enterprise Scale &amp; Native ERP</b></td>
                      <td><b>Deep native RFC/IDoc, multi-country tax &amp; SOC2</b></td>
                      <td><b>Multi-million SKU concurrent enterprise mesh</b></td>
                      <td className="muted">REST/CSV/Tally XML + Google Firestore Cloud (best for MSME, mid-market &amp; rapid digital twins)</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Quiet Editorial Footer */}
      <footer className="lp-footer">
        <div className="lp-container lp-footer-inner">
          <div className="row" style={{ gap: 10 }}>
            <span className="brand-mark">67</span>
            <span className="small"><b>SAPINAXIS 67</b> · Supply Chain Planning &amp; Execution OS</span>
          </div>
          <div className="row wrap" style={{ gap: 16 }}>
            <a className="small muted" href={href("proof")}>Mathematical Proof</a>
            <a className="small muted" href={href("msme", "onboarding")}>10-Min MSME Setup</a>
            <a className="small muted" href={href("account")}>Sign in &amp; Google Cloud Sync</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
