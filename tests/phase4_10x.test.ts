import test from "node:test";
import assert from "node:assert/strict";
process.env.SCP_DISABLE_PERSIST = "1";

import { getExample } from "../server/examples.ts";
import { createCompany, saveBaseVersion, saveCompany, signUp } from "../server/state.ts";
import {
  actSupplierPortalByToken,
  applyPortalAction,
  buildPortalView,
  createPortalLink,
  generateUblOrderXml,
  getSupplierPortalViewByToken,
} from "../server/engine/portal.ts";
import {
  decideHeldChange,
  getCompanyFieldChanges,
  getCompanyHistory,
  listCompanyMembers,
  listHeldChanges,
  mergeCompany,
  previewScenarioPublication,
  publishScenarioToCompany,
  restoreCompanyRevision,
  setCompanyApproval,
  threeWayMergeDatasets,
  upsertCompanyMember,
} from "../server/engine/governance.ts";
import {
  acknowledgeErpOrders,
  authenticateApiKey,
  createApiKey,
  exportErpOrders,
  exportSupplierPaymentIso20022,
  ingestErpOrders,
  ingestErpStock,
  listCompanyMessages,
  runImportJob,
  saveImportJob,
  sendCompanyMail,
  sendRemindersNow,
  tryImportJob,
} from "../server/engine/connectors.ts";
import type { Dataset } from "../server/types.ts";

test("Phase 4.1: Supplier Portal lifecycle, split-delivery confirmation, ASN dispatch/receive & UBL 2.1 XML round-trip", () => {
  const ds = structuredClone(getExample("kitchenware_network")!) as Dataset;
  const owner = signUp(`p4_portal_${Date.now()}@example.com`, "Portal Owner", "SuperSecurePass123!").session.user;

  // Ensure at least one open sent purchase order exists for testing
  const supLoc = ds.locations.find((l) => l.type === "supplier") ?? ds.locations[0];
  const recvLoc = ds.locations.find((l) => l.type !== "supplier") ?? ds.locations[0];
  const prod = ds.products[0];
  ds.purchase_orders = [
    ...(ds.purchase_orders ?? []),
    {
      id: "PO-P4-TEST",
      kind: "standard",
      supplier: supLoc.id,
      location: recvLoc.id,
      order_date: ds.settings.planning_start,
      status: "sent",
    } as any,
  ];
  ds.receipts = [
    ...(ds.receipts ?? []),
    {
      id: "REC-P4-1",
      kind: "purchase",
      po: "PO-P4-TEST",
      location: recvLoc.id,
      product: prod.id,
      qty: 200,
      ordered_qty: 200,
      due_date: ds.settings.planning_start,
      price: 450,
      scheduled: false,
    } as any,
  ];

  const meta = createCompany(owner, ds, "Portal test company");
  const link = createPortalLink(meta.id, supLoc.id, owner.name, 30);
  assert.ok(link?.token, "Portal link should return one-time secret token");

  // External supplier opens portal via X-Portal-Token
  const view = getSupplierPortalViewByToken(link.token!);
  assert.ok(view, "Valid token must open supplier portal view");
  assert.ok(view.lines.some((l) => l.order === "REC-P4-1"), "Sent PO line must appear in supplier portal");

  // Supplier confirms in 2 split deliveries
  const resp = actSupplierPortalByToken(link.token!, "respond", {
    reference: "SUP-ACK-99",
    lines: [
      {
        order: "REC-P4-1",
        parts: [
          { date: ds.settings.planning_start, qty: 120 },
          { date: "2026-10-15", qty: 80 },
        ],
      },
    ],
  });
  assert.ok(resp, "Supplier respond should succeed");
  const lineAfter = resp.view.lines.find((l) => l.order === "REC-P4-1");
  assert.equal(lineAfter?.confirmations.length, 2);
  assert.equal(lineAfter?.confirmed_qty, 200);

  // Supplier dispatches ASN
  const disp = actSupplierPortalByToken(link.token!, "dispatch", {
    reference: "LR-8821",
    shipped_on: ds.settings.planning_start,
    arrives_on: "2026-10-08",
    lines: [{ order: "REC-P4-1", qty: 120, batch: "B-2026" }],
  });
  assert.ok(disp?.id?.startsWith("ASN-"), "Dispatch should issue ASN id");
  assert.equal(disp.view.notices.length, 1);

  // Generate standards-compliant UBL 2.1 Order XML
  const ublXml = generateUblOrderXml(ds, "PO-P4-TEST");
  assert.ok(ublXml.includes("urn:oasis:names:specification:ubl:schema:xsd:Order-2"));
  assert.ok(ublXml.includes("<cbc:ID>PO-P4-TEST</cbc:ID>"));
  assert.ok(ublXml.includes("<cbc:ID>REC-P4-1</cbc:ID>"));

  // Ingest UBL 2.1 DespatchAdvice XML message directly
  const ublDespatch = `<DespatchAdvice><cbc:ID>DA-55</cbc:ID><cbc:IssueDate>${ds.settings.planning_start}</cbc:IssueDate><cac:DespatchLine><cbc:DeliveredQuantity>80</cbc:DeliveredQuantity><cac:OrderLineReference><cbc:LineID>REC-P4-1</cbc:LineID></cac:OrderLineReference></cac:DespatchLine></DespatchAdvice>`;
  const msgRes = applyPortalAction(ds, { action: "message", supplier: supLoc.id, xml: ublDespatch });
  assert.ok(msgRes.id?.startsWith("ASN-"));
  const recvRes = applyPortalAction(msgRes.dataset, { action: "receive_notice", notice: msgRes.id! });
  assert.ok(recvRes.message.includes("Received goods"));
  assert.ok(buildPortalView(recvRes.dataset, supLoc.id).notices.some((n) => n.status === "received"));
});

