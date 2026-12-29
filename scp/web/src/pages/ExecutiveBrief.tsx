/**
 * Phase 5.2 — Boardroom Executive Command Center (Non-Technical Guided Flow)
 * Translates multi-echelon MRP, S&OP, Finance, and Monte Carlo Risk Twin results into
 * plain-English leadership metrics, an interactive 1-click "What happens if…?" shock simulator,
 * and prioritized action cards with zero supply-chain jargon.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { Dataset, WhatIfChip } from "../api/types";
import { Panel, StageHeader } from "../components/ui";
import { earnings, uncosted } from "../lib/earnings";
import { money, pct, plural, qty } from "../lib/format";
import { cleanCompanyDisplayName } from "../lib/safeMath";
import { href } from "../lib/router";
import { useEngineQuery } from "../lib/useEngineQuery";
import { buildExecutiveDigest } from "../lib/workspaceMode";
import { planFreshness, store, useStore } from "../state/store";

interface QuickShock {
  id: string;
  label: string;
  subtitle: string;
  build: (ds: Dataset) => WhatIfChip[];
}

function buildQuickShocks(ds: Dataset): QuickShock[] {
  const supplier = (ds.locations ?? []).find((l) => l.type === "supplier"), machine = (ds.resources ?? [])[0];
  return [
    {
      id: "demand-surge",
      label: "Demand rises 25%",
      subtitle: "Can your stock, suppliers and machines keep up?",
      build: () => [{ kind: "demand", pct: 25, products: [] }],
    },
    ...(supplier ? [{
      id: "supplier-delay",
      label: `${supplier.name || supplier.id} is 10 days late`,
      subtitle: "Which sales become late if this supplier slips?",
      build: (): WhatIfChip[] => [{ kind: "lead_time", days: 10, supplier: supplier.id }],
    }] : []),
    ...(machine ? [{
      id: "overtime-shift",
      label: `One more shift on ${machine.name || machine.id}`,
      subtitle: "What does it cost, and what does it bring forward?",
      build: (): WhatIfChip[] => [{ kind: "add_shift", resource: machine.id }],
    }] : []),
    {
      id: "lean-inventory",
      label: "Demand falls 15%",
      subtitle: "How much stock and margin would that leave you with?",
      build: () => [{ kind: "demand", pct: -15, products: [] }],
    },
  ];
}

export function ExecutiveBrief({ ds }: { ds: Dataset }) {
  const planRun = useStore((x) => x.runs.plan);
  const financeRun = useStore((x) => x.runs.finance);
  const towerRun = useStore((x) => x.runs.tower);
  const promiseRun = useStore((x) => x.runs.promise);
  const planning = useStore((x) => !!x.planning);
  const blocking = useStore((x) => !!x.validation?.blocking || x.schemaErrors.length > 0);
  const cur = ds.settings.currency;

  const plan = planRun.data?.ok ? planRun.data : null;
  const finance = financeRun.data?.ok ? financeRun.data : null;
  const tower = towerRun.data?.ok ? towerRun.data : null;
  const promise = promiseRun.data?.ok ? promiseRun.data : null;

  useEffect(() => {
    const st = store.get();
    if (!st.planning && planFreshness(st) !== "fresh" && !st.validation?.blocking && !st.schemaErrors.length) {
      void store.planAll();
    }
  }, [ds]);

  const digest = useMemo(() => buildExecutiveDigest(ds, plan, finance, tower, promise), [ds, plan, finance, tower, promise]);
  const shocks = useMemo(() => buildQuickShocks(ds), [ds]);
  const uncostedCount = useMemo(() => uncosted(ds).length, [ds]);
  const unpricedCount = useMemo(() => (finance?.serve?.length ? earnings(finance.serve).unpriced.length : 0), [finance]);

  // Interactive 1-Click Shock Simulator state (cleared automatically on edit or company switch)
  const [activeShock, setActiveShock] = useState<string | null>(null);
  const pendingShockRef = useRef<QuickShock | null>(null);
  const simQuery = useEngineQuery(
    () => {
      const shock = pendingShockRef.current;
      if (!shock) return Promise.reject(new Error("No scenario selected"));
      return api.whatif(ds, [
        { label: "Current Plan", chips: [] },
        { label: shock.label, chips: shock.build(ds) },
      ]);
    },
    [ds],
  );
  const simRunning = simQuery.loading;
  const simResult = simQuery.data;
  const simErr = simQuery.error;
  const shownActiveShock = simRunning || simResult || simErr ? activeShock : null;

  // The risk test at its usual chances (cleared automatically on edit or company switch)
  const riskQuery = useEngineQuery(() => api.riskSimulate(ds, { trials: 100 }), [ds]);
  const riskRunning = riskQuery.loading;
  const risk = riskQuery.data;
  const riskErr = riskQuery.error;

  const runShock = (shock: QuickShock) => {
    pendingShockRef.current = shock;
    setActiveShock(shock.id);
    void simQuery.run();
  };

  const runQuickRisk = () => {
    void riskQuery.run();
  };

  const baseCase = simResult?.scenarios?.[0];
  const testCase = simResult?.scenarios?.[1];
  const planBusy = planning || planRun.running;
  const otifLabel = digest.otif !== null ? pct(digest.otif, 1)
    : digest.noDemand ? "—"
    : planRun.error ? "Failed"
    : blocking ? "Blocked"
    : planBusy ? "Planning…"
    : "Not planned";
  const orderSub = digest.noDemand ? "No demand to deliver yet"
    : digest.otif === null
      ? (planRun.error ? `Plan failed: ${planRun.error}` : blocking ? "Fix data errors to plan" : planBusy ? "Calculating plan…" : "Run the plan to calculate")
    : !promise
      ? (promiseRun.error ? `Promise check failed: ${promiseRun.error}` : promiseRun.running || planning ? "Calculating order promises…" : "Not calculated")
    : digest.lateOrders > 0 ? `${digest.lateOrders} of ${digest.totalOrders} orders planned late`
    : digest.totalOrders > 0 ? `All ${digest.totalOrders} orders on time`
    : "No customer orders yet";

  return (
    <div data-testid="executive-brief-page">
      <StageHeader
        title="Executive Brief"
        kicker={`How ${cleanCompanyDisplayName(ds.settings.company_name)} is doing: service, cash, margin and what needs a decision.`}
      />

      <div className="content stack" style={{ gap: 18 }}>
        {/* 4-Column Responsive Executive KPI Strip */}
        <div className="exec-kpi-grid">
          <div className="exec-kpi">
            <div className="exec-kpi-label">Delivered on time</div>
            <div className="exec-kpi-val num">{otifLabel}</div>
            <div className="exec-kpi-bar">
              <div
                className={`exec-kpi-fill ${digest.otif !== null && digest.otif >= 0.95 ? "good" : digest.otif === null || digest.otif >= 0.85 ? "warn" : "crit"}`}
                style={{ width: `${Math.min(100, Math.round((digest.otif ?? 0) * 100))}%` }}
              />
            </div>
            <div className="exec-kpi-sub">{orderSub}</div>
            <a className="exec-kpi-link" href={href("plan")}>See the supply plan →</a>
          </div>

          <div className="exec-kpi">
            <div className="exec-kpi-label">Money in stock</div>
            <div className="exec-kpi-val num">
              {uncostedCount > 0 ? "Not known" : digest.inventoryValue !== null ? money(digest.inventoryValue, cur) : "—"}
            </div>
            <div className="exec-kpi-sub">
              {uncostedCount > 0
                ? `${plural(uncostedCount, "product")} without a cost`
                : digest.workingCapitalDays !== null
                  ? `${qty(Math.round(digest.workingCapitalDays))} days of inventory on hand`
                  : "Average over the plan, all places"}
            </div>
            <a className="exec-kpi-link" href={href("inventory")}>See the stock plan →</a>
          </div>

          <div className="exec-kpi">
            <div className="exec-kpi-label">Planned sales and margin</div>
            <div className="exec-kpi-val num">
              {digest.revenue !== null && (digest.revenue > 0 || unpricedCount === 0) ? money(digest.revenue, cur) : "—"}
            </div>
            <div className="exec-kpi-sub">
              {uncostedCount > 0
                ? `Margin not known (${plural(uncostedCount, "product")} without a cost${unpricedCount > 0 ? ` · ${plural(unpricedCount, "product")} unpriced` : ""})`
                : digest.marginPct !== null
                  ? `${pct(digest.marginPct, 1)} margin · ${money(digest.totalCost ?? 0, cur)} cost of serving it${unpricedCount > 0 ? ` · ${plural(unpricedCount, "product")} unpriced left out` : ""}`
                  : unpricedCount > 0
                    ? `${plural(unpricedCount, "product")} without a selling price`
                    : "Over the planning period"}
            </div>
            <a className="exec-kpi-link" href={href("finance")}>See the finance plan →</a>
          </div>

          <div className="exec-kpi">
            <div className="exec-kpi-label">Late sales in a bad run</div>
            <div className="exec-kpi-val num">
              {risk ? money(risk.late_value.p95, cur) : "Not tested"}
            </div>
            <div className="exec-kpi-sub">
              {risk
                ? `On time ${pct(risk.on_time.p50, 1)} in the middle run, ${pct(risk.on_time.p5, 1)} in a bad one`
                : riskErr ?? "Plans 100 times with late suppliers, slow transport, breakdowns and a wrong forecast"}
            </div>
            <div className="row" style={{ gap: 8, marginTop: "auto" }}>
              <button
                type="button"
                className="btn sm"
                disabled={riskRunning}
                onClick={runQuickRisk}
                data-testid="exec-run-risk-btn"
              >
                {riskRunning ? "Planning…" : risk ? "Test again" : "Test the plan"}
              </button>
              <a className="small" href={href("whatif", "risk")}>All results →</a>
            </div>
          </div>
        </div>

        {/* Interactive 1-Click "What Happens If…?" Executive Shock Simulator */}
        <Panel
          title="What happens if…?"
          actions={<a className="btn sm ghost" href={href("whatif")}>All what-if scenarios →</a>}
        >
          <p className="muted small" style={{ marginTop: 0, marginBottom: 12 }}>
            Plans your company again with one change and compares it with today’s plan. Your data stays as it is.
          </p>

          <div className="exec-shock-grid">
            {shocks.map((sh) => (
              <button
                key={sh.id}
                type="button"
                className={`exec-shock-card ${shownActiveShock === sh.id ? "active" : ""}`}
                disabled={simRunning}
                onClick={() => runShock(sh)}
                data-testid={`exec-shock-${sh.id}`}
              >
                <span className="exec-shock-title">{sh.label}</span>
                <span className="exec-shock-sub">{sh.subtitle}</span>
              </button>
            ))}
          </div>

          {simRunning && <div className="faint small" style={{ marginTop: 14 }}>Planning…</div>}
          {simErr && <div className="banner error" role="alert" style={{ marginTop: 12 }}>{simErr}</div>}

          {!simRunning && baseCase && testCase && (
            <div className="exec-sim-results" data-testid="exec-sim-results">
              <div className="exec-sim-header">
                <b>Plan now against: {testCase.label}</b>
              </div>
              <div className="exec-sim-bars">
                <CompareBar
                  label="Delivered on time"
                  baseVal={baseCase.service}
                  testVal={testCase.service}
                  fmt={(v) => pct(v, 1)}
                  higherIsBetter
                />
                <CompareBar
                  label="Total cost"
                  baseVal={baseCase.total_cost}
                  testVal={testCase.total_cost}
                  fmt={(v) => money(v, cur)}
                  higherIsBetter={false}
                />
                <CompareBar
                  label="Late sales"
                  baseVal={baseCase.late_revenue}
                  testVal={testCase.late_revenue}
                  fmt={(v) => money(v, cur)}
                  higherIsBetter={false}
                />
                <CompareBar
                  label="Average stock"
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
          <Panel title="Needs a decision">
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

          <Panel title="Common jobs">
            <div className="exec-jobs-grid">
              <a className="exec-job-card" href={href("promise", "simulate")}>
                <b>Check a new customer order</b>
                <span className="small muted">See the earliest date before you promise it.</span>
              </a>
              <a className="exec-job-card" href={href("demand", "intelligence")}>
                <b>Test a price or a promotion</b>
                <span className="small muted">See what it does to sales, margin and quantity.</span>
              </a>
              <a className="exec-job-card" href={href("start")}>
                <b>Bring in spreadsheets</b>
                <span className="small muted">Drop Excel or CSV exports and see what changes before it is saved.</span>
              </a>
              <a className="exec-job-card" href={href("network")}>
                <b>See the supply chain map</b>
                <span className="small muted">From suppliers through your plants to your customers.</span>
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
        <span className="exec-bar-tag faint">Now</span>
        <div className="exec-bar-rail"><div className="exec-bar-fill base" style={{ width: `${basePct}%` }} /></div>
        <span className="num small" style={{ minWidth: 82 }}>{fmt(baseVal)}</span>
      </div>
      <div className="exec-bar-track">
        <span className="exec-bar-tag">Then</span>
        <div className="exec-bar-rail"><div className={`exec-bar-fill ${good}`} style={{ width: `${testPct}%` }} /></div>
        <span className="num small" style={{ minWidth: 82 }}><b>{fmt(testVal)}</b></span>
      </div>
    </div>
  );
}
