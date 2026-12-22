// The monthly S&OP cycle (enterprise 4.1, S/4 guide §4): data → demand review → supply review → pre-S&OP →
// executive S&OP, each step with an owner, signed off in order, each sign-off freezing the company as a plan version
// with its figures (volume and revenue against the budget).
import { useMemo, useState } from "react";
import { api } from "../api/client";
import type { Cycle, CycleFigures, CycleStep, Dataset } from "../api/types";
import { Badge, Edits, Empty, Panel, StageHeader } from "../components/ui";
import { money, pct, qty } from "../lib/format";
import { useLatest } from "../lib/latest";
import { href } from "../lib/router";
import { buildSopCycleAlerts, type AlertSeverity } from "../lib/sopAlerts";
import { useStore } from "../state/store";

const HELP: Record<string, string> = {
  data: "Is the data fit to plan on? Sales history in, stock and open orders current, no blocking problems.",
  demand: "Agree the demand plan: the released forecast and the orders, month by month, against the budget.",
  supply: "Can the network supply it? The capacity plan, solved month by month, against the demand and the budget.",
  pre: "Settle the gaps: what to do where the plan falls short of demand or budget, and what the executive meeting decides.",
  exec: "Approve the plan the business runs on, and decide what pre-S&OP left open. This closes the month.",
};
const MINUTES = new Set(["pre", "exec"]);

const thisMonth = (iso: string) => iso.slice(0, 7);
function nextMonth(m: string): string {
  const [y, mo] = m.split("-").map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
}
const monthName = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" });
const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");

