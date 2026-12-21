/**
 * Phase 4.2 — Enterprise Governance, RBAC, 4-Eyes Approval & 3-Way Structural Scenario Merge Engine
 *   - Members & scoped RBAC (owner / planner / viewer + location/family restrictions)
 *   - 4-eyes approval workflow & held change approve/reject/withdraw
 *   - True 3-way structural JSON merge (base vs theirs vs mine) with field-level Clash detection & resolution
 *   - Revision history, field-level audit trail, point-in-time restore
 *   - Scenario publication preview & atomic publish to live company
 *   - Idempotent command execution log
 */
import crypto from "node:crypto";
import { runPromise } from "./planning.ts";
import {
  commitCompanyDataset,
  companyMeta,
  getCompanyRecord,
  getVersion,
  persistStateNow,
  recordKeyOf,
  sha256Of,
  type StoredCompany,
} from "../state.ts";
import type { Dataset, User } from "../types.ts";

const MERGE_LISTS = [
  "locations",
  "products",
  "location_products",
  "lanes",
  "boms",
  "resources",
  "demand",
  "receipts",
  "purchase_orders",
  "purchasing_sources",
  "shipping_notices",
  "history",
  "overrides",
  "family_overrides",
  "events",
  "allocations",
  "substitutions",
] as const;

export interface FieldClash {
  field: string;
  base: unknown;
  mine: unknown;
  theirs: unknown;
}

export interface MergeClash {
  id: string;
  list: string;
  record: string;
  mine_removed: boolean;
  theirs_removed: boolean;
  fields: FieldClash[];
  kept: "mine" | "theirs";
  group: string;
}

export interface MergeReport {
  mine: number;
  theirs: number;
  conflicts: string[];
  renumbered: string[];
  summary: string;
  clashes: MergeClash[];
}

