import { GLOSSARY } from "../lib/glossary";
import { Children, cloneElement, isValidElement, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode, type RefObject } from "react";
import { showDetail } from "./detail";
import { useReadOnly, useStore } from "../state/store";

export type Severity = "error" | "warning" | "info" | "ok";

/** Status never relies on color alone: icon + label, always. */
export function SevIcon({ sev }: { sev: Severity }) {
  const common = { className: "sev-icon", viewBox: "0 0 16 16", "aria-hidden": true } as const;
  if (sev === "error")
    return (
      <svg {...common}><circle cx="8" cy="8" r="7" fill="var(--critical)" /><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" /></svg>
    );
  if (sev === "warning")
    return (
      <svg {...common}><path d="M8 1.5l7 12.5H1z" fill="var(--warning)" /><path d="M8 6v4" stroke="#000" strokeWidth="1.5" strokeLinecap="round" /><circle cx="8" cy="12" r=".9" fill="#000" /></svg>
    );
  if (sev === "ok")
    return (
      <svg {...common}><circle cx="8" cy="8" r="7" fill="var(--good)" /><path d="M4.8 8.2l2.2 2.2 4.2-4.6" stroke="#fff" strokeWidth="1.6" fill="none" strokeLinecap="round" /></svg>
    );
  return (
    <svg {...common}><circle cx="8" cy="8" r="7" fill="var(--accent)" /><path d="M8 7v4.5" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" /><circle cx="8" cy="4.8" r=".95" fill="#fff" /></svg>
  );
}

const SEV_LABEL: Record<Severity, string> = { error: "Error", warning: "Warning", info: "Info", ok: "OK" };

export function Badge({ sev, children }: { sev?: Severity; children?: ReactNode }) {
  return (
    <span className={`badge ${sev ?? ""}`}>
      {sev && <SevIcon sev={sev} />}
      {children ?? (sev ? SEV_LABEL[sev] : null)}
    </span>
  );
}

/** Controls that change the company's data: disabled for a viewer, with the reason on hover (N62). Takes no room of its
 * own in the layout. */
export function Edits({ children }: { children: ReactNode }) {
  const ro = useReadOnly();
  return <fieldset className="edits" disabled={ro} title={ro ? "View only: you are a viewer of this company" : undefined}>{children}</fieldset>;
}

/** A table whose rows become cards on a phone. Each cell carries its column's heading, so nothing has to be labelled twice. */
export function CardTable({ children, className, label, testId }: { children: ReactNode; className?: string; label?: string; testId?: string }) {
  const table = useRef<HTMLTableElement>(null);
  useLayoutEffect(() => {
    const heads = [...(table.current?.tHead?.rows[0]?.cells ?? [])].map((c) => (c.querySelector(".sr") ? "" : c.textContent?.trim() ?? ""));   // a heading only screen readers get names a button that says it itself
    for (const body of table.current?.tBodies ?? []) for (const row of body.rows) {
      if (row.cells.length !== heads.length) continue;
      [...row.cells].forEach((cell, i) => { if (heads[i] && cell.dataset.label !== heads[i]) cell.dataset.label = heads[i]!; });
    }
  });
  return <table ref={table} aria-label={label} data-testid={testId} className={`t cards ${className ?? ""}`}>{children}</table>;
}

export function Panel({ title, actions, children, flush, className }: {
  title?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean; className?: string;
}) {
  return (
    <section className={`panel ${className ?? ""}`}>
      {(title || actions) && (
        <div className="panel-head">
          {typeof title === "string" ? <h3>{title}</h3> : title}
          <span className="spacer" />
          {actions}
        </div>
      )}
      <div className={`panel-body ${flush ? "flush" : ""}`}>{children}</div>
    </section>
  );
}

