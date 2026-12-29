/** Keyboard behaviour shared by everything marked aria-modal: focus moves into it when it opens, Tab stays inside it,
 *  Escape closes it, and focus returns to where it was when it closes. */
const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, iframe, [tabindex]:not([tabindex="-1"])';

export function installKeyboard() {
  scrollAreas();
  let open: HTMLElement | null = null;
  let opener: HTMLElement | null = null;
  let last: HTMLElement | null = null;
  const top = () => [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].at(-1) ?? null;
  const stops = (m: HTMLElement) => [...m.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((e) => e.getClientRects().length > 0);

  document.addEventListener("focusin", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (el && !el.closest('[aria-modal="true"]')) last = el as HTMLElement;
  });
  let modalDue = 0;
  const checkModal = () => {
    modalDue = 0;
    const now = top();
    if (now === open) return;
    if (now && !open) opener = last;
    open = now;
    if (now) { if (!now.contains(document.activeElement)) stops(now)[0]?.focus(); }
    else if (opener?.isConnected && (!document.activeElement || document.activeElement === document.body)) opener.focus({ preventScroll: true });
  };
  const touchesModal = (nodes: NodeList) => {
    for (const n of nodes) {
      if (!(n instanceof Element)) continue;
      if (n.matches('[aria-modal="true"]') || n.querySelector('[aria-modal="true"]')) return true;
    }
    return false;
  };
  new MutationObserver((records) => {
    if (modalDue) return;
    const relevant = open !== null || records.some((r) => touchesModal(r.addedNodes) || touchesModal(r.removedNodes));
    if (relevant) modalDue = requestAnimationFrame(checkModal);
  }).observe(document.body, { childList: true, subtree: true });
  document.addEventListener("keydown", (e) => {
    const m = top();
    if (!m) return;
    if (e.key === "Escape" && !e.defaultPrevented) {
      const close = m.querySelector<HTMLElement>('[data-close], [aria-label^="Close"]');
      if (close) { e.preventDefault(); close.click(); }
    } else if (e.key === "Tab") {
      const s = stops(m);
      const i = s.indexOf(document.activeElement as HTMLElement);
      const to = e.shiftKey ? (i <= 0 ? s.at(-1) : null) : (i === -1 || i === s.length - 1 ? s[0] : null);
      if (to) { e.preventDefault(); to.focus(); }
    }
  });
}

/** An area that scrolls and holds nothing to focus (a wide table, the shop-floor board) takes the focus itself, so the
 *  arrow keys can scroll it. */
function scrollAreas() {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let raf = 0;
  const check = () => {
    raf = 0;
    const areas = [...document.querySelectorAll<HTMLElement>(".table-wrap, .gantt-scroll")];
    // Batch all layout reads before DOM writes to prevent forced synchronous layout thrashing.
    const updates = areas.map((el) => {
      const scrolls = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
      const own = el.dataset.scrollStop === "1";
      const need = scrolls && !el.querySelector(FOCUSABLE);
      return { el, own, need };
    });
    for (const { el, own, need } of updates) {
      if (need && !own) { el.tabIndex = 0; el.dataset.scrollStop = "1"; }
      else if (!need && own) { el.removeAttribute("tabindex"); delete el.dataset.scrollStop; }
    }
  };
  const later = () => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (!raf) raf = requestAnimationFrame(check);
    }, 150);
  };
  const affectsScrollArea = (rec: MutationRecord) => {
    const t = rec.target instanceof Element ? rec.target : null;
    if (t?.closest(".table-wrap, .gantt-scroll")) return true;
    for (const n of rec.addedNodes) {
      if (n instanceof Element && (n.matches(".table-wrap, .gantt-scroll") || n.querySelector(".table-wrap, .gantt-scroll"))) return true;
    }
    return false;
  };
  new MutationObserver((records) => {
    if (records.some(affectsScrollArea)) later();
  }).observe(document.body, { childList: true, subtree: true });
  addEventListener("resize", later);
}
