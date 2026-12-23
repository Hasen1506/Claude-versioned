/**
 * What every request goes through before a route sees it: who is asking, whether the request came from this app's own
 * pages, and the company a planning call is about when the browser sends only what changed since its last save.
 */
import crypto from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { requireSignIn, sessionOf, type SignedIn } from "../accounts.ts";
import { companyFor, datasetAt, workingCopy, type Actor, type Company, type Role } from "../company/records.ts";
import { lenient } from "../engine/validate.ts";
import { normalizeDataset } from "../examples.ts";
import { passingOnly, storageTrouble, storesElsewhere } from "../files.ts";
import { Refused } from "../refused.ts";
import { CALLS } from "./calls.ts";
import { datasetIn, isObject, text } from "./reading.ts";
import { makePatch, patchIsSmall } from "../../scp/web/src/lib/patch.ts";
import type { Dataset, User } from "../types.ts";

type Json = Record<string, unknown>;
export { datasetIn, isObject, text };
export const bodyOf = (req: Request): Json => (isObject(req.body) ? req.body : {});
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
/** Sites that may show the app in a frame (`SCP_FRAME_ANCESTORS`, separated by spaces); AI Studio's own preview is one. A
 *  framed page only gets its cookies when they are marked for it. */
const frames = () => (process.env.SCP_FRAME_ANCESTORS || (passingOnly ? "https://aistudio.google.com https://ai.studio https://*.ai.studio" : "")).trim();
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
  if (!sameSite(req.headers)) throw new Refused("This request came from another site, so it was not carried out.", 403);
  const w = who(req);
  if (w.user && w.byCookie && !alike(req.get("x-csrf-token") ?? "", w.csrf!)) {
    throw new Refused("This page is out of date. Reload it and try again.", 403, { csrf: true });
  }
  next();
}
const hostOf = (origin: string): string | null => { try { return new URL(origin).host.toLowerCase(); } catch { return null; } };
/** Whether a request comes from a page this server sent, or from no page at all. The browser itself says so where it can
 *  (no page can set `Sec-Fetch-Site`); by address only an older one is judged, because behind a proxy this server may see
 *  another host name than the browser does. */
export function sameSite(h: IncomingHttpHeaders): boolean {
  const said = h["sec-fetch-site"], origin = h.origin;
  if (said === "same-origin") return true;
  if (said === "cross-site") return false;
  if (origin === undefined) return true;
  const ours = [h.host, String(h["x-forwarded-host"] ?? "").split(",")[0], hostOf(process.env.SCP_PUBLIC_URL ?? "")];
  return ours.some((x) => !!x && x.trim().toLowerCase() === hostOf(origin));
}

/** With `SCP_REQUIRE_SIGNIN=1` only signing in, the server's health and a supplier's own link work signed out. */
const OPEN = /^\/(health|auth\/|portal$|portal\/(respond|dispatch|message|order)$)|^\/companies\/[^/]+\/erp\//;
export function signInFirst(req: Request, _res: Response, next: NextFunction) {
  if (requireSignIn() && !OPEN.test(req.path)) userOf(req);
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
  // the copy kept here is out of reach: the page has all of it
  if (storesElsewhere && storageTrouble()) throw new Refused("The company is not within reach right now.", 409, { patch: "unfit" });
  const { c } = companyOf(req, "viewer", text(req.get("x-company")));
  let ds: Dataset;
  try {
    ds = ref.patch ? workingCopy(c, { patch: ref.patch }, Number(ref.revision)) : datasetAt(c, Number(ref.revision));
  } catch (e) {
    throw e instanceof Refused ? new Refused(e.message, 409, { ...e.extra, patch: "unfit" }) : e;   // send it whole
  }
  if (Object.hasOwn(CALLS, req.path)) {   // its thread reads the data and says what changed
    res.locals.kept = true;
    req.body = whole ? ds : { ...(b as Json), dataset: ds };
    return next();
  }
  ds = normalizeDataset(lenient(ds).clean);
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
