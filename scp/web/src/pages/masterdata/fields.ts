// Which fields can be changed in the table or typed in the quick-add row.
import type { ValidationResult } from "../../api/types";
import type { CollectionKey } from "../../model/collections";

export const NO_ASIDE: NonNullable<ValidationResult["set_aside"]> = [];
export type Obj = Record<string, unknown>;

export interface EditableFieldDef {
  field: string;
  label: string;
  kind: "number" | "text" | "select";
  options?: string[];
}

/** High-frequency fields supported for inline grid editing and multi-row bulk edits. */
export const QUICK_FIELDS: Partial<Record<CollectionKey, EditableFieldDef[]>> = {
  location_products: [
    { field: "on_hand", label: "On hand (units)", kind: "number" },
    { field: "strategy", label: "Strategy", kind: "select", options: ["MTS", "MTS_CONSUME", "MTO", "ATO", "ASSEMBLY"] },
    { field: "unit_value", label: "Unit value", kind: "number" },
  ],
  products: [
    { field: "name", label: "Name", kind: "text" },
    { field: "type", label: "Type", kind: "select", options: ["FG", "SFG", "RM", "PKG"] },
    { field: "family", label: "Family", kind: "text" },
    { field: "weight_kg", label: "Weight (kg)", kind: "number" },
  ],
  locations: [
    { field: "name", label: "Name", kind: "text" },
    { field: "region", label: "Region", kind: "text" },
    { field: "type", label: "Type", kind: "select", options: ["plant", "dc", "warehouse", "store", "supplier", "customer"] },
  ],
  purchasing_sources: [
    { field: "lead_time_days", label: "Lead time (days)", kind: "number" },
    { field: "price", label: "Unit price", kind: "number" },
    { field: "min_order_qty", label: "MOQ", kind: "number" },
    { field: "priority", label: "Priority", kind: "select", options: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] },
  ],
  resources: [
    { field: "units", label: "Units", kind: "number" },
    { field: "shifts_per_day", label: "Shifts/day", kind: "select", options: ["1", "2", "3"] },
    { field: "efficiency", label: "Efficiency", kind: "number" },
  ],
  demand: [
    { field: "qty", label: "Qty", kind: "number" },
    { field: "priority", label: "Priority", kind: "select", options: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] },
  ],
  receipts: [
    { field: "qty", label: "Qty", kind: "number" },
  ],
  changeovers: [
    { field: "hours", label: "Setup hours", kind: "number" },
  ],
};

export function findInlineField(ckey: CollectionKey, colLabel: string): EditableFieldDef | undefined {
  const defs = QUICK_FIELDS[ckey];
  if (!defs) return undefined;
  const low = colLabel.toLowerCase();
  return defs.find((d) => d.label.toLowerCase() === low || d.field.toLowerCase() === low);
}

interface QuickAddField {
  key: string;
  label: string;
  kind: "text" | "number" | "select" | "date" | "entity";
  entity?: string;
  options?: string[];
  placeholder?: string;
  width?: number;
}

export const QUICK_ADD_SPEC: Partial<Record<CollectionKey, QuickAddField[]>> = {
  products: [
    { key: "id", label: "Product ID *", kind: "text", placeholder: "e.g. SKU-NEW", width: 145 },
    { key: "name", label: "Product name", kind: "text", placeholder: "e.g. Ceramic Teapot", width: 200 },
    { key: "type", label: "Type", kind: "select", options: ["FG", "SFG", "RM", "PKG"], width: 95 },
    { key: "family", label: "Product family", kind: "entity", entity: "family", placeholder: "Pick or type…", width: 165 },
  ],
  locations: [
    { key: "id", label: "Location ID *", kind: "text", placeholder: "e.g. STORE-WEST", width: 145 },
    { key: "name", label: "Site name", kind: "text", placeholder: "e.g. West Retail Store", width: 200 },
    { key: "type", label: "Site type", kind: "select", options: ["store", "dc", "warehouse", "plant", "supplier", "customer"], width: 120 },
    { key: "region", label: "Region", kind: "entity", entity: "region", placeholder: "Pick or type…", width: 155 },
  ],
  location_products: [
    { key: "location", label: "Location *", kind: "entity", entity: "location", width: 185 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 185 },
    { key: "on_hand", label: "On hand (units)", kind: "number", placeholder: "0", width: 115 },
    { key: "unit_value", label: "Unit cost", kind: "number", placeholder: "25", width: 105 },
  ],
  resources: [
    { key: "id", label: "Resource ID *", kind: "text", placeholder: "e.g. LINE-2", width: 135 },
    { key: "name", label: "Machine / line name", kind: "text", placeholder: "e.g. Assembly Line 2", width: 190 },
    { key: "location", label: "Plant *", kind: "entity", entity: "location", width: 175 },
    { key: "shifts_per_day", label: "Shifts / day", kind: "select", options: ["1", "2", "3"], width: 105 },
  ],
  production_sources: [
    { key: "location", label: "Plant *", kind: "entity", entity: "location", width: 180 },
    { key: "product", label: "Output product *", kind: "entity", entity: "product", width: 180 },
    { key: "lead_time_days", label: "Lead time (days)", kind: "number", placeholder: "2", width: 115 },
  ],
  purchasing_sources: [
    { key: "supplier", label: "Supplier *", kind: "entity", entity: "location", width: 175 },
    { key: "location", label: "Receiving site *", kind: "entity", entity: "location", width: 175 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 175 },
    { key: "lead_time_days", label: "Lead time (d)", kind: "number", placeholder: "7", width: 105 },
    { key: "price", label: "Unit price", kind: "number", placeholder: "10", width: 100 },
  ],
  demand: [
    { key: "location", label: "Location *", kind: "entity", entity: "location", width: 180 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 180 },
    { key: "date", label: "Due date *", kind: "date", width: 145 },
    { key: "qty", label: "Quantity", kind: "number", placeholder: "100", width: 105 },
  ],
  receipts: [
    { key: "kind", label: "Supply kind", kind: "select", options: ["purchase", "production", "transfer"], width: 120 },
    { key: "location", label: "Receiving site *", kind: "entity", entity: "location", width: 175 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 175 },
    { key: "due_date", label: "Due date *", kind: "date", width: 145 },
    { key: "qty", label: "Quantity", kind: "number", placeholder: "100", width: 100 },
  ],
  history: [
    { key: "location", label: "Location *", kind: "entity", entity: "location", width: 180 },
    { key: "product", label: "Product *", kind: "entity", entity: "product", width: 180 },
    { key: "date", label: "Sales date *", kind: "date", width: 145 },
    { key: "qty", label: "Units sold", kind: "number", placeholder: "100", width: 105 },
  ],
  lanes: [
    { key: "origin", label: "From location *", kind: "entity", entity: "location", width: 195 },
    { key: "destination", label: "To location *", kind: "entity", entity: "location", width: 195 },
  ],
  bins: [
    { key: "location", label: "Warehouse *", kind: "entity", entity: "location", width: 175 },
    { key: "id", label: "Bin code *", kind: "text", placeholder: "e.g. A-01-01", width: 135 },
    { key: "storage_type", label: "Zone", kind: "entity", entity: "storage_type", width: 150 },
    { key: "max_qty", label: "Max units", kind: "number", placeholder: "500", width: 100 },
  ],
};