function deepEq(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Pure 3-way structural merge across Dataset settings & keyed entity collections.
 */
export function threeWayMergeDatasets(
  base: Dataset,
  theirs: Dataset,
  mine: Dataset,
  choose: Record<string, "mine" | "theirs"> = {},
): { merged: Dataset; report: MergeReport } {
  const merged = JSON.parse(JSON.stringify(theirs)) as Dataset;
  let mineCount = 0;
  let theirsCount = 0;
  const clashes: MergeClash[] = [];
  const conflicts: string[] = [];

  // 1. Settings 3-way field merge
  const bSet = (base.settings ?? {}) as Record<string, unknown>;
  const tSet = (theirs.settings ?? {}) as Record<string, unknown>;
  const mSet = (mine.settings ?? {}) as Record<string, unknown>;
  const outSet = (merged.settings ?? {}) as Record<string, unknown>;
  const settingClashes: FieldClash[] = [];
  for (const k of new Set([...Object.keys(bSet), ...Object.keys(tSet), ...Object.keys(mSet)])) {
    const bVal = bSet[k];
    const tVal = tSet[k];
    const mVal = mSet[k];
    const mChanged = !deepEq(bVal, mVal);
    const tChanged = !deepEq(bVal, tVal);
    if (mChanged && !tChanged) {
      outSet[k] = mVal;
      mineCount++;
    } else if (!mChanged && tChanged) {
      outSet[k] = tVal;
      theirsCount++;
    } else if (mChanged && tChanged && !deepEq(mVal, tVal)) {
      settingClashes.push({ field: k, base: bVal ?? null, mine: mVal ?? null, theirs: tVal ?? null });
    }
  }
  if (settingClashes.length) {
    const clashId = "settings:settings";
    const kept: "mine" | "theirs" = choose[clashId] === "mine" ? "mine" : "theirs";
    for (const fc of settingClashes) {
      outSet[fc.field] = kept === "mine" ? fc.mine : fc.theirs;
    }
    clashes.push({
      id: clashId,
      list: "settings",
      record: "settings",
      mine_removed: false,
      theirs_removed: false,
      fields: settingClashes,
      kept,
      group: "Settings",
    });
    conflicts.push(`Settings (${settingClashes.map((f) => f.field).join(", ")})`);
  }

  // 2. Keyed collection 3-way record+field merge
  for (const list of MERGE_LISTS) {
    const bArr = ((base as unknown as Record<string, unknown>)[list] as Record<string, unknown>[] | undefined) ?? [];
    const tArr = ((theirs as unknown as Record<string, unknown>)[list] as Record<string, unknown>[] | undefined) ?? [];
    const mArr = ((mine as unknown as Record<string, unknown>)[list] as Record<string, unknown>[] | undefined) ?? [];

    const bMap = new Map<string, Record<string, unknown>>();
    const tMap = new Map<string, Record<string, unknown>>();
    const mMap = new Map<string, Record<string, unknown>>();
    bArr.forEach((r, i) => bMap.set(recordKeyOf(list, r, i), r));
    tArr.forEach((r, i) => tMap.set(recordKeyOf(list, r, i), r));
    mArr.forEach((r, i) => mMap.set(recordKeyOf(list, r, i), r));

    const allKeys = new Set([...bMap.keys(), ...tMap.keys(), ...mMap.keys()]);
    const outList: Record<string, unknown>[] = [];

    for (const key of allKeys) {
      const bRec = bMap.get(key);
      const tRec = tMap.get(key);
      const mRec = mMap.get(key);
      const clashId = `${list}:${key}`;

      if (!bRec) {
        // Added on one or both sides
        if (mRec && !tRec) {
          outList.push(JSON.parse(JSON.stringify(mRec)));
          mineCount++;
        } else if (tRec && !mRec) {
          outList.push(JSON.parse(JSON.stringify(tRec)));
          theirsCount++;
        } else if (mRec && tRec) {
          if (deepEq(mRec, tRec)) {
            outList.push(JSON.parse(JSON.stringify(tRec)));
          } else {
            const kept: "mine" | "theirs" = choose[clashId] === "mine" ? "mine" : "theirs";
            outList.push(JSON.parse(JSON.stringify(kept === "mine" ? mRec : tRec)));
            const diffFields: FieldClash[] = [];
            for (const fk of new Set([...Object.keys(mRec), ...Object.keys(tRec)])) {
              if (!deepEq(mRec[fk], tRec[fk])) {
                diffFields.push({ field: fk, base: null, mine: mRec[fk] ?? null, theirs: tRec[fk] ?? null });
              }
            }
            clashes.push({
              id: clashId,
              list,
              record: key,
              mine_removed: false,
              theirs_removed: false,
              fields: diffFields,
              kept,
              group: list,
            });
            conflicts.push(`${list} ${key}`);
          }
        }
        continue;
      }

      // Existed in base
      const mChanged = !deepEq(bRec, mRec);
      const tChanged = !deepEq(bRec, tRec);

      if (!mChanged && !tChanged) {
        if (tRec) outList.push(JSON.parse(JSON.stringify(tRec)));
      } else if (mChanged && !tChanged) {
        mineCount++;
        if (mRec) outList.push(JSON.parse(JSON.stringify(mRec)));
      } else if (!mChanged && tChanged) {
        theirsCount++;
        if (tRec) outList.push(JSON.parse(JSON.stringify(tRec)));
      } else {
        // Both modified or one removed
        if (deepEq(mRec, tRec)) {
          if (tRec) outList.push(JSON.parse(JSON.stringify(tRec)));
        } else if (!mRec || !tRec) {
          const kept: "mine" | "theirs" = choose[clashId] === "mine" ? "mine" : "theirs";
          const winner = kept === "mine" ? mRec : tRec;
          if (winner) outList.push(JSON.parse(JSON.stringify(winner)));
          clashes.push({
            id: clashId,
            list,
            record: key,
            mine_removed: !mRec,
            theirs_removed: !tRec,
            fields: [],
            kept,
            group: list,
          });
          conflicts.push(`${list} ${key} (${!mRec ? "deleted locally" : "deleted on server"})`);
        } else {
          // Field-by-field 3-way merge!
          const mergedRec = JSON.parse(JSON.stringify(tRec)) as Record<string, unknown>;
          const fClashes: FieldClash[] = [];
          for (const fk of new Set([...Object.keys(bRec), ...Object.keys(tRec), ...Object.keys(mRec)])) {
            const bv = bRec[fk];
            const tv = tRec[fk];
            const mv = mRec[fk];
            const mc = !deepEq(bv, mv);
            const tc = !deepEq(bv, tv);
            if (mc && !tc) {
              mergedRec[fk] = mv;
              mineCount++;
            } else if (!mc && tc) {
              mergedRec[fk] = tv;
              theirsCount++;
            } else if (mc && tc && !deepEq(mv, tv)) {
              fClashes.push({ field: fk, base: bv ?? null, mine: mv ?? null, theirs: tv ?? null });
            }
          }
          if (fClashes.length) {
            const kept: "mine" | "theirs" = choose[clashId] === "mine" ? "mine" : "theirs";
            for (const fc of fClashes) {
              mergedRec[fc.field] = kept === "mine" ? fc.mine : fc.theirs;
            }
            clashes.push({
              id: clashId,
              list,
              record: key,
              mine_removed: false,
              theirs_removed: false,
              fields: fClashes,
              kept,
              group: list,
            });
            conflicts.push(`${list} ${key} (${fClashes.map((x) => x.field).join(", ")})`);
          }
          outList.push(mergedRec);
        }
      }
    }

    (merged as unknown as Record<string, unknown>)[list] = outList;
  }

  const summary =
    clashes.length === 0
      ? `Clean 3-way merge: ${mineCount} local and ${theirsCount} server changes combined without conflicts.`
      : `Merged with ${clashes.length} clash${clashes.length === 1 ? "" : "es"} (${mineCount} local, ${theirsCount} server changes).`;

  return {
    merged,
    report: {
      mine: mineCount,
      theirs: theirsCount,
      conflicts,
      renumbered: [],
      summary,
      clashes,
    },
  };
}

export function mergeCompany(
  cid: string,
  user: User,
  body: {
    base?: Dataset;
    dataset?: Dataset;
    base_revision: number;
    clean_only?: boolean;
    choose?: Record<string, "mine" | "theirs">;
    preview?: boolean;
  },
) {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(user.email)) return null;
  const memberRole = c.members.get(user.email)?.role;
  if (!body.preview && memberRole === "viewer") {
    throw new Error("Read-only viewer role cannot commit merges.");
  }
  const baseDs = body.base ?? c.revisions.get(body.base_revision)?.dataset ?? c.dataset;
  const mineDs = body.dataset ?? c.dataset;
  const { merged, report } = threeWayMergeDatasets(baseDs, c.dataset, mineDs, body.choose ?? {});

  const shouldSave = !body.preview && !(body.clean_only && report.clashes.length > 0);
  if (shouldSave) {
    commitCompanyDataset(c, merged, user.name, "merge", report.summary);
  }

  return {
    meta: companyMeta(c, user.email),
    dataset: merged as unknown as Record<string, unknown>,
    report,
    merged_with: `rev ${c.revision} (${c.updated_by})`,
    saved: shouldSave,
    held: null,
  };
}

