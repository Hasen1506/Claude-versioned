import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AuthConfig,
  CompanyDoc,
  CompanyMeta,
  Cycle,
  CycleSummary,
  Dataset,
  Me,
  Session,
  User,
  VersionDoc,
  VersionMeta,
} from "./types.ts";

interface StoredUser extends User {
  passwordHash: string;
  salt: string;
}

export interface StoredMember {
  user_id: string | null;
  role: "owner" | "planner" | "viewer";
  email: string;
  name: string;
  since: string;
  places: string[];
  families: string[];
  invite_link: string | null;
}

export interface StoredHeldChange {
  id: number;
  at: string;
  by: string;
  by_email: string;
  summary: string;
  status: "pending" | "approved" | "rejected" | "withdrawn";
  decided_by: string;
  decided_at: string;
  note: string;
  dataset: Dataset;
  base_revision: number;
}

export interface StoredFieldChange {
  seq: number;
  revision: number | null;
  at: string;
  user: string;
  list: string;
  record: string;
  field: string;
  old: unknown;
  new: unknown;
}

export interface StoredPortalLink {
  id: string;
  company_id: string;
  supplier: string;
  supplier_name: string;
  prefix: string;
  token_hash: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  last_used: string | null;
  uses: number;
  revoked_at: string | null;
}

export interface StoredApiKey {
  id: string;
  name: string;
  role: "planner" | "viewer";
  prefix: string;
  token_hash: string;
  created_by: string;
  created_at: string;
  last_used: string | null;
  revoked_at: string | null;
}

export interface StoredMessageRow {
  seq: number;
  at: string;
  by: string;
  direction: "in" | "out";
  kind: string;
  message_id: string;
  status: "applied" | "partly" | "refused" | "unchanged" | "duplicate" | "sent" | "preview" | "failed";
  summary: string;
  revision: number | null;
  items: { key: string; status: string; detail: string }[];
}

export interface StoredImportJob {
  id: string;
  name: string;
  kind: string;
  source_type: string;
  source: string;
  header_names: string[];
  format: string;
  day_first: boolean;
  every: string;
  at: string;
  weekday: number;
  enabled: boolean;
  run_as: string;
  mapping: Record<string, unknown>;
  last_run: string | null;
  last_status: string | null;
  next_run: string | null;
}

export interface StoredMailRow {
  seq: number;
  at: string;
  by: string;
  kind: string;
  ref: string;
  to: string[];
  cc: string[];
  subject: string;
  status: "sending" | "sent" | "preview" | "failed" | "unknown";
  error: string;
  attachment: string;
  body?: string;
}

export interface StoredReminderSettings {
  enabled: boolean;
  every: string;
  at: string;
  weekday: number;
  to: string[];
  include_late: boolean;
  include_shortages: boolean;
  include_approvals: boolean;
}

