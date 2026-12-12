/**
 * Pure finite-math guards and input validators for SAPINAXIS 67.
 * Prevents NaN / Infinity propagation in KPIs, margins, fill rates, and demand edits.
 */

export function safeNum(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function safeDiv(numerator: number, denominator: number, fallback = 0): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return fallback;
  }
  const out = numerator / denominator;
  return Number.isFinite(out) ? out : fallback;
}

export function safePct(numerator: number, denominator: number, fallback = 0, clamp01 = false): number {
  const ratio = safeDiv(numerator, denominator, fallback);
  if (!Number.isFinite(ratio)) return fallback;
  if (clamp01) return Math.max(0, Math.min(1, ratio));
  return ratio;
}

export function clampFinite(value: number, min: number, max: number, fallback = min): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export interface DemandValidationResult {
  valid: boolean;
  severity: "ok" | "warning" | "error";
  value: number | null;
  message: string | null;
}

export const EXTREME_DEMAND_THRESHOLD = 100_000;

/**
 * Validates a user-entered demand quantity.
 * - Rejects NaN / non-numeric / negative numbers with an inline error.
 * - Accepts extreme values (> 100,000) with a non-blocking sanity warning.
 */
export function validateDemandInput(raw: string | number): DemandValidationResult {
  const trimmed = typeof raw === "number" ? String(raw) : raw.trim();
  if (trimmed === "") {
    return { valid: false, severity: "error", value: null, message: "Enter a demand quantity (0 or greater)." };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) {
    return { valid: false, severity: "error", value: null, message: "Demand must be a valid finite number." };
  }
  if (n < 0) {
    return {
      valid: false,
      severity: "error",
      value: null,
      message: `Negative demand (${n}) is not allowed — quantity reverted to previous value.`,
    };
  }
  if (n > EXTREME_DEMAND_THRESHOLD) {
    return {
      valid: true,
      severity: "warning",
      value: n,
      message: `Unusually large quantity (${n.toLocaleString("en-IN")} units) saved — verify unit of measure before planning.`,
    };
  }
  return { valid: true, severity: "ok", value: n, message: null };
}

/**
 * Strips teaching prefixes / "(fictional)" tags cleanly for prose display without ugly "'s" suffixes.
 */
export function cleanCompanyDisplayName(name: string | null | undefined): string {
  if (!name) return "this company";
  return name
    .replace(/^Example case:\s*/i, "")
    .replace(/\s*\([^)]*fictional[^)]*\)\s*/gi, "")
    .trim();
}
