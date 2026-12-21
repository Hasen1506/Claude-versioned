/**
 * Phase 4.1 — Supplier Collaboration Portal & UBL 2.1 XML Dispatch Engine
 *   - Portal views & actions (respond / split delivery / dispatch ASN / receive ASN / cancel ASN)
 *   - Peppol BIS / UBL 2.1 Order XML generation & UBL OrderResponse / DespatchAdvice XML ingestion
 *   - Token-authenticated supplier portal links persisted in company state
 */
import crypto from "node:crypto";
import { addDays } from "./core.ts";
import {
  commitCompanyDataset,
  getAllCompanies,
  getCompanyRecord,
  persistStateNow,
  type StoredCompany,
  type StoredPortalLink,
} from "../state.ts";
import type { Dataset } from "../types.ts";

function escXml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function hashSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret).digest("hex");
}

function receiptSupplierOf(ds: Dataset, rec: NonNullable<Dataset["receipts"]>[number]): string {
  if (rec.po) {
    const po = (ds.purchase_orders ?? []).find((p) => p.id === rec.po);
    if (po?.supplier) return po.supplier;
  }
  if (rec.source) {
    const src = (ds.purchasing_sources ?? []).find((s) => s.id === rec.source);
    if (src?.supplier) return src.supplier;
    if ((ds.locations ?? []).some((l) => l.id === rec.source && l.type === "supplier")) return rec.source;
  }
  return "";
}

export interface PortalLine {
  order: string;
  po: string;
  product: string;
  product_name: string;
  their_part: string;
  unit: string;
  ordered: number;
  received: number;
  on_the_way: number;
  open: number;
  price: number | null;
  due_date: string;
  confirmed_date: string | null;
  confirmed_qty: number | null;
  confirmations: { date: string; qty: number }[];
  deliver_to: string;
  deliver_to_name: string;
  status: string;
}

export interface PortalNotice {
  id: string;
  reference: string;
  shipped_on: string;
  arrives_on: string;
  lines: { order: string; qty: number; batch?: string | null; expires_on?: string | null }[];
  status: string;
}

export interface PortalView {
  company: string;
  supplier: string;
  supplier_name: string;
  as_of: string;
  currency: string;
  lines: PortalLine[];
  notices: PortalNotice[];
}

export interface SupplierView extends PortalView {
  link: string;
  expires_at: string;
}

