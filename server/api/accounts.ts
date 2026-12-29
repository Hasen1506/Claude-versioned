/** Signing in and out, and a person's own account. */
import { Router } from "express";
import * as accounts from "../accounts.ts";
import { acceptInvite, companyFor, companyMeta, exportFor, listCompanies } from "../company/records.ts";
import { Refused } from "../refused.ts";
import { bodyOf, csrfFor, ipOf, isObject, signedIn, signedOut, text, userOf, who } from "./request.ts";

const NO_MAIL = "This server sends no e-mail.";

export function accountRoutes(): Router {
  const r = Router();
  r.get("/config", (_req, res) => { res.json(accounts.authConfig()); });
  r.get("/csrf", (req, res) => { res.json({ csrf: csrfFor(req, res) }); });
  r.post("/signup", async (req, res) => {
    const b = bodyOf(req);
    signedIn(req, res, await accounts.signUp({ email: text(b.email), name: text(b.name), password: text(b.password) }, ipOf(req)));
  });
  r.post("/signin", async (req, res) => { signedIn(req, res, await accounts.signIn(text(bodyOf(req).email), text(bodyOf(req).password), ipOf(req))); });
  r.post("/signin/second", async (req, res) => { signedIn(req, res, await accounts.signInSecond(text(bodyOf(req).ticket), text(bodyOf(req).code), ipOf(req))); });
  r.post("/signout", (req, res) => {
    accounts.signOut(who(req).token);
    signedOut(req, res);
    res.json({ ok: true });
  });
  r.get("/me", (req, res) => {
    const user = userOf(req);
    res.json({ user, companies: listCompanies(user), invites: [] });
  });
  /** A session this browser kept in its storage before sessions moved into the cookie. */
  r.post("/adopt", (req, res) => {
    userOf(req);
    signedIn(req, res, accounts.renew(who(req).token!));
  });

  r.post("/password", async (req, res) => {
    const b = bodyOf(req);
    const now = await accounts.changePassword(userOf(req), ipOf(req), text(b.old), text(b.new), text(b.code));
    signedIn(req, res, now);      // every other sign-in ended; this one goes on
  });
  r.post("/email", async (req, res) => {
    const b = bodyOf(req);
    res.json(await accounts.changeEmail(userOf(req), ipOf(req), text(b.password), text(b.email), text(b.code), who(req).token));
  });
  // no mail goes out, so the answer never says one did; a reset link comes from an owner of the company
  r.post("/reset/request", (_req, res) => { res.json({ ok: true, mail: false }); });
  r.post("/email/request", (req, res) => { userOf(req); res.json({ ok: true, mail: false }); });
  r.post("/email/verify", () => { throw new Refused(`${NO_MAIL} There is nothing to confirm.`, 501); });
  r.post("/sso/link", () => { throw new Refused("No identity provider is set up on this server.", 501); });
  r.post("/reset", async (req, res) => {
    const b = bodyOf(req);
    signedIn(req, res, await accounts.resetPassword(text(b.token), text(b.password), text(b.code), ipOf(req)));
  });

  r.get("/two-step", (req, res) => { res.json(accounts.twoStepState(userOf(req))); });
  r.post("/two-step/begin", async (req, res) => { res.json(await accounts.twoStepBegin(userOf(req), ipOf(req), text(bodyOf(req).password))); });
  r.post("/two-step/enable", (req, res) => { res.json(accounts.twoStepEnable(userOf(req), text(bodyOf(req).code))); });
  r.post("/two-step/disable", async (req, res) => {
    await accounts.twoStepDisable(userOf(req), ipOf(req), text(bodyOf(req).password), text(bodyOf(req).code), who(req).token);
    res.json({ ok: true });
  });
  r.post("/two-step/recovery", async (req, res) => {
    res.json(await accounts.recoveryCodes(userOf(req), ipOf(req), text(bodyOf(req).password), text(bodyOf(req).code)));
  });

  r.post("/invites/accept", (req, res) => {
    const user = userOf(req);
    res.json(companyMeta(acceptInvite(user, text(bodyOf(req).token)), user));
  });
  r.post("/account/export", async (req, res) => {
    const user = userOf(req), b = bodyOf(req);
    await accounts.confirm(user, ipOf(req), text(b.password), text(b.code));
    res.json({ exported_at: new Date().toISOString(), account: user, companies: listCompanies(user).map((m) => exportFor(companyFor(m.id, user, "viewer", true).c, user)) });
  });
  r.get("/account/delete", (req, res) => { res.json(accounts.deletionPlan(userOf(req))); });
  r.post("/account/delete", async (req, res) => {
    const b = bodyOf(req);
    const out = await accounts.deleteAccount(userOf(req), ipOf(req), { password: text(b.password), code: text(b.code), choices: isObject(b.choices) ? b.choices : {} });
    signedOut(req, res);
    res.json(out);
  });
  return r;
}
