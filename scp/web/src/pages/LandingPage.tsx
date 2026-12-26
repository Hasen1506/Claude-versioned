// The first page. Every figure on it comes from lib/landingFigures.json, which the app's own engine calculates for the
// example the page opens (scripts/landing-figures.ts); tests/landing.test.ts fails when the two differ.
import { useEffect, useState } from "react";
import "@fontsource-variable/schibsted-grotesk";
import { FlapBoard } from "../components/FlapBoard";
import { FrontHeader } from "../components/FrontHeader";
import { BOARD_WIDTH, boardLines, DAYS, HEADLINE, LEAD, PLANS, planFor, QUESTIONS } from "../lib/frontText";
import figures from "../lib/landingFigures.json";
import { FLAGSHIP, useOpenExample } from "../lib/openExample";
import { href } from "../lib/router";
import { TWIN_CATALOG } from "../lib/twins";
import { useStore } from "../state/store";
import { useAuthConfig } from "./Account";

const n = (x: number) => x.toLocaleString("en-IN");
const o = figures.order, base = planFor(0, false);
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const ordered = (product: string) => base.week.find((w) => w.product === product)!;
const inkOf = (row: number, column: number) => (row === boardLines(base).length - 1 ? "" : column > 4 && column < 9 ? "q" : column > 27 ? "t" : "");

export function LandingPage() {
  const session = useStore((s) => s.session);
  const company = useStore((s) => s.dataset?.settings.company_name);
  const config = useAuthConfig();
  const locked = !!config?.require_signin && !session;
  const { open, busy, failed } = useOpenExample(locked);
  const [delay, setDelay] = useState(0), [shift, setShift] = useState(false);
  const plan = planFor(delay, shift);
  useEffect(() => { document.documentElement.classList.add("front-page"); return () => document.documentElement.classList.remove("front-page"); }, []);
  const show = (id: string) => (e: React.MouseEvent) => {   // addresses after # are the app's pages, so these move by hand
    e.preventDefault();
    const at = document.getElementById(id);
    at?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    at?.focus({ preventScroll: true });
  };
  const start = (where: "top" | "end") => (
    <div className="front-go">
      <button type="button" className="front-main" disabled={!!busy} onClick={() => void open(FLAGSHIP)} data-testid={where === "top" ? "landing-example" : undefined}>
        {busy === FLAGSHIP ? "Opening…" : "Open an example plan"}</button>
      <a href={href("start")} data-testid={where === "top" ? "landing-own" : undefined}>Use my own files</a>
      <small>{locked ? "This server asks you to sign in first." : "No sign-up needed for either."}</small>
      {failed && <p className="front-bad" role="alert">{failed}</p>}
    </div>
  );

  return (
    <div className="front lb" data-testid="landing-page">
      <a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById("main-content")?.focus(); }}>Skip to main content</a>
      <FrontHeader>
        <a className="wide" href="#/" onClick={show("how")}>How it works</a>
        <a className="wide" href="#/" onClick={show("questions")}>Questions</a>
        <a href={href("account")}>{session ? session.user.name.split(" ")[0] : "Sign in"}</a>
        {company && <a href={href("home")} data-testid="landing-continue">Back to {company.length > 22 ? "my company" : company}</a>}
      </FrontHeader>

      <main id="main-content" tabIndex={-1}>
        <div className="front-in lb-top">
          <div>
            <h1>{HEADLINE}</h1>
            <p className="front-lead">{LEAD}</p>
            {start("top")}
          </div>
          <section className="lb-board" aria-label="This week's orders at Coromandel Pumps">
            <div className="lb-head"><span>Coromandel Pumps, this week</span><span>Quantity, first start</span></div>
            <FlapBoard lines={boardLines(plan)} width={BOARD_WIDTH} tone={inkOf} />
            <ul className="sr" data-testid="landing-week">{boardLines(plan).slice(0, -1).filter((l) => l.trim()).map((l) => <li key={l}>{l.replace(/\s+/g, " ").trim()}</li>)}</ul>
            <p className="sr" aria-live="polite" data-testid="landing-late">{n(plan.late)} pumps late of {n(figures.demand)}</p>
            <div className="lb-ctl">
              <label><span>Ships through Chennai run late <output>{delay} days</output></span>
                <input type="range" min={0} max={10} step={2} value={delay} onChange={(e) => setDelay(Number(e.target.value))} aria-label="Days the ships run late" aria-valuetext={`${delay} days`} /></label>
              <button type="button" aria-pressed={shift} onClick={() => setShift((v) => !v)}>Add a night shift</button>
            </div>
          </section>
        </div>

        <section className="lb-s paper" id="how" tabIndex={-1}><div className="front-in">
          <h2>From your spreadsheets to Monday's list</h2>
          <div className="lb-three">
            <div><Files /><h3>Bring the files you have</h3><p>Sales, stock, parts lists, suppliers. Excel or CSV, in your own layout. You see what it understood before anything is saved.</p></div>
            <div><Paths /><h3>It follows every order back</h3><p>From each customer, through the machines and their hours, to the parts and the suppliers who take weeks to deliver.</p></div>
            <div><List /><h3>You get the week's orders</h3><p>What to make, buy and send, how many and by which day. Late customers are named while there is still time to act.</p></div>
          </div>
        </div></section>

        <section className="lb-s dark"><div className="front-in lb-why">
          <div><h2>Ask any number why</h2>
            <p className="front-lead">The plan says to buy {n(o.qty)} motors on {WEEKDAYS[ordered(o.product).day]}. Press the number and it shows the sum behind it, and which customers go short if you don't.</p>
            <p><a href={href("proof")}>See worked problems with the answers calculated by hand</a></p></div>
          <dl className="lb-sum">
            <div><dt>more needed once the {n(o.stock)} in stock are used</dt><dd>{n(o.need)}</dd></div>
            {o.safety > 0 && <div><dt>to bring safety stock back up</dt><dd>{n(o.safety)}</dd></div>}
            <div><dt>for later in the same {o.periods} weeks, bought in one order</dt><dd>{n(o.together)}</dd></div>
            <div className="tot"><dt>motors to buy</dt><dd>{n(o.qty)}</dd></div>
          </dl>
        </div></section>

        <section className="lb-s paper"><div className="front-in">
          <h2>What it plans</h2>
          <div className="lb-gives">{PLANS.map(([what, how]) => <div key={what}><h3>{what}</h3><p>{how}</p></div>)}</div>
        </div></section>

        <section className="lb-s"><div className="front-in">
          <h2>Start from a company like yours</h2>
          <p className="front-lead">All twelve are invented. Change anything; you can always open a fresh copy.</p>
          <div className="lb-ex">
            {TWIN_CATALOG.map((t) => (
              <button key={t.id} type="button" disabled={!!busy} onClick={() => void open(t.id)} data-testid={`landing-example-${t.id}`}>
                <b>{busy === t.id ? "Opening…" : t.shortName}</b><span>{t.tagline}</span><i aria-hidden>→</i>
              </button>
            ))}
          </div>
        </div></section>

        <section className="lb-s paper" id="questions" tabIndex={-1}><div className="front-in">
          <h2>Questions</h2>
          <div className="lb-faq">{QUESTIONS.map(([ask, answer], i) => <details key={ask} open={i === 0}><summary>{ask}</summary><p>{answer}</p></details>)}</div>
        </div></section>

        <section className="lb-s"><div className="front-in lb-end"><h2>See a whole plan before you bring your own</h2>{start("end")}</div></section>
      </main>

      <footer className="front-foot"><div className="front-in">
        <span>Coromandel Pumps is an invented company. Every figure here is from its plan, calculated by this app. SAPINAXIS 67 is not connected with SAP SE.</span>
        <nav aria-label="Footer"><a href={href("proof")}>Check the maths</a><a href={href("privacy")}>What is stored where</a><a href={href("account")}>Account</a></nav>
      </div></footer>
    </div>
  );
}

