// Every table of the company, with how many records and problems it has.
import { useState } from "react";
import type { Dataset, Issue } from "../../api/types";
import { COLLECTIONS, items } from "../../model/collections";
import { go, href } from "../../lib/router";

const GROUP_HINT: Record<(typeof DATA_GROUPS)[number], string> = {
  Network: "Places, lanes, carriers and calendars",
  "Make & buy": "Recipes, machines and suppliers",
  "Planning data": "Stock rules and open orders",
  "Demand inputs": "Sales history, promotions and prices",
  Execution: "Orders, bins and movements",
};

/** Searchable master-data table directory with live record counts, issue indicators, and unmistakable close button. */
export function DataIndex({ ds, current, issues, onCollapse }: { ds: Dataset; current: string; issues: Issue[]; onCollapse: () => void }) {
  const [tableQ, setTableQ] = useState("");
  const needle = tableQ.trim().toLowerCase();
  const problems = (type: string) => issues.filter((i) => i.object_type === type).length;
  const totalIssues = issues.length;

  return (
    <nav className="md-dir" aria-label="Master data tables" data-testid="md-sidebar">
      <div className="md-dir-top">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
          <span className="small" style={{ fontWeight: 700, letterSpacing: "0.02em", textTransform: "uppercase", color: "var(--text-2)" }}>Tables</span>
          <button
            type="button"
            className="btn sm ghost"
            onClick={onCollapse}
            title="Hide table sidebar for full-width editing"
            aria-label="Hide tables sidebar"
            data-testid="md-sidebar-close-btn"
          >
            Hide
          </button>
        </div>
        <input
          className="input md-dir-search"
          value={tableQ}
          onChange={(e) => setTableQ(e.target.value)}
          placeholder="Filter tables…"
          aria-label="Filter master data tables"
        />
        <select
          className="select md-select"
          value={current}
          aria-label="Table"
          onChange={(e) => go("data", e.target.value)}
        >
          <option value="settings">Company settings</option>
          {DATA_GROUPS.map((g) => (
            <optgroup key={g} label={g}>
              {COLLECTIONS.filter((c) => c.group === g).map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label} ({items(ds, c.key).length})
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>

      <div className="md-dir-list">
        {(!needle || "hierarchies product org business partners bp source list me01 meq1".includes(needle)) && (
          <div className="md-dir-group">
            <div className="md-group">
              <span>Overviews</span>
              <span className="md-group-hint">Products, partners and sources</span>
            </div>
            <a className={`md-dir-item ${current === "hierarchies" ? "on" : ""}`} href={href("data", "hierarchies")} data-testid="md-nav-hierarchies">
              <span className="md-dir-label">
                Products and places as a tree
              </span>
            </a>
            <a className={`md-dir-item ${current === "partners" ? "on" : ""}`} href={href("data", "partners")} data-testid="md-nav-partners">
              <span className="md-dir-label">
                Suppliers and customers
              </span>
            </a>
            <a className={`md-dir-item ${current === "sourcelist" ? "on" : ""}`} href={href("data", "sourcelist")} data-testid="md-nav-sourcelist">
              <span className="md-dir-label">
                Who supplies what
              </span>
            </a>
          </div>
        )}
        {(!needle || "company settings".includes(needle)) && (
          <a className={`md-dir-item ${current === "settings" ? "on" : ""}`} href={href("data", "settings")}>
            <span>Company settings</span>
          </a>
        )}
        {DATA_GROUPS.map((g) => {
          const cols = COLLECTIONS.filter(
            (c) =>
              c.group === g &&
              (!needle ||
                c.label.toLowerCase().includes(needle) ||
                c.key.includes(needle) ||
                (c.sapCode && c.sapCode.toLowerCase().includes(needle))),
          );
          if (!cols.length) return null;
          return (
            <div key={g} className="md-dir-group">
              <div className="md-group">
                <span>{g}</span>
                <span className="md-group-hint">{GROUP_HINT[g]}</span>
              </div>
              {cols.map((c) => {
                const n = problems(c.issueType);
                const count = items(ds, c.key).length;
                return (
                  <a
                    key={c.key}
                    className={`md-dir-item ${current === c.key ? "on" : ""}`}
                    href={href("data", c.key)}
                  >
                    <span className="md-dir-label">
                      {c.label}
                      
                    </span>
                    <span className="md-dir-meta">
                      {n > 0 && (
                        <span className="md-dir-warn" title={`${n} data-check problem${n === 1 ? "" : "s"}`}>
                          {n}⚠
                        </span>
                      )}
                      <span className="num faint">{count}</span>
                    </span>
                  </a>
                );
              })}
            </div>
          );
        })}
      </div>

      <div className="md-dir-foot">
        <a href={href("setup", "hygiene")} className="small">
          Check and repair data {totalIssues > 0 ? `(${totalIssues})` : "→"}
        </a>
      </div>
    </nav>
  );
}

export const DATA_GROUPS = ["Network", "Make & buy", "Planning data", "Demand inputs", "Execution"] as const;
