import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { Dataset, FixEdit } from "../api/types";
import { Badge, Empty, Panel, StatTile } from "../components/ui";
import { money, pct, plural } from "../lib/format";
import { codeLabel } from "../lib/situations";
import { store, useReadOnly } from "../state/store";
import { keepEdits } from "./Tower";

interface PlaybookOption {
  id: string;
  strategy: string;
  title: string;
  rationale: string;
  recommended: boolean;
  action_cost: number;
  risk_avoided: number;
  net_benefit: number;
  roi_pct: number | null;
  delta_money_at_risk: number;
  delta_otif_pp: number;
  delta_margin: number;
  delta_cash: number;
  delta_co2_kg: number;
  after_money_at_risk: number;
  after_otif: number;
  cleared_count: number;
  edits: FixEdit[];
}

interface ExceptionPlaybook {
  exception_key: string;
  exception_id: string;
  code: string;
  severity: "error" | "warning" | "info";
  title: string;
  where: string;
  money_at_risk: number;
  options: PlaybookOption[];
}

interface PlaybooksResult {
  ok: boolean;
  currency: string;
  elapsed_ms: number;
  baseline: {
    money_at_risk: number;
    otif: number;
    margin: number;
    ending_cash: number;
    co2_kg: number;
    open_exceptions: number;
  };
  playbooks: ExceptionPlaybook[];
  best_combined_risk_reduction: number;
}

const STRATEGY_LABEL: Record<string, string> = {
  overtime_shift: "Overtime shift",
  expedite_freight: "Express freight",
  alternate_supplier: "Faster supplier",
  inter_dc_rebalance: "Inter-DC transfer",
  receipt_pull_in: "Receipt pull-in",
  safety_buffer: "Buffer cushion",
};

