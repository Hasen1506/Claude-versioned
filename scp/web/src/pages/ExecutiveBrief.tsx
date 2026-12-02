/**
 * Phase 5.2 — Boardroom Executive Command Center (Non-Technical Guided Flow)
 * Translates multi-echelon MRP, S&OP, Finance, and Monte Carlo Risk Twin results into
 * plain-English leadership metrics, an interactive 1-click "What happens if…?" shock simulator,
 * and prioritized action cards with zero supply-chain jargon.
 */
import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { Dataset, WhatIfChip, WhatIfResult } from "../api/types";

interface QuickRiskResult {
  var_95_revenue: number;
  fill_rate: { p50: number; p95: number; p10: number };
}
import { Panel, StageHeader } from "../components/ui";
import { money, pct, qty } from "../lib/format";
import { go, href } from "../lib/router";
import {
  buildExecutiveDigest,
  MODE_META,
  useWorkspaceMode,
  type WorkspaceMode,
} from "../lib/workspaceMode";
import { planFreshness, store, useStore } from "../state/store";

interface QuickShock {
  id: string;
  label: string;
  subtitle: string;
  build: (ds: Dataset) => WhatIfChip[];
}

function buildQuickShocks(ds: Dataset): QuickShock[] {
  const firstSup = (ds.locations ?? []).find((l) => l.type === "supplier")?.id ?? null;
  const firstRes = (ds.resources ?? [])[0]?.id ?? "";
  return [
    {
      id: "demand-surge",
      label: "Demand surges +25%",
      subtitle: "Test peak-season or promotional growth readiness across plants and stock.",
      build: () => [{ kind: "demand", pct: 25, products: [] }],
    },
    {
      id: "supplier-delay",
      label: "Key supplier delayed +10 days",
      subtitle: "Measure customer delivery impact if inbound raw materials stall at port or customs.",
      build: () => [{ kind: "lead_time", days: 10, supplier: firstSup }],
    },
    {
      id: "overtime-shift",
      label: "Add an extra plant shift",
      subtitle: "Check how much on-time service you buy back by adding overtime capacity.",
      build: () => (firstRes ? [{ kind: "add_shift", resource: firstRes }] : [{ kind: "safety_days", days: 10, products: [] }]),
    },
    {
      id: "lean-inventory",
      label: "Demand softens −15%",
      subtitle: "Inspect excess inventory buildup and cash margin resilience in a downturn.",
      build: () => [{ kind: "demand", pct: -15, products: [] }],
    },
  ];
}

