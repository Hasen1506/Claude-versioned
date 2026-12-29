// How the safety stock of a product at a place is set.
import { useEffect, useMemo, useState } from "react";
import type { Dataset, LocationProduct } from "../../api/types";
import { Badge, Edits, Panel } from "../../components/ui";
import { qty } from "../../lib/format";
import { href } from "../../lib/router";
import { freshness, useStore } from "../../state/store";
import { computeCriticalRatio, type SafetyMethod } from "../../lib/safetyMath";
import { upsertLocationProduct, STRATEGY_SHORT } from "./shared";

export const SAFETY_METHODS: { id: SafetyMethod; title: string; short: string; modeTag: string; explain: string }[] = [
  {
    id: "none",
    title: "No buffer",
    short: "No buffer",
    modeTag: "Off",
    explain: "Order exactly what is needed. Usual for products made to order, or that arrive the same day.",
  },
  {
    id: "fixed",
    title: "Fixed units",
    short: "Fixed units",
    modeTag: "Same all year",
    explain: "Always keep the same number in reserve, 50 units say, whatever the season.",
  },
  {
    id: "days_of_supply",
    title: "Days of cover",
    short: "Days of cover",
    modeTag: "Follows demand",
    explain: "Keep enough for so many days of demand: more in peak season, less in slow weeks.",
  },
  {
    id: "service_level",
    title: "Service level (%)",
    short: "Service level",
    modeTag: "Follows demand",
    explain: "Keep enough that in this share of reorder cycles nothing runs out.",
  },
  {
    id: "fill_rate",
    title: "Unit fill rate (%)",
    short: "Fill rate",
    modeTag: "Follows demand",
    explain: "Keep enough that this share of the units customers ask for ships from stock.",
  },
];

export function formatSafetyStock(lp?: LocationProduct | null): string {
  const ss = lp?.safety_stock;
  if (!ss || !ss.method || ss.method === "none") return "No buffer";
  if (ss.method === "fixed") return `Fixed ${qty(ss.qty ?? 0)}`;
  if (ss.method === "days_of_supply") return `${qty(ss.days ?? 0)} days cover`;
  if (ss.method === "service_level") return ss.service_level != null ? `Service level ${Math.round(ss.service_level * 100)}%` : "Service level (not set)";
  if (ss.method === "fill_rate") return ss.service_level != null ? `Fill rate ${Math.round(ss.service_level * 100)}%` : "Fill rate (not set)";
  return String(ss.method).replace(/_/g, " ");
}

/** Change the way safety stock is set, starting from the company's own defaults and what the plan keeps today. */
export function withMethod(ds: Dataset, cur: Record<string, unknown> | undefined, method: SafetyMethod, planned: number | null) {
  const next: Record<string, unknown> = { ...(cur ?? { review_period_days: 7, distribution: "normal" }), method };
  if (method === "fixed" && !(Number(next.qty) > 0)) next.qty = planned ?? 0;
  if (method === "days_of_supply" && !(Number(next.days) > 0)) next.days = 7;
  if ((method === "service_level" || method === "fill_rate") && !(Number(next.service_level) > 0)) {
    next.service_level = ds.settings.default_service_level ?? 0.95;
  }
  if ((method === "service_level" || method === "fill_rate") && next.demand_cv == null) {
    next.demand_cv = ds.inventory?.default_demand_cv ?? 0.3;
  }
  return next;
}