export function TowerPlaybooks({ ds, cur }: { ds: Dataset; cur: string }) {
  const ro = useReadOnly();
  const [res, setRes] = useState<PlaybooksResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [committingId, setCommittingId] = useState<string | null>(null);
  const [committedMsg, setCommittedMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const solve = async (targetDs: Dataset = ds) => {
    setBusy(true);
    setErr(null);
    try {
      const out = (await api.towerPlaybooks(targetDs, { maxExceptions: 4 })) as PlaybooksResult;
      setRes(out);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void solve(ds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ds.settings.company_name]);

  const commitOption = async (opt: PlaybookOption) => {
    setCommittingId(opt.id);
    setErr(null);
    try {
      keepEdits(opt.edits);
      setCommittedMsg(
        `Committed "${opt.title}" (${plural(opt.edits.length, "atomic edit")} — undoable via Undo). Re-solving supply plan & Control Tower…`,
      );
      await Promise.all([store.run("plan"), store.run("tower")]);
      const nextDs = store.get().dataset;
      if (nextDs) await solve(nextDs);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setCommittingId(null);
    }
  };

  const fmtSignedMoney = (v: number) =>
    Math.abs(v) < 1 ? "±0" : `${v > 0 ? "+" : "−"}${money(Math.abs(v), cur)}`;
  const fmtSignedPp = (v: number) =>
    Math.abs(v) < 0.05 ? "±0.0 pp" : `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(1)} pp`;
  const fmtSignedCo2 = (v: number) =>
    Math.abs(v) < 1 ? "±0 kg" : `${v > 0 ? "+" : "−"}${Math.round(Math.abs(v)).toLocaleString()} kg`;

  return (
    <div className="stack" data-testid="tower-playbooks-view">
      <div className="row between wrap" style={{ gap: 10 }}>
        <div className="small muted">
          Multi-option counterfactual recovery solver: every strategy is simulated on a real copy of your network through MRP, Finance, and Scope-3 Carbon before you commit.
        </div>
        <button
          type="button"
          className="btn sm primary"
          onClick={() => solve()}
          disabled={busy}
          data-testid="solve-playbooks-btn"
        >
          {busy ? "Solving counterfactuals…" : "Re-solve playbooks"}
        </button>
      </div>

      {err && (
        <div className="banner error" role="alert">
          <Badge sev="error">Playbook solver failed</Badge>
          {err}
        </div>
      )}

      {committedMsg && (
        <div className="banner ok" role="status" data-testid="playbook-committed-banner">
          <Badge sev="ok">Committed</Badge>
          {committedMsg}
        </div>
      )}

      {res && (
        <>
          <div
            className="grid-auto"
            style={{ gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }}
            data-testid="playbooks-kpi-strip"
          >
            <StatTile
              label="Open money at risk"
              value={money(res.baseline.money_at_risk, cur)}
              sub={`across top ${plural(res.playbooks.length, "critical exception")}`}
              tone={res.baseline.money_at_risk > 0 ? "hl" : undefined}
            />
            <StatTile
              label="Recoverable via top playbooks"
              value={money(res.best_combined_risk_reduction, cur)}
              sub={`solved in ${res.elapsed_ms} ms`}
            />
            <StatTile
              label="Baseline OTIF"
              value={pct(res.baseline.otif, 1)}
              sub={`ending cash ${money(res.baseline.ending_cash, cur)}`}
            />
            <StatTile
              label="Baseline Scope-3 CO₂"
              value={`${res.baseline.co2_kg.toLocaleString()} kg`}
              sub="transport + production + sourcing"
            />
          </div>

          {res.playbooks.length === 0 ? (
            <Panel>
              <Empty title="Network is healthy — no recovery playbooks needed">
                There are no open high-risk exceptions in the Control Tower right now.
              </Empty>
            </Panel>
          ) : (
            res.playbooks.map((pb) => (
              <Panel
                key={pb.exception_key}
                title={
                  <div className="row wrap" style={{ gap: 8 }}>
                    <Badge sev={pb.severity === "error" ? "error" : "warning"}>{codeLabel(pb.code)}</Badge>
                    <span>{pb.title}</span>
                  </div>
                }
                actions={
                  <span className="small mono">
                    <b>{money(pb.money_at_risk, cur)}</b> at risk · <span className="faint">{pb.where}</span>
                  </span>
                }
              >
                <div className="table-wrap">
                  <table className="t" aria-label={`Recovery playbooks for ${pb.where}`}>
                    <thead>
                      <tr>
                        <th>Recovery strategy</th>
                        <th className="num">Δ Risk</th>
                        <th className="num">Δ OTIF</th>
                        <th className="num">Action cost</th>
                        <th className="num">Δ Margin</th>
                        <th className="num">Δ CO₂</th>
                        <th className="num">Net benefit</th>
                        <th style={{ width: 140 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {pb.options.map((opt) => (
                        <tr
                          key={opt.id}
                          className={opt.recommended ? "playbook-rec-row" : undefined}
                          data-testid="playbook-option-row"
                        >
                          <td>
                            <div className="row wrap" style={{ gap: 6 }}>
                              {opt.recommended && <Badge sev="ok">Recommended</Badge>}
                              <span className="badge info">{STRATEGY_LABEL[opt.strategy] ?? opt.strategy}</span>
                              <b>{opt.title}</b>
                            </div>
                            <div className="small faint" style={{ marginTop: 2 }}>
                              {opt.rationale}
                            </div>
                          </td>
                          <td className={`num mono ${opt.delta_money_at_risk < 0 ? "pos" : ""}`}>
                            <b>{fmtSignedMoney(opt.delta_money_at_risk)}</b>
                          </td>
                          <td className={`num mono ${opt.delta_otif_pp > 0 ? "pos" : opt.delta_otif_pp < 0 ? "neg" : ""}`}>
                            {fmtSignedPp(opt.delta_otif_pp)}
                          </td>
                          <td className="num mono">{money(opt.action_cost, cur)}</td>
                          <td className={`num mono ${opt.delta_margin > 0 ? "pos" : opt.delta_margin < 0 ? "neg" : ""}`}>
                            {fmtSignedMoney(opt.delta_margin)}
                          </td>
                          <td className={`num mono ${opt.delta_co2_kg > 50 ? "neg" : opt.delta_co2_kg < 0 ? "pos" : "faint"}`}>
                            {fmtSignedCo2(opt.delta_co2_kg)}
                          </td>
                          <td className={`num mono ${opt.net_benefit > 0 ? "pos" : ""}`}>
                            <b>{fmtSignedMoney(opt.net_benefit)}</b>
                            {opt.roi_pct !== null && (
                              <div className="small faint">{opt.roi_pct > 0 ? `+${opt.roi_pct}%` : `${opt.roi_pct}%`} ROI</div>
                            )}
                          </td>
                          <td className="num">
                            {!ro ? (
                              <button
                                type="button"
                                className={`btn sm ${opt.recommended ? "primary" : ""}`}
                                disabled={busy || committingId !== null}
                                onClick={() => commitOption(opt)}
                                data-testid={opt.recommended ? "commit-playbook-btn" : "commit-alt-playbook-btn"}
                              >
                                {committingId === opt.id ? "Applying…" : "Commit playbook"}
                              </button>
                            ) : (
                              <span className="small faint">Read-only</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>
            ))
          )}
        </>
      )}
    </div>
  );
}