export interface StoredCompanyCommand {
  id: string;
  kind: string;
  at: string;
  by: string;
  status: "applied" | "replayed" | "failed";
  revision: number;
  summary: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface StoredCompany {
  id: string;
  name: string;
  dataset: Dataset;
  revision: number;
  created_at: string;
  updated_at: string;
  updated_by: string;
  approval: boolean;
  two_step: boolean;
  members: Map<string, StoredMember>;
  revisions: Map<number, { dataset: Dataset; at: string; by: string; note: string }>;
  history: {
    id: number;
    at: string;
    by: string;
    kind: string;
    summary: string;
    revision: number | null;
    changes?: { list: string; added: number; changed: number; removed: number }[];
  }[];
  fieldChanges: StoredFieldChange[];
  heldChanges: StoredHeldChange[];
  portalLinks: StoredPortalLink[];
  apiKeys: StoredApiKey[];
  importJobs: StoredImportJob[];
  messages: StoredMessageRow[];
  mailSent: StoredMailRow[];
  reminders: StoredReminderSettings;
  lastReminder: string | null;
  commands: StoredCompanyCommand[];
}

interface StoredVersion {
  meta: VersionMeta;
  dataset: Dataset;
  log: VersionDoc["log"];
}

export interface WorkItemHistoryEntry {
  at: string;
  by: string;
  owner?: string;
  status?: "open" | "acknowledged" | "resolved";
  note?: string;
}

const usersByEmail = new Map<string, StoredUser>();
const sessions = new Map<string, { email: string; csrf: string; expiresAt: string }>();
const companies = new Map<string, StoredCompany>();
const versions = new Map<string, StoredVersion>();
const cycles = new Map<string, Cycle>();
const workItemOverrides = new Map<string, { owner?: string; status?: "open" | "acknowledged" | "resolved"; note?: string }>();
const workItemHistory = new Map<string, WorkItemHistoryEntry[]>();

export function defaultReminderSettings(): StoredReminderSettings {
  return {
    enabled: false,
    every: "weekly",
    at: "08:00",
    weekday: 1,
    to: [],
    include_late: true,
    include_shortages: true,
    include_approvals: true,
  };
}

// ---------------------------------------------------------------------------
// Atomic JSON Disk Persistence (.scp-data/state.json or process.env.SCP_STATE_FILE)
// ---------------------------------------------------------------------------

function stateFilePath(): string {
  return process.env.SCP_STATE_FILE || path.resolve(process.cwd(), ".scp-data", "state.json");
}

function serializeState() {
  return {
    schema: 2,
    users: [...usersByEmail.entries()],
    sessions: [...sessions.entries()],
    companies: [...companies.entries()].map(([id, c]) => [
      id,
      {
        ...c,
        members: [...c.members.entries()],
        revisions: [...c.revisions.entries()],
      },
    ]),
    versions: [...versions.entries()],
    cycles: [...cycles.entries()],
    workItemOverrides: [...workItemOverrides.entries()],
    workItemHistory: [...workItemHistory.entries()],
  };
}

export function persistStateNow(customPath?: string): void {
  if (!customPath && process.env.SCP_DISABLE_PERSIST === "1") return;
  try {
    const file = customPath || stateFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serializeState()), "utf-8");
    fs.renameSync(tmp, file);
  } catch {
    // Non-fatal in read-only or sandboxed environments
  }
}

export function hydrateStateFromDisk(customPath?: string): boolean {
  const file = customPath || stateFilePath();
  if (!fs.existsSync(file)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      users?: [string, StoredUser][];
      sessions?: [string, { email: string; csrf: string; expiresAt: string }][];
      companies?: [
        string,
        Partial<Omit<StoredCompany, "members" | "revisions">> & {
          id: string;
          name: string;
          dataset: Dataset;
          revision: number;
          created_at: string;
          updated_at: string;
          updated_by: string;
          members: [string, Partial<StoredMember> & { role: "owner" | "planner" | "viewer"; email: string; name: string }][];
          revisions: [number, { dataset: Dataset; at: string; by: string; note: string }][];
          history: StoredCompany["history"];
        },
      ][];
      versions?: [string, StoredVersion][];
      cycles?: [string, Cycle][];
      workItemOverrides?: [string, { owner?: string; status?: "open" | "acknowledged" | "resolved"; note?: string }][];
      workItemHistory?: [string, WorkItemHistoryEntry[]][];
    };
    usersByEmail.clear();
    for (const [k, v] of raw.users ?? []) usersByEmail.set(k, v);
    sessions.clear();
    for (const [k, v] of raw.sessions ?? []) sessions.set(k, v);
    companies.clear();
    for (const [k, v] of raw.companies ?? []) {
      const mMap = new Map<string, StoredMember>();
      for (const [em, m] of v.members ?? []) {
        mMap.set(em, {
          user_id: m.user_id ?? null,
          role: m.role,
          email: m.email,
          name: m.name,
          since: m.since ?? v.created_at,
          places: m.places ?? [],
          families: m.families ?? [],
          invite_link: m.invite_link ?? null,
        });
      }
      companies.set(k, {
        id: v.id,
        name: v.name,
        dataset: v.dataset,
        revision: v.revision,
        created_at: v.created_at,
        updated_at: v.updated_at,
        updated_by: v.updated_by,
        approval: v.approval ?? false,
        two_step: v.two_step ?? false,
        members: mMap,
        revisions: new Map(v.revisions ?? []),
        history: v.history ?? [],
        fieldChanges: v.fieldChanges ?? [],
        heldChanges: v.heldChanges ?? [],
        portalLinks: v.portalLinks ?? [],
        apiKeys: v.apiKeys ?? [],
        importJobs: v.importJobs ?? [],
        messages: v.messages ?? [],
        mailSent: v.mailSent ?? [],
        reminders: v.reminders ?? defaultReminderSettings(),
        lastReminder: v.lastReminder ?? null,
        commands: v.commands ?? [],
      });
    }
    versions.clear();
    for (const [k, v] of raw.versions ?? []) versions.set(k, v);
    cycles.clear();
    for (const [k, v] of raw.cycles ?? []) cycles.set(k, v);
    workItemOverrides.clear();
    for (const [k, v] of raw.workItemOverrides ?? []) workItemOverrides.set(k, v);
    workItemHistory.clear();
    for (const [k, v] of raw.workItemHistory ?? []) workItemHistory.set(k, v);
    return true;
  } catch {
    return false;
  }
}

