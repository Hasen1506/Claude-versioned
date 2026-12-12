/**
 * Safe DOM target guards and document title helpers.
 * Prevents runtime TypeError when global events fire on non-Element targets (Window, Document, Text nodes).
 */

export function closestFromTarget(target: unknown, selector: string): Element | null {
  if (!target || typeof target !== "object") return null;
  const maybeEl = target as { closest?: unknown; parentElement?: unknown };
  if (typeof maybeEl.closest === "function") {
    return (maybeEl.closest as (s: string) => Element | null)(selector);
  }
  const parent = maybeEl.parentElement as { closest?: unknown } | null | undefined;
  if (parent && typeof parent.closest === "function") {
    return (parent.closest as (s: string) => Element | null)(selector);
  }
  return null;
}

export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  return !!closestFromTarget(target, 'input, textarea, select, [contenteditable="true"]');
}

const EXTRA_PAGE_LABELS: Record<string, string> = {
  executive: "Executive Brief",
  verticals: "Verticals Hub",
  msme: "MSME Ops",
  account: "Sign in & Cloud Sync",
  proof: "Mathematical Proof",
  history: "Change History",
  connections: "Connections",
  quality: "Quality Management",
  variants: "Variant Configurator",
  home: "Home",
};

export function pageLabelFor(
  page: string,
  pages: ReadonlyArray<{ id: string; label: string }>,
): string {
  const fromCatalog = pages.find((p) => p.id === page)?.label;
  if (fromCatalog) return fromCatalog;
  if (EXTRA_PAGE_LABELS[page]) return EXTRA_PAGE_LABELS[page];
  if (!page) return "Home";
  return page.charAt(0).toUpperCase() + page.slice(1);
}

export function pageDocumentTitle(
  page: string,
  pages: ReadonlyArray<{ id: string; label: string }>,
  companyName?: string | null,
): string {
  const label = pageLabelFor(page, pages);
  const co = companyName?.trim();
  return co ? `${label} · ${co} — SAPINAXIS 67` : `${label} — SAPINAXIS 67`;
}
