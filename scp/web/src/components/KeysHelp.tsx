import { useState } from "react";
import { PLACES, compactRows, keysOn, setCompactRows, setKeysOn } from "../lib/keys";

/** Roomy rows, or more of them on the screen. */
export function RowsSwitch() {
  const [tight, setTight] = useState(compactRows);
  const pick = (on: boolean) => { setCompactRows(on); setTight(on); };
  return (
    <div className="seg" role="group" aria-label="Rows">
      <button type="button" className={tight ? "" : "on"} aria-pressed={!tight} onClick={() => pick(false)}>Roomy</button>
      <button type="button" className={tight ? "on" : ""} aria-pressed={tight} onClick={() => pick(true)}>Compact</button>
    </div>
  );
}

export function KeysHelp({ onClose }: { onClose: () => void }) {
  const [on, setOn] = useState(keysOn);
  const line = (keys: string[], what: string) => <div key={what}><dt>{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</dt><dd>{what}</dd></div>;
  return (
    <div className="modal-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal-card keys-help" role="dialog" aria-modal="true" aria-labelledby="keys-title" data-testid="keys-help">
        <div className="modal-head"><h2 id="keys-title" className="modal-title">Keyboard</h2>
          <button type="button" className="btn sm ghost" aria-label="Close" onClick={onClose}>✕</button></div>
        <div className="keys-cols">
          <dl><h3>Anywhere</h3>
            {line(["/"], "Search")}{line(["r"], "Plan everything")}{line(["?"], "This list")}
            <h3>In a list</h3>
            {line(["j"], "Next row")}{line(["k"], "Row before")}{line(["Enter"], "Open the row")}{line(["x"], "Tick the row")}</dl>
          <dl><h3>Go to: g, then</h3>{PLACES.map(([k, label]) => line([k], label))}</dl>
        </div>
        <label className="row small"><input type="checkbox" checked={on} onChange={(e) => { setKeysOn(e.target.checked); setOn(e.target.checked); }} /> Use these keys</label>
      </div>
    </div>
  );
}
