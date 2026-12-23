/**
 * Accounts and sign-in: passwords (scrypt), sessions (kept as hashes), two-step sign-in, reset links, and a limit on
 * wrong tries. This server sends no mail, so an address is never "confirmed" and a reset link comes from an owner.
 */
import "./oldState.ts";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { files, passingOnly, readJson, storageTrouble } from "./files.ts";
import { Refused } from "./refused.ts";
import { appLink } from "./address.ts";
import { newTotpSecret, totpMatch } from "./totp.ts";
import type { AuthConfig, Session, User } from "./types.ts";
import * as companies from "./company/records.ts";
import { hashSecret, newId } from "./company/records.ts";

interface Account {
  id: string; email: string; name: string; passwordHash: string; salt: string; created_at: string;
  totp: { secret: string; last: number } | null;
  pending: string | null;             // the key shown while two-step sign-in is being turned on
  recovery: string[];                 // hashes of the codes left
}
interface Kept {
  users: Account[];
  sessions: Record<string, { user_id: string; csrf: string; expires_at: string }>;
  resets: Record<string, { user_id: string; expires_at: string }>;
}

const FILE = "accounts.json";
const DAYS = 30;
export const PASSWORD_MIN = 12;
let kept: Kept = readJson<Kept>(FILE) ?? { users: [], sessions: {}, resets: {} };
const tickets = new Map<string, { user_id: string; expires: number }>();
const scrypt = promisify<string, string, number, Buffer>(crypto.scrypt);

/** Make a change and keep it; when it cannot be kept, nothing changed. */
function keep<T>(change: (k: Kept) => T): T {
  const next = structuredClone(kept);
  const out = change(next);
  const now = Date.now();
  for (const [k, s] of Object.entries(next.sessions)) if (Date.parse(s.expires_at) <= now) delete next.sessions[k];
  for (const [k, r] of Object.entries(next.resets)) if (Date.parse(r.expires_at) <= now) delete next.resets[k];
  files.write(FILE, JSON.stringify(next));
  kept = next;
  return out;
}
const account = (k: Kept, id: string) => {
  const u = k.users.find((x) => x.id === id);
  if (!u) throw new Refused("Sign in first.", 401);
  return u;
};
const byEmail = (email: string) => kept.users.find((u) => u.email === email.trim().toLowerCase()) ?? null;
const publicUser = (u: Account): User => ({ id: u.id, email: u.email, name: u.name, verified: false, two_step: u.totp !== null });
export const userById = (id: string): User | null => { const u = kept.users.find((x) => x.id === id); return u ? publicUser(u) : null; };

// ---- wrong tries --------------------------------------------------------------------------------------------------
const tries = new Map<string, number[]>();
const WINDOW = 15 * 60_000;
function limited(key: string, most: number, window = WINDOW): boolean {
  const recent = (tries.get(key) ?? []).filter((t) => t > Date.now() - window);
  if (recent.length) tries.set(key, recent); else tries.delete(key);
  return recent.length >= most;
}
const note = (key: string) => { tries.set(key, [...(tries.get(key) ?? []), Date.now()]); };
setInterval(() => { for (const k of tries.keys()) limited(k, 1); }, WINDOW).unref();

async function guarded<T>(email: string, ip: string, attempt: () => Promise<T>): Promise<T> {
  const who = email.trim().toLowerCase();
  if (limited(`${who} ${ip}`, 10) || limited(who, 50) || limited(ip, 100)) {
    throw new Refused("Too many wrong tries. Wait 15 minutes, then try again.", 429);
  }
  try {
    const out = await attempt();
    tries.delete(`${who} ${ip}`);
    return out;
  } catch (e) {
    if (e instanceof Refused && e.status === 401 && !e.extra.two_step) for (const k of [`${who} ${ip}`, who, ip]) note(k);
    throw e;
  }
}

// ---- passwords ------------------------------------------------------------------------------------------------------
const hash = async (password: string, salt: string) => (await scrypt(password, salt, 64)).toString("hex");
async function passwordFits(u: Account | null, password: string): Promise<boolean> {
  // the same work for an unknown address, so the time taken does not say which addresses have accounts
  const got = await hash(password, u?.salt ?? "none");
  // accounts made before keep the first half of the same hash
  return u !== null && u.passwordHash.length >= 64 && crypto.timingSafeEqual(Buffer.from(got.slice(0, u.passwordHash.length)), Buffer.from(u.passwordHash));
}
function goodPassword(password: string) {
  if (password.length < PASSWORD_MIN) throw new Refused(`A password has at least ${PASSWORD_MIN} characters.`, 422);
  if (password.length > 500) throw new Refused("That password is too long.", 422);
}
function goodEmail(email: string): string {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 254) throw new Refused("That does not look like an e-mail address.", 422);
  return e;
}

