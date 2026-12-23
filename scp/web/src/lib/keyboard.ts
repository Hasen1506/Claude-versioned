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

  document.addEventListener("focusin", (e) => { if (!(e.target as Element).closest('[aria-modal="true"]')) last = e.target as HTMLElement; });
  new MutationObserver(() => {
    const now = top();
    if (now === open) return;
    if (now && !open) opener = last;
    open = now;
    if (now) { if (!now.contains(document.activeElement)) stops(now)[0]?.focus(); }
    else if (opener?.isConnected && (!document.activeElement || document.activeElement === document.body)) opener.focus({ preventScroll: true });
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
  let due = 0;
  const check = () => {
    due = 0;
    for (const el of document.querySelectorAll<HTMLElement>(".table-wrap, .gantt-scroll")) {
      const scrolls = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
      const own = el.dataset.scrollStop === "1";
      const need = scrolls && !el.querySelector(FOCUSABLE);
      if (need && !own) { el.tabIndex = 0; el.dataset.scrollStop = "1"; }
      else if (!need && own) { el.removeAttribute("tabindex"); delete el.dataset.scrollStop; }
    }
  };
  const later = () => { due ||= requestAnimationFrame(check); };
  new MutationObserver(later).observe(document.body, { childList: true, subtree: true });
  addEventListener("resize", later);
}
