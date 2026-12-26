/** Between a request and where things are kept: what it reads is there first, and what it changed is kept before it is told so. */
import type { NextFunction, Request, Response } from "express";
import { openFolders, saved, storageTrouble, storesElsewhere } from "../files.ts";
import { getCompany, listCompanies, memberOf } from "../company/records.ts";
import { guestKey } from "../company/guests.ts";
import { browserSpace } from "../company/workspace.ts";
import { Refused } from "../refused.ts";
import { failureOf } from "./failure.ts";
import { requireSignIn } from "../accounts.ts";
import { ipOf, text, who } from "./request.ts";

/** An answer waits until everything written so far is kept for good; when that fails, the answer is that it failed. */
export function holdAnswers(req: Request, res: Response, next: NextFunction) {
  if (!storesElsewhere) return next();
  const end = res.end.bind(res) as (...a: unknown[]) => Response;
  res.end = ((...a: unknown[]) => {
    res.end = end as Response["end"];
    saved().then(() => { end(...a); }, (e: unknown) => {
      const { status, body } = failureOf(e, `${req.method} ${req.baseUrl}`);
      for (const h of res.getHeaderNames()) if (/^(content-|etag|set-cookie)/i.test(h) && h !== "content-security-policy") res.removeHeader(h);
      res.status(status).set("Content-Type", "application/json; charset=utf-8");
      end(JSON.stringify(body));
    });
    return res;
  }) as Response["end"];
  next();
}

/** Not available without storage. Everything else is a calculation or a fixed list, and needs none: it works for everybody,
 *  unless this server calculates only for people it knows. */
const STORED = /^\/(auth|companies|portal|versions|sop\/cycles|whatif\/keep|tower\/items)(\/|$)/;
const WORKSPACE = /^\/(versions|whatif|sop\/cycles|tower|cycles)(\/|$)/;

export const notNow = () => new Refused("This app can't reach the place where it keeps accounts and shared companies, so that is not available right now.", 503);

/** Fetch the company or browser space a request is about, for people who may see it: others must cost nothing. */
export async function openFirst(req: Request, _res: Response, next: NextFunction) {
  if (!storesElsewhere || /^\/(health|auth\/(config|csrf))$/.test(req.path)) return next();
  if (storageTrouble()) {
    if (requireSignIn() || STORED.test(req.path)) throw notNow();
    return next();
  }
  const { user } = who(req), folders = new Set<string>();
  for (const id of [text(req.get("x-company")), /^\/companies\/([^/]+)/.exec(req.path)?.[1] ?? ""]) {
    const c = getCompany(id);
    if (c && user && memberOf(c, user)) folders.add(`companies/${c.id}`);
  }
  if (!text(req.get("x-company")) && WORKSPACE.test(req.path)) {
    const key = text(req.get("x-browser-key")), s = browserSpace(key, ipOf(req));
    if (s) {
      if (!user) guestKey(ipOf(req), key);
      folders.add(s.dir);
    }
  }
  if (user && req.path === "/auth/account/export") for (const c of listCompanies(user)) folders.add(`companies/${c.id}`);
  await openFolders([...folders]);
  next();
}
