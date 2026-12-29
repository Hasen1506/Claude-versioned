/** Canonical helpers shared across engines for reversal links, signed movement quantities, and collision-free map keys. */

const OUT_TYPES = new Set(["issue", "sale", "transfer_out", "scrap", "return"]);

export type KeyPart = string | number | boolean | null | undefined;

/** The movement ID that `m` reverses: checks immutable `reversal_of` first, falling back to `note` ("Reversal of <id>"). */
export function reversalTarget(m: { reversal_of?: string | null; note?: string | null }): string | null {
  if (typeof m.reversal_of === "string" && m.reversal_of.trim()) return m.reversal_of.trim();
  const match = /^Reversal of (.+)$/.exec(m.note ?? "");
  return match ? match[1] : null;
}

/** What a movement does to the quantity in stock (matching `stockbooks.ts:signedQty` semantics). */
export function signedQty(m: { type: string; qty: number; reversal_of?: string | null }): number {
  const sign = m.reversal_of ? -1 : 1;
  if (m.type === "status") return 0;
  if (m.type === "adjustment") return sign * m.qty;
  return sign * (OUT_TYPES.has(m.type) ? -Math.abs(m.qty) : Math.abs(m.qty));
}

function encodeKeyPart(p: KeyPart): KeyPart | { $t: string } {
  if (p === undefined) return { $t: "undefined" };
  if (typeof p === "number" && !Number.isFinite(p)) {
    return { $t: Number.isNaN(p) ? "NaN" : p > 0 ? "Infinity" : "-Infinity" };
  }
  if (Object.is(p, -0)) return 0;
  return p;
}

/** Collision-free composite key from scalar parts (safe for `|`, `/`, NUL, `null`, `undefined`, and non-finite numbers). */
export function tupleKey(...parts: KeyPart[]): string {
  return JSON.stringify(parts.map(encodeKeyPart));
}