/** Use up the app's code or a recovery code. */
function useCode(u: Account, code: string): boolean {
  if (!u.totp) return true;
  const clean = code.replace(/\s/g, "");
  if (/^\d{6}$/.test(clean)) {
    const step = totpMatch(u.totp.secret, clean, u.totp.last);
    if (step === null) return false;
    u.totp.last = step;
    return true;
  }
  const i = u.recovery.indexOf(hashSecret(clean.toUpperCase()));
  if (i < 0) return false;
  u.recovery.splice(i, 1);
  return true;
}

/** The password (and code) again, before something that cannot be taken back lightly. */
export async function confirm(user: User, ip: string, password: string, code: string): Promise<void> {
  await guarded(user.email, ip, async () => {
    const u = account(kept, user.id);
    if (!(await passwordFits(u, password))) throw new Refused("That is not your password.", 401);
    if (u.totp) keep((k) => { if (!useCode(account(k, user.id), code)) throw new Refused("Enter the code your app shows now, or a recovery code.", 401, code ? {} : { two_step: true }); });
  });
}

// ---- sessions -------------------------------------------------------------------------------------------------------
export interface SignedIn { session: Session; token: string | null }
function open(k: Kept, u: Account): SignedIn {
  const token = crypto.randomBytes(32).toString("base64url"), csrf = crypto.randomBytes(16).toString("hex");
  const expires_at = new Date(Date.now() + DAYS * 86_400_000).toISOString();
  k.sessions[hashSecret(token)] = { user_id: u.id, csrf, expires_at };
  return { token, session: { token: "", user: publicUser(u), expires_at, csrf, second_step: "" } };
}
const endSessions = (k: Kept, id: string) => { for (const [key, s] of Object.entries(k.sessions)) if (s.user_id === id) delete k.sessions[key]; };

export function sessionOf(token: string | null): { user: User; csrf: string } | null {
  const s = token ? kept.sessions[hashSecret(token)] : undefined;
  const user = s && Date.parse(s.expires_at) > Date.now() ? userById(s.user_id) : null;
  return user ? { user, csrf: s!.csrf } : null;
}
/** Swap a session for a fresh one. */
export const renew = (token: string): SignedIn => keep((k) => {
  const s = k.sessions[hashSecret(token)];
  delete k.sessions[hashSecret(token)];
  return open(k, account(k, s.user_id));
});
export const signOut = (token: string | null) => { if (token && kept.sessions[hashSecret(token)]) keep((k) => { delete k.sessions[hashSecret(token)]; }); };

export const requireSignIn = () => ["1", "true", "yes", "on"].includes((process.env.SCP_REQUIRE_SIGNIN || "").toLowerCase());
export function authConfig(): AuthConfig {
  const mode = (process.env.SCP_SIGNUP || "open").trim().toLowerCase();
  return {
    // anything else somebody wrote there ("false", "no") was meant to keep people out
    signup: mode === "invite" || mode === "open" ? mode : "closed", notice: storageTrouble() ? "Accounts and shared companies are not available right now: this app can't reach the place where it keeps them."
      : passingOnly ? "This is a test copy. Accounts and companies made here are gone when it goes to sleep." : null, first_account: !storageTrouble() && kept.users.length === 0, mail: false, sso: null, password_min: PASSWORD_MIN,
    require_signin: requireSignIn(),
  };
}

export async function signUp(input: { email: string; name: string; password: string }, ip: string): Promise<SignedIn> {
  const email = goodEmail(input.email);
  goodPassword(input.password);
  const { signup, first_account } = authConfig();
  if (!first_account && signup === "closed") throw new Refused("This server takes no new accounts. Ask its administrator.", 403);
  if (!first_account && signup === "invite" && !companies.allCompanies().some((c) => c.invites.some((i) => i.email === email && Date.parse(i.expires_at) > Date.now()))) {
    throw new Refused("This server takes new accounts by invitation. Ask a company owner to invite this address.", 403);
  }
  if (limited(`signup ${ip}`, 100, 3_600_000)) throw new Refused("Too many new accounts from here. Try again in an hour.", 429);
  note(`signup ${ip}`);
  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = await hash(input.password, salt);
  if (byEmail(email)) throw new Refused("There is already an account with that address. Sign in instead.", 409);
  return keep((k) => {
    const u: Account = { id: newId("usr"), email, name: input.name.trim().slice(0, 100) || email.split("@")[0], passwordHash, salt, created_at: new Date().toISOString(), totp: null, pending: null, recovery: [] };
    k.users.push(u);
    return open(k, u);
  });
}

