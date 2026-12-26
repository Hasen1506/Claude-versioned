import { money } from "../lib/format";
import type { ImpactMetricDelta } from "../lib/impact";
import { store, useStore } from "../state/store";

function fmtVal(m: ImpactMetricDelta, v: number | null, cur: string): string {
  if (v === null) return "—";
  if (m.unit === "pct") return `${v.toFixed(1)}%`;
  if (m.unit === "count") return `${Math.round(v)}`;
  return money(v, cur);
}

function fmtDelta(m: ImpactMetricDelta, cur: string): string {
  if (m.delta === null || !m.changed) return "no change";
  const sign = m.delta > 0 ? "+" : "−";
  const abs = Math.abs(m.delta);
  if (m.unit === "pct") return `${sign}${abs.toFixed(1)} pp`;
  if (m.unit === "count") return `${sign}${Math.round(abs)}`;
  return `${sign}${money(abs, cur)}`;
}

export function ImpactStrip() {
  const impact = useStore((s) => s.impact);
  if (!impact) return null;

  const visible = impact.metrics.filter((m) => m.after !== null);
  if (visible.length === 0) return null;

  return (
    <aside className="impact-strip" aria-label="Impact of latest change" data-testid="impact-strip">
      <div className="impact-head">
        <span className="impact-kicker">After your change</span>
        <span className="impact-trigger" title={impact.triggerLabel}>{impact.triggerLabel}</span>
        <span className="faint small">against the plan before · {impact.at}</span>
      </div>
      <div className="impact-cells">
        {visible.map((m) => (
          <a
            key={m.id}
            href={m.href}
            className={`impact-cell ${m.changed ? `is-${m.polarity}` : "is-flat"}`}
            title={`${m.label}: ${fmtVal(m, m.before, impact.currency)} → ${fmtVal(m, m.after, impact.currency)} (click to inspect)`}
          >
            <span className="impact-label">{m.label}</span>
            <span className="impact-val">{fmtVal(m, m.after, impact.currency)}</span>
            <span className="impact-delta">{fmtDelta(m, impact.currency)}</span>
          </a>
        ))}
      </div>
      <div className="impact-actions">
        <a className="btn sm ghost" href="#/whatif">What-if →</a>
        <button className="btn sm ghost" aria-label="Dismiss impact summary" onClick={() => store.dismissImpact()}>✕</button>
      </div>
    </aside>
  );
}