/** Plain-English interactive Safety Stock Policy editor with Critical Ratio calculator and live σ_D + σ_L formula breakdown. */
export function SafetyStockEditor({
  ds,
  loc,
  prod,
  lp,
  leadTimeDays,
  plannedSs,
}: {
  ds: Dataset;
  loc: string;
  prod: string;
  lp: LocationProduct | null;
  leadTimeDays: number;
  plannedSs: number | null;
}) {
  const plan = useStore((s) => s.runs.plan.data);
  const freshPlan = useStore((s) => freshness(s, "plan"));
  const ss = lp?.safety_stock;
  const method = (ss?.method ?? "none") as SafetyMethod;
  const prodRec = (ds.products ?? []).find((p) => p.id === prod);
  // both costs start from what the company entered, and stay empty when it entered none
  const unitCost = lp?.unit_value || lp?.unit_cost || prodRec?.standard_cost || null;
  const cents = (v: number) => Math.round(v * 100) / 100;
  const defaultCu = ss?.underage_cost ?? (unitCost !== null && (prodRec?.price ?? 0) > unitCost ? cents(prodRec!.price! - unitCost) : null);
  const annualHold = lp?.holding_rate ?? (ds.settings?.wacc != null && ds.settings?.holding_spread != null
    ? ds.settings.wacc + ds.settings.holding_spread
    : null);
  const reviewDays = ss?.review_period_days ?? null;
  const defaultCo = ss?.overage_cost ?? (unitCost !== null && annualHold !== null && reviewDays !== null
    ? cents(unitCost * annualHold * ((leadTimeDays + reviewDays) / 365))
    : null);

  const [cuInput, setCuInput] = useState<string>(String(defaultCu ?? ""));
  const [coInput, setCoInput] = useState<string>(String(defaultCo ?? ""));
  const [targetErr, setTargetErr] = useState<string | null>(null);
  const [reviewErr, setReviewErr] = useState<string | null>(null);
  useEffect(() => {
    setCuInput(String(defaultCu ?? ""));
    setCoInput(String(defaultCo ?? ""));
    setTargetErr(null);
    setReviewErr(null);
  }, [loc, prod, defaultCu, defaultCo]);
  const crRes = useMemo(() => computeCriticalRatio(Number(cuInput), Number(coInput)), [cuInput, coInput]);

  const setMethod = (nextMethod: SafetyMethod) => {
    upsertLocationProduct(loc, prod, (obj) => {
      obj.safety_stock = withMethod(ds, obj.safety_stock as Record<string, unknown> | undefined, nextMethod, plannedSs);
    });
  };
  const patchSs = (patch: Record<string, unknown>) => {
    upsertLocationProduct(loc, prod, (obj) => {
      const cur = (obj.safety_stock as Record<string, unknown> | undefined) ?? { method, review_period_days: 7, distribution: "normal" };
      obj.safety_stock = { ...cur, ...patch };
    });
  };

  const node = plan?.nodes.find((n) => n.location === loc && n.product === prod);
  const outOfDate = freshPlan === "stale";
  const strat = lp?.strategy ?? "MTS_CONSUME";
  const mtoHint = strat === "MTO" || strat === "ATO";

  return (
    <Panel
      title="Safety stock"
      actions={
        <div className="row wrap" style={{ gap: 8 }}>
          <Badge sev={method === "none" ? "info" : "ok"}>{formatSafetyStock(lp)}</Badge>
          <span className="small muted" data-testid="planned-safety-stock">
            {plannedSs === null ? "Plan to see the units" : <>The plan keeps <b>{qty(plannedSs)}</b>{outOfDate ? ", before your last change" : ""}</>}
          </span>
          <a className="btn sm ghost" href={href("inventory")} title="Work out where safety stock protects most across the network">
            Best placement →
          </a>
        </div>
      }
    >
      <p className="muted small" style={{ marginTop: 0, marginBottom: 12 }}>
        How much the plan keeps on top of demand, in case more is sold or supply comes late. To see where in the network it protects most, open <a href={href("inventory")}>Stock policy</a>.
        {mtoHint && <> This product is <b>{STRATEGY_SHORT[strat]}</b>, which usually needs no safety stock. Keep it on the parts instead.</>}
      </p>
      <Edits>
        <div className="safety-method-grid" role="radiogroup" aria-label="Safety stock method" data-testid="safety-method-grid">
          {SAFETY_METHODS.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={method === m.id}
              className={`safety-method-card ${method === m.id ? "on" : ""}`}
              data-testid={`safety-method-${m.id}`}
              onClick={() => setMethod(m.id)}
            >
              <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                <b>{m.title}</b>
                <span className="faint mono" style={{ fontSize: 12 }}>{m.modeTag}</span>
              </div>
              <span>{m.explain}</span>
            </button>
          ))}
        </div>

        {method === "fixed" && (
          <div className="safety-params-box" data-testid="safety-params-fixed">
            <div className="safety-param-field">
              <label htmlFor="ss-fixed-qty">Units to keep</label>
              <input
                id="ss-fixed-qty"
                type="number"
                min={0}
                className="input num"
                defaultValue={ss?.qty ?? 0}
                key={`fixed-${ss?.qty ?? 0}`}
                onBlur={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= 0) patchSs({ qty: n });
                }}
              />
              <span className="safety-param-hint">The plan orders so that stock stays at or above this number.</span>
            </div>
          </div>
        )}

        {method === "days_of_supply" && (
          <div className="safety-params-box" data-testid="safety-params-dos">
            <div className="safety-param-field">
              <label htmlFor="ss-dos-days">Days of demand to keep</label>
              <input
                id="ss-dos-days"
                type="number"
                min={0}
                step={0.5}
                className="input num"
                defaultValue={ss?.days ?? 0}
                key={`dos-${ss?.days ?? 0}`}
                onBlur={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= 0) patchSs({ days: n });
                }}
              />
              <span className="safety-param-hint">Follows demand: more before a busy season, less in slow weeks.</span>
            </div>
          </div>
        )}

        {(method === "service_level" || method === "fill_rate") && (
          <>
            <div className="safety-params-box" data-testid={`safety-params-${method}`}>
              <div className="safety-param-field">
                <label htmlFor="ss-target-pct">
                  {method === "fill_rate" ? "Units to ship from stock (%)" : "Service level (%)"}
                </label>
                <input
                  id="ss-target-pct"
                  type="number"
                  min={50}
                  max={99.9}
                  step={0.5}
                  className="input num"
                  placeholder="Not set"
                  aria-invalid={targetErr ? true : undefined}
                  defaultValue={
                    ss?.service_level != null
                      ? Math.round(ss.service_level * 1000) / 10
                      : ds.settings.default_service_level != null
                        ? Math.round(ds.settings.default_service_level * 1000) / 10
                        : ""
                  }
                  key={`${method}-sl-${ss?.service_level ?? ""}-${ds.settings.default_service_level ?? ""}`}
                  onBlur={(e) => {
                    const raw = e.target.value.trim();
                    if (raw === "") {
                      setTargetErr("Enter a percentage between 50% and 99.9%.");
                      return;
                    }
                    const n = Number(raw);
                    if (!Number.isFinite(n) || n < 50 || n > 99.9) {
                      setTargetErr("Enter a value between 50% and 99.9%.");
                      return;
                    }
                    setTargetErr(null);
                    patchSs({ service_level: n / 100 });
                  }}
                />
                {targetErr && <span className="safety-param-hint" role="alert" style={{ color: "var(--critical-text)" }}>{targetErr}</span>}
                <span className="safety-param-hint">
                  {method === "fill_rate"
                    ? "Of every 100 units asked for, how many should ship at once."
                    : "Of every 100 order cycles, how many should pass without running out. The costs below can work it out for you."}
                </span>
              </div>
              <div className="safety-param-field">
                <label htmlFor="ss-demand-cv">Weekly demand varies by (%)</label>
                <input
                  id="ss-demand-cv"
                  type="number"
                  min={0}
                  max={300}
                  step={1}
                  className="input num"
                  defaultValue={ss?.demand_cv == null ? "" : Math.round(ss.demand_cv * 1000) / 10}
                  key={`${method}-cv-${ss?.demand_cv ?? ""}`}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (e.target.value !== "" && Number.isFinite(n) && n >= 0) patchSs({ demand_cv: n / 100 });
                  }}
                />
                <span className="safety-param-hint">How far a week usually is from the average: 15–25% is steady, 40% or more is erratic. The Forecast page measures it from your history.</span>
              </div>
              <div className="safety-param-field">
                <label htmlFor="ss-lt-std">Supply time varies by (days)</label>
                <input
                  id="ss-lt-std"
                  type="number"
                  min={0}
                  max={180}
                  step={0.5}
                  className="input num"
                  placeholder="As entered for the supplier"
                  defaultValue={ss?.lead_time_std_days ?? ""}
                  key={`${method}-ltstd-${ss?.lead_time_std_days ?? ""}`}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (e.target.value === "") patchSs({ lead_time_std_days: null });
                    else if (Number.isFinite(n) && n >= 0) patchSs({ lead_time_std_days: n });
                  }}
                />
                <span className="safety-param-hint">Leave empty to use what is entered for the supplier or route. 0 means it always arrives on the day.</span>
              </div>
              <div className="safety-param-field">
                <label htmlFor="ss-review-days">Days between two looks</label>
                <input
                  id="ss-review-days"
                  type="number"
                  min={0}
                  className="input num"
                  placeholder="Not set"
                  aria-invalid={reviewErr ? true : undefined}
                  defaultValue={ss?.review_period_days ?? ""}
                  key={`${method}-rev-${ss?.review_period_days ?? ""}`}
                  onBlur={(e) => {
                    const raw = e.target.value.trim();
                    if (raw === "") {
                      setReviewErr(null);
                      patchSs({ review_period_days: null });
                      return;
                    }
                    const n = Number(raw);
                    if (!Number.isFinite(n) || n < 0) {
                      setReviewErr("Enter 0 or more days.");
                      return;
                    }
                    setReviewErr(null);
                    patchSs({ review_period_days: n });
                  }}
                />
                {reviewErr && <span className="safety-param-hint" role="alert" style={{ color: "var(--critical-text)" }}>{reviewErr}</span>}
                <span className="safety-param-hint">How often this stock is checked and ordered: 7 = weekly, 1 = daily.</span>
              </div>
              <div className="safety-param-field">
                <label htmlFor="ss-dist">Demand pattern</label>
                <select
                  id="ss-dist"
                  className="select"
                  value={ss?.distribution ?? "normal"}
                  onChange={(e) => patchSs({ distribution: e.target.value })}
                >
                  <option value="normal">Steady, sells most weeks</option>
                  <option value="gamma">Uneven, with peaks</option>
                  <option value="poisson">Slow, a few at a time</option>
                </select>
                <span className="safety-param-hint">Uneven or slow suits products that sell now and then.</span>
              </div>
            </div>

            {node && !outOfDate && node.safety_stock_method === method && (
              <div className="formula-box" data-testid="safety-stock-why">
                <b>Why {qty(plannedSs ?? 0)}:</b> {node.safety_stock_note}.
              </div>
            )}

            <div className="cr-calc-card" data-testid="critical-ratio-calculator">
              <div className="row wrap" style={{ justifyContent: "space-between", gap: 8 }}>
                <div>
                  <b className="small">Work out the service level from what a shortage and a leftover cost</b>
                  <div className="faint small">Best service level = cost of being one short ÷ (cost of being one short + cost of one too many).</div>
                </div>
                {crRes && (
                  <button
                    type="button"
                    className="btn sm primary"
                    data-testid="apply-critical-ratio-btn"
                    onClick={() =>
                      patchSs({
                        method: "service_level",
                        service_level: Math.round(crRes.criticalRatio * 1000) / 1000,
                        underage_cost: crRes.underageCost,
                        overage_cost: crRes.overageCost,
                      })
                    }
                  >
                    Use {(crRes.criticalRatio * 100).toFixed(1)}%
                  </button>
                )}
              </div>
              <div className="cr-calc-grid">
                <div className="safety-param-field">
                  <label htmlFor="cr-cu">Cost of being one short ({ds.settings.currency})</label>
                  <input
                    id="cr-cu"
                    type="number"
                    min={0.01}
                    step={1}
                    className="input num"
                    value={cuInput}
                    onChange={(e) => setCuInput(e.target.value)}
                    data-testid="cr-underage-input"
                  />
                  <span className="safety-param-hint">Starts as price minus cost; add any penalty.</span>
                </div>
                <div className="safety-param-field">
                  <label htmlFor="cr-co">Cost of one too many ({ds.settings.currency})</label>
                  <input
                    id="cr-co"
                    type="number"
                    min={0.01}
                    step={0.5}
                    className="input num"
                    value={coInput}
                    onChange={(e) => setCoInput(e.target.value)}
                    data-testid="cr-overage-input"
                  />
                  <span className="safety-param-hint">Starts as the cost of holding one unit for one cycle.</span>
                </div>
                <div className="safety-param-field">
                  <span className="label">Best service level</span>
                  <div className="mono small" style={{ padding: "8px 10px", borderRadius: 8, background: "var(--surface-2)", border: "1px solid var(--border)" }} data-testid="cr-result-readout">
                    {crRes
                      ? <><b>{(crRes.criticalRatio * 100).toFixed(1)}%</b> (z = {crRes.zScore.toFixed(2)}){crRes.rawRatio < 0.5 || crRes.rawRatio > 0.999 ? `, kept between 50% and 99.9%; the costs give ${(crRes.rawRatio * 100).toFixed(1)}%` : ""}</>
                      : <span className="faint">Enter both costs</span>}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </Edits>
    </Panel>
  );
}
