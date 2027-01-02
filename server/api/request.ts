/**
 * What every request goes through before a route sees it: who is asking, whether the request came from this app's own
 * pages, and the company a planning call is about when the browser sends only what changed since its last save.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import path from "node:path";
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
export type TrustProxy = boolean | number | string;
export type TrustFn = (addr: string, i: number) => boolean;
export { datasetIn, isObject, text };
export const bodyOf = (req: Request): Json => (isObject(req.body) ? req.body : {});
export const notNow = () => new Refused("This app can't reach the place where it keeps accounts and shared companies, so that is not available right now.", 503);

// ---- proxy & route policy -----------------------------------------------------------------------------------------
/** Parse `SCP_TRUST_PROXY`. Defaults to `false` so spoofed forwarding headers are ignored unless explicitly opted in. On
 *  Google Cloud Run (`K_SERVICE`) nothing reaches the server except through Google's front end, which adds the visitor's
 *  address last: there the default is that one proxy, or every visitor would share one address and its limits. */
export function parseTrustProxy(raw = process.env.SCP_TRUST_PROXY): TrustProxy {
  const v = (raw ?? "").trim();
  if (!v && process.env.K_SERVICE) return 1;
  if (!v || v === "0" || /^false$/i.test(v)) return false;
  if (/^true$/i.test(v)) return true;
  if (/^-\d+$/.test(v)) throw new Error(`Invalid SCP_TRUST_PROXY "${raw}": hop count must be a non-negative integer.`);
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    if (Number.isSafeInteger(n) && n >= 0) return n === 0 ? false : n;
    throw new Error(`Invalid SCP_TRUST_PROXY "${raw}": hop count is out of range.`);
  }
  return v;
}
const fallbackTrustFn = (trust: TrustProxy): TrustFn =>
  trust === true ? () => true : typeof trust === "number" ? (_a, i) => i < trust : () => false;
export function trustsProxyHost(req: http.IncomingMessage, trustFn?: TrustFn, trust: TrustProxy = parseTrustProxy()): boolean {
  return (trustFn ?? fallbackTrustFn(trust))(req.socket?.remoteAddress ?? "", 0);
}
/** Derive client IP using the same trust-proxy semantics as Express `req.ip` (never unconditionally trusting XFF). */
export function clientIp(req: http.IncomingMessage, trustFn?: TrustFn, trust: TrustProxy = parseTrustProxy()): string {
  const remote = req.socket?.remoteAddress ?? "";
  const fn = trustFn ?? fallbackTrustFn(trust);
  if (!fn(remote, 0)) return remote;
  const xff = req.headers["x-forwarded-for"];
  const raw = Array.isArray(xff) ? xff.join(",") : (xff ?? "");
  const hops = raw.split(",").map((s) => s.trim()).filter(Boolean).reverse();
  const addrs = [remote, ...hops];
  for (let i = 0; i < addrs.length; i++) if (!fn(addrs[i], i)) return addrs[i];
  return addrs.at(-1) ?? remote;
}

export function normalizedPath(raw: string): string {
  const p = raw.split("?", 1)[0];
  try { return decodeURIComponent(p).toLowerCase(); } catch { return p.toLowerCase(); }
}
const STORED = /^\/(auth|companies|portal|versions|sop\/cycles|whatif\/keep|tower\/items)(\/|$)/;
const WORKSPACE = /^\/(versions|whatif|sop\/cycles|tower|cycles)(\/|$)/;
/** With `SCP_REQUIRE_SIGNIN=1` only signing in, the server's health and a supplier's own link work signed out. */
const OPEN = /^\/(health|auth\/|portal$|portal\/(respond|dispatch|message|order)$)|^\/companies\/[^/]+\/erp\//;
const NO_COMPRESS = /^\/(?:auth(?:\/|$)|portal(?:\/|$)|companies\/[^/]+\/(?:keys|portal-links|invites|members|reset)(?:\/|$)|companies\/[^/]+\/[^/]+\/[^/]+\/reset(?:\/|$))/;
export function routePolicy(apiPath: string) {
  const raw = apiPath.split("?", 1)[0], path = normalizedPath(raw);
  return {
    path,
    compress: !NO_COMPRESS.test(path),
    stored: STORED.test(path),
    workspace: WORKSPACE.test(path),
    openUnauth: OPEN.test(raw),   // fail-closed on non-canonical case (e.g. /api/HEALTH -> 401)
    skipOpen: /^\/(health|auth\/(config|csrf))$/.test(path),
  };
}
export function shouldCompress(originalUrl: string): boolean {
  const p = normalizedPath(originalUrl);
  return p === "/api" || p.startsWith("/api/") ? routePolicy(p.slice(4) || "/").compress : true;
}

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
export const ipOf = (req: Request) => req.ip ?? req.socket?.remoteAddress ?? "";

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
  const trustFn = req.app?.get("trust proxy fn") as TrustFn | undefined;
  if (!sameSite(req.headers, trustsProxyHost(req, trustFn))) throw new Refused("This request came from another site, so it was not carried out.", 403);
  const w = who(req);
  if (w.user && w.byCookie && !alike(req.get("x-csrf-token") ?? "", w.csrf!)) {
    throw new Refused("This page is out of date. Reload it and try again.", 403, { csrf: true });
  }
  next();
}
const hostOf = (origin: string): string | null => { try { return new URL(origin).host.toLowerCase(); } catch { return null; } };
/** Whether a request comes from a page this server sent, or from no page at all. The browser itself says so where it can
 *  (no page can set `Sec-Fetch-Site`); by address only an older one is judged, because behind a proxy this server may see
 *  another host name than the browser does. `X-Forwarded-Host` is only honored when `trustForwardedHost` is true. */