/** A bar that scrolls sideways on a phone shows the chosen tab, without moving the page itself. */
export function useKeepInView(bar: RefObject<HTMLElement>, chosen: string, value: string) {
  useEffect(() => {
    const nav = bar.current, on = nav?.querySelector<HTMLElement>(chosen);
    if (!nav || !on || nav.scrollWidth <= nav.clientWidth) return;
    nav.scrollLeft += on.getBoundingClientRect().left - nav.getBoundingClientRect().left - (nav.clientWidth - on.offsetWidth) / 2;
  }, [bar, chosen, value]);
}

/** `more` marks the tabs used now and then: they wait under "More", and the open one of them stands in the row. */
export function Tabs<T extends string>({ tabs, value, onChange, idPrefix, label }: {
  tabs: { id: T; label: string; count?: number; more?: boolean }[];
  value: T;
  onChange: (v: T) => void;
  /** When set, attaches `id` and `aria-controls={`${idPrefix}-panel-${t.id}`}` matching `<TabPanel idPrefix={idPrefix} tab={t.id} />`. */
  idPrefix?: string;
  label?: string;
}) {
  const bar = useRef<HTMLDivElement>(null);
  useKeepInView(bar, "[aria-selected=true]", value);
  const visible = tabs.filter((t) => !t.more || t.id === value);
  const later = tabs.filter((t) => t.more && t.id !== value);
  const onTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let next = -1;
    if (e.key === "ArrowRight") next = (idx + 1) % visible.length;
    else if (e.key === "ArrowLeft") next = (idx - 1 + visible.length) % visible.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = visible.length - 1;
    if (next < 0) return;
    e.preventDefault();
    const target = visible[next];
    if (!target) return;
    onChange(target.id);
    bar.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };
  const row = (
    <div ref={bar} className="tabs" role="tablist" aria-label={label}>
      {visible.map((t, idx) => (
        // a page's settings tab sits apart at the end, so the tabs for the work itself read first
        <button key={t.id}
          id={idPrefix ? `${idPrefix}-tab-${t.id}` : undefined}
          role="tab"
          aria-selected={t.id === value}
          aria-controls={idPrefix ? `${idPrefix}-panel-${t.id}` : undefined}
          tabIndex={t.id === value ? 0 : -1}
          className={`tab ${t.id === value ? "active" : ""} ${t.id === "settings" ? "aside" : ""}`}
          onKeyDown={(e) => onTabKeyDown(e, idx)}
          onClick={() => onChange(t.id)}>
          {t.label}
          {!!t.count && <span className="count">{t.count}</span>}
        </button>
      ))}
    </div>
  );
  if (!later.length) return row;
  return (
    <div className="tabs-row">
      {row}
      <MenuButton label="More" name="More tabs" className="tab">
        {later.map((t) => <button key={t.id} type="button" role="menuitem" data-close onClick={() => onChange(t.id)}>
          {t.label}{t.count ? <span className="count">{t.count}</span> : null}</button>)}
      </MenuButton>
    </div>
  );
}

/** Companion panel for `<Tabs idPrefix={...} />` providing `role="tabpanel"` and `aria-labelledby`. */
export function TabPanel({ idPrefix, tab, active = true, className, children }: {
  idPrefix: string; tab: string; active?: boolean; className?: string; children: ReactNode;
}) {
  if (!active) return null;
  return (
    <div id={`${idPrefix}-panel-${tab}`} role="tabpanel" aria-labelledby={`${idPrefix}-tab-${tab}`} className={className} tabIndex={0}>
      {children}
    </div>
  );
}