/** With two-step sign-in on, the password alone gives a ticket (five minutes) and no session. */
export async function signIn(email: string, password: string, ip: string): Promise<SignedIn> {
  return guarded(email, ip, async () => {
    const u = byEmail(email);
    if (!(await passwordFits(u, password))) throw new Refused("Wrong e-mail or password.", 401);
    if (!u!.totp) return keep((k) => open(k, account(k, u!.id)));
    const ticket = crypto.randomBytes(24).toString("base64url");
    for (const [t, x] of tickets) if (x.expires < Date.now()) tickets.delete(t);
    tickets.set(ticket, { user_id: u!.id, expires: Date.now() + 5 * 60_000 });
    return { token: null, session: { token: "", user: publicUser(u!), expires_at: "", csrf: null, second_step: ticket } };
  });
}

export async function signInSecond(ticket: string, code: string, ip: string): Promise<SignedIn> {
  const t = tickets.get(ticket);
  const u = t && t.expires > Date.now() ? kept.users.find((x) => x.id === t.user_id) : undefined;
  if (!u) throw new Refused("That took too long. Enter your password again.", 401);
  return guarded(u.email, ip, async () => {
    const out = keep((k) => {
      const mine = account(k, u.id);
      if (!useCode(mine, code)) throw new Refused("That code is not right. Enter the one your app shows now.", 401, { two_step: true });
      return open(k, mine);
    });
    tickets.delete(ticket);
    return out;
  }).catch((e) => { if (e instanceof Refused && e.extra.two_step) note(`${u.email} ${ip}`); throw e; });
}

// ---- changing how the account signs in -------------------------------------------------------------------------------
/** A new password ends every session; the caller gets a fresh one. */
export async function changePassword(user: User, ip: string, old: string, next: string, code: string): Promise<SignedIn> {
  goodPassword(next);
  await confirm(user, ip, old, code);
  return setPassword(user.id, next);
}
async function setPassword(id: string, password: string): Promise<SignedIn> {
  const salt = crypto.randomBytes(16).toString("hex"), passwordHash = await hash(password, salt);
  return keep((k) => {
    const u = account(k, id);
    Object.assign(u, { salt, passwordHash });
    endSessions(k, id);
    for (const [key, r] of Object.entries(k.resets)) if (r.user_id === id) delete k.resets[key];
    return open(k, u);
  });
}

export async function changeEmail(user: User, ip: string, password: string, email: string, code: string): Promise<User> {
  const next = goodEmail(email);
  await confirm(user, ip, password, code);
  const taken = byEmail(next);
  if (taken && taken.id !== user.id) throw new Refused("Another account uses that address.", 409);
  const now = keep((k) => { const u = account(k, user.id); u.email = next; return publicUser(u); });
  companies.renameMember(now);
  return now;
}

export const twoStepState = (user: User) => ({ on: user.two_step, password: true, recovery_left: account(kept, user.id).recovery.length });

