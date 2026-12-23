/** The link a supplier opens their orders with. Its token is shown once; only its hash is kept. */
import crypto from "node:crypto";
import { applyPortalAction, buildPortalView, generateUblOrderXml, type PortalActionBody, type SupplierView } from "../engine/portal.ts";
import { Refused } from "../refused.ts";
import { allCompanies, change, commitCompanyDataset, hashSecret, newId, type Actor, type Company, type PortalLink } from "./records.ts";

const live = (l: PortalLink) => !l.revoked_at && Date.parse(l.expires_at) > Date.now();
const publicLink = ({ token_hash: _hash, ...l }: PortalLink, token: string | null = null) => ({ ...l, status: l.revoked_at ? "revoked" : live({ ...l, token_hash: "" }) ? "live" : "expired", token });
export const listLinks = (c: Company) => c.portalLinks.map((l) => publicLink(l));

export function makeLink(c: Company, actor: Actor, supplier: string, days: number) {
  const place = c.dataset.locations?.find((l) => l.id === supplier && l.type === "supplier");
  if (!place) throw new Refused(`There is no supplier ${supplier || "named"}.`, 422);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Refused("A link works for 1 to 365 days.", 422);
  const token = `scp_pt_${crypto.randomBytes(24).toString("hex")}`, now = Date.now();
  const link: PortalLink = { id: newId("pl"), supplier, supplier_name: place.name || supplier, prefix: token.slice(0, 12), token_hash: hashSecret(token), created_by: actor.name,
    created_at: new Date(now).toISOString(), expires_at: new Date(now + days * 86_400_000).toISOString(), last_used: null, uses: 0, revoked_at: null };
  change(c, () => { c.portalLinks = [link, ...c.portalLinks]; }, { user: actor.name, user_id: actor.id, action: "member", summary: `supplier link made for ${link.supplier_name}` });
  return publicLink(link, token);
}
export function revokeLink(c: Company, actor: Actor, id: string) {
  const link = c.portalLinks.find((l) => l.id === id);
  if (!link) throw new Refused("There is no such link.", 404);
  if (!link.revoked_at) change(c, () => { c.portalLinks = c.portalLinks.map((l) => (l === link ? { ...l, revoked_at: new Date().toISOString() } : l)); },
    { user: actor.name, user_id: actor.id, action: "member", summary: `supplier link of ${link.supplier_name} revoked` });
  return listLinks(c);
}

function open(token: string, used = true): { c: Company; link: PortalLink } {
  const hash = token ? hashSecret(token.trim()) : "";
  for (const c of allCompanies()) {
    const link = c.portalLinks.find((l) => l.token_hash === hash);
    if (!link || !live(link)) continue;
    if (used && (!link.last_used || Date.now() - Date.parse(link.last_used) > 60_000)) change(c, () => { c.portalLinks = c.portalLinks.map((l) => (l.id === link.id ? { ...l, last_used: new Date().toISOString(), uses: l.uses + 1 } : l)); });
    return { c, link };
  }
  throw new Refused("This supplier link has expired or was revoked. Ask your customer for a new one.", 401);
}
const viewOf = (c: Company, link: PortalLink): SupplierView => ({ ...buildPortalView(c.dataset, link.supplier), link: link.id, expires_at: link.expires_at });

export function supplierView(token: string): SupplierView {
  const { c, link } = open(token);
  return viewOf(c, link);
}
export function supplierAct(token: string, action: "respond" | "dispatch" | "message", body: Omit<PortalActionBody, "action" | "supplier" | "source">) {
  const { c, link } = open(token);
  const r = applyPortalAction(c.dataset, { ...body, action, supplier: link.supplier, source: action === "message" ? "message" : "portal" });
  const actor: Actor = { id: `link:${link.id}`, email: "", name: `${link.supplier_name} (supplier link)`, role: "planner", via: "supplier", places: [], families: [], client: "" };
  commitCompanyDataset(c, actor, r.dataset, c.revision, { action: "supplier", note: r.message });
  return { message: r.message, id: r.id, view: viewOf(c, link) };
}
export function supplierOrder(token: string, po: string): string {
  const { c, link } = open(token);
  return generateUblOrderXml(c.dataset, po, link.supplier);
}
