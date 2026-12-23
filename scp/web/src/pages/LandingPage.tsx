// The first page. Every figure on it comes from lib/landingFigures.json, which the app's own engine calculates for the
// example the page opens (scripts/landing-figures.ts); tests/landing.test.ts fails when the two differ.
import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { ExampleInfo } from "../api/types";
import { SapinaxisLogo } from "../components/SapinaxisLogo";
import figures from "../lib/landingFigures.json";
import { money } from "../lib/format";
import { mayLeave } from "../lib/leaving";
import { go, href } from "../lib/router";
import { TWIN_CATALOG } from "../lib/twins";
import { store, useStore } from "../state/store";
import { useAuthConfig } from "./Account";

const FLAGSHIP = "chennai_port_pumps";
const n = (x: number) => x.toLocaleString("en-IN");
const o = figures.order;

export function LandingPage() {
  const session = useStore((s) => s.session);
  const open = useStore((s) => s.dataset);
  const config = useAuthConfig();
  const [examples, setExamples] = useState<ExampleInfo[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const asked = useRef(0);
  const locked = !!config?.require_signin && !session;
  const dark = document.documentElement.dataset.theme === "noir";

  useEffect(() => () => { asked.current++; }, []);
  // only the sizes on the cards come from here, so a failure costs nothing
  useEffect(() => { if (!locked) api.examples().then(setExamples).catch(() => setExamples([])); }, [locked]);

  const openExample = async (id: string) => {
    if (locked) { go("account"); return; }
    if (!(await mayLeave("the example"))) return;
    const context = store.captureContext(), mine = ++asked.current;
    setBusy(id);
    setFailed(null);
    try {
      const ds = await api.example(id);
      if (mine !== asked.current || !store.currentContext(context, true)) return;
      store.load(ds, null, true);
      go("home");
      void store.planAll();
    } catch (e) {
      if (mine === asked.current) setFailed(`The example did not open: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (mine === asked.current) setBusy(null);
    }
  };

  return (
    <div className="lp" data-testid="landing-page">
      <a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById("main-content")?.focus(); }}>Skip to main content</a>
      <header className="lp-nav">
        <div className="lp-in">
          <a className="lp-brand" href="#/" aria-label="SAPINAXIS 67 home"><SapinaxisLogo variant="lockup" theme={dark ? "dark" : "light"} size={30} /></a>
          <nav aria-label="Main">
            <a className="btn ghost lp-wide" href={href("proof")}>Check the maths</a>
            <a className="btn ghost" href={href("account")}>{session ? session.user.name.split(" ")[0] : "Sign in"}</a>
            {open && <a className="btn accent" href={href("home")} data-testid="landing-continue">Back to {open.settings.company_name.length > 22 ? "my company" : open.settings.company_name}</a>}
          </nav>
        </div>
      </header>

      <main id="main-content" tabIndex={-1}>
        <div className="lp-in lp-hero">
          <div className="lp-lead">
            <h1>Know what to buy and make this week, and why.</h1>
            <p>Bring your products, stock, open orders and sales as Excel or CSV files. The app works out what to order, what to make and what will be late, and shows the working behind each number.</p>
            <div className="lp-cta">
              <button type="button" className="btn accent" disabled={!!busy} onClick={() => void openExample(FLAGSHIP)} data-testid="landing-example">{busy === FLAGSHIP ? "Opening…" : "Open the example"}</button>
              <a className="btn" href={href("start")} data-testid="landing-own">Use my own files</a>
            </div>
            <p className="small muted">{locked ? "This server asks you to sign in first." : "No account needed. Without one, your company stays in this browser."}</p>
            {failed && <div className="banner error" role="alert">{failed}</div>}
          </div>
          <section className="lp-card" aria-labelledby="lp-fig">
            <h2 id="lp-fig" style={{ fontSize: 18 }}>A pump maker in Chennai, when the monsoon slows the port</h2>
            <ul className="lp-bars">
              {figures.scenarios.map((s) => (
                <li key={s.label}>
                  <span>{s.label}</span><b>{s.on_time}%</b>
                  <div className="lp-bar" aria-hidden><span style={{ width: `${s.on_time}%` }} /></div>
                  <small>{n(s.late_units)} pumps late, worth {money(s.late_value, figures.currency)}</small>
                </li>
              ))}
            </ul>
            <p className="small muted">Share of demand met on time over 26 weeks. An invented company, planned by this app: open the example and compare the same three cases on the What-if page.</p>
          </section>
        </div>

        <div className="lp-band">
          <section className="lp-in lp-sec" aria-labelledby="lp-how">
            <h2 id="lp-how">From files to a plan</h2>
            <ol className="lp-steps">
              <li><h3>Bring what you have</h3><p>Put in the item list, stock, purchase orders and sales you already export. The app matches the columns, and lists every row it could not use and why.</p></li>
              <li><h3>Read this week's list</h3><p>What to order, what to make, what will be late and what it costs. Problems in the data are listed first, because they change the plan.</p></li>
              <li><h3>Act on it</h3><p>Turn suggestions into purchase and production orders, or export them to Excel for the system you use today. Next week, bring new files and plan again.</p></li>
            </ol>
          </section>
        </div>

        <section className="lp-in lp-sec lp-split" aria-labelledby="lp-why">
          <div>
            <h2 id="lp-why">Every number shows its working</h2>
            <p>In the example, the plan suggests ordering {n(o.qty)} of “{o.product}”. {n(o.stock)} are in stock today, and they will be used up.</p>
            <p>{n(o.demands)} later demands for “{o.serves}” count on this order, and the app names them. If a number looks wrong, you can see which part to question.</p>
            <p><a href={href("proof")}>See worked problems with the answers calculated by hand</a></p>
          </div>
          <div className="lp-card">
            <table className="lp-sum">
              <caption className="sr">Why order {o.qty} of {o.product}</caption>
              <tbody>
                <tr><th scope="row">Needed when stock runs out</th><td>{n(o.need)}</td></tr>
                {o.safety > 0 && <tr><th scope="row">To bring safety stock back up</th><td>{n(o.safety)}</td></tr>}
                <tr><th scope="row">The rest of {o.weeks} weeks' need, bought in the same order</th><td>{n(o.together)}</td></tr>
                <tr><th scope="row">Order {o.product}</th><td>{n(o.qty)}</td></tr>
              </tbody>
            </table>
          </div>
        </section>

        <div className="lp-band">
          <section className="lp-in lp-sec" aria-labelledby="lp-ex">
            <div><h2 id="lp-ex">Or start from a company like yours</h2><p className="muted">All twelve are invented. Change anything; you can always open a fresh copy.</p></div>
            <div className="lp-examples">
              {TWIN_CATALOG.map((t) => {
                const x = examples.find((e) => e.name === t.id);
                return (
                  <button key={t.id} type="button" className="lp-ex" disabled={!!busy} onClick={() => void openExample(t.id)} data-testid={`landing-example-${t.id}`}>
                    <small>{t.industry}</small><b>{busy === t.id ? "Opening…" : t.shortName}</b><span>{t.tagline}</span>
                    {x && <small>{n(x.products)} products, {n(x.locations)} places</small>}
                  </button>
                );
              })}
            </div>
          </section>
        </div>

        <section className="lp-in lp-sec lp-two" aria-label="What it does and does not do">
          <div><h2>What it does</h2><ul>
            <li>Forecasts sales from your history and tells you how far off it would have been.</li>
            <li>Plans purchases, production and transfers over every step of the product and every warehouse.</li>
            <li>Holds the plan to machine hours when you ask it to, and shows what then runs late.</li>
            <li>Compares what-if cases side by side: a late supplier, more demand, another shift.</li>
            <li>Lets a team share one company, with owners, planners and viewers, and keeps every saved version.</li>
          </ul></div>
          <div><h2>What it does not do</h2><ul>
            <li>It does not replace your accounts or ERP, and it does not write into them: you export and import files.</li>
            <li>It does not send orders to suppliers by itself. You do.</li>
            <li>It plans in days, not minutes. The shop-floor schedule is a proposal, not a control system.</li>
            <li>It cannot repair wrong stock or lead times. It can only show you which ones look wrong.</li>
          </ul></div>
        </section>
      </main>

      <footer className="lp-foot"><div className="lp-in">
        <span>SAPINAXIS 67. Not connected with SAP SE.</span>
        <nav aria-label="Footer"><a href={href("proof")}>Check the maths</a><a href={href("privacy")}>What is stored where</a><a href={href("account")}>Account</a></nav>
      </div></footer>
    </div>
  );
}
