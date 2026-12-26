import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { Dataset, FixComparison, FixOption, WorkItem } from "../api/types";
import { Kept } from "../components/SaveStatus";
import { Badge, Empty, Panel, StatTile } from "../components/ui";
import { money, pct, plural } from "../lib/format";
import { Msg } from "../lib/names";
import { codeLabel } from "../lib/situations";
import { store, useReadOnly } from "../state/store";
import { keepEdits } from "./Tower";

const KIND: Record<string, string> = {
  expedite: "Bring orders forward", switch_supplier: "Use the quicker supplier", overtime: "Add overtime", push_out: "Push the order out",
};
const change = (v: number, cur: string) => Math.abs(v) < 0.5 ? "no change" : `${v > 0 ? "+" : "−"}${money(Math.abs(v), cur)}`;

/** The most costly problems with every fix that can be tried, each planned again on a copy (engine: compareFixes). */
export function TowerFixes({ ds, cur }: { ds: Dataset; cur: string }) {
  const ro = useReadOnly();
  const [res, setRes] = useState<FixComparison | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [kept, setKept] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setRes(null);
    setErr(null);
    api.towerCompare(ds).then((r) => { if (current) setRes(r); }).catch((e) => { if (current) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { current = false; };
  }, [ds]);

  const keep = (w: WorkItem, o: FixOption) => {
    keepEdits(o.edits);
    setKept(`${KIND[o.kind]}: ${plural(o.edits.length, "change")} made for “${w.message}”. Undo takes it back.`);
    void Promise.all([store.run("plan"), store.run("tower")]);
  };

  return (
    <div className="stack">
      <p className="small muted" style={{ margin: 0 }}>Each fix is tried on a copy of your company and the whole supply plan is worked out again. Nothing changes until you keep one.</p>
      {kept && <div className="banner ok" role="status"><Kept>Kept</Kept>{kept}</div>}
      {err && <div className="banner error" role="alert"><Badge sev="error">Could not compare the fixes</Badge>{err}</div>}
      {!res && !err && <Panel><Empty title="Trying the fixes…">Planning once for each fix.</Empty></Panel>}
      {res && <>
        <div className="grid-auto">
          <StatTile label="Money at risk" value={money(res.money_at_risk, cur)} sub={`across ${plural(res.open, "open problem")}`} tone={res.money_at_risk > 0 ? "hl" : undefined} />
          <StatTile label="Demand planned on time" value={pct(res.on_time, 1)} sub="in the supply plan" />
        </div>
        {!res.problems.length && <Panel><Empty title="No fix to compare">
          {res.open ? "None of the open problems has a change that can be tried from here. The Problems tab gives the reason for each." : "No problem is open."}</Empty></Panel>}
        {res.problems.map(({ item, options }) => (
          <Panel key={item.key} title={<span className="row wrap" style={{ gap: 8 }}><Badge sev={item.severity === "error" ? "error" : "warning"}>{codeLabel(item.code)}</Badge><Msg text={item.message} /></span>}
            actions={<span className="small"><b className="mono">{money(item.money_at_risk, cur)}</b> at risk</span>}>
            <p className="small faint" style={{ marginTop: 0 }}>{item.money_basis}</p>
            <div className="table-wrap">
              <table className="t" aria-label={`Fixes for ${item.message}`}>
                <thead><tr><th>Fix</th><th className="num">This problem</th><th className="num">All problems</th><th className="num">On time</th><th className="num">Plan cost</th><th /></tr></thead>
                <tbody>{options.map((o) => {
                  const helps = o.risk_after < o.risk_before - 0.005;
                  return <tr key={o.kind} data-testid="fix-option">
                    <td><b>{KIND[o.kind] ?? o.kind}</b>
                      <ul className="small faint" style={{ margin: "2px 0 0", paddingLeft: 16 }}>{o.edits.map((e, i) => <li key={i}><Msg text={e.note} /></li>)}</ul>
                      {o.note && <div className="small">{o.note}</div>}</td>
                    <td className="num mono">{o.item_after < 0.005 ? "gone" : money(o.item_after, cur)}</td>
                    <td className={`num mono ${helps ? "pos" : ""}`}>{change(o.risk_after - o.risk_before, cur)}
                      <div className="small faint">clears {o.cleared}, brings {o.opened}</div></td>
                    <td className="num mono">{pct(o.on_time_before, 1)} → {pct(o.on_time_after, 1)}</td>
                    <td className="num mono">{change(o.cost_change, cur)}</td>
                    <td className="num">{!ro && <button type="button" className={`btn sm ${helps ? "primary" : ""}`} onClick={() => keep(item, o)}>Keep this</button>}</td>
                  </tr>;
                })}</tbody>
              </table>
            </div>
          </Panel>
        ))}
        <p className="small faint">Plan cost counts what your data prices: purchases, production, transport, stock and overtime. A supplier's charge for hurrying an order is not in it.</p>
      </>}
    </div>
  );
}