test("Phase 4.2: RBAC Members, 4-Eyes Approval Held Changes, 3-Way Structural Merge & Scenario Publication", () => {
  const base = structuredClone(getExample("kitchenware_network")!) as Dataset;
  const ts = Date.now();
  const owner = signUp(`p4_owner_${ts}@example.com`, "Exec Owner", "SuperSecurePass123!").session.user;
  const planner = signUp(`p4_planner_${ts}@example.com`, "Regional Planner", "SuperSecurePass123!").session.user;

  const meta = createCompany(owner, base, "Initial governance seed");
  const members = upsertCompanyMember(meta.id, owner, {
    email: planner.email,
    role: "planner",
    places: [base.locations[0].id],
    families: ["Mixer grinders"],
  });
  assert.equal(members?.length, 2);
  assert.equal(listCompanyMembers(meta.id, owner.email)?.find((m) => m.email === planner.email)?.role, "planner");

  // Enable 4-eyes approval: planner's save is held until owner approves
  setCompanyApproval(meta.id, owner, true);
  const editedByPlanner = structuredClone(base);
  editedByPlanner.settings.horizon_days = 120;
  const saveAttempt = saveCompany(meta.id, planner, editedByPlanner, 1, "Extend horizon to 120d");
  assert.ok(saveAttempt && !saveAttempt.conflict);
  assert.equal(saveAttempt.report.saved, false);
  assert.ok(saveAttempt.report.held?.id, "Planner edit must be held when approval=true");

  const pending = listHeldChanges(meta.id, owner, "pending");
  assert.equal(pending?.length, 1);

  // Owner approves held change -> commits revision 2 with field-level audit trail
  const approved = decideHeldChange(meta.id, pending![0].id, owner, "approve", "Approved for Q4");
  assert.equal(approved?.saved, true);
  assert.equal(approved?.meta.revision, 2);
  assert.ok((getCompanyHistory(meta.id, owner.email)?.length ?? 0) >= 2);
  assert.ok(
    getCompanyFieldChanges(meta.id, owner.email, "horizon_days")?.some((f) => f.field === "horizon_days" && f.new === 120),
    "Field-level audit log must record horizon_days change",
  );

  // True 3-Way Structural Merge: non-overlapping edits auto-merge; overlapping field produces Clash
  const theirs = structuredClone(base);
  theirs.settings.horizon_days = 150;
  theirs.products[0].price = 3200; // theirs changed product 0 price
  const mine = structuredClone(base);
  mine.settings.horizon_days = 180; // CLASH on settings.horizon_days
  mine.products[1].price = 1550; // non-overlapping edit on product 1 price

  const { merged, report } = threeWayMergeDatasets(base, theirs, mine, { "settings:settings": "mine" });
  assert.equal(report.clashes.length, 1, "Expected exactly 1 clash on settings.horizon_days");
  assert.equal(merged.settings.horizon_days, 180, "Explicit choose='mine' must win clash");
  assert.equal(merged.products[0].price, 3200, "Theirs non-overlapping edit preserved");
  assert.equal(merged.products[1].price, 1550, "Mine non-overlapping edit preserved");

  // Company-level merge endpoint + point-in-time restore
  const mRes = mergeCompany(meta.id, owner, { base, dataset: mine, base_revision: 1, choose: { "settings:settings": "mine" } });
  assert.equal(mRes?.saved, true);
  const restored = restoreCompanyRevision(meta.id, owner, 1);
  assert.equal(restored?.saved, true);
  assert.equal((restored?.dataset as unknown as Dataset).settings.horizon_days, base.settings.horizon_days);

  // Scenario publication preview & publish
  const scenDs = structuredClone(base);
  scenDs.settings.horizon_days = 210;
  const ver = saveBaseVersion(scenDs, "Q4 Expansion Scenario", "Publish test");
  const prev = previewScenarioPublication(meta.id, ver.id, owner.email);
  assert.ok(prev && prev.plan_sha256.length === 64);
  const pub = publishScenarioToCompany(meta.id, ver.id, owner, { base_revision: prev.base_revision, plan_sha256: prev.plan_sha256 });
  assert.equal(pub?.status, "applied");
});