export async function twoStepBegin(user: User, ip: string, password: string) {
  if (user.two_step) throw new Refused("Two-step sign-in is already on.", 409);
  await confirm(user, ip, password, "");
  const secret = newTotpSecret();
  keep((k) => { account(k, user.id).pending = secret; });
  const label = encodeURIComponent(`SAPINAXIS 67:${user.email}`);
  return { secret, grouped: secret.match(/.{1,4}/g)!.join(" "), uri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent("SAPINAXIS 67")}` };
}

function newRecovery(u: Account): { codes: string[] } {
  const codes = Array.from({ length: 10 }, () => (crypto.randomBytes(8).toString("hex").toUpperCase().match(/.{4}/g)!).join("-"));
  u.recovery = codes.map(hashSecret);
  return { codes };
}
export function twoStepEnable(user: User, code: string) {
  return keep((k) => {
    const u = account(k, user.id);
    if (!u.pending) throw new Refused("Start again: ask for a new key.", 409);
    const step = totpMatch(u.pending, code.replace(/\s/g, ""), -1);
    if (step === null) throw new Refused("That code is not right. Enter the one your app shows now.", 422);
    u.totp = { secret: u.pending, last: step };
    u.pending = null;
    return newRecovery(u);
  });
}
export async function twoStepDisable(user: User, ip: string, password: string, code: string) {
  await confirm(user, ip, password, code);
  keep((k) => { Object.assign(account(k, user.id), { totp: null, recovery: [] }); });
}
export async function recoveryCodes(user: User, ip: string, password: string, code: string) {
  if (!user.two_step) throw new Refused("Two-step sign-in is off.", 409);
  await confirm(user, ip, password, code);
  return keep((k) => newRecovery(account(k, user.id)));
}

// ---- reset links ------------------------------------------------------------------------------------------------------
/** An owner hands a member a link to set a new password. Not for an owner's account, nor for one that belongs to another
 *  company as well: the link would open that company too. */
export function memberReset(c: companies.Company, actor: companies.Actor, email: string) {
  const m = c.members.find((x) => x.email === email.trim().toLowerCase());
  if (!m) throw new Refused(`${email} is not a member of this company.`, 404);
  if (m.role === "owner") throw new Refused("An owner's password cannot be reset by someone else.", 403);
  if (companies.allCompanies().some((x) => x !== c && x.members.some((y) => y.user_id === m.user_id))) {
    throw new Refused("This account also belongs to another company, so you cannot reset its password.", 403);
  }
  const token = crypto.randomBytes(32).toString("base64url"), expires_at = new Date(Date.now() + 86_400_000).toISOString();
  keep((k) => { k.resets[hashSecret(token)] = { user_id: m.user_id, expires_at }; });
  companies.change(c, () => {}, { user: actor.name, user_id: actor.id, action: "member", summary: `a link to set a new password was made for ${m.name}` });
  return { link: appLink(`#/account/reset/${token}`), expires_at, mailed: false };
}
export async function resetPassword(token: string, password: string, code: string, ip: string): Promise<SignedIn> {
  goodPassword(password);
  const r = kept.resets[hashSecret(token)];
  if (!r || Date.parse(r.expires_at) <= Date.now()) throw new Refused("This link has expired or was used. Ask for a new one.", 404);
  const u = account(kept, r.user_id);
  if (u.totp) await guarded(u.email, ip, async () => keep((k) => {
    if (!useCode(account(k, u.id), code)) throw new Refused("Enter the code your app shows now, or a recovery code.", 401, { two_step: true });
  }));
  return setPassword(u.id, password);
}

// ---- the account's own data ---------------------------------------------------------------------------------------------
export function deletionPlan(user: User) {
  const mine = companies.allCompanies().flatMap((c) => { const m = companies.memberOf(c, user); return m ? [{ c, m }] : []; });
  const row = ({ c, m }: (typeof mine)[number], members: Record<string, string>[] = []) => ({ id: c.id, name: companies.companyName(c), role: m.role, members });
  const alone = mine.filter(({ c, m }) => m.role === "owner" && c.members.filter((x) => x.role === "owner").length === 1);
  return {
    alone: alone.map((x) => row(x, x.c.members.filter((o) => o.user_id !== user.id).map(({ email, name, role }) => ({ email, name, role })))),
    shared: mine.filter((x) => x.m.role === "owner" && !alone.includes(x)).map((x) => row(x)),
    member: mine.filter((x) => x.m.role !== "owner").map((x) => row(x)),
  };
}

/** Ends the account. Each company it alone owns goes to the member chosen, or is deleted. */
export async function deleteAccount(user: User, ip: string, o: { password: string; code: string; choices: Record<string, unknown> }) {
  await confirm(user, ip, o.password, o.code);
  const plan = deletionPlan(user);
  for (const c of plan.alone) {
    const to = o.choices[c.id];
    if (!to) throw new Refused(`You are the only owner of ${c.name}. Hand it to someone or delete it first.`, 409);
    if (to !== "delete" && !c.members.some((m) => m.email === to)) throw new Refused(`${String(to)} is not a member of ${c.name}.`, 422);
  }
  const done: string[] = [];
  for (const x of plan.alone) {
    const { c, actor } = companies.companyFor(x.id, user, "owner", true);
    if (o.choices[x.id] === "delete") {
      companies.deleteCompany(c, actor);
      done.push(`${x.name} deleted`);
    } else {
      companies.setMember(c, actor, { email: o.choices[x.id], role: "owner" });
      done.push(`${x.name} handed to ${String(o.choices[x.id])}`);
    }
  }
  for (const c of companies.allCompanies()) if (companies.memberOf(c, user)) { companies.leave(c, user); done.push(`left ${companies.companyName(c)}`); }
  companies.forget(user.id);
  keep((k) => { endSessions(k, user.id); k.users = k.users.filter((u) => u.id !== user.id); });
  return { deleted_at: new Date().toISOString(), done };
}