function SopDiscrepancyAlerts({ ds, revision }: { ds: Dataset; revision: number }) {
  const sop = useStore((s) => s.runs.sop.data);
  const plan = useStore((s) => s.runs.plan.data);
  const company = useStore((s) => s.company);
  const [sevFilter, setSevFilter] = useState<"all" | AlertSeverity>("all");

  // Always compute fresh demand-vs-supply figures for automated discrepancy detection
  const liveSupply = useLatest(() => api.cycleFigures(ds, "supply"), [revision, company?.id]);
  const report = useMemo(
    () => buildSopCycleAlerts({ figures: liveSupply.value, sop, plan, ds }),
    [liveSupply.value, sop, plan, ds],
  );
  const shown = sevFilter === "all" ? report.alerts : report.alerts.filter((a) => a.severity === sevFilter);

  return (
    <Panel
      className="sop-alerts-panel"
      title={
        <div className="row wrap" style={{ gap: 8 }}>
          <span>Automated demand vs. supply discrepancy alerts</span>
          {report.criticalCount > 0 && <Badge sev="error">{report.criticalCount} critical</Badge>}
          {report.warningCount > 0 && <Badge sev="warning">{report.warningCount} warning</Badge>}
          {report.criticalCount === 0 && report.warningCount === 0 && <Badge sev="ok">Balanced</Badge>}
        </div>
      }
      actions={
        report.alerts.length > 1 ? (
          <div className="seg" role="group" aria-label="Filter discrepancy alerts">
            <button className={sevFilter === "all" ? "on" : ""} onClick={() => setSevFilter("all")}>
              All ({report.alerts.length})
            </button>
            <button className={sevFilter === "critical" ? "on" : ""} onClick={() => setSevFilter("critical")}>
              Critical ({report.criticalCount})
            </button>
            <button className={sevFilter === "warning" ? "on" : ""} onClick={() => setSevFilter("warning")}>
              Warning ({report.warningCount})
            </button>
          </div>
        ) : undefined
      }
    >
      <div className="stack" style={{ gap: 10 }} data-testid="sop-discrepancy-alerts">
        <div className="sop-alert-summary">
          <div className="sop-alert-kpi">
            <span className="faint small">Horizon demand</span>
            <b>{qty(report.totalDemandUnits)} units</b>
          </div>
          <div className="sop-alert-kpi">
            <span className="faint small">Feasible supply</span>
            <b>{qty(report.totalSupplyUnits)} units</b>
          </div>
          <div className={`sop-alert-kpi ${report.totalShortfallUnits > 0 ? "is-err" : "is-ok"}`}>
            <span className="faint small">Unmet gap</span>
            <b>
              {report.totalShortfallUnits > 0
                ? `−${qty(report.totalShortfallUnits)} units`
                : "0 units"}
            </b>
          </div>
          <div className="sop-alert-kpi">
            <span className="faint small">Fill rate</span>
            <b>{report.fillRate !== null ? pct(report.fillRate, 1) : "—"}</b>
          </div>
          <div className={`sop-alert-kpi ${report.peakUtilization >= 0.98 ? "is-warn" : ""}`}>
            <span className="faint small">Peak resource load</span>
            <b>{report.peakUtilization > 0 ? pct(report.peakUtilization, 0) : "—"}</b>
          </div>
        </div>

        {liveSupply.error && (
          <div className="banner warning" style={{ margin: 0 }}>
            <Badge sev="warning">Live balance unavailable</Badge>
            <span>{liveSupply.error}</span>
          </div>
        )}

        {shown.length === 0 ? (
          <div className="banner info" style={{ margin: 0 }}>
            <Badge sev="ok">No active discrepancies</Badge>
            <span>
              {sevFilter === "all"
                ? "Demand forecasts, supply capacity, bottlenecks and financial targets are aligned across the planning horizon."
                : `No ${sevFilter} alerts active right now.`}
            </span>
          </div>
        ) : (
          <div className="sop-alert-list">
            {shown.map((a) => (
              <div key={a.id} className={`sop-alert-item sev-${a.severity}`} data-testid={`sop-alert-${a.id}`}>
                <div className="sop-alert-left">
                  <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
                    <Badge sev={a.severity === "critical" ? "error" : a.severity === "warning" ? "warning" : "info"}>
                      {a.severity === "critical" ? "Critical" : a.severity === "warning" ? "Warning" : "Info"}
                    </Badge>
                    <b className="sop-alert-title">{a.title}</b>
                    <span className="mono small sop-alert-metric">{a.metric}</span>
                  </div>
                  <p className="small faint" style={{ margin: "4px 0 0" }}>{a.detail}</p>
                </div>
                <a className="btn sm" href={a.actionHref}>{a.actionLabel} →</a>
              </div>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}

export function CycleView({ ds }: { ds: Dataset }) {
  const company = useStore((s) => s.company);
  const revision = useStore((s) => s.revision);
  const list = useLatest(() => api.cycles(), [company?.id]);
  const [pick, setPick] = useState<string | null>(null);
  const cycles = list.value ?? [];
  const cid = pick && cycles.some((c) => c.id === pick) ? pick : cycles[0]?.id ?? null;
  const cyc = useLatest(cid ? () => api.cycle(cid) : null, [cid]);
  const [month, setMonth] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const suggested = cycles.length ? nextMonth(cycles.map((c) => c.month).sort().at(-1)!) : thisMonth(ds.settings.planning_start);
  const start = async () => {
    setBusy(true);
    setErr(null);
    try {
      const c = await api.newCycle(month || suggested);
      list.reload();
      setPick(c.id);
      cyc.show(c);
      setMonth("");
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const head = (
    <Panel title="Monthly S&OP cycle" actions={<Edits><div className="row wrap">
      <label className="row small">Month
        <input type="month" aria-label="Cycle month" value={month || suggested} onChange={(e) => setMonth(e.target.value)} /></label>
      <button className="btn sm" onClick={start} disabled={busy}>Start the {monthName(month || suggested)} cycle</button>
    </div></Edits>}>
      <p className="small" style={{ margin: 0, maxWidth: "70ch" }}>
        Once a month the plan is agreed in five steps, each signed off by its owner in order: the data, the demand review,
        the supply review, pre-S&OP and the executive meeting. Each sign-off keeps the company as it was signed (a plan
        version) with its figures, so the month can be followed from the first demand number to the approved plan, against
        the budget.</p>
      {cycles.length > 0 && <div className="row wrap" style={{ marginTop: 10 }} role="tablist" aria-label="Cycles">
        {cycles.map((c) => <button key={c.id} role="tab" aria-selected={c.id === cid} className={`btn sm ${c.id === cid ? "" : "ghost"}`}
          onClick={() => setPick(c.id)}>{monthName(c.month)} · {c.status === "closed" ? "closed" : `${c.signed} of 5`}</button>)}
      </div>}
      {(err || list.error) && <div className="banner error" style={{ marginTop: 10 }}><Badge sev="error">Not done</Badge>{err ?? list.error}</div>}
    </Panel>
  );
  if (!cid) return <div className="stack">
    <SopDiscrepancyAlerts ds={ds} revision={revision} />
    {head}
    <Panel><Empty title="No cycle yet">
      Start this month's cycle: its first step checks the data. {ds.budgets?.length ? null : <>Add the year's budget under <a href={href("data", "budgets")}>Budgets</a> to set the plan against it.</>}
    </Empty></Panel>
  </div>;
  return <div className="stack">
    <SopDiscrepancyAlerts ds={ds} revision={revision} />
    {head}
    {cyc.error && <div className="banner error"><Badge sev="error">Not read</Badge>{cyc.error}</div>}
    {cyc.value && <CycleBody key={cyc.value.id} c={cyc.value} ds={ds} revision={revision}
      onChange={(c) => { cyc.show(c); list.reload(); }} onDrop={() => { setPick(null); list.reload(); }} />}
  </div>;
}

function CycleBody({ c, ds, revision, onChange, onDrop }: {
  c: Cycle; ds: Dataset; revision: number; onChange: (c: Cycle) => void; onDrop: () => void;
}) {
  const company = useStore((s) => s.company);
  const [sel, setSel] = useState<string>(c.next ?? "exec");
  // units or revenue: kept for the cycle, so the next step (a new panel) shows what was chosen
  const [unit, setUnit] = useState<Unit>("qty");
  const step = c.steps.find((s) => s.step === sel) ?? c.steps[0];
  const members = useLatest(company ? () => api.members(company.id) : null, [company?.id]);
  const mayOwn = !company || company.role === "owner";
  const signedAny = c.steps.some((s) => s.version_id);
  const [err, setErr] = useState<string | null>(null);
  const act = async (fn: () => Promise<Cycle>) => {
    setErr(null);
    try {
      const n = await fn();
      onChange(n);
      // a step just signed: on to the next one
      if (n.next && n.steps.find((x) => x.step === sel)?.status === "signed" && step.status !== "signed") setSel(n.next);
    } catch (e) { setErr(String(e instanceof Error ? e.message : e)); }
  };
  return <>
    <ol className="cycle-track" aria-label="Steps">
      {c.steps.map((s, i) => <li key={s.step}>
        <button className={`cycle-step ${s.step === sel ? "on" : ""} ${s.status}`} onClick={() => setSel(s.step)} aria-current={s.step === sel ? "step" : undefined}>
          <span className="faint small">{i + 1}</span> <b>{s.label}</b>
          <span className="small">{s.status === "signed" ? <Badge sev="ok">Signed</Badge> : s.step === c.next ? <Badge sev="warning">Next</Badge> : <span className="faint">Waits</span>}</span>
          <span className="small faint">{s.status === "signed" ? `${s.signed_by} · ${when(s.signed_at)}` : s.owner || "No owner"}</span>
        </button></li>)}
    </ol>
    {err && <div className="banner error"><Badge sev="error">Not done</Badge>{err}</div>}
    <StepPanel key={`${c.id}/${step.step}/${step.status}`} c={c} s={step} ds={ds} revision={revision} act={act} unit={unit} setUnit={setUnit}
      owners={members.value?.filter((m) => m.role !== "viewer").map((m) => m.email) ?? null} mayOwn={mayOwn} />
    {c.steps.some((s) => s.figures) && <Journey c={c} />}
    <Panel title="What happened">
      <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
        {c.log.map((x, i) => <li key={i}>{when(x.at)} · {x.actor} · {x.action}{x.detail ? `: ${x.detail}` : ""}</li>)}
      </ul>
      {!signedAny && <Edits><button className="btn sm ghost" style={{ marginTop: 8 }}
        onClick={() => api.dropCycle(c.id).then(onDrop, (e) => setErr(String(e instanceof Error ? e.message : e)))}>Delete this cycle</button></Edits>}
    </Panel>
  </>;
}

const GATE_META: Record<string, { role: string; outcome: string }> = {
  data: {
    role: "Data Steward / Master Data Lead",
    outcome: "Confirms master data, stock, sales history, and budgets are clean enough to open the monthly cycle.",
  },
  demand: {
    role: "Demand Planning / Commercial Lead",
    outcome: "Freezes the consensus demand plan (netted forecast + firm sales orders) as the target for Supply.",
  },
  supply: {
    role: "Supply / Plant Operations Lead",
    outcome: "Solves the HiGHS LP finite capacity plan, surfaces bottlenecks, and commits feasible supply & fill rate.",
  },
  pre: {
    role: "Finance & S&OP Process Lead",
    outcome: "Reconciles demand-vs-supply and budget gaps; records concrete mitigation options for executive approval.",
  },
  exec: {
    role: "Executive Sponsor (COO / CFO / CEO)",
    outcome: "Approves final trade-offs (overtime, allocation, capex) and closes the month's official operating plan.",
  },
};

function GateChecklist({ s, f, ds, note }: { s: CycleStep; f: CycleFigures | null | undefined; ds: Dataset; note: string }) {
  const checks: { label: string; ok: boolean; warn?: boolean; detail: string }[] = [];
  const hasBudgets = (ds.budgets?.length ?? 0) > 0;
  if (s.step === "data") {
    const blocking = f?.blocking ?? 0;
    checks.push({
      label: "Zero blocking data errors",
      ok: !!f && blocking === 0,
      detail: !f ? "Checking…" : blocking === 0 ? "Clean" : `${blocking} blocking issue(s) — open Readiness`,
    });
    checks.push({
      label: "Sales history loaded",
      ok: Boolean(f?.history_to),
      warn: !f?.history_to,
      detail: f?.history_to ? `Through ${f.history_to}` : "Optional — no history uploaded",
    });
    checks.push({
      label: "Monthly financial budgets set",
      ok: hasBudgets,
      warn: !hasBudgets,
      detail: hasBudgets ? `${ds.budgets!.length} monthly target row(s)` : "Optional — add under Master Data → Budgets",
    });
  } else if (s.step === "demand") {
    const totDem = (f?.months ?? []).reduce((a, m) => a + m.demand_qty, 0);
    const unpriced = f?.unpriced.length ?? 0;
    checks.push({
      label: "Netted demand plan populated",
      ok: totDem > 0,
      detail: totDem > 0 ? `${qty(Math.round(totDem))} units (forecast consumed by firm SOs)` : "No demand inside horizon",
    });
    checks.push({
      label: "Selling prices complete",
      ok: unpriced === 0,
      warn: unpriced > 0,
      detail: unpriced === 0 ? "All demanded SKUs priced" : `${unpriced} SKU(s) missing price`,
    });
  } else if (s.step === "supply") {
    const solved = f?.fill_rate !== null && f?.fill_rate !== undefined;
    checks.push({
      label: "HiGHS LP capacity plan solved",
      ok: solved,
      detail: solved ? `${pct(f!.fill_rate!)} of demand supplied` : "Solving finite supply plan…",
    });
    checks.push({
      label: "Binding constraints reviewed",
      ok: solved,
      warn: Boolean(f?.limits.length),
      detail: f?.limits.length ? f.limits.join("; ") : "No binding resource/supplier limits",
    });
  } else if (s.step === "pre" || s.step === "exec") {
    const decided = s.status === "signed" ? Boolean(s.note) : note.trim().length > 0;
    checks.push({
      label: s.step === "pre" ? "Gap mitigation options documented" : "Executive sign-off decision logged",
      ok: decided,
      detail: decided ? "Minutes recorded" : "Required below before signing off this gate",
    });
    checks.push({
      label: "Financial & budget variance reviewed",
      ok: Boolean(f),
      detail: hasBudgets ? "Compared against monthly budget" : "No budget target loaded",
    });
  }
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
        gap: 8,
        padding: "10px 12px",
        background: "var(--surface-2)",
        border: "1px solid var(--border)",
        borderRadius: 6,
      }}
      data-testid="sop-gate-checklist"
    >
      {checks.map((ch) => (
        <div key={ch.label} className="row" style={{ gap: 8, alignItems: "flex-start" }}>
          <Badge sev={ch.ok ? "ok" : ch.warn ? "warning" : "error"}>{ch.ok ? "Ready" : ch.warn ? "Check" : "Required"}</Badge>
          <div style={{ minWidth: 0 }}>
            <div className="small" style={{ fontWeight: 600 }}>{ch.label}</div>
            <div className="faint small">{ch.detail}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

function StepPanel({ c, s, ds, revision, act, owners, mayOwn, unit, setUnit }: {
  c: Cycle; s: CycleStep; ds: Dataset; revision: number; act: (fn: () => Promise<Cycle>) => Promise<void>;
  owners: string[] | null; mayOwn: boolean; unit: Unit; setUnit: (u: Unit) => void;
}) {
  const isNext = s.step === c.next;
  const live = useLatest(isNext ? () => api.cycleFigures(ds, s.step) : null, [s.step, isNext, revision]);
  const f = s.status === "signed" ? s.figures : live.value;
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<Cycle>) => { setBusy(true); void act(fn).finally(() => setBusy(false)); };
  const blocked = s.step === "data" && !!f && f.blocking > 0;
  const meta = GATE_META[s.step] ?? { role: "Planner", outcome: HELP[s.step] };

  return <Panel title={<>{s.label} <span className="faint small">· {monthName(c.month)} · {meta.role}</span></>}>
    <div className="stack">
      <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
        <div style={{ maxWidth: "72ch" }}>
          <p className="small" style={{ margin: 0 }}>{HELP[s.step]}</p>
          <p className="faint small" style={{ margin: "4px 0 0" }}><b>Gate outcome:</b> {meta.outcome}</p>
        </div>
        <Edits><div className="row wrap small">
          <span>Owner</span>
          {owners ? <select aria-label="Step owner" value={s.owner} disabled={!mayOwn}
            onChange={(e) => act(() => api.stepOwner(c.id, s.step, e.target.value))}>
            <option value="">{s.step === "exec" ? "Any company owner" : "Any planner"}</option>
            {[...new Set([...owners, ...(s.owner ? [s.owner] : [])])].map((m) => <option key={m} value={m}>{m}</option>)}
          </select> : <input aria-label="Step owner" defaultValue={s.owner} placeholder={meta.role} maxLength={200}
            onBlur={(e) => e.target.value !== s.owner && act(() => api.stepOwner(c.id, s.step, e.target.value))} />}
          {!mayOwn && <span className="faint">An owner of the company assigns step owners.</span>}
        </div></Edits>
      </div>

      <GateChecklist s={s} f={f} ds={ds} note={note} />

      {s.status === "signed" && <div className="banner ok"><Badge sev="ok">Signed</Badge>
        <span>Signed by <b>{s.signed_by}</b> on {when(s.signed_at)}.{s.note && <> “{s.note}”</>} Frozen snapshot saved as
          {" "}<a href={href("versions")}>plan version {s.version_id}</a>.</span></div>}
      {!isNext && s.status !== "signed" && <div className="banner info"><Badge sev="info">Waiting</Badge>
        <span>Sign off <b>{c.steps.find((x) => x.step === c.next)?.label}</b> first to unlock this gate in sequence.</span></div>}
      {isNext && live.error && <div className="banner error"><Badge sev="error">Figures not worked out</Badge>{live.error}</div>}
      {isNext && !f && !live.error && <p className="faint small" style={{ margin: 0 }}>Working out the figures{s.step === "supply" || s.step === "pre" || s.step === "exec" ? " (solving the HiGHS LP capacity plan)" : ""}…</p>}

      {isNext && <Edits><div
        className="stack"
        style={{
          gap: 8,
          padding: "12px 14px",
          border: "1px solid var(--border-strong)",
          borderLeft: "4px solid var(--accent)",
          background: "var(--surface-2)",
          borderRadius: 6,
        }}
        data-testid="sop-signoff-box"
      >
        <div className="row wrap" style={{ justifyContent: "space-between", gap: 8 }}>
          <b className="small">Sign off {s.label}</b>
          <span className="faint small">Freezes an immutable Plan Version snapshot + figures and unlocks the next gate.</span>
        </div>
        <label className="small">{MINUTES.has(s.step) ? "Decisions & trade-offs agreed (required for audit log)" : "Sign-off note (optional)"}
          <textarea aria-label="Sign-off note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} style={{ width: "100%", marginTop: 4 }}
            placeholder={MINUTES.has(s.step) ? "e.g. Approve 12% overtime on ASM-LINE in Oct–Nov; air-freight 400 seals to protect Jebel Ali export." : "Optional review comments for the audit trail"} /></label>
        <div className="row wrap">
          <button className="btn primary" disabled={busy || !f || blocked || (MINUTES.has(s.step) && !note.trim())}
            onClick={() => run(() => api.signStep(c.id, s.step, ds, note))}>{busy ? "Signing…" : `Sign off ${s.label} & freeze version`}</button>
          {blocked && <span className="small">Fix the {f!.blocking} blocking problem{f!.blocking > 1 ? "s" : ""} first: <a href={href("readiness")}>open readiness</a>.</span>}
          {MINUTES.has(s.step) && !note.trim() && <span className="faint small">Enter the decisions agreed above to enable sign-off.</span>}
        </div>
      </div></Edits>}

      {f && <Figures f={f} frozen={s.status === "signed"} unit={unit} setUnit={setUnit} />}

      {s.status === "signed" && <Edits><div className="row wrap">
        <input aria-label="Why reopen" placeholder="Reason to reopen this gate (audit log)" value={reason} onChange={(e) => setReason(e.target.value)} style={{ flex: "1 1 220px" }} />
        <button className="btn sm ghost" disabled={busy || !reason.trim()} onClick={() => run(() => api.reopenStep(c.id, s.step, reason))}>
          Reopen{s.step !== "exec" ? " (cascades downstream gates)" : ""}</button>
      </div></Edits>}
    </div>
  </Panel>;
}

type Unit = "qty" | "revenue";

function Figures({ f, frozen, unit, setUnit }: { f: CycleFigures; frozen: boolean; unit: Unit; setUnit: (u: Unit) => void }) {
  const supply = f.months.some((m) => m.supply_qty !== null && m.supply_qty !== undefined);
  const fmt = (v: number) => (unit === "qty" ? qty(Math.round(v)) : money(v, f.currency));
  const pick = (m: { budget_qty: number; budget_revenue: number; demand_qty: number; demand_revenue: number; supply_qty?: number | null; supply_revenue?: number | null }) => ({
    budget: unit === "qty" ? m.budget_qty : m.budget_revenue,
    demand: unit === "qty" ? m.demand_qty : m.demand_revenue,
    supply: unit === "qty" ? m.supply_qty ?? null : m.supply_revenue ?? null,
  });
  const rows = f.months.map((m) => ({ key: m.month, label: m.label, ...pick(m) }));
  const tot = rows.reduce((a, r) => ({ budget: a.budget + r.budget, demand: a.demand + r.demand, supply: a.supply + (r.supply ?? 0) }),
    { budget: 0, demand: 0, supply: 0 });
  const gap = (plan: number, budget: number) => (budget > 0 ? `${plan >= budget ? "+" : "−"}${pct(Math.abs(plan - budget) / budget)}` : "");
  const plan = (r: { demand: number; supply: number | null }) => (supply ? r.supply ?? 0 : r.demand);
  const table = (title: string, items: { key: string; label: string; budget: number; demand: number; supply: number | null }[], total: boolean) => (
    <div className="table-wrap"><table className="t" aria-label={title}>
      <thead><tr><th>{title}</th><th className="num">Budget</th><th className="num">Demand plan</th>{supply && <th className="num">Supply plan</th>}<th className="num">Against budget</th></tr></thead>
      <tbody>
        {items.map((r) => <tr key={r.key}><td style={{ whiteSpace: "nowrap" }}>{r.label}</td><td className="num">{fmt(r.budget)}</td><td className="num">{fmt(r.demand)}</td>
          {supply && <td className="num">{fmt(r.supply ?? 0)}</td>}<td className="num">{gap(plan(r), r.budget)}</td></tr>)}
        {total && <tr className="total"><td><b>Total</b></td><td className="num"><b>{fmt(tot.budget)}</b></td><td className="num"><b>{fmt(tot.demand)}</b></td>
          {supply && <td className="num"><b>{fmt(tot.supply)}</b></td>}<td className="num"><b>{gap(supply ? tot.supply : tot.demand, tot.budget)}</b></td></tr>}
      </tbody></table></div>
  );
  return <div className="stack" style={{ gap: 10 }}>
    <div className="row wrap small">
      <div className="seg" role="group" aria-label="Show">
        <button className={unit === "qty" ? "on" : ""} onClick={() => setUnit("qty")}>Units</button>
        <button className={unit === "revenue" ? "on" : ""} onClick={() => setUnit("revenue")}>Revenue</button>
      </div>
      <span className="faint">{frozen ? "As signed." : "The company as it is now: what signing records."}</span>
      {f.fill_rate !== null && f.fill_rate !== undefined && <span>Supplied: <b>{pct(f.fill_rate)}</b> of demand{f.limits.length ? <>, held back by {f.limits.join("; ")}</> : null}.</span>}
      {f.step === "data" && <span>{f.blocking ? <Badge sev="error">{f.blocking} blocking</Badge> : <Badge sev="ok">No blocking problems</Badge>} {f.warnings} warnings{f.history_to ? `; sales history to ${f.history_to}` : "; no sales history"}.</span>}
    </div>
    {table("Month", rows, true)}
    {supply && f.months.some((m) => m.supply_cost != null) && <MoneyTable f={f} />}
    {f.families.length > 1 && table("Product family", f.families.map((x) => ({ key: x.family, label: x.family || "No family / the company", ...pick(x) })), false)}
    {(f.unpriced.length > 0 || f.notes.length > 0) && <ul className="small faint" style={{ margin: 0, paddingLeft: 18 }}>
      {f.unpriced.length > 0 && <li>No selling price for {f.unpriced.join(", ")}: their units count, their revenue does not.</li>}
      {f.months.some((m) => m.share < 1) && <li>A month only partly inside the plan counts that part of its budget.</li>}
      {f.notes.map((n) => <li key={n}>{n}</li>)}
    </ul>}
  </div>;
}

/** The supply plan's money month by month (N364): what it brings in, costs, earns, and the stock it leaves. */
function MoneyTable({ f }: { f: CycleFigures }) {
  const m = (v: number | null | undefined) => money(v ?? 0, f.currency);
  const t = (k: "supply_revenue" | "supply_cost" | "supply_margin") => f.months.reduce((a, x) => a + (x[k] ?? 0), 0);
  return <div className="table-wrap"><table className="t" aria-label="The plan's money">
    <thead><tr><th>The plan's money</th><th className="num">Revenue</th><th className="num">Cost</th><th className="num">Margin</th><th className="num">Stock at the month's end</th></tr></thead>
    <tbody>
      {f.months.map((x) => <tr key={x.month}><td style={{ whiteSpace: "nowrap" }}>{x.label}</td><td className="num">{m(x.supply_revenue)}</td>
        <td className="num">{m(x.supply_cost)}</td><td className="num">{m(x.supply_margin)}</td><td className="num">{m(x.stock_value)}</td></tr>)}
      <tr className="total"><td><b>Total</b></td><td className="num"><b>{m(t("supply_revenue"))}</b></td><td className="num"><b>{m(t("supply_cost"))}</b></td>
        <td className="num"><b>{m(t("supply_margin"))}</b></td><td className="num faint small">cost: buying, making, moving, keeping, overtime</td></tr>
    </tbody></table></div>;
}

/** The month's path: each signed step's plan against the budget, demand review to executive. */
function Journey({ c }: { c: Cycle }) {
  const signed = c.steps.filter((s) => s.figures && s.step !== "data");
  if (!signed.length) return null;
  const cur = signed[0].figures!.currency;
  const sum = (f: CycleFigures, k: "budget_qty" | "budget_revenue" | "demand_qty" | "demand_revenue" | "supply_qty" | "supply_revenue") =>
    f.months.reduce((a, m) => a + ((m[k] as number | null | undefined) ?? 0), 0);
  return <Panel flush title="Through the month: the plan against the budget, step by step">
    <div className="table-wrap"><table className="t">
      <thead><tr><th>Step</th><th className="num">Units planned</th><th className="num">Budget</th><th className="num">Revenue planned</th><th className="num">Budget</th><th className="num">Supplied</th><th>Kept as</th></tr></thead>
      <tbody>{signed.map((s) => {
        const f = s.figures!;
        const supply = f.fill_rate !== null && f.fill_rate !== undefined;
        const units = sum(f, supply ? "supply_qty" : "demand_qty");
        const rev = sum(f, supply ? "supply_revenue" : "demand_revenue");
        return <tr key={s.step}><td>{s.label}{s.status !== "signed" && <span className="faint small"> (reopened)</span>}</td>
          <td className="num">{qty(Math.round(units))}</td><td className="num">{qty(Math.round(sum(f, "budget_qty")))}</td>
          <td className="num">{money(rev, cur)}</td><td className="num">{money(sum(f, "budget_revenue"), cur)}</td>
          <td className="num">{supply ? pct(f.fill_rate!) : "—"}</td><td className="mono small">{s.version_id}</td></tr>;
      })}</tbody></table></div>
  </Panel>;
}

/** The monthly S&OP cycle as a page of its own (Enterprise 8.4, N351): the owner signs off the month here, not under
 *  the capacity plan's tabs. */
export function SopCyclePage() {
  const ds = useStore((s) => s.dataset)!;
  return (
    <div>
      <StageHeader title="S&OP cycle" kicker="Agreeing the month's plan, one signed-off step at a time, from the first demand number to the executive meeting." />
      <div className="content"><CycleView ds={ds} /></div>
    </div>
  );
}
