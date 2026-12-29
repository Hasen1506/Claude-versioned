/** The link a supplier opens their orders with. Its token is shown once; only its hash is kept. */
import crypto from "node:crypto";
import { applyPortalAction, buildPortalView, generateUblOrderXml, type PortalActionBody, type SupplierView } from "../engine/portal.ts";
import { Refused } from "../refused.ts";
import { allCompanies, applyLinkUsage, change, commitCompanyDataset, hashSecret, newId, sameHash, touchLinkUsage, type Actor, type Company, type PortalLink } from "./records.ts";

const MAX_SHIPPING_NOTICES = 5000;
const MAX_OPEN_NOTICES_PER_SUPPLIER = 500;
const live = (l: PortalLink) => !l.revoked_at && Date.parse(l.expires_at) > Date.now();
const publicLink = ({ token_hash: _hash, ...l }: PortalLink, token: string | null = null) => ({ ...l, status: l.revoked_at ? "revoked" : live({ ...l, token_hash: "" }) ? "live" : "expired", token });
export const listLinks = (c: Company) => applyLinkUsage(c, c.portalLinks).map((l) => publicLink(l));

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
    const link = c.portalLinks.find((l) => sameHash(l.token_hash, hash));
    if (!link || !live(link)) continue;
    if (used) touchLinkUsage(c, link);
    return { c, link };
  }
  throw new Refused("This supplier link has expired or was revoked. Ask your customer for a new one.", 401);
}
const viewOf = (c: Company, link: PortalLink): SupplierView => ({ ...buildPortalView(c.dataset, link.supplier), link: link.id, expires_at: link.expires_at });

function sanitizeRespondBody(body: Omit<PortalActionBody, "action" | "supplier" | "source">): Omit<PortalActionBody, "action" | "supplier" | "source"> {
  if (!Array.isArray(body.lines)) return body;
  const lines = body.lines.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const line = raw as Record<string, unknown>;
    if (Object.hasOwn(line, "price") && line.price != null) {
      throw new Refused("A supplier can't change a purchase order's price through this link. Ask your customer to update the price.", 422);
    }
    const clean: Record<string, unknown> = {};
    for (const k of ["order", "date", "qty", "parts"] as const) if (Object.hasOwn(line, k)) clean[k] = line[k];
    return clean;
  });
  return { ...body, lines: lines as PortalActionBody["lines"] };
}

export function supplierView(token: string): SupplierView {
  const { c, link } = open(token);
  return viewOf(c, link);
}
export function supplierAct(token: string, action: "respond" | "dispatch" | "message", body: Omit<PortalActionBody, "action" | "supplier" | "source">) {
  const { c, link } = open(token);
  if (action === "dispatch" || action === "message") {
    const notices = c.dataset.shipping_notices ?? [];
    if (notices.length >= MAX_SHIPPING_NOTICES) {
      throw new Refused(`This company has reached the maximum of ${MAX_SHIPPING_NOTICES} shipping notices. Ask your customer to archive old notices first.`, 422);
    }
    const openMine = notices.filter((n) => n.supplier === link.supplier && !n.received_on && !n.cancelled).length;
    if (openMine >= MAX_OPEN_NOTICES_PER_SUPPLIER) {
      throw new Refused(`You already have ${MAX_OPEN_NOTICES_PER_SUPPLIER} open shipping notices. Wait for some to be received or cancelled.`, 422);
    }
  }
  const safeBody = action === "respond" ? sanitizeRespondBody(body) : body;
  const r = applyPortalAction(c.dataset, { ...safeBody, action, supplier: link.supplier, source: action === "message" ? "message" : "portal" });
  const actor: Actor = { id: `link:${link.id}`, email: "", name: `${link.supplier_name} (supplier link)`, role: "planner", via: "supplier", places: [], families: [], client: "" };
  const done = commitCompanyDataset(c, actor, r.dataset, c.revision, { action: "supplier", note: r.message });
  const message = done.saved ? r.message : done.held ? `Waiting for approval: ${done.held.summary}` : "Nothing changed: this already matches what is recorded.";
  return { message, id: done.saved ? r.id : null, view: viewOf(c, link) };
}
export function supplierOrder(token: string, po: string): string {
  const { c, link } = open(token);
  return generateUblOrderXml(c.dataset, po, link.supplier);
}
