import { useMemo, useState } from "react";
import type { Dataset } from "../api/types";
import { Badge, Edits, Empty, Panel, StageHeader, StatTile } from "../components/ui";
import { href } from "../lib/router";
import {
  applyMasterRepairs,
  auditMasterData,
  type HygieneCategory,
} from "../lib/masterClean";
import { store } from "../state/store";

export function MasterHygiene({ ds }: { ds: Dataset }) {
  const report = useMemo(() => auditMasterData(ds), [ds]);
  const [category, setCategory] = useState<HygieneCategory | "all">("all");
  const [deselected, setDeselected] = useState<Record<string, boolean>>({});
  const [appliedLog, setAppliedLog] = useState<string[] | null>(null);

  const visible = useMemo(
    () => (category === "all" ? report.findings : report.findings.filter((f) => f.category === category)),
    [report.findings, category],
  );

  const selectedIds = useMemo(
    () => report.findings.filter((f) => f.auto_fixable && !deselected[f.id]).map((f) => f.id),
    [report.findings, deselected],
  );

  const toggle = (id: string) => {
    setDeselected((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const applySelected = () => {
    if (!selectedIds.length) return;
    const out = applyMasterRepairs(ds, selectedIds);
    store.replace(out.dataset, ds);
    setAppliedLog(out.summary);
    setDeselected({});
  };

  const gradeSev = report.score >= 85 ? "ok" : report.score >= 65 ? "warning" : "error";

  return (
    <div data-testid="master-hygiene-view">
      <StageHeader
        title="Full-Network Master Data Hygiene"
        kicker="Automated audit and one-click atomic repair across stock balances, prices & costs, lead times, BOMs, MOQs, orphan keys, unsourced demand, and sales history."
        right={
          <div className="row" style={{ gap: 8 }}>
            <a className="btn" href={href("setup", "erp-import")}>
              Multi-Sheet ERP Onboarding
            </a>
            <a className="btn" href={href("setup")}>
              Back to setup
            </a>
          </div>
        }
      />

      <div className="content stack">
        <div
          className="grid-auto"
          style={{ gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }}
          data-testid="hygiene-kpi-strip"
        >
          <StatTile
            label="Network hygiene score"
            value={`${report.score} / 100`}
            sub={`Grade ${report.grade} across 8 master domains`}
            tone={report.score < 80 ? "hl" : undefined}
          />
          <StatTile
            label="Critical blockers"
            value={report.critical_count}
            sub="negative stock, broken BOMs, orphans, dead-ends"
            tone={report.critical_count > 0 ? "hl" : undefined}
          />
          <StatTile
            label="Warnings & valuation gaps"
            value={report.warning_count}
            sub="missing prices/costs, extreme lead times, MOQs"
          />
          <StatTile
            label="Auto-fixable in 1 click"
            value={report.auto_fixable_count}
            sub={`${selectedIds.length} currently selected`}
          />
        </div>

        {appliedLog && appliedLog.length > 0 && (
          <div className="banner ok" role="status" data-testid="hygiene-applied-banner">
            <Badge sev="ok">Repaired ({appliedLog.length})</Badge>
            <span>
              Applied {appliedLog.length} master-data repairs as a single undoable step.{" "}
              {appliedLog.slice(0, 2).join(" ")}
            </span>
          </div>
        )}

        <Panel
          title={
            <div className="row wrap" style={{ gap: 8 }}>
              <span>Audit domains</span>
              <Badge sev={gradeSev}>
                Score {report.score} ({report.grade})
              </Badge>
            </div>
          }
          actions={
            <Edits>
              <button
                type="button"
                className="btn sm primary"
                disabled={selectedIds.length === 0}
                onClick={applySelected}
                data-testid="hygiene-apply-btn"
              >
                Apply {selectedIds.length} auto-repair{selectedIds.length === 1 ? "" : "s"} (1 undo step)
              </button>
            </Edits>
          }
        >
          <div className="row wrap" style={{ gap: 6, marginBottom: 14 }}>
            <button
              type="button"
              className={`btn sm ${category === "all" ? "primary" : ""}`}
              onClick={() => setCategory("all")}
            >
              All ({report.total_findings})
            </button>
            {report.by_category.map((c) => (
              <button
                key={c.category}
                type="button"
                className={`btn sm ${category === c.category ? "primary" : ""}`}
                onClick={() => setCategory(c.category)}
              >
                {c.label} ({c.count})
              </button>
            ))}
          </div>

          {visible.length === 0 ? (
            <Empty title="Zero master-data hygiene defects in this scope">
              Every checked record has valid stock balances, pricing, lead times, BOM structure, and connected network paths.
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="t" aria-label="Master data hygiene findings">
                <thead>
                  <tr>
                    <th style={{ width: 34 }}>Fix</th>
                    <th style={{ width: 88 }}>Severity</th>
                    <th>Issue & root impact</th>
                    <th>Before</th>
                    <th>Proposed auto-repair</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((f) => {
                    const checked = f.auto_fixable && !deselected[f.id];
                    return (
                      <tr key={f.id} data-testid="hygiene-finding-row">
                        <td>
                          <input
                            type="checkbox"
                            disabled={!f.auto_fixable}
                            checked={checked}
                            onChange={() => toggle(f.id)}
                            aria-label={`Select repair for ${f.title}`}
                          />
                        </td>
                        <td>
                          <Badge sev={f.severity === "critical" ? "error" : f.severity === "warning" ? "warning" : "info"}>
                            {f.severity}
                          </Badge>
                        </td>
                        <td>
                          <div>
                            <b>{f.title}</b>
                          </div>
                          <div className="small faint">{f.detail}</div>
                        </td>
                        <td className="mono small neg">{f.before_text}</td>
                        <td className="mono small pos">{f.after_text}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
