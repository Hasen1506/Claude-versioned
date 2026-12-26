// The form of one record, and the company settings.
import { useState } from "react";
import type { Dataset, Issue } from "../../api/types";
import { Badge, Edits, Panel, StageHeader } from "../../components/ui";
import { byKey, items, whereUsed, type CollectionKey } from "../../model/collections";
import { checkTitle } from "../../lib/checks";
import { Msg, namesOf } from "../../lib/names";
import { overtimeOn, setOvertime } from "../../lib/overtime";
import { go, href } from "../../lib/router";
import { day } from "../../lib/format";
import { saveSettings } from "../../lib/startDay";
import { NotTaken, Waiting } from "../../components/SaveStatus";
import { SchemaForm, type FieldErrors } from "../../schema/SchemaForm";
import { store, useStore } from "../../state/store";
import { POSTED } from "../../../../../server/engine/posted";
import type { Obj } from "./fields";

export function Editor({
  ds,
  ckey,
  index,
  obj,
  errors,
  issues,
  onClose,
}: {
  ds: Dataset;
  ckey: CollectionKey;
  index: number;
  obj: Obj;
  errors: FieldErrors;
  issues: Issue[];
  onClose: () => void;
}) {
  const def = byKey[ckey], posted = POSTED[ckey];
  const k = def.keyOf(obj, index);
  const refKind =
    ckey === "locations"
      ? "location"
      : ckey === "products"
        ? "product"
        : ckey === "resources"
          ? "resource"
          : ckey === "calendars"
            ? "calendar"
            : null;
  const used = refKind ? whereUsed(ds, refKind, String(obj.id)) : [];
  const nm = namesOf(ds);
  const [confirmDel, setConfirmDel] = useState(false);

  const onChange = (next: Obj) => {
    if (!store.update((d) => { items(d, ckey)[index] = next; })) return;
    const nk = def.keyOf(next, index);
    if (nk !== k) go("data", ckey, nk);
  };

  const remove = () => {
    if (!store.update((d) => { items(d, ckey).splice(index, 1); })) return;
    go("data", ckey);
  };

  const duplicate = () => {
    const copy = structuredClone(obj);
    if ("id" in copy) {
      let n = 2;
      while (items(ds, ckey).some((o) => o.id === `${obj.id}-${n}`)) n++;
      copy.id = `${obj.id}-${n}`;
    }
    store.update((d) => { items(d, ckey).splice(index + 1, 0, copy); });
    go("data", ckey, def.keyOf(copy, index + 1));
  };

  const titleLabel =
    typeof obj.name === "string" && obj.name
      ? obj.name
      : k
          .split(/[|/]/)
          .map((x) => nm.any(x))
          .join(" · ");

  return (
    <div className="md-drawer-inner">
      <Waiting />
      <NotTaken />
      <div className="md-drawer-head">
        <div className="stack" style={{ gap: 2, minWidth: 0 }}>
          <div className="small faint">{def.label}</div>
          <h2 style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={k}>
            {titleLabel}
          </h2>
          {typeof obj.name === "string" && obj.name && obj.name !== k && (
            <span className="faint small mono">{k}</span>
          )}
        </div>
        <button type="button" className="btn sm ghost" onClick={onClose} aria-label="Close record inspector">
          ✕ Close
        </button>
      </div>

      <div className="md-drawer-actions">
        {ckey === "resources" && (
          <a className="btn sm" href={href("machines", String(obj.id))}>Shifts & capacity</a>
        )}
        {ckey === "location_products" && (
          <a className="btn sm" href={href("material", String(obj.product), String(obj.location))}>
            Open planning settings
          </a>
        )}
        {ckey === "production_sources" && (
          <a className="btn sm" href={href("material", String(obj.product), String(obj.location), "mrp4")}>
            See BOM structure
          </a>
        )}
        <span className="spacer" />
        {posted && <span className="small muted">Posted: {posted.how} <a href={href(...posted.to)}>Open the page</a></span>}
        <Edits>
          {!posted && <button type="button" className="btn sm" onClick={duplicate}>Duplicate</button>}
          {confirmDel ? (
            <span className="row" style={{ gap: 6 }}>
              <button type="button" className="btn sm danger" onClick={remove}>
                {used.length ? `Delete (${used.length} refs)` : "Confirm delete"}
              </button>
              <button type="button" className="btn sm ghost" onClick={() => setConfirmDel(false)}>Cancel</button>
            </span>
          ) : (
            <button type="button" className="btn sm danger" onClick={() => setConfirmDel(true)}>Delete</button>
          )}
        </Edits>
      </div>

      <div className="md-drawer-body">
        {issues.length > 0 && (
          <div className="stack" style={{ gap: 6, marginBottom: 12 }}>
            {issues.map((i, n) => (
              <div key={n} className={`banner ${i.severity === "error" ? "error" : "warning"}`} style={{ margin: 0 }}>
                <Badge sev={i.severity === "error" ? "error" : "warning"}>{checkTitle(i.code)}</Badge>
                <div>
                  <div><Msg text={i.message} /></div>
                  {i.hint && <div className="small"><Msg text={i.hint} /></div>}
                </div>
              </div>
            ))}
          </div>
        )}

        <SchemaForm defName={def.defName} value={obj} onChange={onChange} errors={errors} />

        {refKind && (
          <div className="fieldset" style={{ marginTop: 14 }}>
            <div className="legend">Where used ({used.length})</div>
            {used.length ? (
              <ul className="small" style={{ margin: "4px 0", paddingLeft: 18, overflowWrap: "anywhere" }}>
                {used.map((u) => (
                  <li key={u}>{nm.text(u)}</li>
                ))}
              </ul>
            ) : (
              <div className="faint small">Not referenced anywhere yet.</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function SettingsEditor({ navCollapsed, onToggleNav }: { navCollapsed: boolean; onToggleNav: () => void }) {
  const ds = useStore((s) => s.dataset)!;
  const schemaErrors = useStore((s) => s.schemaErrors);
  const errors: FieldErrors = {};
  for (const e of schemaErrors) {
    const loc = e.loc[0] === "body" ? e.loc.slice(1) : e.loc;
    if (loc[0] === "settings") errors[loc.slice(1).join(".")] = e.msg;
  }
  // a new first day closes the days before it, so it is asked and not taken while a date is being typed
  const [start, setStart] = useState<string | null>(null), [err, setErr] = useState<string | null>(null);
  const move = async () => {
    setErr(null);
    try { if (await saveSettings((d) => { d.settings.planning_start = start!; })) setStart(null); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  const rate = (ds.settings.wacc ?? 0.12) + (ds.settings.holding_spread ?? 0.08);
  return (
    <div className="md-studio-body">
      <StageHeader
        n="MD"
        title="Company settings"
        kicker={
          <>
            The world every engine runs in: currency and exchange rates, planning start and horizon, bucket size, and
            the cost of money. Carrying rate = WACC + holding spread = <b>{(rate * 100).toFixed(1)}% per year</b>.
          </>
        }
        right={
          <button type="button" className="btn sm ghost nowrap" onClick={onToggleNav}>
            {navCollapsed ? "Show tables" : "Full width"}
          </button>
        }
      />
      <div className="content" style={{ maxWidth: 880 }}>
        <Panel title="Planning settings">
          <SchemaForm
            defName="Settings"
            value={{ ...ds.settings, capacity_overtime: overtimeOn(ds), planning_start: start ?? ds.settings.planning_start } as unknown as Obj}
            errors={errors}
            onChange={(next) => {
              const day = String(next.planning_start ?? "");
              if (day !== (start ?? ds.settings.planning_start)) setStart(day === ds.settings.planning_start ? null : day);
              else store.update((d) => { d.settings = { ...next, planning_start: ds.settings.planning_start } as unknown as Dataset["settings"]; setOvertime(d, !!next.capacity_overtime); });
            }}
          />
          {start !== null && <div className="banner info" role="status" style={{ marginTop: 10 }}>
            <span>Start the plan on another day? You see what that does to the forecast first.</span>
            <span className="spacer" />
            <Edits><button type="button" className="btn sm accent" disabled={!/^20\d\d-\d\d-\d\d$/.test(start)} onClick={() => void move()}>Start on {/^20\d\d-\d\d-\d\d$/.test(start) ? day(start) : "this day"}</button></Edits>
            <button type="button" className="btn sm ghost" onClick={() => setStart(null)}>Keep {day(ds.settings.planning_start)}</button></div>}
          {err && <div className="banner error" role="alert" style={{ marginTop: 10 }}>{err}</div>}
        </Panel>
      </div>
    </div>
  );
}