export function buildPortalView(ds: Dataset, supplier: string, asOf?: string | null): PortalView {
  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const poById = new Map((ds.purchase_orders ?? []).map((p) => [p.id, p]));
  const srcById = new Map((ds.purchasing_sources ?? []).map((s) => [s.id, s]));

  const supLoc = locById.get(supplier);
  const asOfDate = asOf || ds.settings?.planning_start || new Date().toISOString().slice(0, 10);

  const noticesRaw = (ds.shipping_notices ?? []).filter((n) => n.supplier === supplier);
  const onWayByOrder = new Map<string, number>();
  for (const n of noticesRaw) {
    if (n.cancelled || n.received_on) continue;
    for (const ln of n.lines ?? []) {
      onWayByOrder.set(ln.order, (onWayByOrder.get(ln.order) ?? 0) + Math.max(0, ln.qty ?? 0));
    }
  }

  const lines: PortalLine[] = [];
  for (const r of ds.receipts ?? []) {
    if (r.kind !== "purchase") continue;
    const po = r.po ? poById.get(r.po) : undefined;
    const src = r.source ? srcById.get(r.source) : undefined;
    const recSupplier = po?.supplier ?? src?.supplier ?? "";
    if (recSupplier !== supplier) continue;
    if (po && po.approved === false) continue;

    const ordered = r.ordered_qty ?? r.qty ?? 0;
    const open = Math.max(0, r.qty ?? 0);
    const received = Math.max(0, ordered - open);
    const onTheWay = onWayByOrder.get(r.id) ?? 0;
    const prod = prodById.get(r.product);
    const dest = locById.get(r.location);
    const confs = (r.confirmations ?? []).map((c) => ({ date: c.date, qty: c.qty }));
    const changed =
      (r.confirmed_date != null && r.confirmed_date !== r.due_date) ||
      (r.confirmed_qty != null && Math.abs(r.confirmed_qty - ordered) > 1e-6) ||
      confs.length > 1;

    let status = "to confirm";
    if (onTheWay > 1e-9) status = "on the way";
    else if (changed) status = "changed";
    else if (r.confirmed_date || confs.length > 0) status = "confirmed";

    lines.push({
      order: r.id,
      po: r.po || r.id,
      product: r.product,
      product_name: prod?.name || r.product,
      their_part: (src as { supplier_part?: string } | undefined)?.supplier_part || "",
      unit: prod?.base_uom || "EA",
      ordered,
      received,
      on_the_way: onTheWay,
      open,
      price: r.price ?? null,
      due_date: r.due_date,
      confirmed_date: r.confirmed_date ?? null,
      confirmed_qty: r.confirmed_qty ?? null,
      confirmations: confs,
      deliver_to: r.location,
      deliver_to_name: dest?.name || r.location,
      status,
    });
  }

  const notices: PortalNotice[] = noticesRaw.map((n) => ({
    id: n.id,
    reference: n.reference || "",
    shipped_on: n.shipped_on,
    arrives_on: n.arrives_on,
    lines: (n.lines ?? []).map((l) => ({
      order: l.order,
      qty: l.qty,
      batch: l.batch ?? null,
      expires_on: l.expires_on ?? null,
    })),
    status: n.cancelled ? "cancelled" : n.received_on ? "received" : "on the way",
  }));

  return {
    company: ds.settings?.company_name || "Company",
    supplier,
    supplier_name: supLoc?.name || supplier,
    as_of: asOfDate,
    currency: ds.settings?.currency || "USD",
    lines,
    notices,
  };
}

export interface PortalActionBody {
  action: "respond" | "dispatch" | "receive_notice" | "cancel_notice" | "message";
  supplier?: string;
  reference?: string;
  lines?: {
    order: string;
    qty?: number | null;
    date?: string | null;
    parts?: { date: string; qty: number }[];
    batch?: string | null;
    expires_on?: string | null;
  }[];
  shipped_on?: string | null;
  arrives_on?: string | null;
  notice?: string | null;
  date?: string | null;
  xml?: string | null;
  source?: "portal" | "message" | "entered";
}