/** A button that opens a short list of choices. Escape, arrows, Home/End, a click outside or a choice navigates/closes it. */
export function MenuButton({ label, name = label, className = "btn", children }: { label: string; name?: string; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const items = () => [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
  useEffect(() => {
    if (!open) return;
    const off = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); button.current?.focus(); } };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", esc); };
  }, [open]);
  const onTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      requestAnimationFrame(() => {
        const list = items();
        (e.key === "ArrowUp" ? list.at(-1) : list[0])?.focus();
      });
    }
  };
  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const list = items();
    if (!list.length) return;
    const i = list.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = (i + 1) % list.length;
    else if (e.key === "ArrowUp") next = (i - 1 + list.length) % list.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    if (next >= 0) {
      e.preventDefault();
      list[next]?.focus();
    }
  };
  return (
    <div className="menu-wrap" ref={ref}>
      <button ref={button} type="button" className={className} aria-label={name} aria-haspopup="menu" aria-expanded={open}
        onKeyDown={onTriggerKeyDown} onClick={() => setOpen(!open)}>{label} <span aria-hidden>▾</span></button>
      {open && <div ref={menuRef} className="menu" role="menu" aria-label={name} onKeyDown={onMenuKeyDown}
        onClick={(e) => { if ((e.target as HTMLElement).closest("[data-close]")) setOpen(false); }}>{children}</div>}
    </div>
  );
}

/** The shape of a page while it opens: heading, answer, figures and rows. It shows only after a moment, so a page
 *  that opens at once never flashes it. */
export function PageSkeleton() {
  return (
    <div className="skel" role="status">
      <span className="sr">Opening the page…</span>
      <div aria-hidden>
        <i className="skel-title" /><i className="skel-line" />
        <i className="skel-strip" />
        <div className="skel-rows">{Array.from({ length: 8 }, (_, i) => <i key={i} />)}</div>
      </div>
    </div>
  );
}

/** A number, what it is, and one line comparing it. Nothing is drawn that has no data behind it. */
export function StatTile({ label, value, sub, tone, delta, deltaTone }: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: "hl" | "ink";
  delta?: string;
  deltaTone?: "good" | "warn" | "bad" | "neutral";
}) {
  return (
    <div className={`panel tile ${tone ?? ""}`}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {(delta || sub) && (
        <div className="sub">
          {delta && <span className={`tile-delta ${deltaTone ?? "neutral"}`}>{delta}</span>}
          {delta && sub && <span className="tile-sep"> </span>}
          {sub}
        </div>
      )}
    </div>
  );
}

/** How many rows a long list draws (Phase S): a large company's lists run to tens of thousands of rows, more than a
 *  page can draw; the rest are reached by narrowing the list. */
export const ROW_LIMIT = 500;