test("Phase 4.3: Scoped API Keys, Live Bidirectional ERP Connectors, Scheduled Imports, Mail & ISO 20022 Export", async () => {
  const ds = structuredClone(getExample("kitchenware_network")!) as Dataset;
  const owner = signUp(`p4_erp_${Date.now()}@example.com`, "IT Director", "SuperSecurePass123!").session.user;
  const meta = createCompany(owner, ds, "ERP Connector Corp");

  // Scoped API Key issuance & authentication
  const apiKey = createApiKey(meta.id, "SAP S/4HANA Gateway", "planner", owner.name);
  assert.ok(apiKey?.token?.startsWith("scp_ak_"));
  const auth = authenticateApiKey(apiKey.token!, meta.id);
  assert.ok(auth && auth.key.name === "SAP S/4HANA Gateway");

  // Bidirectional ERP REST ingest (orders + stock) & outbound PO export + acknowledge
  const loc = ds.locations.find((l) => l.type !== "supplier") ?? ds.locations[0];
  const prod = ds.products[0];
  const ordRes = ingestErpOrders(
    meta.id,
    {
      message_id: "SAP-MSG-001",
      orders: [{ id: "SO-SAP-9001", location: loc.id, product: prod.id, date: ds.settings.planning_start, qty: 75 }],
    },
    "API:SAP S/4HANA Gateway",
  );
  assert.equal(ordRes?.message.status, "applied");

  const stkRes = ingestErpStock(
    meta.id,
    { stock: [{ location: loc.id, product: prod.id, on_hand: 420 }] },
    "API:SAP S/4HANA Gateway",
  );
  assert.equal(stkRes?.message.status, "applied");

  const poExport = exportErpOrders(meta.id, "purchase");
  assert.ok(poExport && poExport.kind === "purchase");
  const ackRes = acknowledgeErpOrders(meta.id, { items: [] }, "API:SAP S/4HANA Gateway");
  assert.ok(ackRes?.message);

  // Scheduled import job + Try CSV sandbox + Run
  const jobsState = saveImportJob(meta.id, { name: "Nightly Orders CSV", kind: "orders", format: "csv", every: "daily" }, undefined, owner.email);
  assert.equal(jobsState?.jobs.length, 1);
  const tried = tryImportJob(
    meta.id,
    {
      job: { kind: "orders", format: "csv" },
      content: `id,location,product,date,qty\nSO-CSV-1,${loc.id},${prod.id},${ds.settings.planning_start},50`,
    },
    owner.name,
  );
  assert.equal(tried?.rows.length, 1);
  assert.deepEqual(tried?.columns, ["id", "location", "product", "date", "qty"]);
  const ran = await runImportJob(meta.id, jobsState!.jobs[0].id, owner.name, false);
  assert.ok(Array.isArray(ran) && ran.length === 1);

  // Mail & Digest Reminders
  const sent = sendCompanyMail(meta.id, { kind: "po", ref: "PO-1", to: ["vendor@example.com"], subject: "PO Dispatch" }, owner.name);
  assert.equal(sent?.status, "preview", "with no mail server set up, nothing is claimed as sent");
  const rem = sendRemindersNow(meta.id, owner.name);
  assert.equal(rem?.length, 1);

  // ISO 20022 pain.001.001.03 Bank Payment XML Export with SHA-256 checksum
  const iso = exportSupplierPaymentIso20022(meta.id, "PAY-2026-001", {
    amount: 145000.5,
    debtor_iban: "DE89370400440532013000",
    creditor_iban: "NL91ABNA0417164300",
  });
  assert.ok(iso, "ISO 20022 payment XML export should succeed");
  assert.ok(iso.xml.includes("urn:iso:std:iso:20022:tech:xsd:pain.001.001.03"));
  assert.ok(iso.xml.includes("<CtrlSum>145000.50</CtrlSum>"));
  assert.equal(iso.sha256.length, 64);

  // Message log recorded all ERP, import, mail, and ISO 20022 events
  const msgs = listCompanyMessages(meta.id);
  assert.ok((msgs?.length ?? 0) >= 5);
});
