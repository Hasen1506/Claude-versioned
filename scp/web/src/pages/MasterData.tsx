import { useEffect, useMemo, useState } from "react";
import type { Dataset, Issue, ValidationResult } from "../api/types";
import { Badge, Edits, Empty, Panel, StageHeader } from "../components/ui";
import {
  BusinessPartnerDirectoryView,
  HierarchyExplorerView,
  MasterDataCompletenessStrip,
  SourceListMatrixView,
} from "../components/MasterDataViews";
import { byKey, COLLECTIONS, items, whereUsed, type CollectionKey } from "../model/collections";
import { ImportPanel } from "../components/Import";
import { checkTitle } from "../lib/checks";
import { Msg, namesOf } from "../lib/names";
import { go, href } from "../lib/router";
import { defaults, EntityAutocomplete, enumOptionLabel, humanize, SchemaForm, unwrap, useSchema, type FieldErrors } from "../schema/SchemaForm";
import { store, useStore, NO_ISSUES } from "../state/store";

type Obj = Record<string, unknown>;
const NO_ASIDE: NonNullable<ValidationResult["set_aside"]> = [];
const REFERENCED: CollectionKey[] = ["locations", "products", "resources", "calendars"];

interface EditableFieldDef {
  field: string;
  label: string;
  kind: "number" | "text" | "select";
  options?: string[];
}

/** High-frequency fields supported for inline grid editing and multi-row bulk edits. */
const QUICK_FIELDS: Partial<Record<CollectionKey, EditableFieldDef[]>> = {
  location_products: [
    { field: "on_hand", label: "On hand (units)", kind: "number" },
    { field: "strategy", label: "Strategy", kind: "select", options: ["MTS", "MTS_CONSUME", "MTO", "ATO"] },
    { field: "unit_value", label: "Unit value", kind: "number" },
    { field: "selling_price", label: "Selling price", kind: "number" },
  ],
  products: [
    { field: "name", label: "Name", kind: "text" },
    { field: "type", label: "Type", kind: "select", options: ["FG", "SFG", "RM", "PKG"] },
    { field: "family", label: "Family", kind: "text" },
    { field: "weight_kg", label: "Weight (kg)", kind: "number" },
  ],
  locations: [
    { field: "name", label: "Name", kind: "text" },
    { field: "region", label: "Region", kind: "text" },
    { field: "type", label: "Type", kind: "select", options: ["plant", "dc", "warehouse", "store", "supplier", "customer"] },
  ],
  purchasing_sources: [
    { field: "lead_time_days", label: "Lead time (days)", kind: "number" },
    { field: "price", label: "Unit price", kind: "number" },
    { field: "min_order_qty", label: "MOQ", kind: "number" },
    { field: "priority", label: "Priority", kind: "select", options: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] },
  ],
  resources: [
    { field: "units", label: "Units", kind: "number" },
    { field: "shifts_per_day", label: "Shifts/day", kind: "select", options: ["1", "2", "3"] },
    { field: "efficiency", label: "Efficiency", kind: "number" },
  ],
  demand: [
    { field: "qty", label: "Qty", kind: "number" },
    { field: "priority", label: "Priority", kind: "select", options: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] },
  ],
  receipts: [
    { field: "qty", label: "Qty", kind: "number" },
  ],
  changeovers: [
    { field: "hours", label: "Setup hours", kind: "number" },
  ],
};

const GROUP_HINT: Record<(typeof DATA_GROUPS)[number], string> = {
  Network: "Sites, routes, carriers & calendars",
  "Make & buy": "SKUs, machines, BOMs & suppliers",
  "Planning data": "Stock rules, open orders & receipts",
  "Demand inputs": "Sales history, promos, NPI & pricing",
  Execution: "POs, sales orders, bins & movements",
};

function findInlineField(ckey: CollectionKey, colLabel: string): EditableFieldDef | undefined {
  const defs = QUICK_FIELDS[ckey];
  if (!defs) return undefined;
  const low = colLabel.toLowerCase();
  return defs.find((d) => d.label.toLowerCase() === low || d.field.toLowerCase() === low);
}