function extractXmlTags(xml: string, tag: string): string[] {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tag}>`, "gi");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(m[1].trim());
  return out;
}

export function applyPortalAction(
  dsInput: Dataset,
  body: PortalActionBody,
): { dataset: Dataset; patch: Record<string, unknown> | null; message: string; id: string | null } {
  const ds = JSON.parse(JSON.stringify(dsInput)) as Dataset;
  ds.receipts = ds.receipts ?? [];
  ds.shipping_notices = ds.shipping_notices ?? [];
  const today = ds.settings?.planning_start || new Date().toISOString().slice(0, 10);

  if (body.action === "message") {
    const xml = (body.xml || "").trim();
    if (!xml) throw new Error("Provide a UBL 2.1 OrderResponse or DespatchAdvice XML message.");
    const isDespatch = /DespatchAdvice/i.test(xml);
    const ref = extractXmlTags(xml, "ID")[0] || `UBL-${Date.now().toString(36).toUpperCase()}`;
    const lineIds = extractXmlTags(xml, "LineID");
    const qtys = extractXmlTags(xml, "DeliveredQuantity").length
      ? extractXmlTags(xml, "DeliveredQuantity")
      : extractXmlTags(xml, "Quantity");
    const dates = extractXmlTags(xml, "ActualDeliveryDate").length
      ? extractXmlTags(xml, "ActualDeliveryDate")
      : extractXmlTags(xml, "EndDate").length
        ? extractXmlTags(xml, "EndDate")
        : extractXmlTags(xml, "IssueDate");

    if (!lineIds.length) {
      throw new Error("UBL XML must include at least one <cbc:LineID> referencing an open order line.");
    }

    if (isDespatch) {
      const dispatchLines = lineIds.map((order, i) => ({
        order,
        qty: qtys[i] ? Number(qtys[i]) : null,
      }));
      return applyPortalAction(ds, {
        action: "dispatch",
        supplier: body.supplier,
        reference: ref,
        shipped_on: dates[0] || today,
        arrives_on: dates[1] || addDays(dates[0] || today, 5),
        lines: dispatchLines,
        source: "message",
      });
    } else {
      const respLines = lineIds.map((order, i) => ({
        order,
        qty: qtys[i] ? Number(qtys[i]) : undefined,
        date: dates[i] || dates[0] || undefined,
      }));
      return applyPortalAction(ds, {
        action: "respond",
        supplier: body.supplier,
        reference: ref,
        lines: respLines,
        source: "message",
      });
    }
  }

  if (body.action === "respond") {
    const items = body.lines ?? [];
    if (!items.length) throw new Error("Select at least one order line to confirm.");
    const expectedSupplier = (body.supplier || "").trim();
    let updated = 0;
    for (const item of items) {
      const rec = ds.receipts.find((r) => r.id === item.order && r.kind === "purchase");
      if (!rec) continue;
      if (expectedSupplier) {
        const ownerSup = receiptSupplierOf(ds, rec);
        if (ownerSup !== expectedSupplier) {
          throw new Error(`Order line '${item.order}' does not belong to supplier '${expectedSupplier}'.`);
        }
      }
      if (item.parts && item.parts.length > 0) {
        const cleanParts = item.parts
          .filter((p) => p.date && Number.isFinite(Number(p.qty)) && Number(p.qty) > 0)
          .sort((a, b) => a.date.localeCompare(b.date));
        if (cleanParts.length) {
          rec.confirmations = cleanParts.map((p) => ({ date: p.date, qty: Number(p.qty) }));
          rec.confirmed_date = cleanParts[cleanParts.length - 1].date;
          rec.confirmed_qty = cleanParts.reduce((s, p) => s + Number(p.qty), 0);
        }
      } else {
        if (item.qty != null && (!Number.isFinite(Number(item.qty)) || Number(item.qty) < 0)) {
          throw new Error("Confirmed quantity must be a finite non-negative number.");
        }
        rec.confirmed_date = item.date || rec.due_date;
        rec.confirmed_qty = item.qty != null ? Number(item.qty) : (rec.ordered_qty ?? rec.qty);
        rec.confirmations = [{ date: rec.confirmed_date, qty: rec.confirmed_qty }];
      }
      if (rec.po) {
        const po = (ds.purchase_orders ?? []).find((p) => p.id === rec.po);
        if (po) {
          if (body.reference) po.vendor_reference = body.reference;
          if (!po.sent_on) po.sent_on = today;
        }
      }
      updated++;
    }
    if (!updated) throw new Error("No matching purchase order lines found to confirm.");
    return {
      dataset: ds,
      patch: null,
      message: `Confirmed ${updated} order line${updated === 1 ? "" : "s"}${body.reference ? ` (ref ${body.reference})` : ""}.`,
      id: body.reference || null,
    };
  }

  if (body.action === "dispatch") {
    const items = body.lines ?? [];
    if (!items.length) throw new Error("Select at least one order line to dispatch.");
    const expectedSupplier = (body.supplier || "").trim();
    const shippedOn = body.shipped_on || today;
    const firstRec = ds.receipts.find((r) => r.id === items[0].order);
    const po = firstRec?.po ? (ds.purchase_orders ?? []).find((p) => p.id === firstRec.po) : undefined;
    const src = firstRec?.source ? (ds.purchasing_sources ?? []).find((s) => s.id === firstRec.source) : undefined;
    const supplier = expectedSupplier || po?.supplier || src?.supplier || "SUPPLIER";
    const transitDays = Math.max(1, Math.min(30, src?.lead_time_days ?? 5));
    const arrivesOn = body.arrives_on || addDays(shippedOn, transitDays);

    const noticeLines = items
      .map((ln) => {
        const rec = (ds.receipts ?? []).find((r) => r.id === ln.order && r.kind === "purchase");
        if (expectedSupplier) {
          if (!rec || receiptSupplierOf(ds, rec) !== expectedSupplier) {
            throw new Error(`Order line '${ln.order}' does not belong to supplier '${expectedSupplier}'.`);
          }
        }
        if (ln.qty != null && (!Number.isFinite(Number(ln.qty)) || Number(ln.qty) <= 0)) {
          throw new Error("Dispatch quantity must be a finite positive number.");
        }
        const q = ln.qty != null ? Number(ln.qty) : (rec?.qty ?? 0);
        return {
          order: ln.order,
          product: rec?.product ?? "",
          qty: q,
          batch: ln.batch ?? null,
          expires_on: ln.expires_on ?? null,
        };
      })
      .filter((l) => l.qty > 0);

    if (!noticeLines.length) throw new Error("Enter a positive quantity to dispatch.");

    const existingNums = ds.shipping_notices.map((n) => {
      const m = n.id.match(/(\d+)$/);
      return m ? Number(m[1]) : 0;
    });
    const nextNum = Math.max(0, ...existingNums) + 1;
    const asnId = `ASN-${String(nextNum).padStart(4, "0")}`;

    ds.shipping_notices.push({
      id: asnId,
      supplier,
      reference: body.reference || "",
      shipped_on: shippedOn,
      arrives_on: arrivesOn,
      lines: noticeLines,
      source: body.source || "portal",
      received_on: null,
      cancelled: false,
      note: "",
    });

    // Update confirmed arrival date on touched receipts so planning reflects the ASN ETA immediately
    for (const nl of noticeLines) {
      const rec = ds.receipts.find((r) => r.id === nl.order);
      if (rec) rec.confirmed_date = arrivesOn;
    }

    return {
      dataset: ds,
      patch: null,
      message: `Dispatch advice ${asnId} created for ${noticeLines.length} line${noticeLines.length === 1 ? "" : "s"}, arriving ${arrivesOn}.`,
      id: asnId,
    };
  }

  if (body.action === "receive_notice") {
    const noticeId = body.notice;
    const notice = ds.shipping_notices.find((n) => n.id === noticeId);
    if (!notice) throw new Error(`Shipping notice '${noticeId}' not found.`);
    if (notice.cancelled) throw new Error(`Shipping notice '${noticeId}' is cancelled.`);
    if (notice.received_on) throw new Error(`Shipping notice '${noticeId}' was already received.`);

    const recvDate = body.date || today;
    notice.received_on = recvDate;
    ds.location_products = ds.location_products ?? [];

    for (const ln of notice.lines) {
      const rec = ds.receipts.find((r) => r.id === ln.order);
      if (!rec) continue;
      if (rec.ordered_qty == null) rec.ordered_qty = rec.qty;
      const take = Math.min(rec.qty, ln.qty);
      rec.qty = Math.max(0, Math.round((rec.qty - take) * 1000) / 1000);
      const lp = ds.location_products.find((x) => x.location === rec.location && x.product === rec.product);
      if (lp) lp.on_hand = Math.round(((lp.on_hand ?? 0) + ln.qty) * 1000) / 1000;
    }

    return {
      dataset: ds,
      patch: null,
      message: `Received goods against ${notice.id} on ${recvDate}.`,
      id: notice.id,
    };
  }

  if (body.action === "cancel_notice") {
    const notice = ds.shipping_notices.find((n) => n.id === body.notice);
    if (!notice) throw new Error(`Shipping notice '${body.notice}' not found.`);
    notice.cancelled = true;
    return {
      dataset: ds,
      patch: null,
      message: `Cancelled dispatch advice ${notice.id}.`,
      id: notice.id,
    };
  }

  throw new Error(`Unsupported portal action '${String(body.action)}'.`);
}

export function generateUblOrderXml(ds: Dataset, poId: string, expectedSupplier?: string): string {
  const po = (ds.purchase_orders ?? []).find((p) => p.id === poId);
  const lines = (ds.receipts ?? []).filter((r) => r.kind === "purchase" && (r.po === poId || r.id === poId));
  if (!po && !lines.length) throw new Error(`Purchase order '${poId}' not found.`);
  if (expectedSupplier) {
    const poMatches = po ? po.supplier === expectedSupplier : true;
    const linesMatch = lines.every((r) => receiptSupplierOf(ds, r) === expectedSupplier);
    if (!poMatches || !linesMatch || (!po && lines.length === 0)) {
      throw new Error(`Purchase order '${poId}' not found for supplier.`);
    }
  }

  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const cur = ds.settings?.currency || "USD";
  const issueDate = po?.order_date || ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const supId = po?.supplier || (lines[0] ? receiptSupplierOf(ds, lines[0]) : "") || "SUPPLIER";
  const supName = locById.get(supId)?.name || supId;
  const buyerName = ds.settings?.company_name || "Buyer Company";

  let totalAmount = 0;
  const lineXml = lines
    .map((r) => {
      const prod = prodById.get(r.product);
      const qtyVal = r.ordered_qty ?? r.qty;
      const priceVal = r.price ?? prod?.standard_cost ?? 0;
      const lineExt = Math.round(qtyVal * priceVal * 100) / 100;
      totalAmount += lineExt;
      return `  <cac:OrderLine>
    <cac:LineItem>
      <cbc:ID>${escXml(r.id)}</cbc:ID>
      <cbc:Quantity unitCode="${escXml(prod?.base_uom || "EA")}">${qtyVal}</cbc:Quantity>
      <cbc:LineExtensionAmount currencyID="${escXml(cur)}">${lineExt.toFixed(2)}</cbc:LineExtensionAmount>
      <cac:Delivery>
        <cac:RequestedDeliveryPeriod>
          <cbc:EndDate>${escXml(r.due_date)}</cbc:EndDate>
        </cac:RequestedDeliveryPeriod>
      </cac:Delivery>
      <cac:Price>
        <cbc:PriceAmount currencyID="${escXml(cur)}">${priceVal.toFixed(2)}</cbc:PriceAmount>
      </cac:Price>
      <cac:Item>
        <cbc:Name>${escXml(prod?.name || r.product)}</cbc:Name>
        <cac:BuyersItemIdentification><cbc:ID>${escXml(r.product)}</cbc:ID></cac:BuyersItemIdentification>
      </cac:Item>
    </cac:LineItem>
  </cac:OrderLine>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<Order xmlns="urn:oasis:names:specification:ubl:schema:xsd:Order-2"
       xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
       xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>urn:fdc:peppol.eu:poacc:trns:order:3</cbc:CustomizationID>
  <cbc:ProfileID>urn:fdc:peppol.eu:poacc:bis:ordering:3</cbc:ProfileID>
  <cbc:ID>${escXml(poId)}</cbc:ID>
  <cbc:IssueDate>${escXml(issueDate)}</cbc:IssueDate>
  <cbc:DocumentCurrencyCode>${escXml(cur)}</cbc:DocumentCurrencyCode>
  <cac:BuyerCustomerParty>
    <cac:Party>
      <cac:PartyName><cbc:Name>${escXml(buyerName)}</cbc:Name></cac:PartyName>
    </cac:Party>
  </cac:BuyerCustomerParty>
  <cac:SellerSupplierParty>
    <cac:Party>
      <cac:EndpointID schemeID="0088">${escXml(supId)}</cac:EndpointID>
      <cac:PartyName><cbc:Name>${escXml(supName)}</cbc:Name></cac:PartyName>
    </cac:Party>
  </cac:SellerSupplierParty>
  <cac:AnticipatedMonetaryTotal>
    <cbc:PayableAmount currencyID="${escXml(cur)}">${totalAmount.toFixed(2)}</cbc:PayableAmount>
  </cac:AnticipatedMonetaryTotal>