// Hydrate on boot if state exists
if (process.env.SCP_DISABLE_PERSIST !== "1") {
  hydrateStateFromDisk();
}

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 32).toString("hex");
}

function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
}

export function sha256Of(obj: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

export function getAuthConfig(): AuthConfig {
  const signup = (process.env.SCP_SIGNUP as "open" | "invite" | "closed") || "open";
  const requireSignin = ["1", "true", "yes", "on"].includes((process.env.SCP_REQUIRE_SIGNIN || "").toLowerCase());
  return {
    signup,
    require_signin: requireSignin,
    first_account: usersByEmail.size === 0,
    mail: false,
    sso: null,
    password_min: 12,
  };
}

export function createCsrfToken(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function signUp(email: string, name: string, password: string): { session: Session; token: string } {
  const cfg = getAuthConfig();
  if (cfg.signup === "closed" && usersByEmail.size > 0) {
    throw new Error("New account sign-ups are closed. Ask an administrator for an invitation.");
  }
  const norm = email.trim().toLowerCase();
  if (!norm || !norm.includes("@")) throw new Error("Enter a valid e-mail address.");
  if (password.length < 12) throw new Error("Password must be at least 12 characters.");
  if (usersByEmail.has(norm)) throw new Error("An account with that e-mail already exists.");
  const salt = crypto.randomBytes(16).toString("hex");
  const user: StoredUser = {
    id: makeId("usr"),
    email: norm,
    name: name.trim() || norm.split("@")[0],
    verified: true,
    two_step: false,
    passwordHash: hashPassword(password, salt),
    salt,
  };
  usersByEmail.set(norm, user);
  const out = createSessionFor(user);
  persistStateNow();
  return out;
}

export function signIn(email: string, password: string): { session: Session; token: string } {
  const norm = email.trim().toLowerCase();
  const user = usersByEmail.get(norm);
  if (!user) throw new Error("Wrong e-mail or password.");
  const actual = hashPassword(password, user.salt);
  if (!crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(user.passwordHash, "hex"))) {
    throw new Error("Wrong e-mail or password.");
  }
  const out = createSessionFor(user);
  persistStateNow();
  return out;
}

function createSessionFor(user: StoredUser): { session: Session; token: string } {
  const token = crypto.randomBytes(24).toString("hex");
  const csrf = createCsrfToken();
  const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  sessions.set(token, { email: user.email, csrf, expiresAt });
  const pubUser: User = {
    id: user.id,
    email: user.email,
    name: user.name,
    verified: user.verified,
    two_step: user.two_step,
  };
  return {
    token,
    session: {
      token: "",
      user: pubUser,
      expires_at: expiresAt,
      csrf,
      second_step: "",
    },
  };
}

export function getUserFromToken(token: string | null): User | null {
  if (!token) return null;
  const sess = sessions.get(token);
  if (!sess) return null;
  const expMs = sess.expiresAt ? Date.parse(sess.expiresAt) : NaN;
  if (Number.isFinite(expMs) && expMs <= Date.now()) {
    sessions.delete(token);
    persistStateNow();
    return null;
  }
  const u = usersByEmail.get(sess.email);
  if (!u) return null;
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    verified: u.verified,
    two_step: u.two_step,
  };
}

export function updateSessionExpiry(token: string, expiresAtIso: string): boolean {
  const sess = sessions.get(token);
  if (!sess) return false;
  sess.expiresAt = expiresAtIso;
  persistStateNow();
  return true;
}

export function signOut(token: string | null): void {
  if (token) {
    sessions.delete(token);
    persistStateNow();
  }
}

export function getMe(token: string | null): Me | null {
  const user = getUserFromToken(token);
  if (!user) return null;
  return {
    user,
    companies: listCompanies(user.email),
    invites: [],
  };
}

