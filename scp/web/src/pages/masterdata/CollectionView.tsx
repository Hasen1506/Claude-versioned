// One table: find, filter, change in place, add, remove.
import { useEffect, useMemo, useState } from "react";
import { localToday } from "../../lib/today";
import type { Dataset, Issue } from "../../api/types";
import { Edits, Empty, Panel, StageHeader } from "../../components/ui";
import { MasterDataCompletenessStrip } from "../../components/MasterDataViews";
import { byKey, items, type CollectionKey } from "../../model/collections";
import { ImportPanel } from "../../components/Import";
import { closestFromTarget } from "../../lib/domGuards";
import { namesOf } from "../../lib/names";
import { go, href } from "../../lib/router";
import { download, toCsv } from "../../lib/tabular";
import { defaults, enumOptionLabel, humanize, unwrap, useSchema, type FieldErrors } from "../../schema/SchemaForm";
import { store, useStore } from "../../state/store";
import { POSTED } from "../../../../../server/engine/posted";
import { QUICK_FIELDS, type Obj, type EditableFieldDef, findInlineField } from "./fields";
import { NO_ASIDE } from "./fields";
import { QuickAddRowBar, InlineCellInput } from "./Inline";
import { Editor } from "./Editor";

const REFERENCED: CollectionKey[] = ["locations", "products", "resources", "calendars"];

function downloadCsv(filename: string, headers: string[], rows: (string | number | null | undefined)[][]) {
  download(filename, toCsv([headers, ...rows]), "text/csv");
}

function issuesFor(issues: Issue[], type: string, id: string) {
  const key = type === "location_product" ? id.replace("|", "/") : id;
  return issues.filter((i) => i.object_type === type && i.object_id === key);
}

