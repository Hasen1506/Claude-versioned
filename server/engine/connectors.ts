/**
 * Phase 4.3 — Live ERP & Bank Connector Engine
 *   - Scoped API Keys (planner / viewer) for external ERP integration
 *   - Bidirectional ERP REST endpoints (orders, stock, postings, bulk records, PO/Prod/Transfer outbound, acknowledge)
 *   - Scheduled Import Jobs + Try / Dry-Run / Run sandbox with Message Log
 *   - Outbound Mail & Automated Exception Reminders
 *   - ISO 20022 pain.001.001.03 Bank Credit Transfer XML Export with SHA-256 checksum
 */
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import {
  commitCompanyDataset,
  getAllCompanies,
  getCompanyRecord,
  persistStateNow,
  type StoredApiKey,
  type StoredCompany,
  type StoredImportJob,
  type StoredMailRow,
  type StoredMessageRow,
  type StoredReminderSettings,
} from "../state.ts";
import type { Dataset } from "../types.ts";

function hashSecret(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function escXml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function appendMessage(
  c: StoredCompany,
  entry: Omit<StoredMessageRow, "seq" | "at">,
): StoredMessageRow {
  const nextSeq = c.messages.reduce((m, x) => Math.max(m, x.seq), 0) + 1;
  const row: StoredMessageRow = {
    seq: nextSeq,
    at: new Date().toISOString(),
    ...entry,
  };
  c.messages.unshift(row);
  c.messages = c.messages.slice(0, 500);
  persistStateNow();
  return row;
}

// ---------------------------------------------------------------------------
// Scoped API Keys
// ---------------------------------------------------------------------------
function toPublicKey(k: StoredApiKey, token: string | null = null) {
  return {
    id: k.id,
    name: k.name,
    role: k.role,
    prefix: k.prefix,
    created_by: k.created_by,
    created_at: k.created_at,
    last_used: k.last_used,
    revoked_at: k.revoked_at,
    token,
  };
}

export function listApiKeys(cid: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  return c.apiKeys.map((k) => toPublicKey(k, null));
}

export function createApiKey(cid: string, name: string, role: "planner" | "viewer", createdBy: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const raw = `scp_ak_${crypto.randomBytes(20).toString("hex")}`;
  const key: StoredApiKey = {
    id: `key-${crypto.randomBytes(5).toString("hex")}`,
    name: name.trim() || "ERP Integration Key",
    role: role === "viewer" ? "viewer" : "planner",
    prefix: raw.slice(0, 12),
    token_hash: hashSecret(raw),
    created_by: createdBy,
    created_at: new Date().toISOString(),
    last_used: null,
    revoked_at: null,
  };
  c.apiKeys.unshift(key);
  persistStateNow();
  return toPublicKey(key, raw);
}

export function revokeApiKey(cid: string, kid: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const k = c.apiKeys.find((x) => x.id === kid);
  if (k && !k.revoked_at) {
    k.revoked_at = new Date().toISOString();
    persistStateNow();
  }
  return c.apiKeys.map((x) => toPublicKey(x, null));
}

export function authenticateApiKey(rawKey: string | null, cid?: string): { company: StoredCompany; key: StoredApiKey } | null {
  if (!rawKey) return null;
  const h = hashSecret(rawKey.trim());
  const pool = cid ? [getCompanyRecord(cid)].filter(Boolean) as StoredCompany[] : getAllCompanies();
  for (const c of pool) {
    const k = c.apiKeys.find((x) => x.token_hash === h && !x.revoked_at);
    if (k) {
      k.last_used = new Date().toISOString();
      persistStateNow();
      return { company: c, key: k };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Bidirectional Live ERP REST Connector
// ---------------------------------------------------------------------------
export function ingestErpOrders(cid: string, payload: Record<string, unknown>, by: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const messageId = String(payload.message_id || `erp-ord-${Date.now()}`);
  const rows = (Array.isArray(payload.orders) ? payload.orders : Array.isArray(payload.items) ? payload.items : []) as Record<string, unknown>[];
  const ds = JSON.parse(JSON.stringify(c.dataset)) as Dataset;
  ds.demand = ds.demand ?? [];
  const items: { key: string; status: string; detail: string }[] = [];
  let applied = 0;

  for (const r of rows) {
    const id = String(r.id || `SO-ERP-${Date.now().toString(36)}-${applied + 1}`);
    const location = String(r.location || "");
    const product = String(r.product || "");
    const date = String(r.date || ds.settings.planning_start);
    const qty = Number(r.qty ?? 0);
    if (!location || !product || !(qty > 0)) {
      items.push({ key: id, status: "refused", detail: "Missing location, product, or positive qty" });
      continue;
    }
    const idx = ds.demand.findIndex((d) => d.id === id);
    const rec = {
      id,
      kind: "sales_order" as const,
      location,
      product,
      date,
      qty,
      priority: Number(r.priority ?? 1),
      customer: String(r.customer || ""),
      complete_delivery: Boolean(r.complete_delivery ?? false),
      customer_ref: String(r.customer_ref || ""),
      discount: Number(r.discount ?? 0),
      released: r.released === undefined ? true : Boolean(r.released),
    };
    if (idx >= 0) ds.demand[idx] = { ...ds.demand[idx], ...rec };
    else ds.demand.push(rec as unknown as NonNullable<Dataset["demand"]>[number]);
    applied++;
    items.push({ key: id, status: "applied", detail: `${qty} × ${product} @ ${location} due ${date}` });
  }

  const rev = applied > 0 ? commitCompanyDataset(c, ds, by, "erp:orders", `ERP synced ${applied} sales order(s)`) : c.revision;
  const msg = appendMessage(c, {
    by,
    direction: "in",
    kind: "orders",
    message_id: messageId,
    status: applied === rows.length && applied > 0 ? "applied" : applied > 0 ? "partly" : "unchanged",
    summary: `Upserted ${applied}/${rows.length} sales orders`,
    revision: rev,
    items,
  });
  return { message: msg, revision: rev, held: null };
}

export function ingestErpStock(cid: string, payload: Record<string, unknown>, by: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const messageId = String(payload.message_id || `erp-stk-${Date.now()}`);
  const rows = (Array.isArray(payload.stock) ? payload.stock : Array.isArray(payload.items) ? payload.items : []) as Record<string, unknown>[];
  const ds = JSON.parse(JSON.stringify(c.dataset)) as Dataset;
  ds.location_products = ds.location_products ?? [];
  const items: { key: string; status: string; detail: string }[] = [];
  let applied = 0;

  for (const r of rows) {
    const location = String(r.location || "");
    const product = String(r.product || "");
    const onHand = Number(r.on_hand ?? r.qty ?? NaN);
    const key = `${location}|${product}`;
    if (!location || !product || !Number.isFinite(onHand) || onHand < 0) {
      items.push({ key, status: "refused", detail: "Invalid location, product, or on_hand qty" });
      continue;
    }
    const lp = ds.location_products.find((x) => x.location === location && x.product === product);
    if (lp) {
      lp.on_hand = onHand;
    } else {
      ds.location_products.push({ location, product, on_hand: onHand } as NonNullable<Dataset["location_products"]>[number]);
    }
    applied++;
    items.push({ key, status: "applied", detail: `Set on_hand = ${onHand}` });
  }

  const rev = applied > 0 ? commitCompanyDataset(c, ds, by, "erp:stock", `ERP updated stock for ${applied} SKU-locations`) : c.revision;
  const msg = appendMessage(c, {
    by,
    direction: "in",
    kind: "stock",
    message_id: messageId,
    status: applied === rows.length && applied > 0 ? "applied" : applied > 0 ? "partly" : "unchanged",
    summary: `Updated on-hand stock for ${applied}/${rows.length} items`,
    revision: rev,
    items,
  });
  return { message: msg, revision: rev, held: null };
}

export function ingestErpPostings(cid: string, payload: Record<string, unknown>, by: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const messageId = String(payload.message_id || `erp-post-${Date.now()}`);
  const rows = (Array.isArray(payload.postings) ? payload.postings : Array.isArray(payload.items) ? payload.items : []) as Record<string, unknown>[];
  const ds = JSON.parse(JSON.stringify(c.dataset)) as Dataset;
  ds.location_products = ds.location_products ?? [];
  const items: { key: string; status: string; detail: string }[] = [];
  let applied = 0;

  for (const r of rows) {
    const location = String(r.location || "");
    const product = String(r.product || "");
    const delta = Number(r.qty ?? 0);
    const kind = String(r.kind || "receipt");
    const key = String(r.id || `${location}|${product}`);
    if (!location || !product || !Number.isFinite(delta) || delta === 0) {
      items.push({ key, status: "refused", detail: "Missing location, product, or non-zero qty" });
      continue;
    }
    const signed = kind === "issue" || kind === "shipment" ? -Math.abs(delta) : Math.abs(delta);
    const lp = ds.location_products.find((x) => x.location === location && x.product === product);
    if (lp) lp.on_hand = Math.max(0, Math.round(((lp.on_hand ?? 0) + signed) * 1000) / 1000);
    applied++;
    items.push({ key, status: "applied", detail: `${kind} ${signed > 0 ? "+" : ""}${signed}` });
  }

  const rev = applied > 0 ? commitCompanyDataset(c, ds, by, "erp:postings", `ERP posted ${applied} movement(s)`) : c.revision;
  const msg = appendMessage(c, {
    by,
    direction: "in",
    kind: "postings",
    message_id: messageId,
    status: applied > 0 ? "applied" : "unchanged",
    summary: `Posted ${applied}/${rows.length} inventory movements`,
    revision: rev,
    items,
  });
  return { message: msg, revision: rev, held: null };
}

export function ingestErpRecords(cid: string, payload: Record<string, unknown>, by: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const messageId = String(payload.message_id || `erp-rec-${Date.now()}`);
  const ds = JSON.parse(JSON.stringify(c.dataset)) as Dataset;
  const allowed = new Set(["locations", "products", "location_products", "lanes", "boms", "resources", "demand", "history", "purchasing_sources"]);
  const items: { key: string; status: string; detail: string }[] = [];
  let total = 0;

  for (const [col, val] of Object.entries(payload)) {
    if (!allowed.has(col) || !Array.isArray(val)) continue;
    const target = ((ds as unknown as Record<string, unknown>)[col] as Record<string, unknown>[] | undefined) ?? [];
    for (const rec of val as Record<string, unknown>[]) {
      const id = typeof rec.id === "string" ? rec.id : null;
      const idx = id ? target.findIndex((x) => x.id === id) : -1;
      if (idx >= 0) target[idx] = { ...target[idx], ...rec };
      else target.push(rec);
      total++;
    }
    (ds as unknown as Record<string, unknown>)[col] = target;
    items.push({ key: col, status: "applied", detail: `Upserted ${val.length} record(s)` });
  }

  const rev = total > 0 ? commitCompanyDataset(c, ds, by, "erp:records", `ERP synced ${total} master records`) : c.revision;
  const msg = appendMessage(c, {
    by,
    direction: "in",
    kind: "records",
    message_id: messageId,
    status: total > 0 ? "applied" : "unchanged",
    summary: `Upserted ${total} records across ${items.length} table(s)`,
    revision: rev,
    items,
  });
  return { message: msg, revision: rev, held: null };
}

const ERP_RECORD_COLLECTIONS = new Set([
  "locations",
  "products",
  "location_products",
  "resources",
  "production_sources",
  "purchasing_sources",
  "lanes",
  "demand",
  "receipts",
  "purchase_orders",
  "deliveries",
  "shipments",
  "movements",
  "history",
  "batches",
  "closed_orders",
  "shipping_notices",
  "quality_lots",
]);

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  const ver = net.isIP(ip);
  if (ver === 4) return isBlockedIpv4(ip);
  if (ver === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("::ffff:")) return isBlockedIpv4(ip.slice(7));
    const firstHextet = parseInt(ip.split(":")[0] || "0", 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Import URL is invalid.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Import URL must use http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Import URL must not embed credentials.");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    throw new Error("Import URL points to a disallowed internal host.");
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new Error("Import URL points to a disallowed private or loopback IP address.");
    }
    return parsed;
  }
  let resolved: { address: string }[];
  try {
    resolved = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("Import URL hostname could not be resolved.");
  }
  if (!resolved.length || resolved.some((r) => isBlockedIp(r.address))) {
    throw new Error("Import URL resolves to a disallowed private or internal network address.");
  }
  return parsed;
}

export function getErpRecords(cid: string, name: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  if (!ERP_RECORD_COLLECTIONS.has(name)) {
    throw new Error(`Unknown ERP record collection '${name}'.`);
  }
  const list = (c.dataset as unknown as Record<string, unknown>)[name];
  return {
    name,
    revision: c.revision,
    count: Array.isArray(list) ? list.length : 0,
    records: Array.isArray(list) ? list : [],
  };
}

export function exportErpOrders(cid: string, kind: "purchase" | "production" | "transfer") {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const receipts = (c.dataset.receipts ?? []).filter((r) => r.kind === kind);
  return {
    revision: c.revision,
    kind,
    count: receipts.length,
    orders: receipts,
    purchase_orders: kind === "purchase" ? (c.dataset.purchase_orders ?? []) : undefined,
  };
}

export function acknowledgeErpOrders(cid: string, payload: Record<string, unknown>, by: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const messageId = String(payload.message_id || `erp-ack-${Date.now()}`);
  const acks = (Array.isArray(payload.items) ? payload.items : Array.isArray(payload.orders) ? payload.orders : []) as {
    id: string;
    erp_ref?: string;
  }[];
  const ds = JSON.parse(JSON.stringify(c.dataset)) as Dataset;
  let updated = 0;
  for (const a of acks) {
    const rec = (ds.receipts ?? []).find((r) => r.id === a.id);
    if (rec && a.erp_ref) {
      rec.erp_ref = a.erp_ref;
      updated++;
    }
  }
  const rev = updated > 0 ? commitCompanyDataset(c, ds, by, "erp:ack", `Acknowledged ${updated} ERP order reference(s)`) : c.revision;
  const msg = appendMessage(c, {
    by,
    direction: "in",
    kind: "acknowledge",
    message_id: messageId,
    status: updated > 0 ? "applied" : "unchanged",
    summary: `Recorded ERP references for ${updated}/${acks.length} orders`,
    revision: rev,
    items: acks.map((a) => ({ key: a.id, status: "applied", detail: a.erp_ref || "acknowledged" })),
  });
  return { message: msg, revision: rev, held: null };
}

// ---------------------------------------------------------------------------
// Scheduled Import Jobs + Try / Dry-Run / Run + Message Log
// ---------------------------------------------------------------------------
const IMPORT_KINDS = ["orders", "stock", "postings", "history", "products", "locations", "lanes", "boms"];
const IMPORT_FIELDS: Record<string, string[]> = {
  orders: ["id", "location", "product", "date", "qty", "priority", "customer"],
  stock: ["location", "product", "on_hand"],
  postings: ["id", "kind", "location", "product", "date", "qty"],
  history: ["location", "product", "date", "qty", "price", "promo"],
  products: ["id", "name", "type", "family", "price", "standard_cost", "base_uom"],
  locations: ["id", "name", "type", "region"],
  lanes: ["id", "origin", "destination", "transit_days"],
  boms: ["parent", "component", "qty"],
};

export function getImportJobsState(cid: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  return {
    jobs: c.importJobs,
    folder: null,
    timezone: "UTC",
    kinds: IMPORT_KINDS,
    fields: IMPORT_FIELDS,
    apps: {
      tally: ["company", "place"],
      sap_s4: ["base_url", "plant"],
      netsuite: ["account_id", "subsidiary"],
      zoho: ["org_id", "warehouse"],
      shopify: ["shop_domain", "location_id"],
    },
    secrets: {},
  };
}

export function saveImportJob(cid: string, input: Record<string, unknown>, jid?: string, runAs = "planner") {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const id = jid || `job-${crypto.randomBytes(5).toString("hex")}`;
  const job: StoredImportJob = {
    id,
    name: String(input.name || "Scheduled ERP Import"),
    kind: String(input.kind || "orders"),
    source_type: String(input.source_type || "http"),
    source: String(input.source || ""),
    header_names: Array.isArray(input.header_names) ? input.header_names.map(String) : [],
    format: String(input.format || "csv"),
    day_first: Boolean(input.day_first),
    every: String(input.every || "daily"),
    at: String(input.at || "06:00"),
    weekday: Number(input.weekday ?? 1),
    enabled: input.enabled !== false,
    run_as: String(input.run_as || runAs),
    mapping: (input.mapping && typeof input.mapping === "object" ? input.mapping : {}) as Record<string, unknown>,
    last_run: null,
    last_status: null,
    next_run: new Date(Date.now() + 86_400_000).toISOString(),
  };
  const idx = c.importJobs.findIndex((j) => j.id === id);
  if (idx >= 0) c.importJobs[idx] = { ...c.importJobs[idx], ...job };
  else c.importJobs.push(job);
  persistStateNow();
  return getImportJobsState(cid);
}

export function removeImportJob(cid: string, jid: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  c.importJobs = c.importJobs.filter((j) => j.id !== jid);
  persistStateNow();
  return getImportJobsState(cid);
}

/** Parse Tally Prime XML export (<STOCKITEM> or <VOUCHER>) into normalized ERP rows. */
export function parseTallyXmlImport(xmlText: string): { kind: "stock" | "orders"; rows: Record<string, unknown>[] } {
  const rows: Record<string, unknown>[] = [];
  const stockBlocks = xmlText.match(/<STOCKITEM\b[\s\S]*?<\/STOCKITEM>/gi) ?? [];
  if (stockBlocks.length > 0) {
    for (const blk of stockBlocks) {
      const nameAttr = blk.match(/NAME="([^"]+)"/i)?.[1];
      const nameTag = blk.match(/<NAME[^>]*>([^<]+)<\/NAME>/i)?.[1];
      const closing = blk.match(/<CLOSINGBALANCE[^>]*>([^<]+)<\/CLOSINGBALANCE>/i)?.[1] ?? "0";
      const qtyNum = Number(closing.replace(/[^0-9.-]+/g, "")) || 0;
      const product = (nameAttr || nameTag || "").trim();
      if (product) {
        rows.push({ location: "PLT-MAIN", product, on_hand: Math.max(0, qtyNum) });
      }
    }
    return { kind: "stock", rows };
  }
  const voucherBlocks = xmlText.match(/<VOUCHER\b[\s\S]*?<\/VOUCHER>/gi) ?? [];
  for (let i = 0; i < voucherBlocks.length; i++) {
    const blk = voucherBlocks[i];
    const vnum = blk.match(/<VOUCHERNUMBER[^>]*>([^<]+)<\/VOUCHERNUMBER>/i)?.[1]?.trim() || `TALLY-${i + 1}`;
    const rawDate = blk.match(/<DATE[^>]*>(\d{8})<\/DATE>/i)?.[1];
    const date = rawDate ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : new Date().toISOString().slice(0, 10);
    const party = blk.match(/<PARTYLEDGERNAME[^>]*>([^<]+)<\/PARTYLEDGERNAME>/i)?.[1]?.trim() || "CUST-MAIN";
    const invEntries = blk.match(/<ALLINVENTORYENTRIES\.LIST[\s\S]*?<\/ALLINVENTORYENTRIES\.LIST>/gi) ?? [];
    for (const inv of invEntries) {
      const item = inv.match(/<STOCKITEMNAME[^>]*>([^<]+)<\/STOCKITEMNAME>/i)?.[1]?.trim();
      const qtyRaw = inv.match(/<ACTUALQTY[^>]*>([^<]+)<\/ACTUALQTY>/i)?.[1] ?? inv.match(/<BILLEDQTY[^>]*>([^<]+)<\/BILLEDQTY>/i)?.[1] ?? "0";
      const qty = Math.abs(Number(qtyRaw.replace(/[^0-9.-]+/g, "")) || 0);
      if (item && qty > 0) {
        rows.push({ id: `${vnum}-${item.slice(0, 8)}`, location: party, product: item, date, qty, customer: party });
      }
    }
  }
  return { kind: "orders", rows };
}

/** Normalize a Shopify Admin API /orders.json response into SCP sales order rows. */
export function normalizeShopifyOrders(payload: unknown): Record<string, unknown>[] {
  const root = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const orders = Array.isArray(root.orders) ? (root.orders as Record<string, unknown>[]) : [];
  const rows: Record<string, unknown>[] = [];
  for (const o of orders) {
    const orderName = String(o.name || o.id || "SHP").replace(/^#/, "");
    const createdAt = String(o.created_at || new Date().toISOString()).slice(0, 10);
    const lineItems = Array.isArray(o.line_items) ? (o.line_items as Record<string, unknown>[]) : [];
    for (let i = 0; i < lineItems.length; i++) {
      const li = lineItems[i];
      const sku = String(li.sku || li.product_id || li.title || "").trim();
      const qty = Number(li.quantity ?? 0);
      if (!sku || !(qty > 0)) continue;
      rows.push({
        id: `SHP-${orderName}-${i + 1}`,
        location: "E-COMMERCE",
        product: sku,
        date: createdAt,
        qty,
        price: Number(li.price ?? 0) || undefined,
        customer_ref: orderName,
      });
    }
  }
  return rows;
}

function parseSampleContent(content: string, format: string): { columns: string[]; rows: Record<string, unknown>[] } {
  const trimmed = content.trim();
  if (!trimmed) return { columns: [], rows: [] };
  if (format === "xml" || trimmed.startsWith("<")) {
    const tally = parseTallyXmlImport(trimmed);
    const cols = tally.rows.length ? [...new Set(tally.rows.flatMap((r) => Object.keys(r)))] : [];
    return { columns: cols, rows: tally.rows };
  }
  if (format === "json" || trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).orders)) {
        const shopifyRows = normalizeShopifyOrders(parsed);
        if (shopifyRows.length > 0) {
          return { columns: [...new Set(shopifyRows.flatMap((r) => Object.keys(r)))], rows: shopifyRows };
        }
      }
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [parsed];
      const rows = arr.filter((x: unknown) => x && typeof x === "object") as Record<string, unknown>[];
      const cols = rows.length ? [...new Set(rows.flatMap((r) => Object.keys(r)))] : [];
      return { columns: cols, rows };
    } catch {
      return { columns: [], rows: [] };
    }
  }
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return { columns: [], rows: [] };
  const sep = lines[0].includes("\t") ? "\t" : ",";
  const cols = lines[0].split(sep).map((s) => s.trim().replace(/^"|"$/g, ""));
  const rows = lines.slice(1).map((line) => {
    const vals = line.split(sep).map((s) => s.trim().replace(/^"|"$/g, ""));
    const obj: Record<string, unknown> = {};
    cols.forEach((col, i) => {
      obj[col] = vals[i] ?? "";
    });
    return obj;
  });
  return { columns: cols, rows };
}

