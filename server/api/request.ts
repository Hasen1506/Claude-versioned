/**
 * What every request goes through before a route sees it: who is asking, whether the request came from this app's own
 * pages, and the company a planning call is about when the browser sends only what changed since its last save.
 */
import crypto from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { authConfig, sessionOf, type SignedIn } from "../accounts.ts";
import { companyFor, datasetAt, workingCopy, type Actor, type Company, type Role } from "../company/records.ts";
import { lenient, readDataset } from "../engine/validate.ts";
import { normalizeDataset } from "../examples.ts";
import { Refused } from "../refused.ts";
import { makePatch, patchIsSmall } from "../../scp/web/src/lib/patch.ts";
import type { Dataset, User } from "../types.ts";

type Json = Record<string, unknown>;
export const isObject = (x: unknown): x is Json => x !== null && typeof x === "object" && !Array.isArray(x);
export const bodyOf = (req: Request): Json => (isObject(req.body) ? req.body : {});
export const text = (x: unknown): string => (typeof x === "string" ? x : typeof x === "number" ? String(x) : "");
export const texts = (x: unknown): string[] | undefined => (Array.isArray(x) ? x.map(text) : undefined);

// ---- cookies ------------------------------------------------------------------------------------------------------
export function cookie(raw: string | undefined, name: string): string | null {
  for (const part of (raw ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(at + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}
/** Sites that may show the app in a frame (`SCP_FRAME_ANCESTORS`, separated by spaces). A framed page only gets its
 *  cookies when they are marked for it. */
const frames = () => (process.env.SCP_FRAME_ANCESTORS || "").trim();
function setCookie(req: Request, res: Response, name: string, value: string, o: { hidden: boolean; seconds: number }) {
  const where = req.secure ? (frames() ? "; SameSite=None; Secure; Partitioned" : "; SameSite=Lax; Secure") : "; SameSite=Lax";
  res.append("Set-Cookie", `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${o.seconds}${o.hidden ? "; HttpOnly" : ""}${where}`);
}

/** Answer a sign-in. A browser gets the session in a cookie its scripts cannot read; any other client in the answer. */
export function signedIn(req: Request, res: Response, { session, token }: SignedIn) {
  if (!token) return res.json(session);
  if (req.get("x-scp-session") !== "cookie") return res.json({ ...session, token });
  const seconds = Math.round((Date.parse(session.expires_at!) - Date.now()) / 1000);
  setCookie(req, res, "scp_session", token, { hidden: true, seconds });
  setCookie(req, res, "scp_csrf", session.csrf!, { hidden: false, seconds });
  return res.json(session);
}
export function signedOut(req: Request, res: Response) {
  setCookie(req, res, "scp_session", "", { hidden: true, seconds: 0 });
  setCookie(req, res, "scp_csrf", "", { hidden: false, seconds: 0 });
}
/** The token a page repeats on every change. Before signing in it is any random one. */
export function csrfFor(req: Request, res: Response): string {
  const mine = who(req);
  const csrf = mine.csrf ?? crypto.randomBytes(16).toString("hex");
  setCookie(req, res, "scp_csrf", csrf, { hidden: false, seconds: 86_400 });
  return csrf;
}

// ---- who ------------------------------------------------------------------------------------------------------------
export interface Who { user: User | null; token: string | null; csrf: string | null; byCookie: boolean; client: string }
const known = new WeakMap<Request, Who>();
export function who(req: Request): Who {
  let w = known.get(req);
  if (!w) {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1] ?? null;
    const token = bearer ?? cookie(req.headers.cookie, "scp_session");
    const s = sessionOf(token);
    known.set(req, (w = { user: s?.user ?? null, csrf: s?.csrf ?? null, token, byCookie: !bearer, client: text(req.get("x-client")).slice(0, 64) }));
  }
  return w;
}
export const ipOf = (req: Request) => req.ip ?? "";

export function userOf(req: Request): User {
  const { user } = who(req);
  if (!user) throw new Refused("Sign in first.", 401);
  return user;
}
/** The company named in the address, for a member with at least this role. */
export function companyOf(req: Request, atLeast: Role = "viewer", id = text(req.params.id), evenWithoutTwoStep = false): { c: Company; actor: Actor; user: User } {
  const user = userOf(req);
  const { c, actor } = companyFor(id, user, atLeast, evenWithoutTwoStep);
  return { c, actor: { ...actor, client: who(req).client }, user };
}

// ---- where the request came from ------------------------------------------------------------------------------------
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const alike = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Another site's page cannot act with this browser's sign-in, nor sign it in to somebody else's account. */
export function fromOurPages(req: Request, _res: Response, next: NextFunction) {
  if (SAFE.has(req.method)) return next();
  const origin = req.get("origin");
  const elsewhere = req.get("sec-fetch-site") === "cross-site" || (origin !== undefined && hostOf(origin) !== (req.get("host") ?? "").toLowerCase());
  if (elsewhere) throw new Refused("This request came from another site, so it was not carried out.", 403);
  const w = who(req);
  if (w.user && w.byCookie && !alike(req.get("x-csrf-token") ?? "", w.csrf!)) {
    throw new Refused("This page is out of date. Reload it and try again.", 403, { csrf: true });
  }
  next();
}
export function hostOf(origin: string): string | null {
  try { return new URL(origin).host.toLowerCase(); } catch { return null; }
}

/** With `SCP_REQUIRE_SIGNIN=1` only signing in, the server's health and a supplier's own link work signed out. */
const OPEN = /^\/(health|auth\/|portal$|portal\/(respond|dispatch|message|order)$)|^\/companies\/[^/]+\/erp\//;
export function signInFirst(req: Request, _res: Response, next: NextFunction) {
  if (authConfig().require_signin && !OPEN.test(req.path)) userOf(req);
  next();
}

export function headers(_req: Request, res: Response, next: NextFunction) {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": `frame-ancestors 'self' ${frames()}`.trim() + "; object-src 'none'; base-uri 'self'",
  });
  next();
}
/** Read bodies only once the request has been let through; a company's data is the only thing that is large. */
export const readBody = [
  express.json({ limit: "50mb" }),
  express.text({ type: ["application/xml", "text/xml", "text/plain", "text/csv"], limit: "10mb" }),
];