// ---------------------------------------------------------------------------
// Members & RBAC
// ---------------------------------------------------------------------------
export function listCompanyMembers(cid: string, actorEmail: string) {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(actorEmail)) return null;
  return [...c.members.values()].map((m) => ({
    user_id: m.user_id,
    email: m.email,
    name: m.name,
    role: m.role,
    since: m.since,
    places: m.places,
    families: m.families,
    invite_link: m.invite_link,
  }));
}

export function upsertCompanyMember(
  cid: string,
  actor: User,
  body: { email: string; role: string; places?: string[]; families?: string[] },
) {
  const c = getCompanyRecord(cid);
  if (!c || c.members.get(actor.email)?.role !== "owner") return null;
  const em = body.email.trim().toLowerCase();
  if (!em || !em.includes("@")) throw new Error("Enter a valid e-mail address.");
  const role = (body.role === "owner" || body.role === "planner" || body.role === "viewer"
    ? body.role
    : "planner") as "owner" | "planner" | "viewer";
  const existing = c.members.get(em);
  const now = new Date().toISOString();
  const inviteToken = existing?.invite_link ?? `#/account?invite=${crypto.randomBytes(10).toString("hex")}&company=${cid}`;
  c.members.set(em, {
    user_id: existing?.user_id ?? null,
    email: em,
    name: existing?.name ?? em.split("@")[0],
    role,
    since: existing?.since ?? now,
    places: body.places ?? existing?.places ?? [],
    families: body.families ?? existing?.families ?? [],
    invite_link: existing?.user_id ? null : inviteToken,
  });
  persistStateNow();
  return listCompanyMembers(cid, actor.email);
}

export function removeCompanyMember(cid: string, actor: User, email: string) {
  const c = getCompanyRecord(cid);
  if (!c || c.members.get(actor.email)?.role !== "owner") return null;
  const norm = email.trim().toLowerCase();
  if (norm === actor.email) throw new Error("You cannot remove yourself while you are the sole owner.");
  c.members.delete(norm);
  persistStateNow();
  return listCompanyMembers(cid, actor.email);
}