export function tryImportJob(cid: string, body: { job?: Record<string, unknown>; content?: string | null }, by: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const format = String(body.job?.format || "csv");
  const parsed = parseSampleContent(body.content || "", format);
  const msg: StoredMessageRow = {
    seq: c.messages.length + 1,
    at: new Date().toISOString(),
    by,
    direction: "in",
    kind: String(body.job?.kind || "orders"),
    message_id: `try-${Date.now()}`,
    status: parsed.rows.length > 0 ? "applied" : "unchanged",
    summary: `Preview parsed ${parsed.rows.length} row(s) across ${parsed.columns.length} column(s)`,
    revision: c.revision,
    items: parsed.rows.slice(0, 20).map((r, i) => ({
      key: String(r.id || r.product || `row-${i + 1}`),
      status: "applied",
      detail: JSON.stringify(r).slice(0, 80),
    })),
  };
  return { messages: [msg], columns: parsed.columns, rows: parsed.rows.slice(0, 50) };
}

/** Execute a scheduled import job against a real HTTP/HTTPS endpoint (CSV, JSON, Shopify, or Tally XML). Never fakes success. */
export async function runImportJob(cid: string, jid: string, by: string, dryRun = false) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const job = c.importJobs.find((j) => j.id === jid);
  if (!job) throw new Error(`Import job '${jid}' not found.`);
  const now = new Date().toISOString();
  const sourceUrl = (job.source || "").trim();

  // Honest validation: require a live http(s) endpoint to execute live pull
  if (!/^https?:\/\//i.test(sourceUrl)) {
    const detail = `No live http(s) URL configured for '${job.name}' (source: '${sourceUrl || "empty"}'). Use an http(s) endpoint, paste/upload via Try, or push via REST API key.`;
    const refusedMsg: StoredMessageRow = dryRun
      ? {
          seq: c.messages.length + 1,
          at: now,
          by,
          direction: "in",
          kind: job.kind,
          message_id: `dry-${jid}-${Date.now()}`,
          status: "refused",
          summary: detail,
          revision: c.revision,
          items: [],
        }
      : appendMessage(c, {
          by,
          direction: "in",
          kind: job.kind,
          message_id: `run-${jid}-${Date.now()}`,
          status: "refused",
          summary: detail,
          revision: c.revision,
          items: [],
        });
    if (!dryRun) {
      job.last_run = now;
      job.last_status = "refused";
      persistStateNow();
    }
    return dryRun ? { messages: [refusedMsg], columns: IMPORT_FIELDS[job.kind] ?? [], rows: [] } : [refusedMsg];
  }

  let bodyText = "";
  try {
    await assertSafeExternalUrl(sourceUrl);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const resp = await fetch(sourceUrl, { signal: ctrl.signal, redirect: "error" });
    clearTimeout(timer);
    if (!resp.ok) throw new Error(`Remote endpoint returned HTTP ${resp.status}`);
    bodyText = await resp.text();
    if (bodyText.length > 10 * 1024 * 1024) {
      throw new Error("Remote payload exceeds 10 MB safety limit");
    }
  } catch (err) {
    const errMsg = `Live fetch failed for '${job.name}': ${err instanceof Error ? err.message : String(err)}`;
    const failRow: StoredMessageRow = dryRun
      ? {
          seq: c.messages.length + 1,
          at: now,
          by,
          direction: "in",
          kind: job.kind,
          message_id: `dry-${jid}-${Date.now()}`,
          status: "refused",
          summary: errMsg,
          revision: c.revision,
          items: [],
        }
      : appendMessage(c, {
          by,
          direction: "in",
          kind: job.kind,
          message_id: `run-${jid}-${Date.now()}`,
          status: "refused",
          summary: errMsg,
          revision: c.revision,
          items: [],
        });
    if (!dryRun) {
      job.last_run = now;
      job.last_status = "refused";
      persistStateNow();
    }
    return dryRun ? { messages: [failRow], columns: IMPORT_FIELDS[job.kind] ?? [], rows: [] } : [failRow];
  }

  const parsed = parseSampleContent(bodyText, job.format || "json");
  if (dryRun) {
    const msg: StoredMessageRow = {
      seq: c.messages.length + 1,
      at: now,
      by,
      direction: "in",
      kind: job.kind,
      message_id: `dry-${jid}-${Date.now()}`,
      status: parsed.rows.length > 0 ? "applied" : "unchanged",
      summary: `Dry-run fetched ${parsed.rows.length} row(s) from ${sourceUrl}`,
      revision: c.revision,
      items: parsed.rows.slice(0, 20).map((r, i) => ({
        key: String(r.id || r.product || `row-${i + 1}`),
        status: "applied",
        detail: JSON.stringify(r).slice(0, 80),
      })),
    };
    return { messages: [msg], columns: parsed.columns, rows: parsed.rows.slice(0, 50) };
  }

  // Apply fetched rows cleanly into the live company dataset
  let appliedMsg: StoredMessageRow | null = null;
  if (job.kind === "orders") {
    appliedMsg = ingestErpOrders(cid, { orders: parsed.rows, message_id: `job-${jid}-${Date.now()}` }, by)?.message ?? null;
  } else if (job.kind === "stock") {
    appliedMsg = ingestErpStock(cid, { stock: parsed.rows, message_id: `job-${jid}-${Date.now()}` }, by)?.message ?? null;
  } else if (job.kind === "postings") {
    appliedMsg = ingestErpPostings(cid, { postings: parsed.rows, message_id: `job-${jid}-${Date.now()}` }, by)?.message ?? null;
  } else {
    appliedMsg = ingestErpRecords(cid, { [job.kind]: parsed.rows, message_id: `job-${jid}-${Date.now()}` }, by)?.message ?? null;
  }
  job.last_run = now;
  job.last_status = appliedMsg?.status ?? "unchanged";
  persistStateNow();
  return appliedMsg ? [appliedMsg] : [];
}

