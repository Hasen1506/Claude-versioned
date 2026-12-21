import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adaptNavForIndustry,
  adaptStagesForIndustry,
  buildAskPlaceholder,
  detectIndustryType,
  INDUSTRY_PROFILES,
  resolveIndustryProfile,
} from "../scp/web/src/lib/industryProfile.ts";
import { NAV } from "../scp/web/src/lib/nav.ts";
import { SAP_PROCESS_STAGES } from "../scp/web/src/lib/processBlueprint.ts";
import { companyIdFromRoom } from "../server/realtime.ts";
import { createCompany, deleteCompany, signUp } from "../server/state.ts";
import { buildVerticalsHub } from "../server/engine/verticals.ts";
import type { Dataset } from "../server/types.ts";

function miniDs(overrides: Record<string, unknown> = {}): Dataset {
  return {
    settings: {
      company_name: "Generic Corp",
      currency: "USD",
      planning_start: "2026-01-05",
      ...((overrides.settings as Record<string, unknown>) ?? {}),
    },
    locations: (overrides.locations as unknown[]) ?? [],
    products: (overrides.products as unknown[]) ?? [],
    location_products: [],
    production_sources: (overrides.production_sources as unknown[]) ?? [],
    purchasing_sources: (overrides.purchasing_sources as unknown[]) ?? [],
    lanes: [],
    demand: [],
    history: [],
    batches: (overrides.batches as unknown[]) ?? [],
    events: (overrides.events as unknown[]) ?? [],
  } as unknown as Dataset;
}