export function companyMeta(c: StoredCompany, email: string): CompanyMeta {
  const member = c.members.get(email);
  const size = Buffer.byteLength(JSON.stringify(c.dataset), "utf-8");
  const pendingCount = c.heldChanges.filter((h) => h.status === "pending").length;
  return {
    id: c.id,
    name: c.name,
    role: member?.role ?? "owner",
    revision: c.revision,
    created_at: c.created_at,
    updated_at: c.updated_at,
    updated_by: c.updated_by,
    size,
    approval: c.approval,
    pending: pendingCount,
    places: member?.places ?? [],
    families: member?.families ?? [],
    two_step: c.two_step,
    needs_two_step: false,
  };
}

export function getCompanyRecord(id: string): StoredCompany | null {
  return companies.get(id) ?? null;
}

export function getAllCompanies(): StoredCompany[] {
  return [...companies.values()];
}

export function getUserByEmail(email: string): StoredUser | null {
  return usersByEmail.get(email.trim().toLowerCase()) ?? null;
}

export function changeUserPassword(email: string, oldPassword: string, newPassword: string): void {
  const norm = email.trim().toLowerCase();
  const u = usersByEmail.get(norm);
  if (!u) throw new Error("Account not found.");
  const actual = hashPassword(oldPassword, u.salt);
  if (!crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(u.passwordHash, "hex"))) {
    throw new Error("Current password is wrong.");
  }
  if (newPassword.length < 12) throw new Error("New password must be at least 12 characters.");
  const salt = crypto.randomBytes(16).toString("hex");
  u.salt = salt;
  u.passwordHash = hashPassword(newPassword, salt);
  persistStateNow();
}

export function changeUserEmail(email: string, password: string, nextEmail: string): User {
  const norm = email.trim().toLowerCase();
  const next = nextEmail.trim().toLowerCase();
  if (!next || !next.includes("@")) throw new Error("Enter a valid e-mail address.");
  const u = usersByEmail.get(norm);
  if (!u) throw new Error("Account not found.");
  const actual = hashPassword(password, u.salt);
  if (!crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(u.passwordHash, "hex"))) {
    throw new Error("Current password is wrong.");
  }
  if (next !== norm && usersByEmail.has(next)) throw new Error("That e-mail address is already in use.");
  usersByEmail.delete(norm);
  u.email = next;
  usersByEmail.set(next, u);
  for (const s of sessions.values()) {
    if (s.email === norm) s.email = next;
  }
  for (const c of companies.values()) {
    const m = c.members.get(norm);
    if (m) {
      c.members.delete(norm);
      m.email = next;
      c.members.set(next, m);
    }
  }
  persistStateNow();
  return { id: u.id, email: u.email, name: u.name, verified: u.verified, two_step: u.two_step };
}

export function setUserTwoStep(email: string, enabled: boolean): void {
  const u = usersByEmail.get(email.trim().toLowerCase());
  if (!u) throw new Error("Account not found.");
  u.two_step = enabled;
  persistStateNow();
}

export function deleteUserAccount(email: string, token: string | null): { deleted_companies: string[] } {
  const norm = email.trim().toLowerCase();
  const deletedCompanies: string[] = [];
  for (const [cid, c] of companies.entries()) {
    if (c.members.has(norm)) {
      c.members.delete(norm);
      if (c.members.size === 0) {
        companies.delete(cid);
        deletedCompanies.push(cid);
      }
    }
  }
  usersByEmail.delete(norm);
  if (token) sessions.delete(token);
  persistStateNow();
  return { deleted_companies: deletedCompanies };
}

const AUDITED_LISTS = [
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
  "events",
] as const;

export function recordKeyOf(list: string, rec: Record<string, unknown>, idx: number): string {
  if (typeof rec.id === "string" && rec.id) return rec.id;
  if (list === "location_products") return `${String(rec.location ?? "")}|${String(rec.product ?? "")}`;
  if (list === "overrides" || list === "history") {
    return `${String(rec.location ?? "")}|${String(rec.product ?? "")}|${String(rec.date ?? idx)}`;
  }
  if (list === "boms") return `${String(rec.parent ?? "")}|${String(rec.component ?? idx)}`;
  return `${list}#${idx}`;
}

