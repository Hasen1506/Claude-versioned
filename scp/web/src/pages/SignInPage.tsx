// Signing in, on its own page. The board over the form says which step you are on; the words beside it say the same.
import { useCallback, useEffect, useState } from "react";
import "@fontsource-variable/schibsted-grotesk";
import { FlapBoard } from "../components/FlapBoard";
import { FrontHeader } from "../components/FrontHeader";
import { cameFrom } from "../lib/cameFrom";
import { FLAGSHIP, useOpenExample } from "../lib/openExample";
import { PAGES } from "../lib/nav";
import { href } from "../lib/router";
import { store, unsaved, useStore } from "../state/store";
import { ResetPassword, SignIn, SsoDone, useServer, VerifyEmail, type SignInStep } from "./Account";

/** Routes that work without being signed in and show the usual page: the copy kept with Google. */
export const signInCovers = (route: string[], signedOut: boolean) => route[0] === "account" && (signedOut ? route[1] !== "google" : route[1] === "reset" || route[1] === "sso");

const WIDTH = 20;
const TITLE: Record<SignInStep, string> = { in: "Sign in", up: "Make an account", forgot: "Set a new password", code: "Enter your code" };

export function SignInPage({ route, onSignOut }: { route: string[]; onSignOut: () => void }) {
  const session = useStore((s) => s.session);
  const company = useStore((s) => s.company);
  const ds = useStore((s) => s.dataset);
  const dirty = useStore(unsaved);
  const { config, answers } = useServer();
  const locked = !!config?.require_signin && !session;
  const { open, busy, failed } = useOpenExample(locked);
  const [step, setStep] = useState<SignInStep>("in");
  const [refused, setRefused] = useState(false);
  const onStep = useCallback((s: SignInStep, r: boolean) => { setStep(s); setRefused(r); }, []);
  useEffect(() => { document.documentElement.classList.add("front-page"); return () => document.documentElement.classList.remove("front-page"); }, []);

  const [from] = useState(cameFrom);
  const working = !!ds && !!from && !["account", "history", "home"].includes(from.page) && from.hash.length > 2;
  const label = working ? PAGES.find((p) => p.id === from.page)?.label ?? "where you were" : null;
  // Someone who came here in the middle of their work goes back to it once signed in; with nothing open, the companies show.
  const back = () => { if (store.get().dataset && !route[1] && from && !["account", "history"].includes(from.page) && from.hash.length > 2) window.location.hash = from.hash; };

  const invited = route[1] === "invite", reset = route[1] === "reset" && !!route[2], sso = route[1] === "sso";
  const title = reset ? "Choose a new password" : sso ? "Signing in" : session && step !== "code" ? "Sign in again" : invited && (step === "in" || step === "up") ? "You are invited to a company" : TITLE[step];
  const board = answers === "away" ? "SERVER NOT ANSWERING" : answers === "slow" ? "SERVER IS STARTING" : refused ? "TRY AGAIN"
    : reset ? "NEW PASSWORD" : sso ? "SIGNING IN" : step === "code" ? "ENTER YOUR CODE" : session ? "SIGN IN AGAIN" : invited ? "YOU ARE INVITED"
    : step === "up" ? "NEW ACCOUNT" : step === "forgot" ? "NEW PASSWORD" : "SIGN IN";

  return (
    <div className="front si">
      <FrontHeader>{label && <a href={from!.hash}>← Back to {label}</a>}</FrontHeader>
      <main id="main-content" tabIndex={-1}>
        <div className="front-in si-two">
          <section aria-label={title}>
            <div className={`si-board${refused || answers === "away" ? " bad" : ""}`}><FlapBoard lines={[board.padEnd(WIDTH)]} width={WIDTH} /></div>
            <div className="si-form">
              <h1 tabIndex={-1}>{title}</h1>
              {answers === "slow" && <p className="signin-note" role="status">The server sleeps when nobody uses it and is starting now. That can take a minute. You can fill this in meanwhile.</p>}
              {answers === "away" && <p className="signin-note" role="status">The server is not answering. This page keeps trying, and what you type stays here.</p>}
              {route[1] === "sso-failed" && <div className="banner error" role="alert">Signing in with the company account did not work: {decodeURIComponent(route[2] ?? "")}</div>}
              {route[1] === "verify" && route[2] && <VerifyEmail token={route[2]} />}
              {reset ? <ResetPassword token={route[2]} /> : sso ? <SsoDone /> : <>
                {session && <p>Your sign-in as {session.user.email} has ended. {company && dirty
                  ? <>What you changed in <b>{company.name}</b> is still here, and is saved as soon as you are signed in.</> : "Nothing you did is lost."}
                  {" "}<button type="button" className="linkish" onClick={onSignOut}>Sign out instead</button></p>}
                {invited && !session && <p>Use the address the invitation was sent to. You then choose whether to join.</p>}
                {locked && !invited && <p className="signin-note">This server keeps companies only for signed-in people.</p>}
                <SignIn config={config} first={invited ? "up" : "in"} as={session?.user.email} onDone={back} onStep={onStep} />
              </>}
            </div>
          </section>
          {!reset && !sso && <aside>
            <h2>What an account adds</h2>
            <ul>
              <li><b>Your companies stay on the server.</b> Clearing this browser loses nothing, and another computer opens them.</li>
              <li><b>Colleagues work on the same company</b> as owners, planners or viewers.</li>
              <li><b>Every change is recorded:</b> who made it, the old value and the new. You can go back to an earlier save.</li>
            </ul>
            {ds && !company && <p>After signing in you can keep <b>{ds.settings.company_name}</b>, open in this browser now, on the server.</p>}
            {!locked && !session && <>
              <h2>Or try it without one</h2>
              <div className="si-try">
                <button type="button" disabled={!!busy} onClick={() => void open(FLAGSHIP)}>{busy ? "Opening…" : "Open an example plan"}</button>
                <a href={href("start")}>Use my own files</a>
              </div>
              {failed && <p className="front-bad" role="alert">{failed}</p>}
              <p className="signin-note">Without an account your company stays in this browser. You can also <a href="#/account/google">keep a copy in your Google account</a>.</p>
            </>}
          </aside>}
        </div>
      </main>
    </div>
  );
}