function downloadCsv(filename: string, headers: string[], rows: (string | number | null | undefined)[][]) {
  const esc = (v: string | number | null | undefined) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

export function MasterData({ route }: { route: string[] }) {
  const ds = useStore((s) => s.dataset);
  const issues = useStore((s) => s.validation?.issues ?? NO_ISSUES);
  const rawKey = route[1] || "locations";
  const key = rawKey as CollectionKey;
  const [navCollapsed, setNavCollapsed] = useState(false);

  if (!ds) return null;
  const def = byKey[key];
  const toggleNav = () => setNavCollapsed((v) => !v);
  const body =
    rawKey === "hierarchies" ? (
      <HierarchyExplorerView ds={ds} navCollapsed={navCollapsed} onToggleNav={toggleNav} />
    ) : rawKey === "partners" ? (
      <BusinessPartnerDirectoryView ds={ds} navCollapsed={navCollapsed} onToggleNav={toggleNav} />
    ) : rawKey === "sourcelist" ? (
      <SourceListMatrixView ds={ds} navCollapsed={navCollapsed} onToggleNav={toggleNav} />
    ) : rawKey === "settings" ? (
      <SettingsEditor navCollapsed={navCollapsed} onToggleNav={toggleNav} />
    ) : !def ? (
      <Empty title="Unknown data type" />
    ) : (
      <CollectionView
        key={key}
        ds={ds}
        ckey={key}
        selected={route[2]}
        issues={issues}
        navCollapsed={navCollapsed}
        onToggleNav={toggleNav}
      />
    );

  return (
    <div className={`md-studio ${navCollapsed ? "nav-collapsed" : ""}`} data-testid="master-data-studio">
      {!navCollapsed && <DataIndex ds={ds} current={rawKey} issues={issues} onCollapse={() => setNavCollapsed(true)} />}
      <div className="md-studio-main">{body}</div>
    </div>
  );
}

/** Searchable master-data table directory with live record counts, issue indicators, and unmistakable close button. */
function DataIndex({ ds, current, issues, onCollapse }: { ds: Dataset; current: string; issues: Issue[]; onCollapse: () => void }) {
  const [tableQ, setTableQ] = useState("");
  const needle = tableQ.trim().toLowerCase();
  const problems = (type: string) => issues.filter((i) => i.object_type === type).length;
  const totalIssues = issues.length;

  return (
    <nav className="md-dir" aria-label="Master data tables" data-testid="md-sidebar">
      <div className="md-dir-top">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
          <span className="small" style={{ fontWeight: 700, letterSpacing: "0.02em", textTransform: "uppercase", color: "var(--muted)" }}>Tables</span>
          <button
            type="button"
            className="btn sm ghost"
            onClick={onCollapse}
            title="Hide table sidebar for full-width editing"
            aria-label="Hide tables sidebar"
            data-testid="md-sidebar-close-btn"
          >
            « Hide
          </button>
        </div>
        <input
          className="input md-dir-search"
          value={tableQ}
          onChange={(e) => setTableQ(e.target.value)}
          placeholder="Filter tables…"
          aria-label="Filter master data tables"
        />
        <select
          className="select md-select"
          value={current}
          aria-label="Table"
          onChange={(e) => go("data", e.target.value)}
        >
          <option value="settings">Company settings</option>
          {DATA_GROUPS.map((g) => (
            <optgroup key={g} label={g}>
              {COLLECTIONS.filter((c) => c.group === g).map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label} ({items(ds, c.key).length})
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>

      <div className="md-dir-list">
        {(!needle || "hierarchies product org business partners bp source list me01 meq1".includes(needle)) && (
          <div className="md-dir-group">
            <div className="md-group">
              <span>Master Data Views</span>
              <span className="md-group-hint">Hierarchies, BP &amp; Source List</span>
            </div>
            <a className={`md-dir-item ${current === "hierarchies" ? "on" : ""}`} href={href("data", "hierarchies")} data-testid="md-nav-hierarchies">
              <span className="md-dir-label">
                Hierarchies (Product &amp; Org)
                <span className="md-dir-sap mono">MDG / IBP</span>
              </span>
            </a>
            <a className={`md-dir-item ${current === "partners" ? "on" : ""}`} href={href("data", "partners")} data-testid="md-nav-partners">
              <span className="md-dir-label">
                Business Partners (All)
                <span className="md-dir-sap mono">BP</span>
              </span>
            </a>
            <a className={`md-dir-item ${current === "sourcelist" ? "on" : ""}`} href={href("data", "sourcelist")} data-testid="md-nav-sourcelist">
              <span className="md-dir-label">
                Source List &amp; Quotas
                <span className="md-dir-sap mono">ME01 / MEQ1</span>
              </span>
            </a>
          </div>
        )}
        {(!needle || "company settings".includes(needle)) && (
          <a className={`md-dir-item ${current === "settings" ? "on" : ""}`} href={href("data", "settings")}>
            <span>Company settings</span>
          </a>
        )}
        {DATA_GROUPS.map((g) => {
          const cols = COLLECTIONS.filter(
            (c) =>
              c.group === g &&
              (!needle ||
                c.label.toLowerCase().includes(needle) ||
                c.key.includes(needle) ||
                (c.sapCode && c.sapCode.toLowerCase().includes(needle))),
          );
          if (!cols.length) return null;
          return (
            <div key={g} className="md-dir-group">
              <div className="md-group">
                <span>{g}</span>
                <span className="md-group-hint">{GROUP_HINT[g]}</span>
              </div>
              {cols.map((c) => {
                const n = problems(c.issueType);
                const count = items(ds, c.key).length;
                return (
                  <a
                    key={c.key}
                    className={`md-dir-item ${current === c.key ? "on" : ""}`}
                    href={href("data", c.key)}
                  >
                    <span className="md-dir-label">
                      {c.label}
                      {c.sapCode && <span className="md-dir-sap mono">{c.sapCode}</span>}
                    </span>
                    <span className="md-dir-meta">
                      {n > 0 && (
                        <span className="md-dir-warn" title={`${n} data-check problem${n === 1 ? "" : "s"}`}>
                          {n}⚠
                        </span>
                      )}
                      <span className="num faint">{count}</span>
                    </span>
                  </a>
                );
              })}
            </div>
          );
        })}
      </div>

      <div className="md-dir-foot">
        <a href={href("setup", "hygiene")} className="small">
          Master hygiene audit {totalIssues > 0 ? `(${totalIssues} checks)` : "→"}
        </a>
      </div>
    </nav>
  );
}

function issuesFor(issues: Issue[], type: string, id: string) {
  const key = type === "location_product" ? id.replace("|", "/") : id;
  return issues.filter((i) => i.object_type === type && i.object_id === key);
}

function CollectionView({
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

    store.update((d) => {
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
    setStatusMsg(`Updated ${fieldDef.label} on ${indices.length} ${indices.length === 1 ? "record" : "records"} (Ctrl+Z to undo).`);
    setBulkValue("");
    setCheckedIndices(new Set());
  };

  const executeBulkDelete = () => {
    const drop = [...checkedIndices].sort((a, b) => b - a);
    store.update((d) => {
      const l = items(d, ckey);
      for (const i of drop) l.splice(i, 1);
    });
    setStatusMsg(`Removed ${drop.length} ${drop.length === 1 ? def.singular : def.label.toLowerCase()} (Ctrl+Z to undo).`);
    setCheckedIndices(new Set());
    setConfirmBulkDel(false);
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
    downloadCsv(`${ckey}_${new Date().toISOString().slice(0, 10)}.csv`, headers, dataRows);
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
            <button
              type="button"
              className={`btn sm nowrap ${navCollapsed ? "primary" : "ghost"}`}
              onClick={onToggleNav}
              data-testid="md-toggle-sidebar-btn"
            >
              {navCollapsed ? "☰ Show tables" : "« Hide tables"}
            </button>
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
              <button type="button" className="btn sm primary nowrap" onClick={add} disabled={!schema}>
                + New {def.singular}
              </button>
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
                      <p>{desc || "Master data input field used by the planning engine."}</p>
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
                        if ((e.target as HTMLElement).closest("input, select, button")) return;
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

function InlineCellInput({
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

interface QuickAddField {
  key: string;
  label: string;
  kind: "text" | "number" | "select" | "date" | "entity";
  entity?: string;
  options?: string[];
  placeholder?: string;
  width?: number;
}

const QUICK_ADD_SPEC: Partial<Record<CollectionKey, QuickAddField[]>> = {
  products: [
    { key: "id", label: "Product ID *", kind: "text", placeholder: "e.g. SKU-NEW", width: 145 },
    { key: "name", label: "Product name", kind: "text", placeholder: "e.g. Ceramic Teapot", width: 200 },
    { key: "type", label: "Type", kind: "select", options: ["FG", "SFG", "RM", "PKG"], width: 95 },
    { key: "family", label: "Product family", kind: "entity", entity: "family", placeholder: "Pick or type…", width: 165 },
  ],
  locations: [
    { key: "id", label: "Location ID *", kind: "text", placeholder: "e.g. STORE-WEST", width: 145 },
    { key: "name", label: "Site name", kind: "text", placeholder: "e.g. West Retail Store", width: 200 },
    { key: "type", label: "Site type", kind: "select", options: ["store", "dc", "warehouse", "plant", "supplier", "customer"], width: 120 },
    { key: "region", label: "Region", kind: "entity", entity: "region", placeholder: "Pick or type…", width: 155 },
  ],
  location_products: [
    { key: "location", label: "Location *", kind: "entity", entity: "location", width: 185 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 185 },
    { key: "on_hand", label: "On hand (units)", kind: "number", placeholder: "0", width: 115 },
    { key: "unit_value", label: "Unit cost", kind: "number", placeholder: "25", width: 105 },
  ],
  resources: [
    { key: "id", label: "Resource ID *", kind: "text", placeholder: "e.g. LINE-2", width: 135 },
    { key: "name", label: "Machine / line name", kind: "text", placeholder: "e.g. Assembly Line 2", width: 190 },
    { key: "location", label: "Plant *", kind: "entity", entity: "location", width: 175 },
    { key: "shifts_per_day", label: "Shifts / day", kind: "select", options: ["1", "2", "3"], width: 105 },
  ],
  production_sources: [
    { key: "location", label: "Plant *", kind: "entity", entity: "location", width: 180 },
    { key: "product", label: "Output product *", kind: "entity", entity: "product", width: 180 },
    { key: "lead_time_days", label: "Lead time (days)", kind: "number", placeholder: "2", width: 115 },
  ],
  purchasing_sources: [
    { key: "supplier", label: "Supplier *", kind: "entity", entity: "location", width: 175 },
    { key: "location", label: "Receiving site *", kind: "entity", entity: "location", width: 175 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 175 },
    { key: "lead_time_days", label: "Lead time (d)", kind: "number", placeholder: "7", width: 105 },
    { key: "price", label: "Unit price", kind: "number", placeholder: "10", width: 100 },
  ],
  demand: [
    { key: "location", label: "Location *", kind: "entity", entity: "location", width: 180 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 180 },
    { key: "date", label: "Due date *", kind: "date", width: 145 },
    { key: "qty", label: "Quantity", kind: "number", placeholder: "100", width: 105 },
  ],
  receipts: [
    { key: "kind", label: "Supply kind", kind: "select", options: ["purchase", "production", "transfer"], width: 120 },
    { key: "location", label: "Receiving site *", kind: "entity", entity: "location", width: 175 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 175 },
    { key: "due_date", label: "Due date *", kind: "date", width: 145 },
    { key: "qty", label: "Quantity", kind: "number", placeholder: "100", width: 100 },
  ],
  history: [
    { key: "location", label: "Location *", kind: "entity", entity: "location", width: 180 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 180 },
    { key: "date", label: "Sales date *", kind: "date", width: 145 },
    { key: "qty", label: "Units sold", kind: "number", placeholder: "100", width: 105 },
  ],
  lanes: [
    { key: "origin", label: "From location *", kind: "entity", entity: "location", width: 195 },
    { key: "destination", label: "To location *", kind: "entity", entity: "location", width: 195 },
  ],
  bins: [
    { key: "location", label: "Warehouse *", kind: "entity", entity: "location", width: 175 },
    { key: "id", label: "Bin code *", kind: "text", placeholder: "e.g. A-01-01", width: 135 },
    { key: "storage_type", label: "Zone", kind: "entity", entity: "storage_type", width: 150 },
    { key: "max_qty", label: "Max units", kind: "number", placeholder: "500", width: 100 },
  ],
};

function QuickAddRowBar({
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

function Editor({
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
  const def = byKey[ckey];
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
    store.update((d) => { items(d, ckey)[index] = next; });
    const nk = def.keyOf(next, index);
    if (nk !== k) go("data", ckey, nk);
  };

  const remove = () => {
    store.update((d) => { items(d, ckey).splice(index, 1); });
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
        <Edits>
          <button type="button" className="btn sm" onClick={duplicate}>Duplicate</button>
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

function SettingsEditor({ navCollapsed, onToggleNav }: { navCollapsed: boolean; onToggleNav: () => void }) {
  const ds = useStore((s) => s.dataset)!;
  const schemaErrors = useStore((s) => s.schemaErrors);
  const errors: FieldErrors = {};
  for (const e of schemaErrors) {
    const loc = e.loc[0] === "body" ? e.loc.slice(1) : e.loc;
    if (loc[0] === "settings") errors[loc.slice(1).join(".")] = e.msg;
  }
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
            value={ds.settings as unknown as Obj}
            errors={errors}
            onChange={(next) => store.update((d) => { d.settings = next as unknown as Dataset["settings"]; })}
          />
        </Panel>
      </div>
    </div>
  );
}

export const DATA_GROUPS = ["Network", "Make & buy", "Planning data", "Demand inputs", "Execution"] as const;
export { COLLECTIONS };
