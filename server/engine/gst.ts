/** Where an Indian supply is taxed: CGST and SGST inside the company's own state, IGST across a border. Used by the
 *  invoices here and by the documents the browser prints, so both always say the same. */
const STATES: Record<string, string[]> = {
  "01": ["Jammu and Kashmir", "JK", "J&K"], "02": ["Himachal Pradesh", "HP"], "03": ["Punjab", "PB"], "04": ["Chandigarh", "CH"],
  "05": ["Uttarakhand", "UK", "UT", "Uttaranchal"], "06": ["Haryana", "HR"], "07": ["Delhi", "DL", "New Delhi"], "08": ["Rajasthan", "RJ"],
  "09": ["Uttar Pradesh", "UP"], "10": ["Bihar", "BR"], "11": ["Sikkim", "SK"], "12": ["Arunachal Pradesh", "AR"], "13": ["Nagaland", "NL"],
  "14": ["Manipur", "MN"], "15": ["Mizoram", "MZ"], "16": ["Tripura", "TR"], "17": ["Meghalaya", "ML"], "18": ["Assam", "AS"],
  "19": ["West Bengal", "WB"], "20": ["Jharkhand", "JH"], "21": ["Odisha", "OD", "OR", "Orissa"], "22": ["Chhattisgarh", "CG", "CT"],
  "23": ["Madhya Pradesh", "MP"], "24": ["Gujarat", "GJ"],
  "26": ["Dadra and Nagar Haveli and Daman and Diu", "Dadra and Nagar Haveli", "DN", "Daman and Diu", "DD", "25"], "27": ["Maharashtra", "MH"],
  "28": ["Andhra Pradesh (old)"], "29": ["Karnataka", "KA"], "30": ["Goa", "GA"], "31": ["Lakshadweep", "LD"], "32": ["Kerala", "KL"],
  "33": ["Tamil Nadu", "TN"], "34": ["Puducherry", "PY", "Pondicherry"], "35": ["Andaman and Nicobar Islands", "AN"],
  "36": ["Telangana", "TS", "TG"], "37": ["Andhra Pradesh", "AP"], "38": ["Ladakh", "LA"], "97": ["Other Territory"],
};
const plain = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const CODE = new Map(Object.entries(STATES).flatMap(([code, names]) => [...names, code].map((n) => [plain(n), code] as const)));
const normCode = (c: string) => (c === "25" ? "26" : c);
const knownCode = (c: string) => {
  const n = normCode(c);
  return Object.hasOwn(STATES, n) ? n : "";
};

/** The state code of a place: its region when it names an Indian GST state/UT, else the first two digits of its GSTIN if valid; "" when neither says. Merged UT 25 (Daman and Diu) aliases to 26 (DNHDD). */
export function supplyPlace(taxId?: string | null, region?: string | null): string {
  const r = (region ?? "").trim(), t = (taxId ?? "").trim(), named = CODE.get(plain(r));
  if (named) return normCode(named);
  return /^\d\d/.test(t) ? knownCode(t.slice(0, 2)) : "";   // "West" is no state: the GSTIN says it better
}

interface Place { tax_id?: string | null; region?: string | null }
/** CGST and SGST when both places are known to be in one Indian GST state/UT; IGST when they differ or either is unknown. */
export function splitBetween(ours: Place, theirs: Place | undefined): "cgst_sgst" | "igst" {
  const a = supplyPlace(ours.tax_id, ours.region), b = supplyPlace(theirs?.tax_id, theirs?.region);
  return a && b && a === b ? "cgst_sgst" : "igst";
}

/** A product's HSN code. Forms and imports call it `hsn_code`; older companies keep it as `hsn`. */
export function hsnOf(product: object | undefined): string {
  const p = product as { hsn_code?: string | null; hsn?: string | null } | undefined;
  return (p?.hsn_code || p?.hsn || "").trim();
}
/** The state as returns write it, e.g. "27-Maharashtra"; "" when the place doesn't say. */
export function stateName(taxId?: string | null, region?: string | null): string {
  const code = supplyPlace(taxId, region);
  return STATES[code] ? `${code}-${STATES[code][0]}` : "";
}
