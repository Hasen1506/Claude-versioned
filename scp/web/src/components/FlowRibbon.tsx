/**
 * Industry-Adaptive End-to-End SAP S/4HANA + IBP + PP/DS 7-Stage Process Flow Ribbon.
 *
 * Adapts stage terminology, SAP solution references, and destination routes to the active
 * Industry Blueprint (Discrete Mfg, Process/Pharma, High-Tech/Aero, Retail/D2C, Wholesale/3PL, CPG).
 */
import { useState } from "react";
import { href } from "../lib/router";
import { SAP_PROCESS_STAGES } from "../lib/processBlueprint";
import { adaptStagesForIndustry, type IndustryProfile } from "../lib/industryProfile";

export function FlowRibbon({ page, profile }: { page: string; profile: IndustryProfile }) {
  const stages = adaptStagesForIndustry(SAP_PROCESS_STAGES, profile);
  const activeIdx = stages.findIndex((s) => s.pages.includes(page) || s.target === page);
  const [inspectOpen, setInspectOpen] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);

  if (activeIdx < 0) return null;
  const active = stages[activeIdx];
  const inspected = selectedIdx != null ? stages[selectedIdx] : active;
  const nextStage = inspected.nextStageId
    ? stages.find((s) => s.id === inspected.nextStageId) ?? null
    : null;

  return (
    <div className="flow-ribbon-shell" data-testid="supply-flow-ribbon" data-industry={profile.id}>
      <div className="flow-ribbon" aria-label={`${profile.label} end-to-end planning flow`}>
        <span className="flow-industry-tag" title={`${profile.sapSolution}: ${profile.summary}`}>
          {profile.shortLabel}
        </span>
        <div className="flow-steps">
          {stages.map((s, idx) => {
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
                {idx < stages.length - 1 && <span className="flow-arrow" aria-hidden>›</span>}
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
          title="Inspect exact Inputs, Engine Processing & Outputs for each planning stage"
        >
          {inspectOpen ? "Hide stage I/O ▴" : "Stage I/O ▾"}
        </button>
      </div>

      {inspectOpen && (
        <div className="flow-io-drawer" data-testid="flow-io-drawer">
          <div className="flow-io-head">
            <div className="flow-io-title-group">
              <span className="flow-io-kicker">
                {profile.label} · Stage {inspected.step} of {stages.length} · {inspected.sapEquivalent}
              </span>
              <strong>{inspected.title}</strong>
            </div>
            <div className="flow-io-stage-picker" role="tablist" aria-label="Select stage to inspect">
              {stages.map((s, idx) => (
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
