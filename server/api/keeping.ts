/** Between a request and where things are kept: what it reads is there first, and what it changed is kept before it is told so. */
import type { NextFunction, Request, Response } from "express";
import { openFolders, saved, storageTrouble, storesElsewhere } from "../files.ts";
import { allCompanies, getCompany, hashSecret, listCompanies, memberOf } from "../company/records.ts";
import { guestKey } from "../company/guests.ts";
import { browserSpace } from "../company/workspace.ts";
import { failureOf } from "./failure.ts";
import { requireSignIn } from "../accounts.ts";
import { ipOf, notNow, routePolicy, text, who } from "./request.ts";

export { notNow };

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

/** Fetch the company or browser space a request is about, for people who may see it: others must cost nothing. */
export async function openFirst(req: Request, _res: Response, next: NextFunction) {
  const policy = routePolicy(req.path);
  if (policy.skipOpen) return next();
  if (!storesElsewhere) {
    if (!text(req.get("x-company")) && policy.workspace && !who(req).user) {
      const key = text(req.get("x-browser-key"));
      if (browserSpace(key, ipOf(req))) guestKey(ipOf(req), key);
    }
    return next();
  }
  if (storageTrouble()) {
    if (requireSignIn() || policy.stored) throw notNow();
    return next();
  }
  const { user } = who(req), folders = new Set<string>();
  const urlCompany = /^\/companies\/([^/]+)/i.exec(req.path)?.[1] ?? "";
  for (const id of [text(req.get("x-company")), urlCompany]) {
    const c = getCompany(id);
    if (c && user && memberOf(c, user)) folders.add(`companies/${c.id}`);
  }
  // Preserve folder opening for valid ERP API keys and live supplier portal links without recording last_used here.
  if (urlCompany && /^\/companies\/[^/]+\/erp(\/|$)/.test(policy.path)) {
    const c = getCompany(urlCompany);
    const key = req.get("x-api-key") || (!user && /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1]) || "";
    if (c && key) {
      const h = hashSecret(key.trim());
      if (c.apiKeys.some((k) => k.token_hash === h && !k.revoked_at)) folders.add(`companies/${c.id}`);
    }
  }
  if (/^\/portal(\/|$)/.test(policy.path)) {
    const portal = req.get("x-portal-token")?.trim();
    if (portal) {
      const h = hashSecret(portal), now = Date.now();
      for (const c of allCompanies()) {
        if (c.portalLinks.some((l) => l.token_hash === h && !l.revoked_at && Date.parse(l.expires_at) > now)) {
          folders.add(`companies/${c.id}`);
          break;
        }
      }
    }
  }
  if (!text(req.get("x-company")) && policy.workspace) {
    const key = text(req.get("x-browser-key")), s = browserSpace(key, ipOf(req));
    if (s) {
      if (!user) guestKey(ipOf(req), key);
      folders.add(s.dir);
    }
  }
  if (user && policy.path === "/auth/account/export") for (const c of listCompanies(user)) folders.add(`companies/${c.id}`);
  await openFolders([...folders]);
  next();
}
