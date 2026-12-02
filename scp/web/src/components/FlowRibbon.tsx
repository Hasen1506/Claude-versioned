/**
 * Compact 1-row Supply Chain Flow Ribbon.
 *
 * Orients planners on where the active screen sits in the 5-stage planning loop
 * without consuming multi-line vertical space.
 */
import { href } from "../lib/router";

interface FlowStage {
  id: string;
  step: number;
  label: string;
  target: string;
  pages: string[];
  summary: string;
}

const FLOW_STAGES: FlowStage[] = [
  {
    id: "setup",
    step: 1,
    label: "Master Data",
    target: "data",
    pages: ["data", "settings", "setup", "readiness", "network", "material", "machines", "connections"],
    summary: "Single source of truth for locations, products, BOMs, lanes & suppliers.",
  },
  {
    id: "demand",
    step: 2,
    label: "Demand",
    target: "demand",
    pages: ["demand", "selling"],
    summary: "Forecast sales, model promos & release consensus demand.",
  },
  {
    id: "supply",
    step: 3,
    label: "Supply & Plan",
    target: "plan",
    pages: ["plan", "inventory", "policy", "sop", "cycle", "capacity", "schedule", "whatif", "versions"],
    summary: "Net MRP orders, safety stock, capacity & what-if scenarios.",
  },
  {
    id: "execute",
    step: 4,
    label: "Execute",
    target: "buying",
    pages: ["buying", "promise", "execution", "warehouse", "transport", "outside", "scan"],
    summary: "Issue POs, promise orders, manage FEFO bins & dispatch loads.",
  },
  {
    id: "control",
    step: 5,
    label: "Control Tower",
    target: "tower",
    pages: ["tower", "finance", "accounts", "group", "executive", "home", "history", "proof"],
    summary: "Live KPIs, cash-to-cash finance & exception playbooks.",
  },
];

export function FlowRibbon({ page }: { page: string }) {
  const activeIdx = FLOW_STAGES.findIndex((s) => s.pages.includes(page));
  if (activeIdx < 0) return null;
  const active = FLOW_STAGES[activeIdx];

  return (
    <div className="flow-ribbon" data-testid="supply-flow-ribbon" aria-label="Supply chain planning flow">
      <div className="flow-steps">
        {FLOW_STAGES.map((s, idx) => {
          const isCurrent = idx === activeIdx;
          const isPast = idx < activeIdx;
          return (
            <span key={s.id} className="flow-step-wrap">
              <a
                href={href(s.target)}
                className={`flow-step ${isCurrent ? "current" : isPast ? "past" : ""}`}
                aria-current={isCurrent ? "step" : undefined}
                title={s.summary}
              >
                <span className="flow-num">{s.step}</span>
                <span>{s.label}</span>
              </a>
              {idx < FLOW_STAGES.length - 1 && <span className="flow-arrow" aria-hidden>›</span>}
            </span>
          );
        })}
      </div>
      <div className="flow-hint" title={active.summary}>{active.summary}</div>
    </div>
  );
}