/** Under a list cut at `shown` of `total` rows: says so, and how to reach the rest. */
export function MoreRows({ shown, total, what = "rows", how = "Filter to narrow the list." }: { shown: number; total: number; what?: string; how?: string }) {
  if (total <= shown) return null;
  return <div className="faint small" role="status" style={{ padding: 10 }}>Showing the first {shown.toLocaleString("en-US")} of {total.toLocaleString("en-US")} {what}. {how}</div>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

/** Cursor-following tooltip for SVG marks. Hit targets are the caller's job (bigger than marks). */
export function useTooltip() {
  const [tip, setTip] = useState<{ x: number; y: number; content: ReactNode } | null>(null);
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  const node = tip ? (
    <div
      className="tooltip"
      role="tooltip"
      style={{
        left: Math.max(8, Math.min(tip.x + 14, vw - 330)),
        top: Math.max(8, tip.y + 14 + 120 > vh ? tip.y - 96 : tip.y + 14),
      }}
    >
      {tip.content}
    </div>
  ) : null;
  return {
    node,
    show: (e: { clientX: number; clientY: number }, content: ReactNode) => setTip({ x: e.clientX, y: e.clientY, content }),
    hide: () => setTip(null),
  };
}

/** Column template for a `.split` layout; collapses to one column on narrow screens (see styles.css). */
export function cols(template: string, extra?: CSSProperties): CSSProperties {
  return { ["--split-cols" as string]: template, ...extra } as CSSProperties;
}

// ---- legacy design language: stage header, section band, trust layer ----------------------------

/** Page header: the page's question in plain words, a one-line answer to "what is this", its actions, and
 *  "How this is calculated" folded away for anyone who wants the method. (`n` was the old stage number.) */
export function StageHeader({ title, kicker, answer, how, howLabel = "How this is calculated", right }: {
  n?: string; title: string; kicker?: ReactNode; answer?: ReactNode; how?: ReactNode; howLabel?: string; right?: ReactNode;
}) {
  const [howOpen, setHowOpen] = useState(false);
  // With an answer to show, the page's description is background: it opens with the explanation.
  const about = answer ? kicker : null;
  const howBtn = how || about ? (
    <button
      type="button"
      className="stage-how-toggle"
      aria-expanded={howOpen}
      onClick={() => setHowOpen((v) => !v)}
    >
      <span>{howLabel}</span>
      <span aria-hidden>{howOpen ? "▴" : "▾"}</span>
    </button>
  ) : null;
  return (
    <header className="stage-head">
      <div className="stage-head-top">
        <h1 className="title">{title}</h1>
        {answer ? <div className="stage-head-answer">{answer}</div> : kicker && <div className="kicker">{kicker}</div>}
        {(right || howBtn) && (
          <div className="stage-head-actions row wrap">
            {howBtn}
            {right}
          </div>
        )}
      </div>
      {howOpen && (how || about) && <div className="stage-head-how">{about && <p>{about}</p>}{how}</div>}
    </header>
  );
}

/** A table row that opens something. A click anywhere in it works; for a keyboard and a screen reader the first
 *  words of its first cell (or of `cell`) are a real button. When what it opens is out of sight, as on a phone where
 *  the detail sits below the list, the page moves there and offers the way back. */
export function PickRow({ onPick, selected, cell = 0, children }: { onPick: () => void; selected?: boolean; cell?: number; children: ReactNode }) {
  const pick = (e: MouseEvent<HTMLTableRowElement>) => {
    onPick();
    showDetail(e.currentTarget);
  };
  let at = -1;
  const cells = Children.toArray(children).map((c) => {
    if (!isValidElement<{ children?: ReactNode }>(c) || c.type !== "td" || ++at !== cell) return c;
    const [first, ...rest] = Children.toArray(c.props.children);
    return cloneElement(c, {}, <button type="button" className="row-pick" aria-current={selected ? "true" : undefined}>{first}</button>, ...rest);
  });
  return <tr className={`clickable ${selected ? "selected" : ""}`} onClick={pick}>{cells}</tr>;
}

/** Recalculate one page's result. "Plan everything" in the top bar does every page; this is for one. */
export function RunButton({ running, has, onClick, disabled, first = "Calculate", testId }: {
  running: boolean; has: boolean; onClick: () => void; disabled?: boolean; first?: string; testId?: string;
}) {
  // a page without its first result waits for "Plan everything" too, whose steps before it take a moment
  const planning = useStore((s) => !!s.planning), busy = running || (!has && planning);
  // once a page has its figures this is the lesser button: an out-of-date page says so and offers it in full
  return (
    <button type="button" className={has ? "btn ghost run-again" : "btn primary"} onClick={onClick} data-testid={testId} disabled={busy || disabled} aria-busy={busy || undefined}
      title="Recalculate this page from the current data. Plan everything, top right, recalculates every page.">
      {busy ? "Calculating…" : has ? <><span className="run-mark" aria-hidden>↻</span><span className="run-word">Recalculate</span></> : first}
    </button>
  );
}

/** A term of art with its plain meaning on hover (see lib/glossary). */
export function Term({ t, children }: { t: string; children?: ReactNode }) {
  const def = GLOSSARY[t];
  if (!def) return <>{children ?? t}</>;
  return <abbr className="term" title={def}>{children ?? t}</abbr>;
}

/** Numbered section band inside a page (legacy StageSection). */
export function SectionBand({ step, title, right }: { step?: string | number; title: string; right?: ReactNode }) {
  return (
    <div className="section-band">
      {step !== undefined && <span className="step">{step}</span>}
      <h2 className="title">{title}</h2>
      <span className="rule" />
      {right}
    </div>
  );
}

/** What a number means for the planner, in plain words, with the formula folded away for anyone who wants it. */
export function Reading({ formula, soWhat }: { formula?: ReactNode; soWhat?: ReactNode }) {
  return (
    <div className="reading">
      {soWhat && <div className="so">{soWhat}</div>}
      {formula && <details className="f"><summary>How this is calculated</summary><div>{formula}</div></details>}
    </div>
  );
}

const PROV = {
  input: { label: "Your data", title: "Entered by you or imported" },
  derived: { label: "Calculated", title: "Calculated from your data" },
  solved: { label: "Calculated", title: "Calculated from your data by the planning engine" },
} as const;

function ProvIcon({ kind }: { kind: keyof typeof PROV }) {
  if (kind === "input") {
    return (
      <svg className="i" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
      </svg>
    );
  }
  return (
    <svg className="i" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

/** Where a figure comes from, when, and whether its inputs changed since. */
export function Provenance({ kind, at, stale }: { kind: keyof typeof PROV; at?: string | null; stale?: boolean }) {
  const p = PROV[kind];
  return (
    <span className={`prov ${kind} ${stale ? "stale" : ""}`} title={p.title}>
      <ProvIcon kind={kind} />
      <span>{p.label}</span>
      {at && <span className="when">{at.slice(0, 5)}</span>}
      {stale && <span style={{ color: "var(--warning-text)" }}>· out of date</span>}
    </span>
  );
}

/** Banner shown on a result whose inputs changed after it was computed (legacy StaleMark). */
export function StaleMark({ what, onRerun, busy }: { what: string; onRerun?: () => void; busy?: boolean }) {
  return (
    <div className="stale-mark" role="status">
      <b>⚠ Out of date</b>
      <span className="spacer">The data changed after this {what} was calculated, so these numbers may be wrong.</span>
      {onRerun && <button className="btn sm" onClick={onRerun} disabled={busy}>{busy ? "Calculating…" : "Recalculate now"}</button>}
    </div>
  );
}

/** What an engine answers, what it reads, and what it feeds (legacy SolverIO). */
export function SolverIO({ answers, from, feeds }: { answers: ReactNode; from: ReactNode; feeds: ReactNode }) {
  return (
    <div className="solver-io">
      <div><div className="k">WHAT IT TELLS YOU</div><div className="v">{answers}</div></div>
      <div><div className="k">WHAT IT USES</div><div className="v">{from}</div></div>
      <div><div className="k">WHAT USES IT →</div><div className="v feeds">{feeds}</div></div>
    </div>
  );
}

/** Water is the second look. The others are the colour themes of the current look, which it leaves as they are. */
export type Theme = "system" | "mono" | "classic" | "noir" | "sepia" | "water";
const THEME_KEY = "scp.theme", BEFORE_WATER_KEY = "scp.theme.before-water";
const THEMES: Theme[] = ["system", "mono", "classic", "noir", "sepia", "water"];
const isTheme = (t: string | null): t is Theme => THEMES.includes(t as Theme);
const themeListeners = new Set<(t: Theme) => void>();

export function readTheme(): Theme {
  try {
    if (typeof document !== "undefined") {
      const attr = document.documentElement.getAttribute("data-theme");
      if (isTheme(attr)) return attr;
    }
    const t = localStorage.getItem(THEME_KEY);
    if (isTheme(t)) return t;
  } catch {
    /* storage unavailable */
  }
  return "mono";
}

export function applyTheme(t: Theme) {
  if (t === "water") void import("../lib/waterFont").catch(() => undefined);   // without it the page keeps the font it has
  if (t === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", t);
  try {
    localStorage.setItem(THEME_KEY, t);
  } catch {
    /* storage unavailable */
  }
  themeListeners.forEach((fn) => fn(t));
}

/** The theme in use, wherever it was changed. */
export function useTheme(): Theme {
  const [t, setT] = useState<Theme>(readTheme);
  useEffect(() => {
    themeListeners.add(setT);
    setT(readTheme());
    return () => { themeListeners.delete(setT); };
  }, []);
  return t;
}

/** The current look or Water, on the same pages. Going back finds the colour theme that was on before. */
export function pickLook(water: boolean) {
  const now = readTheme();
  if (water === (now === "water")) return;
  let before: string | null = null;
  try {
    if (water) localStorage.setItem(BEFORE_WATER_KEY, now);
    else before = localStorage.getItem(BEFORE_WATER_KEY);
  } catch {
    /* storage unavailable */
  }
  applyTheme(water ? "water" : isTheme(before) && before !== "water" ? before : "mono");
}

export function LookSwitch() {
  const water = useTheme() === "water";
  return (
    <div className="seg" role="group" aria-label="Look" data-testid="look-switch">
      <button type="button" className={water ? "" : "on"} aria-pressed={!water} onClick={() => pickLook(false)}>Current</button>
      <button type="button" className={water ? "on" : ""} aria-pressed={water} onClick={() => pickLook(true)}>Water</button>
    </div>
  );
}

/** Light / Yellow & Black / Noir / Sepia / Auto theme switch. */
export function ThemeSwitch() {
  const t = useTheme();
  const opts: [Theme, string, string][] = [
    ["mono", "Light", "Airy modern light"],
    ["classic", "Yellow & Black", "Original bold black & yellow editorial theme"],
    ["noir", "Noir (Night)", "Yellow & Black — dark night edition"],
    ["sepia", "Sepia", "Warm paper editorial theme"],
    ["system", "Auto", "Follow system light/dark preference"],
  ];
  return (
    <div className="seg" role="group" aria-label="Color theme" data-testid="theme-switch">
      {opts.map(([id, label, tip]) => (
        <button
          key={id}
          type="button"
          className={t === id ? "on" : ""}
          aria-pressed={t === id}
          title={tip}
          data-testid={`theme-opt-${id}`}
          onClick={() => { applyTheme(id); }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export type FontPreset = "jakarta" | "inter" | "technical";
const FONT_KEY = "sapinaxis.font";
const fontListeners = new Set<(f: FontPreset) => void>();

export function readFont(): FontPreset {
  try {
    const f = localStorage.getItem(FONT_KEY);
    if (f === "jakarta" || f === "inter" || f === "technical") return f;
  } catch {
    /* storage unavailable */
  }
  return "jakarta";
}

export function applyFont(f: FontPreset) {
  document.documentElement.setAttribute("data-font", f);
  try {
    localStorage.setItem(FONT_KEY, f);
  } catch {
    /* storage unavailable */
  }
  fontListeners.forEach((fn) => fn(f));
}

/** Switch between Plus Jakarta Sans (Modern), Inter (Classic original), and Compact technical scale. */
export function FontSwitch() {
  const [f, setF] = useState<FontPreset>(readFont);
  useEffect(() => {
    const onChange = (next: FontPreset) => setF(next);
    fontListeners.add(onChange);
    setF(readFont());
    return () => { fontListeners.delete(onChange); };
  }, []);
  const opts: [FontPreset, string, string][] = [
    ["jakarta", "Modern (Jakarta)", "Plus Jakarta Sans + JetBrains Mono"],
    ["inter", "Classic (Inter)", "Original Inter font + JetBrains Mono"],
    ["technical", "Compact", "Inter high-density planner scale + IBM Plex Mono"],
  ];
  return (
    <div className="seg" role="group" aria-label="Font style" data-testid="font-switch">
      {opts.map(([id, label, tip]) => (
        <button
          key={id}
          type="button"
          className={f === id ? "on" : ""}
          aria-pressed={f === id}
          title={tip}
          data-testid={`font-opt-${id}`}
          onClick={() => { applyFont(id); }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