${lineXml}
</Order>
`;
}

// ---------------------------------------------------------------------------
// Token-backed Portal Links on Stored Companies
// ---------------------------------------------------------------------------
function toPublicPortalLink(l: StoredPortalLink, token: string | null = null) {
  const expired = Date.parse(l.expires_at) < Date.now();
  return {
    id: l.id,
    supplier: l.supplier,
    supplier_name: l.supplier_name,
    prefix: l.prefix,
    created_by: l.created_by,
    created_at: l.created_at,
    expires_at: l.expires_at,
    last_used: l.last_used,
    uses: l.uses,
    revoked_at: l.revoked_at,
    status: l.revoked_at ? "revoked" : expired ? "expired" : "live",
    token,
  };
}

export function listPortalLinks(cid: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  return c.portalLinks.map((l) => toPublicPortalLink(l, null));
}

export function createPortalLink(cid: string, supplier: string, createdBy: string, days = 90) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const supLoc = (c.dataset.locations ?? []).find((l) => l.id === supplier);
  const rawToken = `scp_pt_${crypto.randomBytes(20).toString("hex")}`;
  const now = new Date();
  const exp = new Date(now.getTime() + Math.max(1, Math.min(365, days)) * 86_400_000);
  const link: StoredPortalLink = {
    id: `pl-${crypto.randomBytes(5).toString("hex")}`,
    company_id: cid,
    supplier,
    supplier_name: supLoc?.name || supplier,
    prefix: rawToken.slice(0, 12),
    token_hash: hashSecret(rawToken),
    created_by: createdBy,
    created_at: now.toISOString(),
    expires_at: exp.toISOString(),
    last_used: null,
    uses: 0,
    revoked_at: null,
  };
  c.portalLinks.unshift(link);
  persistStateNow();
  return toPublicPortalLink(link, rawToken);
}

export function revokePortalLink(cid: string, lid: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const link = c.portalLinks.find((l) => l.id === lid);
  if (link && !link.revoked_at) {
    link.revoked_at = new Date().toISOString();
    persistStateNow();
  }
  return c.portalLinks.map((l) => toPublicPortalLink(l, null));
}

export function resolvePortalToken(token: string): { company: StoredCompany; link: StoredPortalLink } | null {
  if (!token) return null;
  const h = hashSecret(token.trim());
  for (const c of getAllCompanies()) {
    const link = c.portalLinks.find((l) => l.token_hash === h);
    if (!link) continue;
    if (link.revoked_at) return null;
    if (Date.parse(link.expires_at) < Date.now()) return null;
    return { company: c, link };
  }
  return null;
}

export function getSupplierPortalViewByToken(token: string): SupplierView | null {
  const found = resolvePortalToken(token);
  if (!found) return null;
  found.link.last_used = new Date().toISOString();
  found.link.uses += 1;
  persistStateNow();
  const base = buildPortalView(found.company.dataset, found.link.supplier);
  return {
    ...base,
    link: found.link.id,
    expires_at: found.link.expires_at,
  };
}

export function actSupplierPortalByToken(
  token: string,
  action: "respond" | "dispatch" | "message",
  payload: Omit<PortalActionBody, "action" | "supplier">,
) {
  const found = resolvePortalToken(token);
  if (!found) return null;
  const res = applyPortalAction(found.company.dataset, {
    ...payload,
    action,
    supplier: found.link.supplier,
    source: action === "message" ? "message" : "portal",
  });
  commitCompanyDataset(
    found.company,
    res.dataset,
    `${found.link.supplier_name} (portal)`,
    `portal:${action}`,
    res.message,
  );
  found.link.last_used = new Date().toISOString();
  found.link.uses += 1;
  persistStateNow();
  const view: SupplierView = {
    ...buildPortalView(found.company.dataset, found.link.supplier),
    link: found.link.id,
    expires_at: found.link.expires_at,
  };
  return { message: res.message, id: res.id, view };
}
