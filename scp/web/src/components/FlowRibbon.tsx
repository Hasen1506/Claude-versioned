/**
 * End-to-End SAP S/4HANA + IBP + PP/DS 7-Stage Process Flow Ribbon.
 *
 * Shows the exact upstream-to-downstream planning sequence across every workspace screen
 * and includes an expandable Inputs -> Processing -> Outputs Blueprint Inspector so
 * planners can verify exact handoffs, equations, and SAP equivalents at any stage.
 */
import { useState } from "react";
import { href } from "../lib/router";
import { SAP_PROCESS_STAGES } from "../lib/processBlueprint";

export function FlowRibbon({ page }: { page: string }) {
  const activeIdx = SAP_PROCESS_STAGES.findIndex((s) => s.pages.includes(page));
  const [inspectOpen, setInspectOpen] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);

  if (activeIdx < 0) return null;
  const active = SAP_PROCESS_STAGES[activeIdx];
  const inspected = selectedIdx != null ? SAP_PROCESS_STAGES[selectedIdx] : active;
  const nextStage = inspected.nextStageId
    ? SAP_PROCESS_STAGES.find((s) => s.id === inspected.nextStageId) ?? null
    : null;

  return (
    <div className="flow-ribbon-shell" data-testid="supply-flow-ribbon">
      <div className="flow-ribbon" aria-label="SAP S/4HANA, IBP & PP/DS end-to-end planning flow">
        <div className="flow-steps">
          {SAP_PROCESS_STAGES.map((s, idx) => {
            const isCurrent = idx === activeIdx;
            const isPast = idx < activeIdx;
            return (
              <span key={s.id} className="flow-step-wrap">
                <a
                  href={href(s.target)}
                  className={`flow-step ${isCurrent ? "current" : isPast ? "past" : ""}`}
                  aria-current={isCurrent ? "step" : undefined}
                  title={`Stage ${s.step} (${s.sapEquivalent}): ${s.summary}`}
                  onClick={() => setSelectedIdx(null)}
                >
                  <span className="flow-num">{s.step}</span>
                  <span>{s.shortLabel}</span>
                </a>
                {idx < SAP_PROCESS_STAGES.length - 1 && <span className="flow-arrow" aria-hidden>›</span>}
              </span>
            );
          })}
        </div>
        <button
          type="button"
          className={`btn sm ghost flow-io-toggle ${inspectOpen ? "active" : ""}`}
          aria-expanded={inspectOpen}
          onClick={() => setInspectOpen((v) => !v)}
          data-testid="flow-io-toggle"
          title="Inspect exact Inputs, Engine Processing & Outputs for each of the 7 SAP planning stages"
        >
          {inspectOpen ? "Hide stage I/O ▴" : "Stage I/O blueprint ▾"}
        </button>
      </div>

      {inspectOpen && (
        <div className="flow-io-drawer" data-testid="flow-io-drawer">
          <div className="flow-io-head">
            <div className="flow-io-title-group">
              <span className="flow-io-kicker">
                Stage {inspected.step} of {SAP_PROCESS_STAGES.length} · {inspected.sapEquivalent}
              </span>
              <strong>{inspected.title}</strong>
            </div>
            <div className="flow-io-stage-picker" role="tablist" aria-label="Select stage to inspect">
              {SAP_PROCESS_STAGES.map((s, idx) => (
                <button
                  key={s.id}
                  type="button"
                  role="tab"
                  aria-selected={inspected.id === s.id}
                  className={`btn sm ${inspected.id === s.id ? "primary" : "ghost"}`}
                  onClick={() => setSelectedIdx(idx)}
                >
                  {s.step}. {s.shortLabel}
                </button>
              ))}
            </div>
          </div>

          <div className="flow-io-grid">
            <div className="flow-io-col">
              <div className="flow-io-col-label">Inputs</div>
              <ul>
                {inspected.inputs.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </div>
            <div className="flow-io-col">
              <div className="flow-io-col-label">Engine Processing</div>
              <ul>
                {inspected.processing.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </div>
            <div className="flow-io-col">
              <div className="flow-io-col-label">Outputs &amp; Handoff</div>
              <ul>
                {inspected.outputs.map((item) => <li key={item}>{item}</li>)}
              </ul>
              <div className="flow-io-actions">
                <a className="btn sm" href={href(inspected.target)} onClick={() => setInspectOpen(false)}>
                  Open Stage {inspected.step} →
                </a>
                {nextStage && (
                  <a className="btn sm ghost" href={href(nextStage.target)} onClick={() => setInspectOpen(false)}>
                    Next: {nextStage.step}. {nextStage.shortLabel} →
                  </a>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