export function computeDatasetDiff(
  prev: Dataset,
  next: Dataset,
  revision: number,
  userName: string,
  at: string,
  startSeq: number,
): {
  listChanges: { list: string; added: number; changed: number; removed: number }[];
  fieldChanges: StoredFieldChange[];
} {
  const listChanges: { list: string; added: number; changed: number; removed: number }[] = [];
  const fieldChanges: StoredFieldChange[] = [];
  let seq = startSeq;

  // Settings diff
  const pSet = (prev.settings ?? {}) as Record<string, unknown>;
  const nSet = (next.settings ?? {}) as Record<string, unknown>;
  let setChanged = 0;
  for (const k of new Set([...Object.keys(pSet), ...Object.keys(nSet)])) {
    if (JSON.stringify(pSet[k]) !== JSON.stringify(nSet[k])) {
      setChanged++;
      fieldChanges.push({
        seq: ++seq,
        revision,
        at,
        user: userName,
        list: "settings",
        record: "settings",
        field: k,
        old: pSet[k] ?? null,
        new: nSet[k] ?? null,
      });
    }
  }
  if (setChanged > 0) listChanges.push({ list: "settings", added: 0, changed: setChanged, removed: 0 });

  for (const list of AUDITED_LISTS) {
    const pArr = ((prev as unknown as Record<string, unknown>)[list] as Record<string, unknown>[] | undefined) ?? [];
    const nArr = ((next as unknown as Record<string, unknown>)[list] as Record<string, unknown>[] | undefined) ?? [];
    const pMap = new Map<string, Record<string, unknown>>();
    const nMap = new Map<string, Record<string, unknown>>();
    pArr.forEach((r, i) => pMap.set(recordKeyOf(list, r, i), r));
    nArr.forEach((r, i) => nMap.set(recordKeyOf(list, r, i), r));

    let added = 0;
    let changed = 0;
    let removed = 0;

    for (const [k, nr] of nMap.entries()) {
      const pr = pMap.get(k);
      if (!pr) {
        added++;
        if (fieldChanges.length < 400) {
          fieldChanges.push({ seq: ++seq, revision, at, user: userName, list, record: k, field: "(added)", old: null, new: nr });
        }
      } else if (JSON.stringify(pr) !== JSON.stringify(nr)) {
        changed++;
        for (const fk of new Set([...Object.keys(pr), ...Object.keys(nr)])) {
          if (JSON.stringify(pr[fk]) !== JSON.stringify(nr[fk]) && fieldChanges.length < 400) {
            fieldChanges.push({
              seq: ++seq,
              revision,
              at,
              user: userName,
              list,
              record: k,
              field: fk,
              old: pr[fk] ?? null,
              new: nr[fk] ?? null,
            });
          }
        }
      }
    }
    for (const [k, pr] of pMap.entries()) {
      if (!nMap.has(k)) {
        removed++;
        if (fieldChanges.length < 400) {
          fieldChanges.push({ seq: ++seq, revision, at, user: userName, list, record: k, field: "(removed)", old: pr, new: null });
        }
      }
    }
    if (added || changed || removed) listChanges.push({ list, added, changed, removed });
  }
  return { listChanges, fieldChanges };
}

export function commitCompanyDataset(
  c: StoredCompany,
  dataset: Dataset,
  actorName: string,
  action: string,
  summary: string,
): number {
  const now = new Date().toISOString();
  const prev = c.dataset;
  const nextRev = c.revision + 1;
  const startSeq = c.fieldChanges.length > 0 ? c.fieldChanges[0].seq : 0;
  const { listChanges, fieldChanges } = computeDatasetDiff(prev, dataset, nextRev, actorName, now, startSeq);

  c.revision = nextRev;
  c.dataset = JSON.parse(JSON.stringify(dataset)) as Dataset;
  c.name = c.dataset.settings?.company_name || c.name;
  c.updated_at = now;
  c.updated_by = actorName;
  c.revisions.set(c.revision, { dataset: JSON.parse(JSON.stringify(dataset)) as Dataset, at: now, by: actorName, note: summary });
  // Bound retained revision snapshots to latest 50 so disk/memory stays bounded in production
  const MAX_REVISIONS = 50;
  if (c.revisions.size > MAX_REVISIONS) {
    const sortedKeys = [...c.revisions.keys()].sort((a, b) => a - b);
    for (const oldKey of sortedKeys.slice(0, c.revisions.size - MAX_REVISIONS)) {
      c.revisions.delete(oldKey);
    }
  }
  c.history.unshift({
    id: (c.history[0]?.id ?? 0) + 1,
    at: now,
    by: actorName,
    kind: action,
    summary: summary || action,
    revision: c.revision,
    changes: listChanges,
  });
  if (c.history.length > 500) c.history = c.history.slice(0, 500);
  if (fieldChanges.length) {
    c.fieldChanges = [...fieldChanges.reverse(), ...c.fieldChanges].slice(0, 2000);
  }
  persistStateNow();
  return c.revision;
}

