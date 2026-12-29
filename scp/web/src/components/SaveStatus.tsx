// Where the working copy is kept, and whether the latest change is saved (Phase I, Q14). The chip sits in the top
// bar on every page; the banner under it speaks up only when something needs the planner: a colleague saved in
// between, a save failed, a viewer tried to change something, a plan version is open instead of the live data, or
// this browser could not keep a company that exists only here.
import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { Clash } from "../api/types";
import { href, go } from "../lib/router";
import { confirmAction } from "./ConfirmDialog";
import { dayName, qty } from "../lib/format";
import { Loc, Prod } from "../lib/names";
import { Badge } from "./ui";
import { store, unsaved, useStore } from "../state/store";

/** "Mon 28 Sep, 10:42" in the viewer's time from the server's UTC time. */
export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const today = new Date();
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `today ${time}`;
  return `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", ...(d.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) })}, ${time}`;
}

export function SaveChip() {
  const company = useStore((s) => s.company);
  const save = useStore((s) => s.save);
  const dirty = useStore(unsaved);
  const version = useStore((s) => s.version);
  const label = (long: string, short: string) => <><span className="save-long">{long}</span><span className="save-short" aria-hidden>{short}</span></>;
  if (!company) {
    return <a className={`save-chip ${save.localError ? "bad" : ""}`} href={href("account")}
      title="Kept in this browser only. Sign in to keep it on the server, open it on another computer or share it.">
      {save.localError ? label("Not saved · storage full", "Not saved") : label("In this browser only · Sign in", "This browser")}</a>;
  }
  if (!company.live) {
    return <a className="save-chip warn" href={href("versions")} title="A plan version is open, not the company's live data">
      {label(version ? `${version.id} open · not the live data` : "Not the live data", version?.id ?? "Version")}</a>;
  }
  const [cls, text, short, title] =
    company.role === "viewer" && dirty ? ["bad", "Not saved", "Not saved", "You can only look at this company now, so your last changes were not saved"]
    : save.status === "readonly" ? ["", "View only", "View only", "You are a viewer of this company: you can look at everything but not change it"]
    : save.status === "conflict" ? ["bad", "Not saved · saved by someone else", "Not saved", "Someone else saved this company after your changes began"]
    : save.status === "failed" ? ["bad", "Not saved", "Not saved", save.error ?? "The last save failed"]
    : save.status === "saving" ? ["", "Saving…", "Saving…", "Saving your changes to the server"]
    : dirty || save.status === "pending" ? ["", "Unsaved changes", "Unsaved", "Saved to the server a moment after your last change"]
    : save.waiting ? ["warn", "Change waits for approval", "Waiting", save.waiting]
    : ["ok", save.at ? `Saved ${save.at}` : "Saved", "Saved", `${company.name} is kept on the server: every change is saved as you go`];
  return <a className={`save-chip ${cls}`} href={href("history")} title={title} aria-live="polite">
    <span className="save-dot" aria-hidden />{label(text, short)}</a>;
}

/** "Saved", "Posted" or "Done" beside a note on the page: said only once the change is kept where the company is. */
export function Kept({ children }: { children: string }) {
  const dirty = useStore(unsaved), { status, waiting, localError } = useStore((s) => s.save), company = useStore((s) => s.company);
  if (company && !company.live) return localError ? <Badge sev="error">Not saved yet</Badge> : <Badge>Only in the open version</Badge>;
  if (!company && localError) return <Badge sev="error">Not saved: storage full</Badge>;
  if (!dirty && waiting) return <Badge sev="warning">Waits for approval</Badge>;
  return !dirty ? <Badge sev="ok">{children}</Badge> : status === "failed" || status === "conflict" ? <Badge sev="error">Not saved yet</Badge> : <Badge>Saving…</Badge>;
}

/** Why the last edit was not taken, for a while after it: something posted would have been deleted or rewritten. */
export function NotTaken() {
  const at = useStore((s) => s.save.refused), why = useStore((s) => s.save.refusedWhy);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (!at || !why) return;
    const remaining = 12_000 - (Date.now() - at);
    if (remaining <= 0) return;
    setShown(at);
    const t = setTimeout(() => setShown(0), remaining);
    return () => clearTimeout(t);
  }, [at, why]);
  return shown && shown === at && why ? <div className="banner warning save-banner" role="alert"><span><b>Nothing was changed.</b> {why}</span></div> : null;
}