// ---- the company in a request ---------------------------------------------------------------------------------------
/** `{$ref: {revision, patch?}}` stands for the signed-in company as kept here, plus what this browser changed since. It
 *  is put back into the request whole, and an answer that changed the company says only what changed. */
export function resolveRefs(req: Request, res: Response, next: NextFunction) {
  const b = req.body as unknown;
  const whole = isObject(b) && "$ref" in b;
  const ref = whole ? b.$ref : isObject(b) && isObject(b.dataset) && "$ref" in b.dataset ? b.dataset.$ref : undefined;
  if (ref === undefined) return next();
  if (!isObject(ref)) throw new Refused("That is not a company's data.", 422);
  const { c } = companyOf(req, "viewer", text(req.get("x-company")));
  let ds: Dataset;
  try {
    ds = ref.patch ? workingCopy(c, { patch: ref.patch }, Number(ref.revision)) : datasetAt(c, Number(ref.revision));
  } catch (e) {
    throw e instanceof Refused ? new Refused(e.message, 409, { ...e.extra, patch: "unfit" }) : e;   // send it whole
  }
  if (req.path !== "/validate") ds = normalizeDataset(lenient(ds).clean);
  req.body = whole ? ds : { ...(b as Json), dataset: ds };
  const before = structuredClone(ds) as unknown as Json;
  const json = res.json.bind(res);
  res.json = (out: unknown) => {
    if (res.statusCode < 300 && isObject(out) && isObject(out.dataset) && "settings" in out.dataset) {
      const patch = makePatch(before, out.dataset);
      if (patchIsSmall(patch, before)) return json({ ...out, dataset: null, patch });
    }
    return json(out);
  };
  next();
}

/** The company's data in a request body. "refuse": anything unfinished is a 422; "keep": as sent; "drop": unfinished
 *  records are left out. */
export function datasetIn(body: unknown, unfinished: "refuse" | "keep" | "drop" = "refuse"): Dataset {
  const raw = readDataset(body, unfinished);
  return unfinished === "keep" ? (raw as Dataset) : normalizeDataset(raw);
}