export function listCompanies(email: string): CompanyMeta[] {
  const out: CompanyMeta[] = [];
  for (const c of companies.values()) {
    if (c.members.has(email)) out.push(companyMeta(c, email));
  }
  return out;
}

export function createCompany(user: User, dataset: Dataset, note = "created"): CompanyMeta {
  const id = makeId("co");
  const now = new Date().toISOString();
  const cloned = JSON.parse(JSON.stringify(dataset)) as Dataset;
  const c: StoredCompany = {
    id,
    name: cloned.settings?.company_name || "Untitled company",
    dataset: cloned,
    revision: 1,
    created_at: now,
    updated_at: now,
    updated_by: user.name,
    approval: false,
    two_step: false,
    members: new Map([
      [
        user.email,
        {
          user_id: user.id,
          role: "owner",
          email: user.email,
          name: user.name,
          since: now,
          places: [],
          families: [],
          invite_link: null,
        },
      ],
    ]),
    revisions: new Map([[1, { dataset: JSON.parse(JSON.stringify(cloned)) as Dataset, at: now, by: user.name, note }]]),
    history: [{ id: 1, at: now, by: user.name, kind: "create", summary: note || "created", revision: 1, changes: [] }],
    fieldChanges: [],
    heldChanges: [],
    portalLinks: [],
    apiKeys: [],
    importJobs: [],
    messages: [],
    mailSent: [],
    reminders: defaultReminderSettings(),
    lastReminder: null,
    commands: [],
  };
  companies.set(id, c);
  persistStateNow();
  return companyMeta(c, user.email);
}

export function getCompanyDoc(id: string, email: string): CompanyDoc | null {
  const c = companies.get(id);
  if (!c || !c.members.has(email)) return null;
  return {
    meta: companyMeta(c, email),
    dataset: c.dataset as unknown as Record<string, unknown>,
  };
}

export function saveCompany(id: string, user: User, dataset: Dataset, baseRevision: number, note = "") {
  const c = companies.get(id);
  if (!c || !c.members.has(user.email)) return null;
  const member = c.members.get(user.email);
  if (member?.role === "viewer") {
    return { conflict: true as const, revision: c.revision, updated_by: "Read-only viewer role", updated_at: c.updated_at };
  }
  if (baseRevision !== c.revision) {
    return { conflict: true as const, revision: c.revision, updated_by: c.updated_by, updated_at: c.updated_at };
  }
  // 4-eyes approval workflow: non-owner planners queue changes as held when approval is enabled
  if (c.approval && member?.role !== "owner") {
    const now = new Date().toISOString();
    const heldId = c.heldChanges.reduce((m, h) => Math.max(m, h.id), 0) + 1;
    const held: StoredHeldChange = {
      id: heldId,
      at: now,
      by: user.name,
      by_email: user.email,
      summary: note || "Proposed plan edit (pending owner approval)",
      status: "pending",
      decided_by: "",
      decided_at: "",
      note: "",
      dataset: JSON.parse(JSON.stringify(dataset)) as Dataset,
      base_revision: baseRevision,
    };
    c.heldChanges.unshift(held);
    persistStateNow();
    return {
      conflict: false as const,
      report: {
        meta: companyMeta(c, user.email),
        saved: false,
        summary: "Held for owner approval",
        own: true,
        held: {
          id: held.id,
          at: held.at,
          by: held.by,
          by_me: true,
          summary: held.summary,
          status: held.status,
          decided_by: held.decided_by,
          decided_at: held.decided_at,
          note: held.note,
        },
        dataset: null,
      },
    };
  }

  commitCompanyDataset(c, dataset, user.name, "save", note || "saved");
  return {
    conflict: false as const,
    report: {
      meta: companyMeta(c, user.email),
      saved: true,
      summary: note || "Saved",
      own: true,
      held: null,
      dataset: null,
    },
  };
}

export function deleteCompany(id: string, email: string): boolean {
  const c = companies.get(id);
  if (!c || c.members.get(email)?.role !== "owner") return false;
  companies.delete(id);
  persistStateNow();
  return true;
}