export function ExecutiveBrief({ ds }: { ds: Dataset }) {
  const s = useStore((x) => x);
  const [mode, setMode] = useWorkspaceMode();
  const cur = ds.settings.currency;

  const plan = s.runs.plan.data?.ok ? s.runs.plan.data : null;
  const finance = s.runs.finance.data?.ok ? s.runs.finance.data : null;
  const tower = s.runs.tower.data?.ok ? s.runs.tower.data : null;

  useEffect(() => {
    const st = store.get();
    if (!st.planning && planFreshness(st) !== "fresh" && !st.validation?.blocking && !st.schemaErrors.length) {
      void store.planAll();
    }
  }, [ds]);

  const digest = useMemo(() => buildExecutiveDigest(ds, plan, finance, tower), [ds, plan, finance, tower]);
  const shocks = useMemo(() => buildQuickShocks(ds), [ds]);

  // Interactive 1-Click Shock Simulator state
  const [activeShock, setActiveShock] = useState<string | null>(null);
  const [simRunning, setSimRunning] = useState(false);
  const [simResult, setSimResult] = useState<WhatIfResult | null>(null);
  const [simErr, setSimErr] = useState<string | null>(null);

  // Instant Monte Carlo Risk Twin snapshot
  const [riskRunning, setRiskRunning] = useState(false);
  const [risk, setRisk] = useState<QuickRiskResult | null>(null);

  const runShock = async (shock: QuickShock) => {
    setActiveShock(shock.id);
    setSimRunning(true);
    setSimErr(null);
    try {
      const res = await api.whatif(ds, [
        { label: "Current Plan", chips: [] },
        { label: shock.label, chips: shock.build(ds) },
      ]);
      setSimResult(res);
    } catch (e) {
      setSimErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSimRunning(false);
    }
  };

  const runQuickRisk = async () => {
    setRiskRunning(true);
    try {
      const r = await fetch("/api/risk/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dataset: ds, config: { trials: 250, seed: 42 } }),
      });
      if (r.ok) setRisk((await r.json()) as QuickRiskResult);
    } catch {
      /* ignore transient error */
    } finally {
      setRiskRunning(false);
    }
  };

  const baseCase = simResult?.scenarios?.[0];
  const testCase = simResult?.scenarios?.[1];

  return (
    <div data-testid="executive-brief-page">
      <StageHeader
        title="Executive Brief"
        kicker={`Plain-English operational health, cash exposure, and decision priorities for ${ds.settings.company_name}.`}
        right={
          <div className="mode-seg" role="group" aria-label="Workspace view mode">
            {(["executive", "guided", "expert"] as WorkspaceMode[]).map((m) => (
              <button
                key={m}
                type="button"
                className={`mode-seg-btn ${mode === m ? "on" : ""}`}
                onClick={() => {
                  setMode(m);
                  if (m !== "executive") go("home");
                }}
              >
                {MODE_META[m].label}
              </button>
            ))}
          </div>
        }
      />

      <div className="content stack" style={{ gap: 18 }}>
        {/* 4-Column Horizontal Executive KPI Strip */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
            gap: 12,
          }}
        >
          <div className="exec-kpi">
            <div className="exec-kpi-label">Customer delivery (OTIF)</div>
            <div className="exec-kpi-val num">
              {digest.otif !== null ? pct(digest.otif, 1) : "Planning…"}
            </div>
            <div className="exec-kpi-bar">
              <div
                className={`exec-kpi-fill ${digest.otif !== null && digest.otif >= 0.95 ? "good" : digest.otif !== null && digest.otif >= 0.85 ? "warn" : "crit"}`}
                style={{ width: `${Math.min(100, Math.round((digest.otif ?? 0) * 100))}%` }}
              />
            </div>
            <div className="exec-kpi-sub">
              {digest.lateOrders > 0
                ? `${digest.lateOrders} of ${digest.totalOrders} orders projected late`
                : `All ${digest.totalOrders} orders on schedule`}
            </div>
            <a className="exec-kpi-link" href={href("plan")}>Inspect delivery plan →</a>
          </div>

          <div className="exec-kpi">
            <div className="exec-kpi-label">Cash tied in inventory</div>
            <div className="exec-kpi-val num">
              {digest.inventoryValue !== null ? money(digest.inventoryValue, cur) : "—"}
            </div>
            <div className="exec-kpi-sub">
              {digest.workingCapitalDays !== null
                ? `${qty(Math.round(digest.workingCapitalDays))} days of inventory on hand`
                : "Average stock valuation across network"}
            </div>
            <a className="exec-kpi-link" href={href("inventory")}>Optimize stock & cash →</a>
          </div>

          <div className="exec-kpi">
            <div className="exec-kpi-label">Planned revenue & margin</div>
            <div className="exec-kpi-val num">
              {digest.revenue !== null ? money(digest.revenue, cur) : "—"}
            </div>
            <div className="exec-kpi-sub">
              {digest.marginPct !== null
                ? `${pct(digest.marginPct, 1)} gross margin · ${money(digest.totalCost ?? 0, cur)} total cost`
                : "Across current planning horizon"}
            </div>
            <a className="exec-kpi-link" href={href("finance")}>Open financial view →</a>
          </div>

          <div className="exec-kpi">
            <div className="exec-kpi-label">Disruption risk (95% VaR)</div>
            <div className="exec-kpi-val num">
              {risk ? money(risk.var_95_revenue, cur) : `${digest.criticalAlerts} alerts`}
            </div>
            <div className="exec-kpi-sub">
              {risk
                ? `Median service ${pct(risk.fill_rate.p50, 1)} · Tail risk ${pct(risk.fill_rate.p10, 1)}`
                : "Run 250 correlated disruption trials"}
            </div>
            <div className="row" style={{ gap: 8, marginTop: "auto" }}>
              <button
                type="button"
                className="btn sm"
                disabled={riskRunning}
                onClick={runQuickRisk}
                data-testid="exec-run-risk-btn"
              >
                {riskRunning ? "Simulating…" : risk ? "Re-run stress test" : "Run 250-trial test"}
              </button>
              <a className="small" href={href("whatif")}>Full Risk Twin →</a>
            </div>
          </div>
        </div>

        {/* Interactive 1-Click "What Happens If…?" Executive Shock Simulator */}
        <Panel
          title="Interactive Boardroom Simulator — “What happens if…?”"
          actions={<a className="btn sm ghost" href={href("whatif")}>Open full scenario lab →</a>}
        >
          <p className="muted small" style={{ marginTop: 0, marginBottom: 12 }}>
            Test real supply-chain shocks against your live network in one click — no formulas or spreadsheets required.
          </p>

          <div className="exec-shock-grid">
            {shocks.map((sh) => (
              <button
                key={sh.id}
                type="button"
                className={`exec-shock-card ${activeShock === sh.id ? "active" : ""}`}
                disabled={simRunning}
                onClick={() => runShock(sh)}
                data-testid={`exec-shock-${sh.id}`}
              >
                <span className="exec-shock-title">{sh.label}</span>
                <span className="exec-shock-sub">{sh.subtitle}</span>
              </button>
            ))}
          </div>

          {simRunning && <div className="faint small" style={{ marginTop: 14 }}>Running live MRP + Finance comparison…</div>}
          {simErr && <div className="banner error" style={{ marginTop: 12 }}>{simErr}</div>}

          {!simRunning && baseCase && testCase && (
            <div className="exec-sim-results" data-testid="exec-sim-results">
              <div className="exec-sim-header">
                <b>Baseline vs. {testCase.label}</b>
                <span className="faint small">
                  Live multi-echelon comparison across service, cost, margin, and cash
                </span>
              </div>
              <div className="exec-sim-bars">
                <CompareBar
                  label="On-Time Delivery (OTIF)"
                  baseVal={baseCase.service}
                  testVal={testCase.service}
                  fmt={(v) => pct(v, 1)}
                  higherIsBetter
                />
                <CompareBar
                  label="Total Supply Chain Cost"
                  baseVal={baseCase.total_cost}
                  testVal={testCase.total_cost}
                  fmt={(v) => money(v, cur)}
                  higherIsBetter={false}
                />
                <CompareBar
                  label="Sales at Risk (Late Orders)"
                  baseVal={baseCase.late_revenue}
                  testVal={testCase.late_revenue}
                  fmt={(v) => money(v, cur)}
                  higherIsBetter={false}
                />
                <CompareBar
                  label="Average Inventory Cash"
                  baseVal={baseCase.inventory_value_avg}
                  testVal={testCase.inventory_value_avg}
                  fmt={(v) => money(v, cur)}
                  higherIsBetter={false}
                />
              </div>
            </div>
          )}
        </Panel>

        {/* Bottom 2-Column Split: Priority Decisions + Guided Doorways */}
        <div className="grid-2" style={{ alignItems: "start" }}>
          <Panel title="Priority decisions waiting for you">
            <div className="stack" style={{ gap: 10 }}>
              {digest.actions.map((a) => (
                <div key={a.id} className="exec-action-row">
                  <div className="stack" style={{ gap: 3, flex: 1 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <span className={`exec-sev-label ${a.severity}`}>
                        {a.severity === "critical" ? "Urgent" : a.severity === "warning" ? "Watch" : "On track"}
                      </span>
                      <b>{a.headline}</b>
                    </div>
                    <span className="small muted">{a.detail}</span>
                  </div>
                  <a className="btn sm nowrap" href={a.route}>{a.cta}</a>
                </div>
              ))}
            </div>
          </Panel>

          <Panel title="Common leadership & operations jobs">
            <div className="exec-jobs-grid">
              <a className="exec-job-card" href={href("promise", "simulate")}>
                <b>Check a new customer order</b>
                <span className="small muted">See the earliest reliable delivery date and margin before quoting.</span>
              </a>
              <a className="exec-job-card" href={href("demand", "intelligence")}>
                <b>Simulate price & promo impact</b>
                <span className="small muted">Test price changes, promotions, and short-term order sensing.</span>
              </a>
              <a className="exec-job-card" href={href("setup", "erp-import")}>
                <b>Import company spreadsheets</b>
                <span className="small muted">Drop Excel or CSV exports — auto-mapped and cleaned in one pass.</span>
              </a>
              <a className="exec-job-card" href={href("network")}>
                <b>Explore the supply chain map</b>
                <span className="small muted">Trace how materials flow from suppliers through plants to customers.</span>
              </a>
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}

function CompareBar({
  label,
  baseVal,
  testVal,
  fmt,
  higherIsBetter,
}: {
  label: string;
  baseVal: number;
  testVal: number;
  fmt: (v: number) => string;
  higherIsBetter: boolean;
}) {
  const max = Math.max(Math.abs(baseVal), Math.abs(testVal), 1e-6);
  const basePct = Math.max(4, Math.min(100, Math.round((Math.abs(baseVal) / max) * 100)));
  const testPct = Math.max(4, Math.min(100, Math.round((Math.abs(testVal) / max) * 100)));
  const delta = testVal - baseVal;
  const good = Math.abs(delta) < 1e-6 ? "neutral" : (delta > 0) === higherIsBetter ? "good" : "crit";

  return (
    <div className="exec-bar-item">
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
        <span className="small"><b>{label}</b></span>
        <span className={`small num exec-delta-${good}`}>
          {delta > 0 ? "+" : delta < 0 ? "−" : ""}
          {fmt(Math.abs(delta))}
        </span>
      </div>
      <div className="exec-bar-track">
        <span className="exec-bar-tag faint">Base</span>
        <div className="exec-bar-rail"><div className="exec-bar-fill base" style={{ width: `${basePct}%` }} /></div>
        <span className="num small" style={{ minWidth: 82 }}>{fmt(baseVal)}</span>
      </div>
      <div className="exec-bar-track">
        <span className="exec-bar-tag">Sim</span>
        <div className="exec-bar-rail"><div className={`exec-bar-fill ${good}`} style={{ width: `${testPct}%` }} /></div>
        <span className="num small" style={{ minWidth: 82 }}><b>{fmt(testVal)}</b></span>
      </div>
    </div>
  );
}
