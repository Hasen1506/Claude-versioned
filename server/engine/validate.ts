// The data check: what in a dataset would make the plan wrong (issues), which unfinished records are left out until
// they are fixed (set_aside), and what is still missing before the company can be planned (setup).
// Every rule has a stable code and a severity; errors stop planning, warnings are planned around.
import { DatasetRejected, fieldWords, isDate, isRecord, shapeErrors, type ShapeError } from "../checkShape.ts";
import type { Dataset, Issue, ValidationResult } from "../types.ts";
import { index, iso, type Rec, type SetAside } from "./validate/lookup.ts";
import { runRules, type Found, duplicates } from "./validate/rules.ts";
import { LEFT_OUT, clientKey, recordName, REF_FIELDS, finishedRules, INCOMPLETE, ruleId, refWords } from "./validate/unfinished.ts";
import { checklist } from "./validate/checklist.ts";

export interface Readable {
  /** The dataset without the unfinished records. */
  clean: Dataset;
  set_aside: SetAside[];
  /** What is wrong in the records everything points at (and so cannot be left out). */
  invalid: ShapeError[];
}

const isOptionalRefField = (coll: string, f: string) => coll === "contracts" && f === "location";

function prepare(raw: Rec): Readable & { found: ReturnType<typeof runRules>; validClock: boolean } {
  const work: Rec = { ...raw };
  const positions = new Map<string, number[]>();   // where each surviving record was in the caller's lists
  for (const coll of Object.keys(LEFT_OUT)) {
    if (!Array.isArray(work[coll])) continue;
    work[coll] = [...work[coll]];
    positions.set(coll, work[coll].map((_: unknown, i: number) => i));
  }
  const aside: SetAside[] = [];
  const drop = (marks: Map<string, Map<number, [string | null, string]>>) => {
    for (const [coll, rows] of marks) {
      const pos = positions.get(coll)!;
      for (const [i, [field, reason]] of rows) {
        const rec: Rec = isRecord(work[coll][i]) ? work[coll][i] : {};
        aside.push({ collection: coll, index: pos[i], object_type: LEFT_OUT[coll][0], object_id: clientKey(coll, rec, pos[i]), label: recordName(coll, rec, pos[i]), field, reason });
      }
      work[coll] = work[coll].filter((_: unknown, i: number) => !rows.has(i));
      positions.set(coll, pos.filter((_, i) => !rows.has(i)));
    }
  };
  const mark = (marks: Map<string, Map<number, [string | null, string]>>, coll: string, i: number, field: string | null, reason: string) => {
    const rows = marks.get(coll) ?? marks.set(coll, new Map()).get(coll)!;
    if (!rows.has(i)) rows.set(i, [field, reason]);
  };

  // 1. each record on its own
  const marks = new Map<string, Map<number, [string | null, string]>>();
  const invalid: ShapeError[] = [];
  for (const e of shapeErrors(work)) {
    const [coll, i] = e.loc;
    if (typeof coll !== "string" || !positions.has(coll) || typeof i !== "number") { invalid.push(e); continue; }
    const rec: unknown = work[coll][i];
    // a reference not chosen yet says more than whatever else fails because of it
    const empty = isRecord(rec) ? REF_FIELDS.find((f) => !isOptionalRefField(coll, f) && f in rec && String(rec[f] ?? "").trim() === "") : undefined;
    if (empty) mark(marks, coll, i, empty, `${fieldWords([empty])} is not filled in`);
    else mark(marks, coll, i, e.loc.slice(2).join(".") || null, e.msg);
  }
  for (const [coll, check] of Object.entries(INCOMPLETE)) {
    if (!positions.has(coll)) continue;
    (work[coll] as unknown[]).forEach((rec, i) => {
      if (marks.get(coll)?.has(i) || !isRecord(rec)) return;
      const empty = REF_FIELDS.find((f) => !isOptionalRefField(coll, f) && f in rec && String((rec as Rec)[f] ?? "").trim() === "");
      const bad: [string, string] | null = empty ? [empty, `${fieldWords([empty])} is not filled in`] : check(rec);
      if (bad) mark(marks, coll, i, ...bad);
    });
  }
  drop(marks);
  // a policy whose rule lacks its number loses that rule only: the stock on it is there all the same
  if (positions.has("location_products")) work.location_products = (work.location_products as Rec[]).map((rec, i) => {
    const { policy, dropped } = finishedRules(rec), at = positions.get("location_products")![i];
    for (const [field, reason] of dropped) aside.push({ collection: "location_products", index: at, object_type: "location_product", object_id: clientKey("location_products", rec, at), label: recordName("location_products", rec, at), field, reason, rule: true });
    return policy;
  });

  // Gate runRules() on a valid planning clock so bad planning_start/horizon_days return INVALID_VALUE instead of throwing.
  const st = isRecord(work.settings) ? work.settings : work.settings === undefined || work.settings === null ? null : undefined;
  const validClock = st === null || (
    st !== undefined
    && isDate(st.planning_start)
    && (st.horizon_days === undefined || st.horizon_days === null || (typeof st.horizon_days === "number" && Number.isFinite(st.horizon_days) && st.horizon_days >= 1 && st.horizon_days <= 3650))
  );
  if (!validClock) {
    const fallbackIx = index({ ...work, settings: { planning_start: iso(Date.now()), horizon_days: 84 } });
    return {
      clean: work as unknown as Dataset,
      set_aside: aside,
      invalid,
      validClock: false,
      found: { issues: [], ix: fallbackIx, graph: { nodes: new Map(), options: new Map(), consumers: new Set(), cycles: [] } },
    };
  }

  // 2. a reference left empty, or to a record that was itself left out. A reference to something that does not exist
  //    at all, or to the wrong kind of place, is a real inconsistency and stays an error.
  let found = runRules(work);
  for (let round = 0; round < 5; round++) {
    const next = new Map<string, Map<number, [string | null, string]>>();
    const collectionOf = new Map(Object.entries(LEFT_OUT).map(([coll, [type]]) => [type, coll]));
    for (const issue of found.issues) {
      const coll = collectionOf.get(issue.object_type);
      if (!coll || !positions.has(coll) || issue.missing === undefined) continue;
      const gone = aside.some((a) => !a.rule && a.object_id === issue.missing && a.object_type === issue.refKind);
      if (issue.missing !== "" && !gone) continue;
      (work[coll] as Rec[]).forEach((rec, i) => {
        if (ruleId(coll, rec, i) !== issue.object_id) return;
        const field = refWords(issue.field ?? "");
        mark(next, coll, i, issue.field ?? null, gone ? `${field} ${issue.missing} is itself left out` : `${field} is not filled in`);
      });
    }
    if (!next.size) break;
    drop(next);
    found = runRules(work);
  }
  return { clean: work as unknown as Dataset, set_aside: aside, invalid, validClock: true, found };
}