export function listVersions(): VersionMeta[] {
  return [...versions.values()].map((v) => v.meta).sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function getVersion(id: string): VersionDoc | null {
  const v = versions.get(id);
  if (!v) return null;
  return { meta: v.meta, dataset: v.dataset, log: v.log };
}

export function saveBaseVersion(dataset: Dataset, name: string, note = ""): VersionMeta {
  const id = makeId("v");
  const now = new Date().toISOString();
  const meta: VersionMeta = {
    id,
    name: name || "Base plan",
    kind: "base",
    status: "active",
    parent_id: null,
    company: dataset.settings?.company_name ?? "",
    planning_start: dataset.settings?.planning_start ?? now.slice(0, 10),
    created_at: now,
    updated_at: now,
    note,
    sha256: sha256Of(dataset),
    size: Buffer.byteLength(JSON.stringify(dataset), "utf-8"),
  };
  versions.set(id, { meta, dataset, log: [] });
  persistStateNow();
  return meta;
}

export function branchVersion(parentId: string, name: string, note = ""): VersionMeta | null {
  const parent = versions.get(parentId);
  if (!parent) return null;
  const id = makeId("sc");
  const now = new Date().toISOString();
  const dsCopy = JSON.parse(JSON.stringify(parent.dataset)) as Dataset;
  const meta: VersionMeta = {
    id,
    name: name || "Scenario",
    kind: "scenario",
    status: "active",
    parent_id: parentId,
    company: dsCopy.settings?.company_name ?? "",
    planning_start: dsCopy.settings?.planning_start ?? now.slice(0, 10),
    created_at: now,
    updated_at: now,
    note,
    sha256: sha256Of(dsCopy),
    size: Buffer.byteLength(JSON.stringify(dsCopy), "utf-8"),
  };
  versions.set(id, { meta, dataset: dsCopy, log: [] });
  persistStateNow();
  return meta;
}

export function updateScenarioVersion(id: string, dataset: Dataset): VersionMeta | null {
  const v = versions.get(id);
  if (!v || v.meta.kind !== "scenario") return null;
  v.dataset = dataset;
  v.meta.updated_at = new Date().toISOString();
  v.meta.sha256 = sha256Of(dataset);
  v.meta.size = Buffer.byteLength(JSON.stringify(dataset), "utf-8");
  persistStateNow();
  return v.meta;
}

export function discardVersion(id: string): VersionMeta | null {
  const v = versions.get(id);
  if (!v) return null;
  v.meta.status = "discarded";
  v.meta.updated_at = new Date().toISOString();
  persistStateNow();
  return v.meta;
}

export function promoteVersion(id: string): VersionMeta | null {
  const v = versions.get(id);
  if (!v) return null;
  const base = saveBaseVersion(JSON.parse(JSON.stringify(v.dataset)) as Dataset, v.meta.name, `Promoted from ${v.meta.name}`);
  v.meta.status = "promoted";
  persistStateNow();
  return base;
}

export function getWorkItemOverride(id: string) {
  return workItemOverrides.get(id);
}

export function getWorkItemHistory(id: string): WorkItemHistoryEntry[] {
  return workItemHistory.get(id) ?? [];
}

export function setWorkItemOverride(
  id: string,
  patch: { owner?: string; status?: "open" | "acknowledged" | "resolved"; note?: string },
  actor = "Planner",
) {
  const prev = workItemOverrides.get(id) ?? {};
  const next = { ...prev, ...patch };
  workItemOverrides.set(id, next);
  const hist = workItemHistory.get(id) ?? [];
  hist.unshift({
    at: new Date().toISOString(),
    by: actor,
    owner: patch.owner,
    status: patch.status,
    note: patch.note,
  });
  workItemHistory.set(id, hist);
  persistStateNow();
  return next;
}

const CYCLE_STEPS: { step: string; label: string }[] = [
  { step: "data", label: "Data gathering" },
  { step: "demand", label: "Demand review" },
  { step: "supply", label: "Supply review" },
  { step: "pre", label: "Pre-S&OP" },
  { step: "exec", label: "Executive S&OP" },
];

function syncCycleStatus(c: Cycle): void {
  const nextStep = c.steps.find((s) => s.status !== "signed")?.step ?? null;
  c.next = nextStep;
  c.status = nextStep ? "open" : "closed";
}

export function listCycles(): CycleSummary[] {
  return [...cycles.values()]
    .sort((a, b) => b.month.localeCompare(a.month) || b.created_at.localeCompare(a.created_at))
    .map((c) => {
      syncCycleStatus(c);
      const signed = c.steps.filter((s) => s.status === "signed").length;
      return {
        id: c.id,
        month: c.month,
        status: c.status,
        next: c.next,
        signed,
      };
    });
}

export function createCycle(month: string, actor = "Planner"): Cycle {
  const id = makeId("cyc");
  const now = new Date().toISOString();
  const m = month || now.slice(0, 7);
  const c: Cycle = {
    id,
    month: m,
    status: "open",
    created_at: now,
    created_by: actor,
    next: "data",
    steps: CYCLE_STEPS.map(({ step, label }) => ({
      step,
      label,
      owner: "",
      status: "open",
      signed_at: null,
      signed_by: "",
      note: "",
      version_id: null,
      figures: null,
    })),
    log: [{ at: now, actor, action: "started", detail: `Opened ${m} S&OP cycle` }],
  };
  cycles.set(id, c);
  persistStateNow();
  return c;
}

export function getCycle(id: string): Cycle | null {
  const c = cycles.get(id);
  if (!c) return null;
  syncCycleStatus(c);
  return c;
}

export function setCycleStepOwner(id: string, stepKey: string, owner: string, actor = "Planner"): Cycle | null {
  const c = cycles.get(id);
  if (!c) return null;
  const st = c.steps.find((s) => s.step === stepKey);
  if (!st) throw new Error(`Unknown cycle step '${stepKey}'.`);
  const cleanOwner = owner.trim();
  st.owner = cleanOwner;
  c.log.unshift({
    at: new Date().toISOString(),
    actor,
    action: "owner",
    detail: cleanOwner ? `${st.label} assigned to ${cleanOwner}` : `${st.label} unassigned`,
  });
  persistStateNow();
  return c;
}

export function signCycleStep(
  id: string,
  stepKey: string,
  dataset: Dataset,
  figures: NonNullable<Cycle["steps"][number]["figures"]>,
  note: string,
  actor = "Planner",
): Cycle | null {
  const c = cycles.get(id);
  if (!c) return null;
  syncCycleStatus(c);
  const st = c.steps.find((s) => s.step === stepKey);
  if (!st) throw new Error(`Unknown cycle step '${stepKey}'.`);
  if (c.next !== stepKey) {
    const waiting = c.steps.find((x) => x.step === c.next)?.label ?? "the previous step";
    throw new Error(`${waiting} must be signed off before ${st.label}.`);
  }
  if (stepKey === "data" && (figures.blocking ?? 0) > 0) {
    throw new Error(`Fix ${figures.blocking} blocking readiness issue(s) before signing off Data gathering.`);
  }
  const cleanNote = note.trim();
  if ((stepKey === "pre" || stepKey === "exec") && !cleanNote) {
    throw new Error(`Record what was decided before signing off ${st.label}.`);
  }

  const now = new Date().toISOString();
  const ver = saveBaseVersion(
    JSON.parse(JSON.stringify(dataset)) as Dataset,
    `S&OP ${c.month} · ${st.label}`,
    cleanNote || `Signed off ${st.label} for ${c.month}`,
  );
  st.status = "signed";
  st.signed_at = now;
  st.signed_by = st.owner || actor;
  st.note = cleanNote;
  st.version_id = ver.id;
  st.figures = figures;
  syncCycleStatus(c);
  c.log.unshift({
    at: now,
    actor: st.signed_by,
    action: "signed",
    detail: `${st.label} (version ${ver.id})${cleanNote ? ` — ${cleanNote}` : ""}`,
  });
  persistStateNow();
  return c;
}

export function reopenCycleStep(id: string, stepKey: string, reason: string, actor = "Planner"): Cycle | null {
  const c = cycles.get(id);
  if (!c) return null;
  const idx = c.steps.findIndex((s) => s.step === stepKey);
  if (idx < 0) throw new Error(`Unknown cycle step '${stepKey}'.`);
  const cleanReason = reason.trim();
  if (!cleanReason) throw new Error("State why this step is being reopened.");

  const reopenedLabels: string[] = [];
  for (let i = idx; i < c.steps.length; i++) {
    const s = c.steps[i];
    if (s.status === "signed") {
      s.status = "open";
      s.signed_at = null;
      reopenedLabels.push(s.label);
    }
  }
  syncCycleStatus(c);
  c.log.unshift({
    at: new Date().toISOString(),
    actor,
    action: "reopened",
    detail: `${reopenedLabels.join(", ") || c.steps[idx].label}: ${cleanReason}`,
  });
  persistStateNow();
  return c;
}

export function dropCycle(id: string): CycleSummary[] {
  cycles.delete(id);
  persistStateNow();
  return listCycles();
}

