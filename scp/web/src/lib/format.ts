import { localToday } from "./today";

const nf0 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });
const nf3 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 });

/** Quantities: integers stay integers, small fractional values keep precision. */
export function qty(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  if (Math.abs(v) < 1e-9) return "0";
  return Math.abs(v) >= 100 ? nf0.format(v) : Math.abs(v) >= 10 ? nf1.format(v) : nf2.format(v);
}

/** Compact money: ₹1.2 Cr / ₹4.5 L / ₹12.3K for INR; K/M/B otherwise. */
export function money(v: number | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const sym = currency === "INR" ? "₹" : currency === "USD" ? "$" : currency === "EUR" ? "€" : `${currency} `;
  const a = Math.abs(v);
  const sign = v < 0 ? "−" : "";
  if (currency === "INR") {
    if (a >= 1e7) return `${sign}${sym}${nf2.format(a / 1e7)} Cr`;
    if (a >= 1e5) return `${sign}${sym}${nf2.format(a / 1e5)} L`;
  } else {
    if (a >= 1e9) return `${sign}${sym}${nf1.format(a / 1e9)}B`;
    if (a >= 1e6) return `${sign}${sym}${nf1.format(a / 1e6)}M`;
  }
  if (a >= 1e3) return `${sign}${sym}${nf1.format(a / 1e3)}K`;
  return `${sign}${sym}${(currency === "JPY" ? nf0 : currency === "KWD" ? nf3 : nf2).format(a)}`;
}

const nfMoney = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nfKwd = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 3, maximumFractionDigits: 3 });

export const moneyDigits = (currency: string) => currency === "JPY" ? 0 : currency === "KWD" ? 3 : 2;
export const hasMoney = (value: number, currency: string) => Math.abs(value) > (moneyDigits(currency) === 2 ? 0.005 : 0);

/** An exact amount, as on an invoice: ₹2,257.20, never compacted. */
export function exactMoney(v: number | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const sym = currency === "INR" ? "₹" : currency === "USD" ? "$" : currency === "EUR" ? "€" : `${currency} `;
  const format = currency === "JPY" ? nf0 : currency === "KWD" ? nfKwd : nfMoney;
  return `${v < 0 ? "−" : ""}${sym}${format.format(Math.abs(v))}`;
}

/** A per-unit amount: full precision with the currency symbol (₹1,023.4), never compacted. */
export function unitMoney(v: number | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const sym = currency === "INR" ? "₹" : currency === "USD" ? "$" : currency === "EUR" ? "€" : `${currency} `;
  return `${v < 0 ? "−" : ""}${sym}${qty(Math.abs(v))}`;
}

/** A price to the paisa or cent, where the books move it by less than a unit (a moving average). */
const fx2 = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function exactPrice(v: number | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const sym = currency === "INR" ? "₹" : currency === "USD" ? "$" : currency === "EUR" ? "€" : `${currency} `;
  return `${v < 0 ? "−" : ""}${sym}${fx2.format(Math.abs(v))}`;
}

export function pct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  if (!Number.isFinite(v)) return "∞";
  return `${(v * 100).toFixed(digits)}%`;
}

/** The year dates are read in: set from the open dataset's planning start, so only other years print theirs. */
let planYear = new Date().getFullYear();
export function setPlanYear(planningStart: string | null | undefined) {
  if (planningStart) planYear = new Date(planningStart + "T00:00:00").getFullYear();
}

/** A date in tables and text: "Mon 28 Sep", with the year when it isn't the planning year. */
export function day(iso: string | null | undefined): string {
  return dayName(iso, planYear);
}

export const TYPE_LABEL: Record<string, string> = {
  plant: "Plant", dc: "Distribution centre", warehouse: "Warehouse", store: "Store",
  supplier: "Supplier", customer: "Customer",
};

export const KIND_OF_PRODUCT: Record<string, string> = { FG: "Finished goods", SFG: "Semi-finished", RM: "Raw materials", PKG: "Packaging" };

export const ORDER_LABEL: Record<string, string> = { make: "Production", buy: "Purchase", transfer: "Transfer" };

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The one date style for plain-language text: "Mon 28 Sep" (the year only when it is not the planning year). */
export function dayName(iso: string | null | undefined, year?: number): string {
  if (!iso) return "—";
  const d = new Date(iso + "T00:00:00");
  if (Number.isNaN(d.getTime())) return iso;
  const s = `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return year !== undefined && d.getFullYear() !== year ? `${s} ${d.getFullYear()}` : s;
}

/** "28 Sep": for narrow places where the weekday and the year are known from around it. */
export const dayShort = (iso: string): string => dayName(iso).split(" ").slice(1, 3).join(" ");

/** ISO date plus whole days. */
export function addDays(iso: string, n: number): string {
  const safeIso = iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : localToday();
  const delta = Number.isFinite(n) ? Math.trunc(n) : 0;
  const d = new Date(safeIso + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return safeIso;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** "1 order" / "3 orders". */
export const plural = (n: number, one: string, many = `${one}s`) => `${qty(n)} ${n === 1 ? one : many}`;

/** An engine message made readable: ISO dates become "Mon 28 Sep", and "1,234.0 units" loses its ".0". */
export function humanize(message: string): string {
  return message.replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (_, iso: string) => day(iso)).replace(/(\d)\.0\b/g, "$1");
}

/** A planning bucket in words: "the week of Mon 5 Oct", "Mon 5 Oct", "October", "the 10 days from Mon 5 Oct". */
export function bucketWords(b: { start: string; end: string; label?: string }): string {
  const days = Math.round((Date.parse(b.end) - Date.parse(b.start)) / 86_400_000);   // end is exclusive
  if (days === 1) return day(b.start);
  if (days === 7) return `the week of ${day(b.start)}`;
  if (days >= 28 && days <= 31 && b.start.endsWith("-01")) return new Date(b.start + "T00:00:00").toLocaleDateString("en-GB", { month: "long" });
  return `the ${days} days from ${day(b.start)}`;
}

/** Whole numbers that add up to the rounded total: rounding each part by itself can say 183 under a heading of 182. */
export function wholeParts(parts: number[], total: number): number[] {
  const out = parts.map(Math.floor);
  const order = parts.map((p, i) => [p - out[i], i] as const).sort((a, b) => b[0] - a[0]);
  let left = Math.round(total) - out.reduce((a, b) => a + b, 0);
  for (const [, i] of order) if (left > 0) { out[i] += 1; left -= 1; }
  return out;
}

/** How goods travel, in words. */
export const MODES: { mode: string; label: string }[] = [
  { mode: "truck_ftl", label: "Truck (full load)" }, { mode: "truck_ltl", label: "Truck (part load)" }, { mode: "reefer", label: "Refrigerated truck" }, { mode: "rail", label: "Rail" },
  { mode: "sea", label: "Sea" }, { mode: "air", label: "Air" }, { mode: "courier", label: "Courier" },
];
export const modeWord = (mode: string) => MODES.find((m) => m.mode === mode)?.label ?? mode.replace(/_/g, " ");
