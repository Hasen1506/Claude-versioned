import { useMemo, useState } from "react";
import type { Dataset } from "../api/types";
import { Badge, Edits, Empty, Panel, StageHeader } from "../components/ui";
import { applyMasterRepairs, auditMasterData, CATEGORY_LABELS, type HygieneCategory } from "../lib/masterClean";
import { href } from "../lib/router";
import { store } from "../state/store";

export function MasterHygiene({ ds }: { ds: Dataset }) {
  const findings = useMemo(() => auditMasterData(ds), [ds]);
  const [only, setOnly] = useState<HygieneCategory | "all">("all");
  const [off, setOff] = useState<Record<string, boolean>>({});
  const [done, setDone] = useState<string[]>([]);
  const chosen = findings.filter((f) => f.apply && !off[f.id]);
  const groups = (Object.keys(CATEGORY_LABELS) as HygieneCategory[]).map((c) => ({ c, n: findings.filter((f) => f.category === c).length })).filter((g) => g.n);
  const shown = only === "all" || !groups.some((g) => g.c === only) ? findings : findings.filter((f) => f.category === only);
  const toEnter = findings.filter((f) => !f.apply).length;
  const repair = () => {
    const r = applyMasterRepairs(ds, chosen.map((f) => f.id));
    store.replace(r.dataset, ds);
    setDone(r.applied);
  };
  return (
    <div data-testid="master-hygiene-view">
      <StageHeader title="Check and repair data" kicker="Records that are missing something or contradict each other. Only what has one right answer is repaired for you; prices, lead times and quantities are yours to enter."
        answer={findings.length === 0 ? "Nothing to repair." : <>{toEnter > 0 && <>{toEnter} to enter</>}{toEnter > 0 && findings.length > toEnter && ", "}{findings.length > toEnter && <>{findings.length - toEnter} can be repaired for you</>}.</>}
        right={<a className="btn" href={href("setup")}>Back to setup</a>} />
      <div className="content stack">
        {done.length > 0 && <div className="banner ok" role="status" data-testid="hygiene-applied-banner"><span>Repaired: {done.slice(0, 3).join("; ")}{done.length > 3 ? ` and ${done.length - 3} more` : ""}. Undo takes it back.</span></div>}
        {findings.length === 0 ? <Panel><Empty title="Nothing to repair">Stock, prices, lead times, parts lists and routes are all there and agree.</Empty></Panel>
          : <Panel title="What was found" actions={findings.length > toEnter && <Edits><button type="button" className="btn sm primary" disabled={!chosen.length} onClick={repair} data-testid="hygiene-apply-btn">Repair {chosen.length} selected</button></Edits>}>
            {groups.length > 1 && <div className="row wrap" style={{ gap: 6, marginBottom: 14 }} role="group" aria-label="Show">
              <button type="button" className="btn sm" aria-pressed={shown === findings} onClick={() => setOnly("all")}>All ({findings.length})</button>
              {groups.map((g) => <button key={g.c} type="button" className="btn sm" aria-pressed={only === g.c} onClick={() => setOnly(g.c)}>{CATEGORY_LABELS[g.c]} ({g.n})</button>)}</div>}
            <ul className="fixlist">{shown.slice(0, 200).map((f) => <li key={f.id} data-testid="hygiene-finding-row">
              <Badge sev={f.severity === "critical" ? "error" : "warning"}>{f.severity === "critical" ? "Stops planning" : "Worth fixing"}</Badge>
              <span><b>{f.title}</b><span className="small muted"> {f.why}</span></span>
              {f.apply ? <label className="row small"><input type="checkbox" checked={!off[f.id]} onChange={() => setOff({ ...off, [f.id]: !off[f.id] })} /> {f.repair}</label>
                : <a href={href(...f.route)}>{f.category === "history" ? "Look at it" : "Enter it"}<span className="sr"> for {f.title}</span></a>}
            </li>)}</ul>
            {shown.length > 200 && <p className="small muted">The first 200 of {shown.length} are shown.</p>}
          </Panel>}
      </div>
    </div>
  );
}