describe("SAP Industry-Adaptive Blueprint Engine & Realtime RBAC", () => {
  it("honors explicit settings.industry over heuristic detection on both frontend and backend verticals", () => {
    const ds = miniDs({
      settings: { company_name: "Helios Biologics Pharma", industry: "wholesale_distribution" },
    });
    assert.equal(detectIndustryType(ds), "wholesale_distribution");
    const hub = buildVerticalsHub(ds);
    assert.equal(hub.recommended_vertical, "working_capital");
  });

  it("auto-detects all 6 industry profiles accurately from company & topology signals", () => {
    assert.equal(detectIndustryType(miniDs({ settings: { company_name: "Coromandel Pumps" } })), "discrete_mfg");
    assert.equal(detectIndustryType(miniDs({ settings: { company_name: "Helios Biologics" } })), "process_pharma");
    assert.equal(detectIndustryType(miniDs({ settings: { company_name: "NordChem Specialty" } })), "process_pharma");
    assert.equal(detectIndustryType(miniDs({ settings: { company_name: "Stratos Aero MRO" } })), "hightech_aero");
    assert.equal(detectIndustryType(miniDs({ settings: { company_name: "Apex Silicon Systems" } })), "hightech_aero");
    assert.equal(detectIndustryType(miniDs({ settings: { company_name: "SwiftCart Consumer Quick-Comm" } })), "retail_omnichannel");
    assert.equal(detectIndustryType(miniDs({ settings: { company_name: "Bharat Trade C&F" } })), "wholesale_distribution");
    assert.equal(detectIndustryType(miniDs({ settings: { company_name: "Deccan Bottling Co." } })), "cpg_beverage");

    // Structural detection for custom non-factory company with stores -> Retail
    assert.equal(
      detectIndustryType(
        miniDs({
          settings: { company_name: "My Custom Brand" },
          locations: [{ id: "ST-1", name: "Flagship Store", type: "store" }],
        }),
      ),
      "retail_omnichannel",
    );
    // Structural detection for custom non-factory distributor with DCs -> Wholesale
    assert.equal(
      detectIndustryType(
        miniDs({
          settings: { company_name: "Apex Traders" },
          locations: [{ id: "DC-1", name: "Central Depot", type: "dc" }],
        }),
      ),
      "wholesale_distribution",
    );
  });

  it("streamlines navigation & renumbers tabs for Retail/Wholesale while allowing showAllModules restore", () => {
    const retail = INDUSTRY_PROFILES.retail_omnichannel;
    const { groups, hiddenCount } = adaptNavForIndustry(NAV, retail, false);
    assert.ok(hiddenCount >= 4, "Retail should hide factory PP/DS, machines, variants, job work, capacity");
    const allIds = groups.flatMap((g) => g.items.flatMap((it) => (it.tabs ? it.tabs.map((t) => t.id) : [it.id])));
    assert.ok(!allIds.includes("schedule"), "PP/DS factory schedule hidden for Retail");
    assert.ok(!allIds.includes("machines"), "Factory machines hidden for Retail");
    assert.ok(!allIds.includes("variants"), "ATO/CTO variants hidden for Retail");
    assert.ok(allIds.includes("plan"), "DRP replenishment plan remains visible");
    const supplyItem = groups.flatMap((g) => g.items).find((it) => it.id === "plan");
    assert.equal(supplyItem?.label, "DRP & Replenishment");
    assert.equal(supplyItem?.tabs?.[0]?.label, "Inventory policy");
    assert.equal(supplyItem?.tabs?.[3]?.label, "DRP Replenishment");
    assert.ok(
      supplyItem?.tabs?.every((t) => !/^\d+\.\s/.test(t.label)),
      "Section tabs should stay unnumbered so FlowRibbon is the single 1-7 numbering system",
    );

    // Restoring all modules brings factory screens back
    const expanded = adaptNavForIndustry(NAV, retail, true);
    assert.equal(expanded.hiddenCount, 0);
    const expandedIds = expanded.groups.flatMap((g) => g.items.flatMap((it) => (it.tabs ? it.tabs.map((t) => t.id) : [it.id])));
    assert.ok(expandedIds.includes("schedule"));
    assert.ok(expandedIds.includes("machines"));
  });

  it("adapts 7-stage FlowRibbon labels & targets per industry", () => {
    const pharmaStages = adaptStagesForIndustry(SAP_PROCESS_STAGES, INDUSTRY_PROFILES.process_pharma);
    assert.equal(pharmaStages[5].shortLabel, "Batch MRP Live");
    assert.equal(pharmaStages[6].target, "quality");

    const wholesaleStages = adaptStagesForIndustry(SAP_PROCESS_STAGES, INDUSTRY_PROFILES.wholesale_distribution);
    assert.equal(wholesaleStages[5].shortLabel, "Hub-Spoke DRP");
    assert.equal(wholesaleStages[6].target, "verticals");

    const discreteStages = adaptStagesForIndustry(SAP_PROCESS_STAGES, INDUSTRY_PROFILES.discrete_mfg);
    assert.equal(discreteStages[6].target, "schedule");
  });

  it("builds dynamic Ask-the-Plan placeholder without hardcoded twin leaks", () => {
    const ds = miniDs({
      settings: { company_name: "Helios Biologics" },
      products: [{ id: "VAX-01", name: "mRNA Vial 5ml", type: "FG" }],
      locations: [
        { id: "HOSP-1", name: "Apollo Hospitals", type: "customer" },
        { id: "SUP-1", name: "BioVial Glass", type: "supplier" },
      ],
    });
    const ph = buildAskPlaceholder(ds, resolveIndustryProfile(ds));
    assert.ok(ph.includes("mRNA Vial 5ml"));
    assert.ok(ph.includes("Apollo Hospitals"));
    assert.ok(ph.includes("BioVial Glass"));
    assert.ok(!/kettle|hindalco|mg-750/i.test(ph));
  });

  it("resolves both co: and company: prefixes in WebSocket room RBAC guard", () => {
    const email = `ws-prefix-${Date.now()}@example.com`;
    const { session } = signUp(email, "WS Tester", "StrongPass!23456");
    const meta = createCompany(session.user, miniDs({ settings: { company_name: "WS Prefix Co" } }), "init");
    try {
      assert.equal(companyIdFromRoom(`co:${meta.id}`), meta.id);
      assert.equal(companyIdFromRoom(`company:${meta.id}`), meta.id);
      assert.equal(companyIdFromRoom(meta.id), meta.id);
      assert.equal(companyIdFromRoom("co:nonexistent-id-999"), null);
    } finally {
      deleteCompany(meta.id, email);
    }
  });
});