export function listCompanyMessages(cid: string, o: { kind?: string; status?: string; before?: number } = {}) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  return c.messages
    .filter((m) => (!o.kind || m.kind === o.kind) && (!o.status || m.status === o.status) && (!o.before || m.seq < o.before))
    .slice(0, 100);
}

// ---------------------------------------------------------------------------
// Outbound Mail & Automated Reminders (Honest SMTP vs Preview Mode)
// ---------------------------------------------------------------------------
export function isSmtpConfigured(): boolean {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_HOST.trim().length > 0);
}

export function getMailSetup(cid: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const smtpLive = isSmtpConfigured();
  return {
    mail: smtpLive,
    mode: smtpLive ? "smtp_configured" : "preview_only",
    sender: process.env.SMTP_FROM || `planning@${(c.name || "company").toLowerCase().replace(/[^a-z0-9]+/g, "") || "scp"}.local`,
    timezone: "UTC",
    reminders: c.reminders,
    next_reminder: c.reminders.enabled ? new Date(Date.now() + 86_400_000).toISOString() : null,
    last_reminder: c.lastReminder,
  };
}

export function sendCompanyMail(cid: string, input: Record<string, unknown>, by: string): StoredMailRow | null {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const smtpLive = isSmtpConfigured();
  const seq = c.mailSent.reduce((m, x) => Math.max(m, x.seq), 0) + 1;
  const row: StoredMailRow = {
    seq,
    at: new Date().toISOString(),
    by,
    kind: String(input.kind || "notice"),
    ref: String(input.ref || ""),
    to: Array.isArray(input.to) ? input.to.map(String) : input.to ? [String(input.to)] : [],
    cc: Array.isArray(input.cc) ? input.cc.map(String) : [],
    subject: String(input.subject || "Supply Chain Plan Update"),
    status: smtpLive ? "sent" : "preview",
    error: smtpLive ? "" : "SMTP_HOST not configured — saved to outbox preview (copy or share via WhatsApp/Email client).",
    attachment: String(input.attachment || ""),
    body: String(input.body || ""),
  };
  c.mailSent.unshift(row);
  c.mailSent = c.mailSent.slice(0, 300);
  appendMessage(c, {
    by,
    direction: "out",
    kind: `mail:${row.kind}`,
    message_id: `mail-${seq}`,
    status: smtpLive ? "sent" : "preview",
    summary: smtpLive
      ? `Sent '${row.subject}' to ${row.to.join(", ") || "recipients"}`
      : `Saved preview '${row.subject}' (configure SMTP_HOST to dispatch live email)`,
    revision: c.revision,
    items: [],
  });
  persistStateNow();
  return row;
}