/** Speaks up when saving needs the planner. */
export function SaveBanner() {
  return <><NotTaken /><LeftOut /><SavingBanner /></>;
}

/** Orders of yours that were not kept, because a colleague had ordered the same goods first: both side by side, until
 *  you say whether yours is wanted too. */
function LeftOut() {
  const company = useStore((s) => s.company), left = company?.live && company.role !== "viewer" ? company.leftOut : undefined;
  if (!left) return null;
  const orders = [...new Set(left.orders.map((l) => l.order))], many = orders.length > 1, { by } = left, n = left.orders.length;
  const made = (l: { kind: string }) => (l.kind === "purchase" ? "order" : l.kind === "transfer" ? "transfer" : "production order");
  return <div className="banner warning left-out clash-chooser" role="alert" aria-label="Ordered by both of you">
    <div className="clash-head">
      <span><b>{by === "You" ? "You had ordered" : `${by} ordered`} the same goods first{by === "You" ? ", in another window" : ""}.</b> The first order stands and {n === 1 ? "yours is" : "yours are"} left out, so nothing is bought twice. Everything else you both changed is kept.</span>
      <span className="spacer" />
      {many && <button className="btn sm" onClick={() => store.answerLeftOut(left.orders, true)}>Order all of mine too</button>}
      <button className="btn sm ghost" onClick={() => store.answerLeftOut(left.orders, false)}>Leave {n === 1 ? "it" : "them"} out</button>
    </div>
    <ul className="clash-list left-rows">{left.orders.map((l, i) => {
      const lines = left.orders.filter((x) => x.order === l.order), one = left.orders.findIndex((x) => x.order === l.order) === i;
      return <li key={`${l.order} ${i}`} className="clash">
        <span><b><Prod id={l.product} /></b> <span className="muted"><Loc id={l.location} /></span></span>
        <span><span className="muted">{by === "You" ? "First order" : `${by}'s order`}: </span>{l.theirs.map((t) => `${qty(t.qty)} due ${dayName(t.due)} (${t.order})`).join(", ")}</span>
        <span><span className="muted">Yours, left out: </span>{qty(l.qty)} due {dayName(l.due)}</span>
        {one && <button className="btn sm accent" title={`Adds your ${made(l)} beside the first, under the next free number`}
          onClick={() => store.answerLeftOut(lines, true)}>Order mine too{lines.length > 1 ? ` (${lines.length} lines)` : ""}</button>}
      </li>;
    })}</ul>
  </div>;
}