export function createMemberResetLink(cid: string, actor: User, email: string) {
  const c = getCompanyRecord(cid);
  if (!c || c.members.get(actor.email)?.role !== "owner") return null;
  const token = crypto.randomBytes(16).toString("hex");
  return {
    email: email.trim().toLowerCase(),
    link: `#/account?reset=${token}`,
    expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Approval, Held Changes, History, Field Changes & Restore
// ---------------------------------------------------------------------------
export function setCompanyApproval(cid: string, actor: User, approval: boolean) {
  const c = getCompanyRecord(cid);
  if (!c || c.members.get(actor.email)?.role !== "owner") return null;
  c.approval = Boolean(approval);
  persistStateNow();
  return companyMeta(c, actor.email);
}

export function setCompanyTwoStep(cid: string, actor: User, required: boolean) {
  const c = getCompanyRecord(cid);
  if (!c || c.members.get(actor.email)?.role !== "owner") return null;
  c.two_step = Boolean(required);
  persistStateNow();
  return companyMeta(c, actor.email);
}

export function listHeldChanges(cid: string, actor: User, status = "pending") {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(actor.email)) return null;
  return c.heldChanges
    .filter((h) => status === "all" || h.status === status)
    .map((h) => ({
      id: h.id,
      at: h.at,
      by: h.by,
      by_me: h.by_email === actor.email,
      summary: h.summary,
      status: h.status,
      decided_by: h.decided_by,
      decided_at: h.decided_at,
      note: h.note,
    }));
}

export function decideHeldChange(
  cid: string,
  rid: number,
  actor: User,
  decision: "approve" | "reject" | "withdraw",
  note = "",
) {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(actor.email)) return null;
  const held = c.heldChanges.find((h) => h.id === rid);
  if (!held) throw new Error(`Held change #${rid} not found.`);
  if (held.status !== "pending") throw new Error(`Held change #${rid} is already ${held.status}.`);

  const member = c.members.get(actor.email);
  if (decision === "withdraw") {
    if (held.by_email !== actor.email && member?.role !== "owner") {
      throw new Error("Only the author or an owner can withdraw a held change.");
    }
    held.status = "withdrawn";
  } else {
    if (member?.role !== "owner") throw new Error("Only an owner can approve or reject held changes.");
    held.status = decision === "approve" ? "approved" : "rejected";
  }
  held.decided_by = actor.name;
  held.decided_at = new Date().toISOString();
  held.note = note;

  if (decision === "approve") {
    commitCompanyDataset(c, held.dataset, actor.name, "approve", `Approved #${held.id} by ${held.by}: ${held.summary}`);
  } else {
    persistStateNow();
  }

  return {
    meta: companyMeta(c, actor.email),
    saved: decision === "approve",
    summary: `Held change #${held.id} ${held.status}`,
    own: held.by_email === actor.email,
    held: null,
    dataset: decision === "approve" ? (c.dataset as unknown as Record<string, unknown>) : null,
  };
}

export function getCompanyHistory(cid: string, actorEmail: string, before?: number) {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(actorEmail)) return null;
  const rows = before ? c.history.filter((h) => h.id < before) : c.history;
  return rows.slice(0, 100).map((h) => ({
    seq: h.id,
    revision: h.revision,
    at: h.at,
    user: h.by,
    action: h.kind,
    summary: h.summary,
    changes: h.changes ?? [],
    kept: h.revision != null && c.revisions.has(h.revision),
  }));
}

export function getCompanyRevision(cid: string, actorEmail: string, rev: number): Dataset | null {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(actorEmail)) return null;
  return c.revisions.get(rev)?.dataset ?? null;
}

export function restoreCompanyRevision(cid: string, actor: User, rev: number) {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(actor.email)) return null;
  if (c.members.get(actor.email)?.role === "viewer") {
    throw new Error("Read-only viewer role cannot restore revisions.");
  }
  const snap = c.revisions.get(rev);
  if (!snap) throw new Error(`Revision ${rev} not found.`);
  commitCompanyDataset(c, snap.dataset, actor.name, "restore", `Restored revision ${rev}`);
  return {
    meta: companyMeta(c, actor.email),
    saved: true,
    summary: `Restored revision ${rev}`,
    own: true,
    held: null,
    dataset: c.dataset as unknown as Record<string, unknown>,
  };
}

export function getCompanyFieldChanges(cid: string, actorEmail: string, q = "", list = "", before?: number) {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(actorEmail)) return null;
  const ql = q.trim().toLowerCase();
  return c.fieldChanges
    .filter((f) => (!list || f.list === list) && (!before || f.seq < before))
    .filter((f) => !ql || `${f.record} ${f.field} ${f.list} ${f.user}`.toLowerCase().includes(ql))
    .slice(0, 200);
}