const frame = { viewBox: "0 0 400 230", preserveAspectRatio: "xMidYMid slice", "aria-hidden": true, className: "lb-pic" } as const;

/** Three files sliding into the mark. */
const Files = () => (
  <svg {...frame}>
    {["sales.xlsx", "stock.csv", "suppliers.xlsx"].map((name, i) => (
      <g key={name} className="lb-sheet"><g transform={`translate(-20 ${22 + i * 64})`}>
        <rect width="170" height="52" className="p" /><path d="M0 18H170M56 18V52M112 18V52M0 35H170" className="k" strokeWidth="1.5" /><text x="8" y="14" fontSize="13" fontWeight="700">{name}</text>
      </g></g>
    ))}
    <path d="M268 0H400V230H268Z" className="i" /><path d="M296 143H318L342 87H372" className="y" strokeWidth="12" />
  </svg>
);

/** An order followed from the customers back through the machine to the suppliers. */
const Paths = () => (
  <svg {...frame}>
    <path d="M352 50H250L190 115M352 115H190M352 180H250L190 115M150 115L90 45H40M150 115H40M150 115L90 185H40" className="k lb-dash" strokeWidth="4" />
    {[50, 115, 180].map((y) => <circle key={y} cx="352" cy={y} r="17" className="p" />)}
    <rect x="136" y="82" width="66" height="66" className="i" />
    {[45, 115, 185].map((y, i) => <rect key={y} x="22" y={y - 17} width="36" height="34" className={i === 1 ? "p r" : "p"} />)}
  </svg>
);

/** The first lines of the week's list, with the plan's own figures. */
const List = () => (
  <svg {...frame}>
    <rect x="56" y="22" width="290" height="230" className="p" />
    {([["Make", "PUMP-10HP-EXP", "pumps"], ["Buy", "MOTOR-10HP", "motors"], ["Buy", "SEAL-MECH", "seals"], ["Buy", "CASING", "casings"]] as const).map(([verb, product, unit], i) => (
      <g key={product}><text x="76" y={66 + i * 42} fontSize="18">{verb}</text><text x="126" y={66 + i * 42} fontSize="19" fontWeight="760">{n(ordered(product).qty)} {unit}</text>
        <text x="326" y={66 + i * 42} fontSize="16" textAnchor="end">{DAYS[ordered(product).day]}</text><path d={`M76 ${79 + i * 42}H326`} className="k" strokeWidth="1" /></g>
    ))}
  </svg>
);
