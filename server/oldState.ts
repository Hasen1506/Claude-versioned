/**
 * Once, on the first start after the update: everything the server kept in one `state.json` moves into the data folder.
 * The old file is only read. Loaded before accounts and companies are, so they start with what was moved.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { files, dataDir } from "./files.ts";
import { changedRecords, summarise, type Doc } from "./company/rights.ts";

type Row = Record<string, unknown>;
interface Old {
  users?: [string, Row][];
  companies?: [string, Row & { members?: [string, Row][]; revisions?: [number, Row][] }][];
  versions?: [string, { meta: Row; dataset: Row; log: unknown[] }][];
  cycles?: [string, Row][];
  towerItems?: [string, [string, Row][]][];
}
const s = (x: unknown) => (typeof x === "string" ? x : "");
const rows = (x: unknown): Row[] => (Array.isArray(x) ? x as Row[] : []);

export function moveOldState(file: string, to = files, say = console.log): boolean {
  if (to.read("accounts.json") || !fs.existsSync(file)) return false;
  let old: Old;
  try { old = JSON.parse(fs.readFileSync(file, "utf-8")) as Old; } catch {
    throw new Error(`${file} is damaged. The server did not start, so nothing is lost: put back a backup of that file, or move it away to start empty.`);
  }
  const idOf = new Map((old.users ?? []).map(([email, u]) => [email, s(u.id)]));
  const users = (old.users ?? []).map(([email, u]) => ({ id: s(u.id), email, name: s(u.name) || email, passwordHash: s(u.passwordHash), salt: s(u.salt), created_at: s(u.created_at) || new Date().toISOString(), totp: null, pending: null, recovery: [] }));
  const names = new Map<string, string>();
  const list = old.companies ?? [];
  const spaces = new Map<string, { versions: { meta: Row; log: unknown[] }[]; cycles: Row[] }>();
  const spaceOf = (id: string) => spaces.get(id) ?? spaces.set(id, { versions: [], cycles: [] }).get(id)!;

  for (const [id, c] of list) {
    names.set(id, s(((c.dataset as Row | undefined)?.settings as Row | undefined)?.company_name) || s(c.name));
    const members = (c.members ?? []).map(([, m]) => m), at = s(c.updated_at), dir = `companies/${id}`, saves: Row = {};
    const lists = (m: Row) => ({ places: (m.places as string[]) ?? [], families: (m.families as string[]) ?? [] });
    for (const [rev, r] of [...(c.revisions ?? []), [c.revision as number, { dataset: c.dataset, at, by: c.updated_by, note: "" }] as [number, Row]]) {
      if (saves[rev] && rev !== c.revision) continue;
      saves[rev] = { at: s(r.at), by: s(r.by), by_id: "", client: "", note: s(r.note) };
      to.write(`${dir}/rev/${rev}.json.gz`, zlib.gzipSync(JSON.stringify(rev === c.revision ? c.dataset : r.dataset)));
    }
    const history = rows(c.history).map((h, i) => ({ seq: Number(h.id) || i + 1, at: h.at, revision: h.revision ?? null, user: s(h.by), user_id: "", action: s(h.kind), summary: s(h.summary), changes: h.changes ?? [] })).sort((a, b) => a.seq - b.seq);
    const changes = rows(c.fieldChanges).map((f) => ({ ...f, user_id: "" } as Row)).sort((a, b) => Number(a.seq) - Number(b.seq));
    to.write(`${dir}/history.ndjson`, history.map((x) => `${JSON.stringify(x)}\n`).join(""));
    to.write(`${dir}/changes.ndjson`, changes.map((x) => `${JSON.stringify(x)}\n`).join(""));
    const heldBase = new Map((c.revisions ?? []).map(([rev, r]) => [rev, r.dataset as Doc]));
    const held = rows(c.heldChanges).map((h) => {
      const base = heldBase.get(Number(h.base_revision)), change = base && h.dataset ? changedRecords(base, h.dataset as Doc) : [];
      const lost = h.status === "pending" && !change.length;
      return { id: h.id, at: h.at, by: h.by, by_id: idOf.get(s(h.by_email)) ?? "", summary: change.length ? summarise(change).summary : s(h.summary), status: lost ? "rejected" : h.status, decided_by: s(h.decided_by), decided_at: s(h.decided_at),
        note: lost ? "The data it was made on is no longer kept. Make the change again." : s(h.note), change };
    });
    to.write(`${dir}/company.json`, JSON.stringify({
      id, dataset: c.dataset, revision: c.revision, created_at: c.created_at, updated_at: at, updated_by: s(c.updated_by), approval: !!c.approval, two_step: false,
      members: members.filter((m) => m.user_id || idOf.has(s(m.email))).map((m) => ({ user_id: s(m.user_id) || idOf.get(s(m.email)), email: m.email, name: m.name, role: m.role, since: s(m.since) || c.created_at, ...lists(m) })),
      invites: members.filter((m) => !m.user_id && !idOf.has(s(m.email))).map((m) => ({ email: m.email, role: m.role, ...lists(m), at: s(m.since), by: "", token_hash: "", expires_at: new Date(0).toISOString() })),
      saves, seq: { history: history.at(-1)?.seq ?? 0, change: Number(changes.at(-1)?.seq ?? 0) }, held,
      portalLinks: rows(c.portalLinks).map(({ company_id: _company, ...l }) => l), apiKeys: rows(c.apiKeys),
      importJobs: rows(c.importJobs).filter((j) => j.source_type === "url" || j.source_type === "api").map((j) => ({ id: j.id, name: j.name, kind: j.kind, source_type: j.source_type, source: j.source, headers: {}, format: j.format === "json" ? "json" : "csv",
        day_first: !!j.day_first, every: ["hour", "day", "week"].includes(s(j.every)) ? j.every : "day", at: s(j.at) || "06:00", weekday: Number(j.weekday) || 0, enabled: false, mapping: null, run_as: "", since: null, last_run: null, last_status: "",
        last_summary: "Moved from the old server. Check its columns and headers, then turn it on.", next_run: null })),
      messages: rows(c.messages).map((m) => ({ ...m, status: m.status === "preview" ? "unchanged" : m.status, source: "", sample: "", dry_run: m.status === "preview", items: rows(m.items).map((i) => ({ ref: s(i.key), status: i.status, message: s(i.detail), id: null })) })),
      commands: [],
    }));
  }
  // versions and cycles belonged to nobody; they go to the one company they can only have come from
  const owner = (name: string) => { const fits = list.length === 1 ? [list[0][0]] : [...names].filter(([, n]) => n && n === name).map(([id]) => id); return fits.length === 1 ? fits[0] : null; };
  let left = 0;
  for (const [vid, v] of old.versions ?? []) {
    const id = owner(s(v.meta.company));
    if (!id) { left++; continue; }
    spaceOf(id).versions.push({ meta: v.meta, log: v.log ?? [] });
    to.write(`companies/${id}/versions/${vid}.json.gz`, zlib.gzipSync(JSON.stringify(v.dataset)));
  }
  for (const [, cycle] of old.cycles ?? []) { const id = owner(""); if (id) spaceOf(id).cycles.push(cycle); else left++; }
  for (const [id, kept] of spaces) to.write(`companies/${id}/workspace.json`, JSON.stringify({ seq: kept.versions.length, ...kept }));
  for (const [scope, items] of old.towerItems ?? []) {
    const [kind, key] = [scope.slice(0, scope.indexOf(":")), scope.slice(scope.indexOf(":") + 1)];
    if (/^[\w-]+$/.test(key) && (kind === "company" || kind === "browser")) to.write(`${kind === "company" ? "companies" : "browsers"}/${key}/tower.json`, JSON.stringify(items.map(([, r]) => r)));
  }
  // what makes the moved data count comes last, so a move cut short starts again
  for (const [id] of list) to.write(`companies/${id}.json`, JSON.stringify({ id }));
  to.write("accounts.json", JSON.stringify({ users, sessions: {}, resets: {} }));
  say(`Moved ${users.length} accounts and ${list.length} companies from ${file} to ${dataDir()}. Everyone signs in again.${left ? ` ${left} saved plans or cycles belong to no company; they stay in the old file.` : ""}`);
  return true;
}

if (process.env.SCP_DISABLE_PERSIST !== "1") moveOldState(process.env.SCP_STATE_FILE || path.join(dataDir(), "state.json"));