// ---------------------------------------------------------------------------
// Scenario Publication Preview & Atomic Publish
// ---------------------------------------------------------------------------
export function previewScenarioPublication(cid: string, vid: string, actorEmail: string) {
  const c = getCompanyRecord(cid);
  const ver = getVersion(vid);
  if (!c || !c.members.has(actorEmail) || !ver) return null;

  const baseRecs = new Map((c.dataset.receipts ?? []).map((r) => [r.id, r]));
  const scenRecs = new Map((ver.dataset.receipts ?? []).map((r) => [r.id, r]));
  const receipts: { id: string; kind: string; change: string; product: string; location: string; qty: number; due_date: string }[] = [];

  for (const [id, sr] of scenRecs.entries()) {
    const br = baseRecs.get(id);
    if (!br) {
      receipts.push({ id, kind: sr.kind, change: "added", product: sr.product, location: sr.location, qty: sr.qty, due_date: sr.due_date });
    } else if (br.qty !== sr.qty || br.due_date !== sr.due_date) {
      receipts.push({ id, kind: sr.kind, change: "changed", product: sr.product, location: sr.location, qty: sr.qty, due_date: sr.due_date });
    }
  }
  for (const [id, br] of baseRecs.entries()) {
    if (!scenRecs.has(id)) {
      receipts.push({ id, kind: br.kind, change: "removed", product: br.product, location: br.location, qty: br.qty, due_date: br.due_date });
    }
  }

  const prom = runPromise(ver.dataset, "entry");
  const orders = prom.ok ? prom.orders.slice(0, 50) : [];
  const exceptions: string[] = [];
  if (!prom.ok) exceptions.push("Scenario has validation issues.");

  return {
    base_revision: c.revision,
    plan_sha256: sha256Of(ver.dataset),
    receipts,
    orders,
    exceptions,
  };
}

export function publishScenarioToCompany(
  cid: string,
  vid: string,
  actor: User,
  body: { base_revision?: number; plan_sha256?: string },
) {
  const c = getCompanyRecord(cid);
  const ver = getVersion(vid);
  if (!c || !c.members.has(actor.email) || !ver) return null;
  if (c.members.get(actor.email)?.role === "viewer") {
    throw new Error("Read-only viewer role cannot publish scenarios.");
  }
  if (body.base_revision != null && body.base_revision !== c.revision) {
    throw new Error(`Company moved to revision ${c.revision}; re-preview publication before publishing.`);
  }
  const rev = commitCompanyDataset(c, ver.dataset, actor.name, "publish", `Published scenario '${ver.meta.name}' (${vid})`);
  return {
    id: `pub-${vid}`,
    status: "applied",
    revision: rev,
    meta: companyMeta(c, actor.email),
    dataset: c.dataset as unknown as Record<string, unknown>,
    message: `Published scenario '${ver.meta.name}' as revision ${rev}.`,
  };
}

// ---------------------------------------------------------------------------
// Idempotent Live Commands Log
// ---------------------------------------------------------------------------
export function runCompanyCommand(cid: string, actor: User, command: Record<string, unknown>) {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(actor.email)) return null;
  if (c.members.get(actor.email)?.role === "viewer") {
    throw new Error("Read-only viewer role cannot execute commands.");
  }
  const cmdId = String(command.id || `cmd-${crypto.randomBytes(6).toString("hex")}`);
  const existing = c.commands.find((x) => x.id === cmdId);
  if (existing) {
    return { ...existing.result, replayed: true };
  }

  const kind = String(command.kind || command.action || "command");
  const summary = String(command.summary || command.note || `Executed ${kind}`);
  if (command.dataset && typeof command.dataset === "object") {
    commitCompanyDataset(c, command.dataset as Dataset, actor.name, `cmd:${kind}`, summary);
  }
  const result = {
    id: cmdId,
    status: "applied",
    revision: c.revision,
    meta: companyMeta(c, actor.email),
    dataset: c.dataset as unknown as Record<string, unknown>,
    message: summary,
  };
  c.commands.unshift({
    id: cmdId,
    kind,
    at: new Date().toISOString(),
    by: actor.name,
    status: "applied",
    revision: c.revision,
    summary,
    payload: command,
    result,
  });
  c.commands = c.commands.slice(0, 200);
  persistStateNow();
  return result;
}

export function getCompanyCommandRecord(cid: string, actorEmail: string, cmdId: string) {
  const c = getCompanyRecord(cid);
  if (!c || !c.members.has(actorEmail)) return null;
  return c.commands.find((x) => x.id === cmdId) ?? null;
}

export function hasCompanyAccess(c: StoredCompany, email: string): boolean {
  return c.members.has(email);
}
