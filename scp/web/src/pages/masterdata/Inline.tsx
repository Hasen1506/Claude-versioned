// Typing straight into the table: one cell, or a new row.
import { useEffect, useState } from "react";
import type { Dataset } from "../../api/types";
import { Edits } from "../../components/ui";
import { byKey, items, type CollectionKey } from "../../model/collections";
import { defaults, EntityAutocomplete, useSchema } from "../../schema/SchemaForm";
import { store } from "../../state/store";
import { QUICK_ADD_SPEC, type Obj } from "./fields";

export function InlineCellInput({
  type,
  value,
  alignRight,
  label,
  onCommit,
}: {
  type: "number" | "text";
  value: string;
  alignRight: boolean;
  label: string;
  onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <input
      type={type}
      className={`md-inline-input ${alignRight ? "num" : ""}`}
      value={draft}
      aria-label={label}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        if (draft !== value) onCommit(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          if (draft !== value) onCommit(draft);
          (e.target as HTMLInputElement).blur();
        } else if (e.key === "Escape") {
          setDraft(value);
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

export function QuickAddRowBar({
  ds,
  ckey,
  schema,
  onAdded,
}: {
  ds: Dataset;
  ckey: CollectionKey;
  schema: ReturnType<typeof useSchema>;
  onAdded: (msg: string) => void;
}) {
  const fields = QUICK_ADD_SPEC[ckey];
  const [vals, setVals] = useState<Record<string, string>>({});
  const [hint, setHint] = useState<string | null>(null);
  useEffect(() => {
    const init: Record<string, string> = {};
    for (const f of fields ?? []) {
      if (f.kind === "select") init[f.key] = f.options?.[0] ?? "";
      else if (f.kind === "date") init[f.key] = ds.settings.planning_start;
      else init[f.key] = "";
    }
    setVals(init);
    setHint(null);
  }, [ckey, ds.settings.planning_start]);

  if (!fields || !schema) return null;
  const def = byKey[ckey];

  const submit = () => {
    const seed: Obj = {};
    for (const f of fields) {
      const raw = (vals[f.key] ?? "").trim();
      if (!raw) continue;
      seed[f.key] = f.kind === "number" || f.key === "shifts_per_day" || f.key === "priority" ? Number(raw) : raw;
    }
    const missing: string[] = [];
    for (const f of fields) {
      if (f.label.endsWith("*") && !seed[f.key]) missing.push(f.label.replace(/\s*\*$/, ""));
    }
    if (missing.length > 0) {
      setHint(`Please fill required field${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}.`);
      return;
    }
    setHint(null);

    const defProps = schema.$defs?.[def.defName]?.properties ?? {};
    if ("id" in defProps && !seed.id) {
      const existing = items(ds, ckey);
      const prefix = def.singular.split(" ").map((w) => w[0]).join("").toUpperCase() || "REC";
      let n = existing.length + 1;
      while (existing.some((o) => o.id === `${prefix}-${n}`)) n++;
      seed.id = `${prefix}-${n}`;
    }
    if (ckey === "lanes") seed.modes = [{ mode: "truck_ftl", transit_days: 2 }];
    if (ckey === "demand" && !seed.kind) seed.kind = "forecast";

    const obj = defaults(schema, def.defName, seed);
    store.update((d) => {
      const recordMap = d as unknown as Record<string, Obj[] | undefined>;
      if (!Array.isArray(recordMap[ckey])) recordMap[ckey] = [];
      recordMap[ckey]!.push(obj);
    });
    onAdded(`Added ${def.singular} ${String(obj.id || obj.product || "")} (Ctrl+Z to undo).`);
    setVals((prev) => {
      const next = { ...prev };
      for (const f of fields) {
        if (f.kind === "text" || f.kind === "number") next[f.key] = "";
      }
      return next;
    });
  };

  return (
    <Edits>
      <div className="md-quick-add" data-testid="md-quick-add-bar">
        <div className="md-quick-add-head">
          <span className="md-quick-add-label">Quick add {def.singular}</span>
          {hint && <span className="md-quick-add-err" role="alert">{hint}</span>}
        </div>
        <div className="md-quick-add-fields">
          {fields.map((f) => (
            <div key={f.key} className="md-qa-field" style={{ flex: `1 1 ${f.width ?? 150}px`, maxWidth: (f.width ?? 150) + 70 }}>
              <label className="md-qa-lbl" htmlFor={`qa-${ckey}-${f.key}`}>{f.label}</label>
              {f.kind === "entity" && f.entity ? (
                <EntityAutocomplete
                  id={`qa-${ckey}-${f.key}`}
                  kind={f.entity}
                  value={vals[f.key] ?? ""}
                  placeholder={f.placeholder ?? `Select ${f.label.replace(/\s*\*$/, "").toLowerCase()}…`}
                  ariaLabel={`Quick add ${f.label}`}
                  className="input"
                  onChange={(v) => {
                    setVals((p) => ({ ...p, [f.key]: v ?? "" }));
                    if (hint) setHint(null);
                  }}
                />
              ) : f.kind === "select" ? (
                <select
                  id={`qa-${ckey}-${f.key}`}
                  className="select"
                  aria-label={`Quick add ${f.label}`}
                  value={vals[f.key] ?? f.options?.[0] ?? ""}
                  onChange={(e) => setVals((p) => ({ ...p, [f.key]: e.target.value }))}
                >
                  {(f.options ?? []).map((opt) => (
                    <option key={opt} value={opt}>{opt}</option>
                  ))}
                </select>
              ) : (
                <input
                  id={`qa-${ckey}-${f.key}`}
                  type={f.kind === "number" ? "number" : f.kind === "date" ? "date" : "text"}
                  className={`input ${f.kind === "number" ? "num" : ""}`}
                  placeholder={f.placeholder ?? f.label}
                  aria-label={`Quick add ${f.label}`}
                  value={vals[f.key] ?? ""}
                  onChange={(e) => {
                    setVals((p) => ({ ...p, [f.key]: e.target.value }));
                    if (hint) setHint(null);
                  }}
                  onKeyDown={(e) => e.key === "Enter" && submit()}
                />
              )}
            </div>
          ))}
          <div className="md-qa-action">
            <button type="button" className="btn primary nowrap" onClick={submit} data-testid="md-quick-add-submit">
              + Add row
            </button>
          </div>
        </div>
      </div>
    </Edits>
  );
}
