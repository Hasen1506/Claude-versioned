// Interactive Demand History Data Health Audit, Missing-Value Imputation & Outlier Cleaning Workbench.
import { useMemo, useState } from "react";
import type { Dataset } from "../api/types";
import { Badge, Edits, Panel } from "./ui";
import {
  applyHistoryCleaning,
  auditHistoryQuality,
  DEFAULT_CLEANING_OPTIONS,
  previewHistoryCleaning,
  type CleaningOptions,
  type ImputeMethod,
} from "../lib/dataClean";
import { day, qty, plural } from "../lib/format";
import { Loc, Prod } from "../lib/names";
import { store } from "../state/store";

const METHOD_OPTIONS: { id: ImputeMethod; label: string; hint: string }[] = [
  { id: "linear", label: "Linear interpolation", hint: "Connects nearest valid periods on both sides" },
  { id: "median", label: "Rolling median", hint: "Median of surrounding ±3 valid periods" },
  { id: "locf", label: "Carry forward (LOCF)", hint: "Repeats last observed valid period" },
  { id: "zero", label: "Zero fill", hint: "Fills missing periods with 0 (intermittent items)" },
];

export function HistoryCleanPanel({
  ds,
  onClose,
  onApplied,
}: {
  ds: Dataset;
  onClose: () => void;
  onApplied?: (count: number) => void;
}) {
  const [opts, setOpts] = useState<CleaningOptions>(DEFAULT_CLEANING_OPTIONS);
  const [done, setDone] = useState<string | null>(null);

  const audit = useMemo(() => auditHistoryQuality(ds), [ds]);
  const preview = useMemo(() => previewHistoryCleaning(ds, opts), [ds, opts]);

  const toggle = (key: keyof Omit<CleaningOptions, "imputeMethod">) =>
    setOpts((prev) => ({ ...prev, [key]: !prev[key] }));

  const apply = () => {
    if (preview.changes.length === 0) return;
    const count = preview.changes.length;
    if (!store.update((d) => applyHistoryCleaning(d, preview))) return;
    setDone(`${count} change${count === 1 ? "" : "s"} made to the sales history; the forecast is being worked out again. Undo brings the old history back.`);
    void store.run("forecast");
    onApplied?.(count);
  };

  return (
    <Panel
      className="clean-panel"
      title={
        <div className="row wrap" style={{ gap: 8 }}>
          <h3>Clean the sales history</h3>
          <Badge sev={audit.issueCount === 0 ? "ok" : audit.negativeCount > 0 ? "error" : "warning"}>
            <span title={audit.healthFormula}>
              {audit.issueCount === 0 ? "No issues found" : `${audit.issueCount} issue${audit.issueCount === 1 ? "" : "s"} found`}
            </span>
          </Badge>
          <span className="faint small">
            {qty(audit.totalRows)} rows · {plural(audit.seriesCount, "product at a place", "products at places")} · read as {audit.cadence === "day" ? "daily" : `${audit.cadence}ly`}
          </span>
        </div>
      }
      actions={<button className="btn sm ghost" onClick={onClose}>Close</button>}
    >
      <div className="stack" style={{ gap: 12 }} data-testid="history-clean-panel">
        <div className="clean-metrics">
          <div className={`clean-stat ${audit.missingCount > 0 ? "is-warn" : ""}`}>
            <span className="clean-stat-lbl">Missing periods</span>
            <strong className="clean-stat-val">{audit.missingCount}</strong>
          </div>
          <div className={`clean-stat ${audit.duplicateCount > 0 ? "is-warn" : ""}`}>
            <span className="clean-stat-lbl">Duplicates</span>
            <strong className="clean-stat-val">{audit.duplicateCount}</strong>
          </div>
          <div className={`clean-stat ${audit.negativeCount > 0 ? "is-err" : ""}`}>
            <span className="clean-stat-lbl">Negative values</span>
            <strong className="clean-stat-val">{audit.negativeCount}</strong>
          </div>
          <div className={`clean-stat ${audit.stockoutCount > 0 ? "is-warn" : ""}`}>
            <span className="clean-stat-lbl">Out-of-stock periods</span>
            <strong className="clean-stat-val">{audit.stockoutCount}</strong>
          </div>
          <div className={`clean-stat ${audit.outlierCount > 0 ? "is-warn" : ""}`}>
            <span className="clean-stat-lbl">Unusual peaks</span>
            <strong className="clean-stat-val">{audit.outlierCount}</strong>
          </div>
          <div className="clean-stat">
            <span className="clean-stat-lbl">Periods with zero</span>
            <strong className="clean-stat-val">{audit.zeroCount}</strong>
          </div>
        </div>

        <div className="clean-controls">
          <div className="clean-method">
            <label className="small" htmlFor="clean-impute-method"><b>Estimate a value by</b></label>
            <select
              id="clean-impute-method"
              className="select select-inline"
              value={opts.imputeMethod}
              onChange={(e) => setOpts((p) => ({ ...p, imputeMethod: e.target.value as ImputeMethod }))}
              data-testid="clean-impute-method"
            >
              {METHOD_OPTIONS.map((m) => (
                <option key={m.id} value={m.id}>{m.label}</option>
              ))}
            </select>
            <span className="faint small">
              {METHOD_OPTIONS.find((m) => m.id === opts.imputeMethod)?.hint}
            </span>
          </div>

          <div className="clean-checks">
            <label className="clean-check">
              <input type="checkbox" checked={opts.fillMissing} onChange={() => toggle("fillMissing")} />
              <span>Estimate periods that have no row ({audit.missingCount})</span>
            </label>
            <label className="clean-check">
              <input type="checkbox" checked={opts.mergeDuplicates} onChange={() => toggle("mergeDuplicates")} />
              <span>Add up rows for the same date ({audit.duplicateCount})</span>
            </label>
            <label className="clean-check">
              <input type="checkbox" checked={opts.fixNegatives} onChange={() => toggle("fixNegatives")} />
              <span>Replace negative quantities with an estimate ({audit.negativeCount})</span>
            </label>
            <label className="clean-check">
              <input type="checkbox" checked={opts.imputeStockouts} onChange={() => toggle("imputeStockouts")} />
              <span>Estimate what would have sold while out of stock ({audit.stockoutCount})</span>
            </label>
            <label className="clean-check">
              <input type="checkbox" checked={opts.capOutliers} onChange={() => toggle("capOutliers")} />
              <span>Cut unusual peaks down ({audit.outlierCount})</span>
            </label>
            <label className="clean-check">
              <input type="checkbox" checked={opts.imputeZeros} onChange={() => toggle("imputeZeros")} />
              <span>Replace zeros with an estimate ({audit.zeroCount})</span>
            </label>
          </div>
        </div>

        {done && (
          <div className="banner info" role="status">
            <Badge sev="ok">Cleaned</Badge>
            <span>{done}</span>
            <span className="spacer" />
            <button className="btn sm ghost" onClick={() => setDone(null)} aria-label="Dismiss">✕</button>
          </div>
        )}

        {preview.changes.length === 0 ? (
          <div className="banner info" style={{ margin: 0 }}>
            <Badge sev="ok">Clean</Badge>
            <span>Nothing to change with these choices: {qty(audit.totalRows)} rows stay as they are.</span>
          </div>
        ) : (
          <>
            <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <span className="small">
                <b>{preview.changes.length} change{preview.changes.length === 1 ? "" : "s"}</b> suggested. Estimated values are not sales you recorded.
                {preview.summary.filledMissing > 0 ? ` · ${preview.summary.filledMissing} missing filled` : ""}
                {preview.summary.cappedOutliers > 0 ? ` · ${preview.summary.cappedOutliers} outliers capped` : ""}
                {preview.summary.imputedStockouts > 0 ? ` · ${preview.summary.imputedStockouts} stockouts restored` : ""}
                {preview.summary.mergedDuplicates > 0 ? ` · ${preview.summary.mergedDuplicates} duplicates merged` : ""}
                {preview.summary.fixedNegatives > 0 ? ` · ${preview.summary.fixedNegatives} negatives fixed` : ""}
                {preview.summary.imputedZeros > 0 ? ` · ${preview.summary.imputedZeros} zeros imputed` : ""}
              </span>
              <Edits>
                <button className="btn sm primary" onClick={apply} data-testid="apply-history-cleaning">
                  Make {preview.changes.length} change{preview.changes.length === 1 ? "" : "s"} and forecast again
                </button>
              </Edits>
            </div>
            <div className="table-wrap" style={{ maxHeight: 240 }}>
              <table className="t nowrap" aria-label="Suggested changes">
                <thead>
                  <tr>
                    <th>Location</th>
                    <th>Product</th>
                    <th>Period</th>
                    <th>Issue</th>
                    <th className="num">Original</th>
                    <th className="num">New</th>
                    <th>Why</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.changes.slice(0, 60).map((c, idx) => (
                    <tr key={`${c.seriesKey}-${c.date}-${c.kind}-${idx}`}>
                      <td><Loc id={c.location} /></td>
                      <td><b><Prod id={c.product} /></b></td>
                      <td>{day(c.date)}</td>
                      <td>
                        <Badge sev={c.kind === "negative" ? "error" : c.kind === "missing" || c.kind === "outlier" ? "warning" : "info"}>
                          {c.kind}
                        </Badge>
                      </td>
                      <td className="num faint">{c.before === null ? "missing" : qty(c.before)}</td>
                      <td className="num"><b>{qty(c.after)}</b></td>
                      <td className="small faint">{c.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.changes.length > 60 && (
              <p className="small faint" style={{ margin: 0 }}>Showing first 60 of {preview.changes.length} suggested changes.</p>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}