export function CollectionView({
  ds,
  ckey,
  selected,
  issues,
  navCollapsed,
  onToggleNav,
}: {
  ds: Dataset;
  ckey: CollectionKey;
  selected?: string;
  issues: Issue[];
  navCollapsed: boolean;
  onToggleNav: () => void;
}) {
  const def = byKey[ckey];
  const list = items(ds, ckey);
  const schema = useSchema();
  const schemaErrors = useStore((s) => s.schemaErrors);

  const [q, setQ] = useState("");
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [upload, setUpload] = useState(selected === "upload");
  const [inlineMode, setInlineMode] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [checkedIndices, setCheckedIndices] = useState<Set<number>>(new Set());
  const [bulkField, setBulkField] = useState<string>(() => QUICK_FIELDS[ckey]?.[0]?.field ?? "");
  const [bulkValue, setBulkValue] = useState("");
  const [confirmBulkDel, setConfirmBulkDel] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const quickFields = QUICK_FIELDS[ckey] ?? [];
  const nm = namesOf(ds);
  const issueCount = (o: Obj, i: number) => issuesFor(issues, def.issueType, def.keyOf(o, i));

  useEffect(() => {
    setCheckedIndices(new Set());
    setConfirmBulkDel(false);
    setBulkField(QUICK_FIELDS[ckey]?.[0]?.field ?? "");
    setBulkValue("");
  }, [ckey]);

  // Close drawer on Escape
  useEffect(() => {
    if (!selected || selected === "upload") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") go("data", ckey);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, ckey]);

  const totalTableIssues = useMemo(
    () => list.reduce((acc, o, i) => acc + (issueCount(o, i).length > 0 ? 1 : 0), 0),
    [list, issues, def],
  );

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const mapped = list
      .map((o, i) => ({ o, i, k: def.keyOf(o, i), iss: issueCount(o, i) }))
      .filter(({ o, iss }) => {
        if (onlyIssues && iss.length === 0) return false;
        if (!needle) return true;
        return def.columns.some((c) => {
          const raw = String(c.get(o, ds) ?? "");
          const named = c.label !== "Id" ? nm.any(raw) : raw;
          return raw.toLowerCase().includes(needle) || named.toLowerCase().includes(needle);
        });
      });

    if (sortCol) {
      const col = def.columns.find((c) => c.label === sortCol);
      if (col) {
        mapped.sort((a, b) => {
          const av = col.get(a.o, ds);
          const bv = col.get(b.o, ds);
          let cmp = 0;
          if (col.num) {
            cmp = (Number(av) || 0) - (Number(bv) || 0);
          } else {
            const as = String(av ?? "");
            const bs = String(bv ?? "");
            cmp = (col.label !== "Id" ? nm.any(as) : as).localeCompare(col.label !== "Id" ? nm.any(bs) : bs);
          }
          return sortDir === "asc" ? cmp : -cmp;
        });
      }
    }
    return mapped;
  }, [list, q, onlyIssues, sortCol, sortDir, def, ds, issues]);

  const shown = rows.slice(0, 500);
  const selIndex = (() => {
    if (selected === undefined || selected === "upload") return -1;
    const byKeyMatch = list.findIndex((o, i) => def.keyOf(o, i) === selected);
    if (byKeyMatch >= 0) return byKeyMatch;
    if (/^#\d+$/.test(selected)) {
      const idx = Number(selected.slice(1));
      if (idx >= 0 && idx < list.length) return idx;
    }
    return -1;
  })();
  const sel = selIndex >= 0 ? list[selIndex] : null;

  const aside = useStore((s) => s.validation?.set_aside ?? NO_ASIDE);
  const errFor = (index: number): FieldErrors => {
    const out: FieldErrors = {};
    for (const a of aside) if (a.collection === ckey && a.index === index) out[a.field ?? ""] = a.reason;
    for (const e of schemaErrors) {
      const loc = e.loc[0] === "body" ? e.loc.slice(1) : e.loc;
      if (loc[0] === ckey && loc[1] === index) out[loc.slice(2).join(".")] = e.msg;
    }
    return out;
  };

  const toggleSort = (label: string) => {
    if (sortCol === label) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortCol(label);
      setSortDir("asc");
    }
  };

  const toggleRowCheck = (rowIdx: number) => {
    setCheckedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(rowIdx)) next.delete(rowIdx);
      else next.add(rowIdx);
      return next;
    });
  };

  const allShownChecked = shown.length > 0 && shown.every((r) => checkedIndices.has(r.i));
  const toggleAllShown = () => {
    if (allShownChecked) setCheckedIndices(new Set());
    else setCheckedIndices(new Set(shown.map((r) => r.i)));
  };

  const commitCell = (rowIndex: number, fieldDef: EditableFieldDef, rawVal: string) => {
    store.update((d) => {
      const rec = items(d, ckey)[rowIndex];
      if (!rec) return;
      if (fieldDef.kind === "number" || fieldDef.field === "shifts_per_day" || fieldDef.field === "priority") {
        const n = Number(rawVal);
        if (!Number.isFinite(n)) return;
        rec[fieldDef.field] = n;
      } else {
        rec[fieldDef.field] = rawVal;
      }
    });
  };

  const applyBulkEdit = () => {
    const fieldDef = quickFields.find((f) => f.field === bulkField);
    if (!fieldDef || checkedIndices.size === 0 || bulkValue.trim() === "") return;
    const indices = [...checkedIndices];
    const trimmed = bulkValue.trim();
    const isPct = fieldDef.kind === "number" && /^[+-]?\d+(\.\d+)?%$/.test(trimmed);
    const pctFactor = isPct ? 1 + Number(trimmed.slice(0, -1)) / 100 : 1;

    const taken = store.update((d) => {
      const arr = items(d, ckey);
      for (const idx of indices) {
        const rec = arr[idx];
        if (!rec) continue;
        if (fieldDef.kind === "number") {
          if (isPct) {
            const cur = Number(rec[fieldDef.field] ?? 0);
            rec[fieldDef.field] = Math.max(0, +(cur * pctFactor).toFixed(2));
          } else {
            const numVal = Number(trimmed);
            if (Number.isFinite(numVal)) rec[fieldDef.field] = numVal;
          }
        } else {
          rec[fieldDef.field] = trimmed;
        }
      }
    });
    if (!taken) return;
    setStatusMsg(`Updated ${fieldDef.label} on ${indices.length} ${indices.length === 1 ? "record" : "records"} (Ctrl+Z to undo).`);
    setBulkValue("");
    setCheckedIndices(new Set());
  };

  const executeBulkDelete = () => {
    const drop = [...checkedIndices].sort((a, b) => b - a);
    setConfirmBulkDel(false);
    if (!store.update((d) => {
      const l = items(d, ckey);
      for (const i of drop) l.splice(i, 1);
    })) return;
    setStatusMsg(`Removed ${drop.length} ${drop.length === 1 ? def.singular : def.label.toLowerCase()} (Ctrl+Z to undo).`);
    setCheckedIndices(new Set());
    go("data", ckey);
  };

  const exportTableCsv = () => {
    const headers = def.columns.map((c) => c.label);
    const dataRows = rows.map(({ o }) =>
      def.columns.map((c) => {
        const v = c.get(o, ds);
        return typeof v === "string" && c.label !== "Id" ? nm.any(v) : v;
      }),
    );
    downloadCsv(`${ckey}_${localToday()}.csv`, headers, dataRows);
  };

  const add = () => {
    if (!schema) return;
    const defSchema = schema.$defs?.[def.defName];
    const props = defSchema?.properties ?? {};
    const seed: Obj = {};
    if ("id" in props) {
      let n = list.length + 1;
      const prefix = def.singular.split(" ").map((w) => w[0]).join("").toUpperCase() || "REC";
      while (list.some((o) => o.id === `${prefix}-${n}`)) n++;
      seed.id = `${prefix}-${n}`;
    }
    const start = ds.settings.planning_start;
    if ("date" in props) seed.date = start;
    if ("order_date" in props) seed.order_date = start;
    if ("due_date" in props) seed.due_date = start;
    if ("launch_date" in props) seed.launch_date = start;
    if ("valid_from" in props) seed.valid_from = start;
    if ("valid_to" in props) seed.valid_to = start;
    if ("made_on" in props) seed.made_on = start;
    if ("expires_on" in props) seed.expires_on = start;
    if ("start" in props) seed.start = start;
    if ("end" in props) seed.end = start;
    if (ckey === "events") seed.lift = 0;
    if (ckey === "budgets") seed.month = start.slice(0, 7);
    if (ckey === "history") {
      const d = new Date(start + "T00:00:00Z");
      d.setUTCDate(d.getUTCDate() - 7);
      seed.date = d.toISOString().slice(0, 10);
    }
    if (ckey === "overrides" || ckey === "family_overrides") seed.change = 0;
    if (ckey === "lanes") seed.modes = [{ mode: "truck_ftl", transit_days: 2 }];

    const pickLoc = (types: string[]) => {
      const c = (ds.locations ?? []).filter((l) => types.includes(l.type));
      return c[0]?.id ?? ds.locations?.[0]?.id ?? "";
    };
    const pickProd = (types: string[]) => {
      const c = (ds.products ?? []).filter((p) => types.includes(p.type));
      return c[0]?.id ?? ds.products?.[0]?.id ?? "";
    };

    if (ckey === "resources" || ckey === "production_sources") seed.location = pickLoc(["plant"]);
    if (ckey === "production_sources") seed.product = pickProd(["FG", "SFG"]);
    if (ckey === "purchasing_sources") {
      seed.supplier = pickLoc(["supplier"]);
      seed.location = pickLoc(["plant", "dc", "warehouse"]);
      seed.product = pickProd(["RM", "PKG", "FG"]);
    }
    if (ckey === "location_products") {
      // Pick first unused (location, product) pair if possible so composite key never collides
      let foundPair = false;
      for (const l of ds.locations ?? []) {
        if (l.type === "supplier" || l.type === "customer") continue;
        for (const p of ds.products ?? []) {
          if (!list.some((x) => x.location === l.id && x.product === p.id)) {
            seed.location = l.id;
            seed.product = p.id;
            foundPair = true;
            break;
          }
        }
        if (foundPair) break;
      }
      if (!foundPair) {
        seed.location = pickLoc(["dc", "warehouse", "store", "plant"]);
        seed.product = pickProd(["FG"]);
      }
    }
    if (ckey === "vendors") {
      const unused = (ds.locations ?? []).find((l) => l.type === "supplier" && !list.some((v) => v.supplier === l.id));
      seed.supplier = unused?.id ?? pickLoc(["supplier"]);
    }
    if (ckey === "customers" || ckey === "customer_prices") {
      const unused = (ds.locations ?? []).find((l) => l.type === "customer" && !list.some((v) => v.customer === l.id));
      seed.customer = unused?.id ?? pickLoc(["customer"]);
      if (ckey === "customer_prices") seed.product = pickProd(["FG"]);
    }
    if (ckey === "demand" || ckey === "history" || ckey === "receipts" || ckey === "movements") {
      seed.location = pickLoc(["dc", "customer", "store", "warehouse", "plant"]);
      seed.product = pickProd(["FG"]);
    }
    if (ckey === "storage_types" || ckey === "bins" || ckey === "putaway_rules") {
      seed.location = pickLoc(["dc", "warehouse", "plant"]);
      if (ckey === "bins") seed.storage_type = ds.storage_types?.[0]?.id ?? "PICK";
    }
    if (ckey === "purchase_orders" || ckey === "contracts" || ckey === "supplier_invoices" || ckey === "supplier_returns") {
      seed.supplier = pickLoc(["supplier"]);
      if ("location" in props) seed.location = pickLoc(["plant", "dc", "warehouse"]);
    }
    if (ckey === "sales_orders" || ckey === "quotations" || ckey === "deliveries" || ckey === "invoices" || ckey === "returns") {
      seed.customer = pickLoc(["customer"]);
      if ("ship_from" in props) seed.ship_from = pickLoc(["dc", "warehouse", "plant"]);
      if ("product" in props) seed.product = pickProd(["FG"]);
    }
    if (ckey === "batches" || ckey === "allocations" || ckey === "substitutions" || ckey === "npi") {
      seed.product = pickProd(["FG", "RM"]);
      if (ckey === "npi") {
        seed.location = pickLoc(["dc", "store", "warehouse", "plant"]);
        seed.like_product = pickProd(["FG"]);
      }
      if (ckey === "substitutions") seed.substitute = ds.products?.[1]?.id ?? pickProd(["FG"]);
    }

    const obj = defaults(schema, def.defName, seed);
    const newIndex = list.length;
    store.update((d) => {
      const recordMap = d as unknown as Record<string, Obj[] | undefined>;
      if (!Array.isArray(recordMap[ckey])) recordMap[ckey] = [];
      recordMap[ckey]!.push(obj);
    });
    const nextKey = def.keyOf(obj, newIndex);
    const openKey = nextKey && nextKey !== "|" && nextKey !== "/" && !list.some((o, i) => def.keyOf(o, i) === nextKey)
      ? nextKey
      : `#${newIndex}`;
    setStatusMsg(`Created new ${def.singular} — edit details in the side panel (Ctrl+Z to undo).`);
    go("data", ckey, openKey);
  };

  const activeBulkDef = quickFields.find((f) => f.field === bulkField);

  return (
    <div className="md-studio-body">
      <StageHeader
        n="MD"
        title={def.label}
        kicker={def.blurb}
        right={
          <div className="row" style={{ gap: 6 }}>
            {navCollapsed && <button type="button" className="btn sm nowrap ghost" onClick={onToggleNav} data-testid="md-toggle-sidebar-btn">Show tables</button>}
            <button
              type="button"
              className={`btn sm nowrap ${showGuide ? "primary" : ""}`}
              onClick={() => setShowGuide((v) => !v)}
              aria-expanded={showGuide}
              data-testid="md-field-guide-btn"
              title="Plain-English definitions & allowed choices for every field in this table"
            >
              {showGuide ? "Hide field guide" : "ⓘ Field guide"}
            </button>
            <button type="button" className="btn sm nowrap" onClick={exportTableCsv} disabled={rows.length === 0}>
              Export CSV
            </button>
            <Edits>
              <button type="button" className="btn sm nowrap" onClick={() => setUpload(!upload)} aria-expanded={upload}>
                Upload CSV / Excel
              </button>
              {POSTED[ckey] ? <a className="btn sm primary nowrap" href={href(...POSTED[ckey].to)}>Make one on its own page</a>
                : <button type="button" className="btn sm primary nowrap" onClick={add} disabled={!schema}>
                  + New {def.singular}
                </button>}
            </Edits>
          </div>
        }
      />

      <div className="content md-content">
        <MasterDataCompletenessStrip ds={ds} activeView={ckey} />
        {showGuide && schema && (() => {
          const defSchema = schema.$defs?.[def.defName];
          const entries = Object.entries(defSchema?.properties ?? {});
          return (
            <div className="md-field-guide" data-testid="md-field-guide-panel" role="region" aria-label={`${def.label} field definitions`}>
              <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                <div>
                  <b>{def.label} — Field definitions &amp; allowed values</b>
                  <span className="muted small"> · {entries.length} fields defined (hover or click any ⓘ icon in the editor for live help)</span>
                </div>
                <button type="button" className="btn sm ghost" onClick={() => setShowGuide(false)}>Close</button>
              </div>
              <div className="md-field-guide-grid">
                {entries.map(([fname, raw]) => {
                  const { node } = unwrap(schema, raw);
                  const title = raw.title || humanize(fname);
                  const desc = raw.description || node.description;
                  const req = defSchema?.required?.includes(fname);
                  return (
                    <div key={fname} className="md-field-guide-item">
                      <b>
                        {title} {req && <span className="req">*</span>}
                      </b>
                      <p>{desc || "No description yet."}</p>
                      {Array.isArray(node.enum) && node.enum.length > 0 && (
                        <div className="md-field-guide-opts">
                          Allowed: {node.enum.map((v) => enumOptionLabel(fname, v)).join(" · ")}
                        </div>
                      )}
                      {!node.enum && (node.minimum !== undefined || node.maximum !== undefined) && (
                        <div className="md-field-guide-opts">
                          Range: {node.minimum ?? "−∞"} to {node.maximum ?? "∞"}
                          {node["x-unit"] === "fraction" ? " (stored as 0–1, entered as %)" : ""}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })()}
        {statusMsg && (
          <div className="banner ok" role="status" style={{ marginBottom: 12 }}>
            <span>{statusMsg}</span>
            <span className="spacer" />
            <button type="button" className="btn sm ghost" onClick={() => setStatusMsg(null)}>Dismiss</button>
          </div>
        )}

        {upload && (
          <div style={{ marginBottom: 14 }}>
            <ImportPanel
              ds={ds}
              ckey={ckey}
              onClose={() => setUpload(false)}
              kinds={ckey === "production_sources" ? ["bom", "routing", "records"] : undefined}
            />
          </div>
        )}

        {/* Full-Width Master Data Grid Toolbar */}
        <div className="md-toolbar">
          <div className="row" style={{ gap: 8, flex: "1 1 280px", minWidth: 220 }}>
            <input
              className="input md-search-input"
              placeholder={`Search ${list.length} ${def.label.toLowerCase()} by name, ID, or field…`}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              aria-label={`Search ${def.label}`}
            />
            {q && (
              <button type="button" className="btn sm ghost" onClick={() => setQ("")}>
                Clear
              </button>
            )}
          </div>

          <div className="row wrap" style={{ gap: 8 }}>
            <span className="small faint num">
              {rows.length === list.length ? `${list.length} records` : `${rows.length} of ${list.length}`}
            </span>

            {totalTableIssues > 0 && (
              <button
                type="button"
                className={`btn sm nowrap ${onlyIssues ? "accent" : ""}`}
                onClick={() => setOnlyIssues((v) => !v)}
              >
                {onlyIssues ? `Showing ${totalTableIssues} with issues` : `Filter issues (${totalTableIssues})`}
              </button>
            )}

            {quickFields.length > 0 && (
              <Edits>
                <button
                  type="button"
                  className={`btn sm nowrap ${inlineMode ? "primary" : ""}`}
                  onClick={() => setInlineMode((v) => !v)}
                  data-testid="md-inline-edit-toggle"
                  title="Edit numbers and fields directly in the table without opening the side drawer"
                >
                  {inlineMode ? "Inline edit: On" : "Quick inline edit"}
                </button>
              </Edits>
            )}
          </div>
        </div>

        {/* Phase 9.2: Inline Quick-Add Row Bar with live Master Data Autocomplete */}
        <QuickAddRowBar ds={ds} ckey={ckey} schema={schema} onAdded={(msg) => setStatusMsg(msg)} />

        {/* Multi-Row Bulk Edit Bar (appears cleanly when checkboxes are selected) */}
        {checkedIndices.size > 0 && (
          <Edits>
            <div className="md-bulk-bar" data-testid="md-bulk-bar">
              <span className="small">
                <b>{checkedIndices.size}</b> selected
              </span>
              {quickFields.length > 0 && (
                <>
                  <span className="faint">·</span>
                  <select
                    className="select sm"
                    aria-label="Bulk edit field"
                    value={bulkField}
                    onChange={(e) => {
                      setBulkField(e.target.value);
                      setBulkValue("");
                    }}
                  >
                    {quickFields.map((f) => (
                      <option key={f.field} value={f.field}>
                        Set {f.label}
                      </option>
                    ))}
                  </select>
                  {activeBulkDef?.kind === "select" ? (
                    <select
                      className="select sm"
                      aria-label="Bulk edit value"
                      value={bulkValue}
                      onChange={(e) => setBulkValue(e.target.value)}
                    >
                      <option value="">Choose value…</option>
                      {(activeBulkDef.options ?? []).map((opt) => (
                        <option key={opt} value={opt}>{opt}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      className="input sm"
                      style={{ width: 150 }}
                      value={bulkValue}
                      onChange={(e) => setBulkValue(e.target.value)}
                      placeholder={activeBulkDef?.kind === "number" ? "e.g. 500 or +15%" : "New value…"}
                      aria-label="Bulk edit value"
                      onKeyDown={(e) => e.key === "Enter" && applyBulkEdit()}
                    />
                  )}
                  <button
                    type="button"
                    className="btn sm primary nowrap"
                    disabled={!bulkValue.trim()}
                    onClick={applyBulkEdit}
                  >
                    Apply to {checkedIndices.size}
                  </button>
                </>
              )}
              <span className="spacer" />
              {!REFERENCED.includes(ckey) && (
                confirmBulkDel ? (
                  <div className="row" style={{ gap: 6 }}>
                    <span className="small">Delete {checkedIndices.size} rows?</span>
                    <button type="button" className="btn sm danger" onClick={executeBulkDelete}>Confirm</button>
                    <button type="button" className="btn sm ghost" onClick={() => setConfirmBulkDel(false)}>Cancel</button>
                  </div>
                ) : (
                  <button type="button" className="btn sm danger nowrap" onClick={() => setConfirmBulkDel(true)}>
                    Delete selected
                  </button>
                )
              )}
              <button type="button" className="btn sm ghost" onClick={() => setCheckedIndices(new Set())}>
                Clear selection
              </button>
            </div>
          </Edits>
        )}

        {/* Full-Width Single-Line Spreadsheet Grid */}
        <Panel flush>
          <div className="md-table-scroll">
            <table className="t md-grid-table">
              <thead>
                <tr>
                  <th className="md-chk-col">
                    <input
                      type="checkbox"
                      aria-label="Select all visible rows"
                      checked={allShownChecked}
                      onChange={toggleAllShown}
                    />
                  </th>
                  {def.columns.map((c) => {
                    const isSorted = sortCol === c.label;
                    return (
                      <th
                        key={c.label}
                        className={`${c.num ? "num" : ""} md-sortable`}
                        onClick={() => toggleSort(c.label)}
                        title={`Sort by ${c.label}`}
                      >
                        <span>{c.label}</span>
                        <span className="md-sort-arrow" aria-hidden>
                          {isSorted ? (sortDir === "asc" ? " ▲" : " ▼") : ""}
                        </span>
                      </th>
                    );
                  })}
                  <th className="num">Status</th>
                  <th style={{ width: 76 }} />
                </tr>
              </thead>
              <tbody>
                {shown.map(({ o, i, k, iss }) => {
                  const errs = iss.filter((x) => x.severity === "error").length;
                  const isSelected = k === selected;
                  const isChecked = checkedIndices.has(i);
                  return (
                    <tr
                      key={`${k}-${i}`}
                      className={`clickable ${isSelected ? "selected" : ""} ${isChecked ? "md-row-checked" : ""}`}
                      onClick={(e) => {
                        if (closestFromTarget(e.target, "input, select, button")) return;
                        go("data", ckey, k);
                      }}
                    >
                      <td className="md-chk-col" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${k}`}
                          checked={isChecked}
                          onChange={() => toggleRowCheck(i)}
                        />
                      </td>
                      {def.columns.map((c) => {
                        const v = c.get(o, ds) ?? "";
                        const named = typeof v === "string" && c.label !== "Id" ? nm.any(v) : v;
                        const inlineDef = inlineMode ? findInlineField(ckey, c.label) : undefined;
                        if (inlineDef) {
                          const rawFieldVal = o[inlineDef.field] ?? "";
                          return (
                            <td key={c.label} className={c.num ? "num" : ""} onClick={(e) => e.stopPropagation()}>
                              {inlineDef.kind === "select" ? (
                                <select
                                  className="md-inline-input"
                                  value={String(rawFieldVal)}
                                  aria-label={`${c.label} for ${k}`}
                                  onChange={(e) => commitCell(i, inlineDef, e.target.value)}
                                >
                                  {(inlineDef.options ?? []).map((opt) => (
                                    <option key={opt} value={opt}>{opt}</option>
                                  ))}
                                </select>
                              ) : (
                                <InlineCellInput
                                  type={inlineDef.kind === "number" ? "number" : "text"}
                                  value={String(rawFieldVal)}
                                  alignRight={Boolean(c.num)}
                                  label={`${c.label} for ${k}`}
                                  onCommit={(val) => commitCell(i, inlineDef, val)}
                                />
                              )}
                            </td>
                          );
                        }
                        return (
                          <td
                            key={c.label}
                            className={`${c.num ? "num" : ""} md-cell-nowrap`}
                            title={named !== v ? `${String(named)} (${String(v)})` : String(named)}
                          >
                            {named === "" ? <span className="faint">—</span> : String(named)}
                          </td>
                        );
                      })}
                      <td className="num md-cell-nowrap">
                        {errs > 0 ? (
                          <span className="md-status-err">{errs} error{errs === 1 ? "" : "s"}</span>
                        ) : iss.length > 0 ? (
                          <span className="md-status-warn">{iss.length} check{iss.length === 1 ? "" : "s"}</span>
                        ) : (
                          <span className="faint">OK</span>
                        )}
                      </td>
                      <td className="num">
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={(e) => {
                            e.stopPropagation();
                            go("data", ckey, k);
                          }}
                        >
                          Edit
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {rows.length > shown.length && (
              <div className="faint small" style={{ padding: 12 }}>
                Showing the first 500 of {rows.length} rows — use Search above to narrow down.
              </div>
            )}
            {!list.length && (
              <Empty title={`No ${def.label.toLowerCase()} yet`}>
                <p>Create the first {def.singular}, or upload them from a CSV or Excel workbook.</p>
                <button type="button" className="btn primary" onClick={() => setUpload(true)}>
                  Upload CSV / Excel
                </button>
              </Empty>
            )}
            {list.length > 0 && rows.length === 0 && (
              <Empty title="No matching records">
                <p>Try clearing your search filter or turning off “Filter issues”.</p>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setQ("");
                    setOnlyIssues(false);
                  }}
                >
                  Reset filters
                </button>
              </Empty>
            )}
          </div>
        </Panel>
      </div>

      {/* Slide-Over Record Inspector Drawer (opens only when a record is selected) */}
      {sel && (
        <div
          className="md-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Edit ${def.singular}`}
          data-testid="md-inspector-drawer"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) go("data", ckey);
          }}
        >
          <aside className="md-drawer">
            <Editor
              key={`${ckey}-${selIndex}`}
              ds={ds}
              ckey={ckey}
              index={selIndex}
              obj={sel}
              errors={errFor(selIndex)}
              issues={issuesFor(issues, def.issueType, def.keyOf(sel, selIndex))}
              onClose={() => go("data", ckey)}
            />
          </aside>
        </div>
      )}
    </div>
  );
}
