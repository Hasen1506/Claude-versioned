// What this app stores and where, in the order a careful reader asks. State only what the code does.
import { Panel, StageHeader } from "../components/ui";
import { href } from "../lib/router";

export function Privacy() {
  return (
    <>
      <StageHeader title="What is stored where" kicker="What happens to your company's data in this app." />
      <div className="stack" style={{ gap: 14, maxWidth: 760 }}>
        <Panel title="Without an account">
          <p>Your company is kept in this browser. To plan, the browser sends it to this app's server, which calculates and answers; the server does not keep the company.</p>
          <p>Notes, tasks and similar lists you make while signed out are kept on the server under a random key that only this browser has. Clear the browser's data and nobody can reach them again, you included.</p>
        </Panel>
        <Panel title="With an account on this server">
          <p>The server keeps your name, e-mail address, a scrambled form of your password that cannot be turned back, and the companies you save, with their earlier versions and who changed what. The people you add to a company see it; nobody else using the app can.</p>
          <p>Whoever runs this server can read its files. You can delete a company, or your account, on the <a href={href("account")}>Account</a> page.</p>
        </Panel>
        <Panel title="With “Continue with Google”">
          <p>Google learns that you signed in here. The companies you choose to save there are kept in a database run by Google, readable by your Google account and by whoever administers this app. Until you press that button, the app contacts no Google service.</p>
        </Panel>
        <Panel title="Cookies and tracking">
          <p>When you sign in, two cookies are set: a session cookie that keeps you signed in for up to 30 days, and a CSRF token cookie (<code>scp_csrf</code>) that protects your changes. There is no advertising, no visitor tracking and nothing loaded from other sites.</p>
        </Panel>
      </div>
    </>
  );
}