function SavingBanner() {
  const company = useStore((s) => s.company);
  const save = useStore((s) => s.save);
  const dirty = useStore(unsaved), ended = useStore((s) => !!s.session?.ended);
  const ds = useStore((s) => s.dataset);
  const version = useStore((s) => s.version);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [merged, setMerged] = useState<string | null>(null);
  const [clashes, setClashes] = useState<Clash[] | null>(null);
  const [refusedShown, setRefusedShown] = useState(false);
  const canUndo = useStore((s) => s.canUndo);
  const revision = company?.revision;
  useEffect(() => { setActionError(null); }, [company?.id, revision, version?.id]);
  useEffect(() => { setMerged(null); setClashes(null); }, [revision]);   // what a merge did is news until the next save
  useEffect(() => {
    if (!save.refused) return;
    setRefusedShown(true);
    const t = setTimeout(() => setRefusedShown(false), 6000);
    return () => clearTimeout(t);
  }, [save.refused]);
  if (!ds) return null;
  const reopen = async (acknowledged = false) => {
    if (!company) return;
    const current = store.get();
    const changed = unsaved(current) || !!current.version && current.version.savedRevision !== current.revision;
    if (!acknowledged && changed && !(await confirmAction({
      title: "Replace unsaved changes?",
      message: `Open ${company.name}'s saved live data and replace your unsaved changes? Save a version or download them first if you want to keep them.`,
      confirmLabel: "Open live data",
      tone: "danger",
    }))) return;
    const before = store.captureContext();
    setBusy(true);
    setActionError(null);
    try { store.openCompany(await api.company(company.id), before); }
    catch (e) { if (store.currentContext(before)) setActionError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const download = () => {
    const blob = new Blob([JSON.stringify(ds, null, 1)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(ds.settings.company_name || "company").replace(/[^\w-]+/g, "_")}-my-changes.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  if (!company) {
    if (!save.localError) return null;
    return <div className="banner error save-banner" role="alert">
      <b>{save.localError}.</b> A company kept only in this browser is lost if the browser's data is cleared.
      <a href={href("account")}>Keep it on the server</a> or <button className="btn sm" onClick={download}>Download a copy</button>
    </div>;
  }
  if (!company.live) {
    return <div className="banner info save-banner">
      {actionError && <span className="banner error" role="alert">{actionError}</span>}
      <span>You are looking at {version ? <b>plan version {version.id} “{version.name}”</b> : "a plan version"}, not {company.name}'s live data.
        Changes here are saved in <a href={href("versions")}>Versions</a>, not to the company.</span>
      <span className="spacer" />
      <button className="btn sm" disabled={busy} onClick={() => reopen()}>Back to the live data</button>
      {company.role === "owner" && version?.kind === "scenario" && version.status === "active"
        && <a className="btn sm" href={href("versions")}>Review live publication in Versions</a>}
    </div>;
  }
  if (company.role === "viewer" && dirty) {
    return <div className="banner error save-banner" role="alert">
      {actionError && <span>{actionError}</span>}
      <span><b>Not saved.</b> You can only look at {company.name} now: an owner changed your role. What you changed before that is still
        here, on this screen only.</span>
      <span className="spacer" />
      <button className="btn sm accent" disabled={busy} title={`Your changes stay in this browser as a company of your own, in the company menu. ${company.name} opens as it is on the server.`}
        onClick={async () => {
          setBusy(true);
          try { await store.keepOwnCopy(); } catch { setActionError("This browser could not keep a copy: download it instead."); setBusy(false); return; }
          await reopen(true);
        }}>Keep them as my own copy</button>
      <button className="btn sm" onClick={download}>Download them</button>
      <button className="btn sm ghost" disabled={busy} onClick={async () => {
        if (!(await confirmAction({
          title: "Drop unsaved changes?",
          message: `Drop what you changed and open ${company.name} as it is on the server?`,
          confirmLabel: "Drop changes",
          tone: "danger",
        }))) return;
        await reopen(true);
      }}>Drop them</button>
    </div>;
  }
  if (save.status === "conflict" && save.conflict && clashes) {
    return <ClashChooser by={save.conflict.by} clashes={clashes} busy={busy}
      onCancel={() => setClashes(null)}
      onMerge={async (choose) => {
        setBusy(true);
        try { setMerged(await store.mergeMine(choose)); setClashes(null); }
        catch (e) { setActionError(e instanceof Error ? e.message : String(e)); setClashes(null); }
        finally { setBusy(false); }
      }} />;
  }
  if (save.status === "conflict" && save.conflict) {
    const c = save.conflict;
    return <div className="banner error save-banner" role="alert">
      {actionError && <span>{actionError}</span>}
      <span><b>Not saved: {c.by} saved {company.name} {when(c.at)}</b>, after your changes began. Your changes are still here,
        on this screen only. {c.cannot ?? <><b>Merge</b> keeps both: what only one of you changed is taken, an order you both took
        under the same number gets the next number, and where you both changed a record you choose whose to keep.</>}</span>
      <span className="spacer" />
      {!c.cannot && <button className="btn sm accent" disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const rep = await store.previewMerge();
          if (rep.clashes?.length) setClashes(rep.clashes);
          else setMerged(await store.mergeMine());
        } catch (e) { setActionError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
      }}>Merge both</button>}
      <button className="btn sm" disabled={busy} onClick={async () => {
        if (!(await confirmAction({
          title: `Open ${c.by}'s save?`,
          message: `Drop your unsaved changes and open ${c.by}'s save?`,
          confirmLabel: "Drop mine",
          tone: "danger",
        }))) return;
        await reopen(true);
      }}>Open {c.by}'s (drop mine)</button>
      {!c.cannot && <button className="btn sm" disabled={busy} title={`Your copy becomes the latest and what ${c.by} changed is undone; their save stays in the history and can be put back`}
        onClick={async () => {
          if (!(await confirmAction({
            title: `Replace ${c.by}'s save?`,
            message: `Replace ${c.by}'s save with yours? What ${c.by} changed is undone (it stays in the history).`,
            confirmLabel: "Replace theirs",
            tone: "danger",
          }))) return;
          setBusy(true);
          setActionError(null);
          try { await store.keepMine(); }
          catch (e) { setActionError(e instanceof Error ? e.message : String(e)); }
          finally { setBusy(false); }
        }}>Replace theirs with mine</button>}
      <button className="btn sm ghost" onClick={download}>Download mine</button>
    </div>;
  }
  // what was not saved comes before the news of an earlier save
  const failed = save.status === "failed";
  if (save.waiting && !failed) return <Waiting />;
  const news = merged ?? save.merged;
  if (news && !failed) {
    return <div className="banner ok save-banner" role="status">
      <span>{news}</span><span className="spacer" />
      <a href={href("history")}>History</a>
      <button className="btn sm ghost" onClick={() => { setMerged(null); store.clearMerged(); }}>OK</button>
    </div>;
  }
  if (save.status === "failed" && save.error?.includes("your rights cover")) {
    return <div className="banner error save-banner" role="alert">
      {actionError && <span>{actionError}</span>}
      <span><b>Not saved:</b> {save.error}.</span>
      <span className="spacer" />
      {canUndo && <button className="btn sm" onClick={() => store.undo()}>Undo the last change</button>}
      <button className="btn sm" disabled={busy} onClick={async () => {
        if (!(await confirmAction({
          title: "Drop unsaved changes?",
          message: `Drop every change not yet saved and open ${company.name} as it was last saved?`,
          confirmLabel: "Drop changes",
          tone: "danger",
        }))) return;
        await reopen(true);
      }}>Drop my unsaved changes</button>
      <button className="btn sm ghost" onClick={download}>Download them</button>
    </div>;
  }
  if (ended && !dirty) {
    return <div className="banner warning save-banner" role="status">
      <span><b>Your sign-in has ended.</b> Everything is saved. Sign in again before you change more.</span>
      <span className="spacer" />
      <button className="btn sm" onClick={() => go("account")}>Sign in</button>
    </div>;
  }
  if (save.status === "failed") {
    return <div className="banner error save-banner" role="alert">
      <span><b>Not saved.</b> {save.error}. Your changes are still here.</span>
      <span className="spacer" />
      {ended ? <button className="btn sm" onClick={() => go("account")}>Sign in</button>
        : <button className="btn sm" disabled={busy} onClick={async () => {
          setBusy(true);
          try { await store.saveNow(); } finally { setBusy(false); }
        }}>Try again</button>}
      <button className="btn sm ghost" onClick={download}>Download a copy</button>
    </div>;
  }
  if (save.newer) {
    return <div className="banner info save-banner">
      {actionError && <span className="banner error" role="alert">{actionError}</span>}
      <span><b>{save.newer.by}</b> saved {company.name} {when(save.newer.at)}.</span>
      <button className="btn sm" disabled={busy} onClick={() => reopen()}>Show their changes</button>
      <a href={href("history")}>What changed</a>
    </div>;
  }
  if (refusedShown && company.role === "viewer") {
    return <div className="banner warning save-banner" role="status">
      <b>Nothing was changed:</b> you are a viewer of {company.name}. Ask an owner to make you a planner to change it.
    </div>;
  }
  return null;
}

/** The latest change was taken back out: it waits for a second person. */
export function Waiting() {
  const save = useStore((s) => s.save);
  if (!save.waiting) return null;
  return <div className="banner warning save-banner" role="status">
    <span>{[save.merged, save.waiting].filter(Boolean).join(" ")}</span><span className="spacer" />
    <a href={href("history")}>See it in History</a>
    <button className="btn sm ghost" onClick={() => store.clearMerged()}>OK</button>
  </div>;
}

/** A value as it reads in the side-by-side choice. */
function shown(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "number") return v.toLocaleString(undefined, { maximumFractionDigits: 4 });
  if (typeof v === "boolean") return v ? "yes" : "no";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

/** Each record both people changed, their two versions side by side, and whose to keep (N65). Records that belong
 *  together (an order and its promises) are chosen as one, so an order never keeps one person's quantity and its
 *  promise the other's. */
function ClashChooser({ by, clashes, busy, onMerge, onCancel }: {
  by: string; clashes: Clash[]; busy: boolean;
  onMerge: (choose: Record<string, "mine" | "theirs">) => void; onCancel: () => void;
}) {
  const groups = [...new Set(clashes.map((c) => c.group || c.id))];
  const [pick, setPick] = useState<Record<string, "mine" | "theirs">>(() =>
    Object.fromEntries(groups.map((g) => [g, clashes.find((c) => (c.group || c.id) === g)!.kept as "mine" | "theirs"])));
  const all = (w: "mine" | "theirs") => setPick(Object.fromEntries(groups.map((g) => [g, w])));
  const nMine = Object.values(pick).filter((w) => w === "mine").length;
  const choose = () => Object.fromEntries(clashes.map((c) => [c.id, pick[c.group || c.id]]));
  const pretty = (r: string) => r.replace(/ \| /g, " · ").replace(/_/g, " ");
  return <div className="banner warning save-banner clash-chooser" role="region" aria-label="Choose whose change to keep">
    <div className="clash-head">
      <b>You and {by} both changed {groups.length === 1 ? "one record" : `${groups.length} records`}.</b> Everything
      else is merged. Choose whose version to keep for each:
      <span className="spacer" />
      <button className="btn sm ghost" disabled={busy} onClick={() => all("mine")}>All mine</button>
      <button className="btn sm ghost" disabled={busy} onClick={() => all("theirs")}>All {by}'s</button>
    </div>
    <div className="clash-list">
      {groups.map((g) => {
        const cs = clashes.filter((c) => (c.group || c.id) === g);
        const order = cs.some((c) => c.list === "orders and forecasts") && cs.length > 1;
        const title = order ? `Order ${g} and its promise${cs.length > 2 ? "s" : ""}`
          : cs.length > 1 ? `${g}: ${[...new Set(cs.map((c) => c.list))].join(", ")}`
          : `${cs[0].list}${cs[0].record ? ":" : ""} ${pretty(cs[0].record)}`;
        return <fieldset key={g} className="clash">
          <legend>{title}</legend>
          <div className="table-wrap"><table className="t small">
            <thead><tr><th>Field</th><th>Before</th>
              <th><label><input type="radio" name={`k-${g}`} checked={pick[g] === "mine"} disabled={busy}
                onChange={() => setPick({ ...pick, [g]: "mine" })} /> Yours</label></th>
              <th><label><input type="radio" name={`k-${g}`} checked={pick[g] === "theirs"} disabled={busy}
                onChange={() => setPick({ ...pick, [g]: "theirs" })} /> {by}'s</label></th></tr></thead>
            <tbody>
              {cs.map((c) => [
                c.mine_removed || c.theirs_removed
                  ? <tr key={`${c.id}-rm`}><td>{cs.length > 1 ? `${c.list}: ` : ""}the record</td><td>—</td>
                    <td>{c.mine_removed ? <i>removed</i> : "changed"}</td><td>{c.theirs_removed ? <i>removed</i> : "changed"}</td></tr>
                  : null,
                ...c.fields.map((f) => <tr key={`${c.id}-${f.path}`}>
                  <td>{cs.length > 1 ? `${c.list}: ` : ""}{f.path.replace(/_/g, " ") || "value"}</td><td className="muted">{shown(f.base)}</td>
                  <td className={pick[g] === "mine" ? "strong" : ""}>{shown(f.mine)}</td>
                  <td className={pick[g] === "theirs" ? "strong" : ""}>{shown(f.theirs)}</td></tr>),
              ])}
            </tbody>
          </table></div>
        </fieldset>;
      })}
    </div>
    <div className="clash-head">
      <span className="spacer" />
      <button className="btn sm" disabled={busy} onClick={onCancel}>Back</button>
      <button className="btn sm accent" disabled={busy} onClick={() => onMerge(choose())}>
        Merge, keeping {nMine === 0 ? `${by}'s` : nMine === groups.length ? "mine" : `mine for ${nMine}, ${by}'s for ${groups.length - nMine}`}</button>
    </div>
  </div>;
}

