import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { weekBrief } from "../../../../server/engine/weekBrief";
import type { Dataset } from "../api/types";
import { day, plural } from "../lib/format";
import { daysOld } from "../lib/newWeek";
import { href } from "../lib/router";
import { localToday } from "../lib/today";
import { forMail, mailLink, weekMessage, whatsappLink } from "../lib/weekMessage";
import { freshness, store, useFreshResult, useStore, type RunKey } from "../state/store";

const NEEDS: RunKey[] = ["plan", "purchasing", "sales", "promise", "actuals"];

/** The week in one message, sent from the planner's own WhatsApp or e-mail. The app itself sends nothing. */
function WeekMessage({ ds, onClose }: { ds: Dataset; onClose: () => void }) {
  useFreshResult("purchasing"); useFreshResult("sales"); useFreshResult("promise"); useFreshResult("actuals");
  const runs = useStore((s) => s.runs), blocked = useStore((s) => !!s.validation?.blocking || s.schemaErrors.length > 0);
  const ready = useStore((s) => NEEDS.every((k) => freshness(s, k) === "fresh"));
  const [note, setNote] = useState(""), close = useRef<HTMLButtonElement>(null), box = useRef<HTMLTextAreaElement>(null);
  const plan = runs.plan.data, buying = runs.purchasing.data, sales = runs.sales.data, promise = runs.promise.data, actuals = runs.actuals.data;
  const msg = useMemo(() => (ready && plan?.ok && buying && sales && promise && actuals ? weekMessage(weekBrief(ds, { plan, buying, sales, promise, actuals }), ds) : null), [ds, ready, plan, buying, sales, promise, actuals]);
  const failed = NEEDS.map((k) => runs[k].error).find(Boolean), old = daysOld(ds.settings.planning_start, localToday());
  const planned = useStore((s) => freshness(s, "plan") === "fresh" || s.planning || s.runs.plan.running || !!s.runs.plan.error);
  useEffect(() => { if (!planned && !blocked) void store.run("plan"); }, [planned, blocked]);
  useEffect(() => {
    close.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(msg!.text); setNote("Copied."); } catch { box.current?.select(); setNote("Select the text and copy it."); }
  };
  return (
    <div className="modal-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal-card week-message" role="dialog" aria-modal="true" aria-labelledby="week-message-title" data-testid="week-message">
        <div className="modal-head"><h2 id="week-message-title" className="modal-title">Monday message</h2>
          <button ref={close} type="button" className="btn sm ghost" aria-label="Close" onClick={onClose}>✕</button></div>
        <div className="week-message-body">
          {old !== null && msg && <div className="banner warning" role="status"><span>These figures are from the plan of {day(ds.settings.planning_start)}, {plural(old, "day")} ago. Start a new week first.</span>
            <a className="btn sm" href={href("execution", "roll")} onClick={onClose}>Start a new week</a></div>}
          {blocked ? <p>The data has a problem that stops planning, so there is nothing to send yet. <a href={href("readiness")} onClick={onClose}>See what's wrong</a></p>
            : failed ? <p role="alert">The figures could not be worked out: {failed} <button type="button" className="btn sm" onClick={() => NEEDS.forEach((k) => void store.run(k))}>Try again</button></p>
            : !msg ? <p role="status">Working out the week…</p>
            : <>
              <textarea ref={box} className="input" readOnly value={forMail(msg.text)} rows={Math.min(22, msg.text.split("\n").length + 2)} aria-label="The message" />
              <div className="row wrap" style={{ gap: 8 }}>
                <a className="btn primary" href={whatsappLink(msg.text)} target="_blank" rel="noopener noreferrer">Send on WhatsApp</a>
                <a className="btn" href={mailLink(msg.subject, msg.text)}>E-mail</a>
                <button type="button" className="btn" onClick={() => void copy()}>Copy</button>
                <span className="small muted" role="status">{note}</span>
              </div>
              <p className="small muted">It opens in your own WhatsApp or mail, where you pick who gets it. Nothing is sent before you press send there.</p>
            </>}
        </div>
      </div>
    </div>
  );
}

export function WeekMessageButton({ ds, className = "btn sm" }: { ds: Dataset; className?: string }) {
  const [open, setOpen] = useState(false), button = useRef<HTMLButtonElement>(null);
  const close = useMemo(() => () => { setOpen(false); button.current?.focus(); }, []);
  return <>
    <button ref={button} type="button" className={className} onClick={() => setOpen(true)} data-testid="week-message-open">Monday message</button>
    {open && createPortal(<WeekMessage ds={ds} onClose={close} />, document.body)}
  </>;
}