export function sameSite(h: IncomingHttpHeaders, trustForwardedHost = parseTrustProxy() !== false): boolean {
  const said = h["sec-fetch-site"], origin = h.origin;
  if (said === "same-origin") return true;
  if (said === "cross-site") return false;
  if (origin === undefined) return true;
  const ours = [h.host, trustForwardedHost ? String(h["x-forwarded-host"] ?? "").split(",")[0] : "", hostOf(process.env.SCP_PUBLIC_URL ?? "")];
  return ours.some((x) => !!x && x.trim().toLowerCase() === hostOf(origin));
}

export function signInFirst(req: Request, _res: Response, next: NextFunction) {
  if (requireSignIn() && !routePolicy(req.path).openUnauth) {
    if (storesElsewhere && storageTrouble()) throw notNow();
    userOf(req);
  }
  next();
}

export function inlineScriptHashes(html: string): string[] {
  const out = new Set<string>();
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    const attrs = m[1], body = m[2];
    if (/\bsrc\s*=/i.test(attrs) || !body) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase();
    if (type && type !== "text/javascript" && type !== "application/javascript" && type !== "module") continue;
    out.add(`'sha256-${crypto.createHash("sha256").update(body, "utf8").digest("base64")}'`);
  }
  return [...out];
}
const FIREBASE_AUTH_ORIGIN = (() => {
  try {
    const file = process.env.SCP_FIREBASE_CONFIG || path.join(import.meta.dirname, "..", "..", "firebase-applet-config.json");
    if (!fs.existsSync(file)) return "";
    const authDomain = String((JSON.parse(fs.readFileSync(file, "utf8")) as { authDomain?: unknown }).authDomain ?? "").trim();
    return /^[a-z0-9.-]+$/i.test(authDomain) ? `https://${authDomain}` : "";
  } catch {
    return "";
  }
})();
export function cspFor(scriptHashes: string[] = []): string {
  const scriptSrc = ["'self'", ...scriptHashes, ...(FIREBASE_AUTH_ORIGIN ? ["https://apis.google.com"] : [])].join(" ");
  const frameSrc = ["'self'", ...(FIREBASE_AUTH_ORIGIN ? [FIREBASE_AUTH_ORIGIN] : [])].join(" ");
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self' ws: wss: https:",
    "font-src 'self' data:",
    `frame-src ${frameSrc}`,
    `frame-ancestors 'self' ${frames()}`.trim(),
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");
}
export function makeHeaders(getScriptHashes: () => string[] = () => []) {
  return (req: Request, res: Response, next: NextFunction) => {
    const set: Record<string, string> = {
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Content-Security-Policy": cspFor(getScriptHashes()),
    };
    if (req.secure) set["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
    res.set(set);
    next();
  };
}
export const headers = makeHeaders();

function withLimit(mw: express.RequestHandler, limitMb: number): express.RequestHandler {
  return (req, res, next) => mw(req, res, (err?: unknown) => {
    if (err && typeof err === "object" && (err as { status?: unknown }).status === 413 && !(err as { limit?: unknown }).limit) {
      (err as { limit: number }).limit = limitMb * 1024 * 1024;
    }
    next(err);
  });
}
const mcpJson = withLimit(express.json({ limit: "1mb" }), 1);
const tallyJson = withLimit(express.json({ limit: "10mb" }), 10);
const defaultJson = withLimit(express.json({ limit: "50mb" }), 50);
const jsonByRoute: express.RequestHandler = (req, res, next) => {
  const p = routePolicy(req.path).path;
  if (/^\/companies\/[^/]+\/erp\/mcp\/?$/.test(p)) return mcpJson(req, res, next);
  if (/^\/companies\/[^/]+\/erp\/tally\/?$/.test(p)) return tallyJson(req, res, next);
  return defaultJson(req, res, next);
};
/** Read bodies only once the request has been let through; a company's data is the only thing that is large. */
export const readBody = [
  jsonByRoute,
  withLimit(express.text({ type: ["application/xml", "text/xml", "text/plain", "text/csv"], limit: "10mb" }), 10),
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
  // here the request is the company: anything beside it would be dropped without a word
  const beside = whole ? Object.keys(b).filter((k) => k !== "$ref") : [];
  if (beside.length) throw new Refused(`${beside.slice(0, 5).join(", ")} can't stand beside $ref. Send {"dataset": {"$ref": ...}} with the rest next to dataset.`, 422);
  // the copy kept here is out of reach: the page has all of it
  if (storesElsewhere && storageTrouble()) throw new Refused("The company is not within reach right now.", 409, { patch: "unfit" });
  const { c } = companyOf(req, "viewer", text(req.get("x-company")));
  let ds: Dataset;
  try {
    ds = ref.patch ? workingCopy(c, { patch: ref.patch }, Number(ref.revision)) : datasetAt(c, Number(ref.revision));
  } catch (e) {
    throw e instanceof Refused ? new Refused(e.message, 409, { ...e.extra, patch: "unfit" }) : e;   // send it whole
  }
  if (Object.hasOwn(CALLS, normalizedPath(req.path))) {   // its thread reads the data and says what changed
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