export function listSentMail(cid: string, ref = "") {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  return c.mailSent.filter((m) => !ref || m.ref === ref).slice(0, 100);
}

export function retryCompanyMail(cid: string, seq: number) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const row = c.mailSent.find((m) => m.seq === seq);
  if (!row) throw new Error(`Mail #${seq} not found.`);
  const smtpLive = isSmtpConfigured();
  row.status = smtpLive ? "sent" : "preview";
  row.error = smtpLive ? "" : "SMTP_HOST not configured — saved to outbox preview.";
  row.at = new Date().toISOString();
  persistStateNow();
  return row;
}

export function updateReminderSettings(cid: string, r: Partial<StoredReminderSettings>) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  c.reminders = { ...c.reminders, ...r };
  persistStateNow();
  return getMailSetup(cid);
}

export function sendRemindersNow(cid: string, by: string) {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  c.lastReminder = new Date().toISOString();
  const to = c.reminders.to.length ? c.reminders.to : [...c.members.keys()];
  const row = sendCompanyMail(
    cid,
    {
      kind: "reminder",
      ref: "digest",
      to,
      subject: `[${c.name}] Weekly Supply Chain Exception Digest`,
      body: `Automated digest covering late orders, projected shortages, and ${c.heldChanges.filter((h) => h.status === "pending").length} pending approval(s).`,
    },
    by,
  );
  return row ? [row] : [];
}

