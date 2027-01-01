import { localToday } from "./today.ts";

const nf0 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });

const formatCache = new Map<string, Intl.NumberFormat>();
const digitsCache = new Map<string, number>();

export const currencyLocale = (currency: string): string => (currency.toUpperCase() === "INR" ? "en-IN" : "en-US");

export const moneyDigits = (currency: string): number => {
  const code = (currency || "INR").toUpperCase();
  const cached = digitsCache.get(code);
  if (cached !== undefined) return cached;
  let digits = 2;
  try {
    digits = new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch { /* non-ISO currency code: default 2 */ }
  digitsCache.set(code, digits);
  return digits;
};

function getNumberFormat(locale: string, minFrac: number, maxFrac: number): Intl.NumberFormat {
  const key = `${locale}|${minFrac}|${maxFrac}`;
  let fmt = formatCache.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, { minimumFractionDigits: minFrac, maximumFractionDigits: maxFrac });
    formatCache.set(key, fmt);
  }
  return fmt;
}

const currencySymbol = (currency: string): string =>
  currency === "INR" ? "₹" : currency === "USD" ? "$" : currency === "EUR" ? "€" : `${currency} `;

/** Quantities: integers stay integers, small fractional values keep precision. */
export function qty(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (Math.abs(v) < 1e-9) return "0";
  return Math.abs(v) >= 100 ? nf0.format(v) : Math.abs(v) >= 10 ? nf1.format(v) : nf2.format(v);
}

/** Compact money: ₹1.2 Cr / ₹4.5 L / ₹12.3K for INR; K/M/B otherwise. */
export function money(v: number | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const sym = currencySymbol(currency);
  const locale = currencyLocale(currency);
  const digits = moneyDigits(currency);
  const a = Math.abs(v);
  const sign = v < 0 && a >= (digits === 0 ? 0.5 : 0.5 * 10 ** -digits) ? "−" : "";
  if (currency === "INR") {
    if (a >= 1e7) return `${sign}${sym}${nf2.format(a / 1e7)} Cr`;
    if (a >= 1e5) return `${sign}${sym}${nf2.format(a / 1e5)} L`;
  } else {
    if (a >= 1e9) return `${sign}${sym}${getNumberFormat(locale, 0, 1).format(a / 1e9)}B`;
    if (a >= 1e6) return `${sign}${sym}${getNumberFormat(locale, 0, 1).format(a / 1e6)}M`;
  }
  if (a >= 1e3) return `${sign}${sym}${getNumberFormat(locale, 0, 1).format(a / 1e3)}K`;
  return `${sign}${sym}${getNumberFormat(locale, 0, digits).format(a)}`;
}

export const hasMoney = (value: number, currency: string) => {
  const digits = moneyDigits(currency);
  return Math.abs(value) >= 0.5 * 10 ** -digits;
};

/** An exact amount, as on an invoice: ₹2,257.20, $2,257.20, ¥2,257, KWD 2.257 — never compacted. */
export function exactMoney(v: number | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const sym = currencySymbol(currency);
  const digits = moneyDigits(currency);
  const f = 10 ** digits;
  const rounded = Math.round((v + Math.sign(v) * Number.EPSILON * Math.max(1, Math.abs(v))) * f) / f;
  const fmt = getNumberFormat(currencyLocale(currency), digits, digits);
  return `${rounded < 0 ? "−" : ""}${sym}${fmt.format(Math.abs(rounded))}`;
}

/** A per-unit amount: full precision with the currency symbol (₹1,023.4), never compacted. */
export function unitMoney(v: number | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const sym = currencySymbol(currency);
  const a = Math.abs(v);
  const locale = currencyLocale(currency);
  const digits = moneyDigits(currency);
  const maxFrac = a >= 100 ? digits : a >= 10 ? Math.max(1, digits) : Math.max(2, digits);
  const fmt = getNumberFormat(locale, 0, maxFrac);
  const num = a < 1e-9 ? "0" : fmt.format(a);
  return `${v < 0 && a >= 1e-9 ? "−" : ""}${sym}${num}`;
}

/** A price to the smallest currency unit (paisa/cent/fils/yen), where the books move it by less than a unit. */
export function exactPrice(v: number | null | undefined, currency = "INR"): string {
  return exactMoney(v, currency);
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
  if (!parts.length) return [];
  const safeTotal = Number.isFinite(total) ? Math.round(total) : 0;
  const safe = parts.map((p) => (Number.isFinite(p) ? p : 0));
  const out = safe.map(Math.floor);
  let left = safeTotal - out.reduce((a, b) => a + b, 0);
  if (left > 0) {
    const order = safe.map((p, i) => [p - out[i], i] as const).sort((a, b) => b[0] - a[0]);
    let k = 0;
    while (left > 0) { out[order[k % order.length][1]] += 1; left -= 1; k += 1; }
  } else if (left < 0) {
    const order = safe.map((p, i) => [p - out[i], i] as const).sort((a, b) => a[0] - b[0]);
    let k = 0;
    while (left < 0) { out[order[k % order.length][1]] -= 1; left += 1; k += 1; }
  }
  return out;
}

/** How goods travel, in words. */
export const MODES: { mode: string; label: string }[] = [
  { mode: "truck_ftl", label: "Truck (full load)" }, { mode: "truck_ltl", label: "Truck (part load)" }, { mode: "reefer", label: "Refrigerated truck" }, { mode: "rail", label: "Rail" },
  { mode: "sea", label: "Sea" }, { mode: "air", label: "Air" }, { mode: "courier", label: "Courier" },
];
export const modeWord = (mode: string) => MODES.find((m) => m.mode === mode)?.label ?? mode.replace(/_/g, " ");