/** Read a posted dataset: unfinished records are set aside; anything else that can't be read is refused. */
export function lenient(raw: unknown): Readable {
  if (!isRecord(raw)) throw new DatasetRejected(shapeErrors(raw));
  const r = prepare(raw);
  if (r.invalid.length) throw new DatasetRejected(r.invalid);
  return r;
}

/** The dataset in a request body. "refuse": anything unreadable or unfinished is a 422. "keep": the data check, which
 *  lists the unfinished records itself. "drop": they are left out. */
export function readDataset(body: unknown, unfinished: "refuse" | "keep" | "drop"): Partial<Dataset> {
  const raw: unknown = isRecord(body) && "dataset" in body ? body.dataset : body;
  if (unfinished !== "refuse") {
    const read = lenient(raw);
    return (unfinished === "drop" ? read.clean : raw) as Partial<Dataset>;
  }
  const errors = shapeErrors(raw);
  if (errors.length) throw new DatasetRejected(errors.slice(0, 100));
  return raw as Partial<Dataset>;
}

export function validateDataset(ds: Dataset): ValidationResult {
  const raw = ds as unknown as Rec;
  const { found, set_aside, invalid, validClock, clean } = prepare(raw);
  const issues: Found[] = [
    ...invalid.map((e): Found => ({ code: "INVALID_VALUE", severity: "error", object_type: e.loc[0] === "settings" ? "settings" : String(e.loc[0]).replace(/s$/, ""), object_id: recordId(raw, e.loc), message: e.msg, hint: "Correct the value", field: e.loc.slice(2).join(".") || null })),
    ...set_aside.map((a): Found => ({ code: "SET_ASIDE", severity: "warning", object_type: a.object_type, object_id: a.object_id, message: `${a.rule ? `A rule of ${a.label}` : `${LEFT_OUT[a.collection][1]} ${a.label}`} is left out of planning until it is fixed: ${a.reason}`, hint: "Fix it or delete it; it comes back into the plan as soon as it is complete", field: a.field })),
    ...duplicates(raw),
    ...found.issues,
  ];
  const rank = (i: Issue) => `${i.severity === "error" ? 0 : 1}\u0000${i.code}\u0000${i.object_type}\u0000${i.object_id}`;
  issues.sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0));
  return {
    issues: issues.map(({ missing: _m, refKind: _k, ...i }) => i),
    blocking: issues.some((i) => i.severity === "error"),
    set_aside,
    setup: validClock ? checklist(clean as unknown as Rec, found, set_aside) : [],
  };
}

function recordId(raw: Rec, loc: (string | number)[]): string {
  const rec = typeof loc[1] === "number" ? raw[loc[0]]?.[loc[1]] : undefined;
  return String(rec?.id ?? (typeof loc[1] === "number" ? `#${loc[1]}` : loc[0]));
}