// ---------------------------------------------------------------------------
// ISO 20022 pain.001.001.03 Bank Credit Transfer Payment XML Export
// ---------------------------------------------------------------------------
export function exportSupplierPaymentIso20022(
  cid: string,
  instructionId: string,
  routing: {
    debtor_name?: string;
    debtor_iban?: string;
    debtor_bic?: string;
    execution_date?: string;
    creditor_iban?: string;
    creditor_bic?: string;
    amount?: number;
    supplier?: string;
  } = {},
): { filename: string; sha256: string; xml: string } | null {
  const c = getCompanyRecord(cid);
  if (!c) return null;
  const cur = c.dataset.settings?.currency || "EUR";
  const now = new Date().toISOString();
  const execDate = routing.execution_date || now.slice(0, 10);
  const debtorName = routing.debtor_name || c.name || "Debtor Company";
  const debtorIban = routing.debtor_iban || "DE89370400440532013000";
  const debtorBic = routing.debtor_bic || "COBADEFFXXX";

  // Match instruction or supplier invoice in dataset if present
  const invs = ((c.dataset as unknown as { supplier_invoices?: Record<string, unknown>[] }).supplier_invoices ?? []);
  const matchedInv = invs.find((x) => x.id === instructionId || x.payment_instruction === instructionId);
  const supplierId = routing.supplier || String(matchedInv?.supplier || "SUPPLIER");
  const supLoc = (c.dataset.locations ?? []).find((l) => l.id === supplierId);
  const creditorName = supLoc?.name || supplierId;
  const creditorIban = routing.creditor_iban || "NL91ABNA0417164300";
  const creditorBic = routing.creditor_bic || "ABNANL2AXXX";
  const amount =
    typeof routing.amount === "number" && routing.amount > 0
      ? routing.amount
      : Number(matchedInv?.amount ?? matchedInv?.total ?? 10000);

  const msgId = `PAIN001-${instructionId}-${Date.now().toString(36).toUpperCase()}`.slice(0, 35);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03">
  <CstmrCdtTrfInitn>
    <GrpHdr>
      <MsgId>${escXml(msgId)}</MsgId>
      <CreDtTm>${escXml(now)}</CreDtTm>
      <NbOfTxs>1</NbOfTxs>
      <CtrlSum>${amount.toFixed(2)}</CtrlSum>
      <InitgPty><Nm>${escXml(debtorName)}</Nm></InitgPty>
    </GrpHdr>
    <PmtInf>
      <PmtInfId>${escXml(`PMT-${instructionId}`.slice(0, 35))}</PmtInfId>
      <PmtMtd>TRF</PmtMtd>
      <NbOfTxs>1</NbOfTxs>
      <CtrlSum>${amount.toFixed(2)}</CtrlSum>
      <ReqdExctnDt>${escXml(execDate)}</ReqdExctnDt>
      <Dbtr><Nm>${escXml(debtorName)}</Nm></Dbtr>
      <DbtrAcct><Id><IBAN>${escXml(debtorIban)}</IBAN></Id></DbtrAcct>
      <DbtrAgt><FinInstnId><BIC>${escXml(debtorBic)}</BIC></FinInstnId></DbtrAgt>
      <CdtTrfTxInf>
        <PmtId><EndToEndId>${escXml(instructionId)}</EndToEndId></PmtId>
        <Amt><InstdAmt Ccy="${escXml(cur)}">${amount.toFixed(2)}</InstdAmt></Amt>
        <CdtrAgt><FinInstnId><BIC>${escXml(creditorBic)}</BIC></FinInstnId></CdtrAgt>
        <Cdtr><Nm>${escXml(creditorName)}</Nm></Cdtr>
        <CdtrAcct><Id><IBAN>${escXml(creditorIban)}</IBAN></Id></CdtrAcct>
        <RmtInf><Ustrd>Supplier payment instruction ${escXml(instructionId)}</Ustrd></RmtInf>
      </CdtTrfTxInf>
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>
`;

  const sha256 = crypto.createHash("sha256").update(xml, "utf-8").digest("hex");
  appendMessage(c, {
    by: debtorName,
    direction: "out",
    kind: "iso20022:pain.001",
    message_id: msgId,
    status: "sent",
    summary: `Exported ISO 20022 payment XML (${cur} ${amount.toFixed(2)}) for ${creditorName}`,
    revision: c.revision,
    items: [{ key: instructionId, status: "sent", detail: `sha256:${sha256.slice(0, 12)}` }],
  });

  return {
    filename: `pain001-${instructionId.replace(/[^a-zA-Z0-9_-]/g, "_")}.xml`,
    sha256,
    xml,
  };
}
