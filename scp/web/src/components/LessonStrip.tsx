import { useEffect, useSyncExternalStore } from "react";
import { api } from "../api/client";
import { money, qty } from "../lib/format";
import { mayLeave } from "../lib/leaving";
import { LESSON_EXAMPLE, STEPS, advance, beginLesson, momentOf, onLesson, readLesson, saveLesson } from "../lib/lesson";
import { go, href } from "../lib/router";
import { planFreshness, store, useStore } from "../state/store";

/** Open a fresh copy of the example and begin. A company of the planner's own that was open stays in the company menu. */
export async function startLesson(): Promise<void> {
  if (!(await mayLeave("the example"))) return;
  const ds = await api.example(LESSON_EXAMPLE);
  store.load(ds, null, true);
  saveLesson(beginLesson(ds));
  go("home");
  document.getElementById("main-content")?.scrollTo(0, 0);
  window.scrollTo(0, 0);
  void store.planAll();
}

export function LessonStrip({ page }: { page: string }) {
  const lesson = useSyncExternalStore(onLesson, readLesson);
  const ds = useStore((s) => s.dataset), plan = useStore((s) => s.runs.plan.data), fresh = useStore((s) => planFreshness(s) === "fresh");
  const mine = !!lesson && !!ds && ds.settings.company_name === lesson.company;
  useEffect(() => {
    if (!mine) return;
    const next = advance(lesson, momentOf(page, ds, plan, fresh));
    if (next !== lesson) saveLesson(next);
  }, [mine, lesson, page, ds, plan, fresh]);
  if (!mine) return null;
  const step = STEPS[lesson.step], cur = ds.settings.currency ?? "INR", { before, after } = lesson;
  const moved = before && after && <>Late units went from <b>{qty(before.late)}</b> to <b>{qty(after.late)}</b>, and the plan costs <b>{money(Math.abs(after.cost - before.cost), cur)}</b> {after.cost >= before.cost ? "more" : "less"}. </>;
  return (
    <section className="lesson" aria-label="Learn by doing" data-testid="lesson">
      <div className="lesson-words" role="status">
        {step ? <>
          <span className="lesson-at">{lesson.step + 1} of {STEPS.length}</span>
          <h2>{step.title}</h2>
          <p>{lesson.step === 4 && moved}{step.how}</p>
        </> : <>
          <h2>That is a planner's week</h2>
          <p>{moved}You saw what was late, found the cause, fixed it, ordered the parts and gave a customer a date. With your own files it is the same work.</p>
        </>}
      </div>
      <div className="row wrap lesson-do">
        {step ? page !== step.page[0] && <a className="btn sm" href={href(...step.page)}>Take me there</a>
          : <><a className="btn sm primary" href={href("start")} onClick={() => saveLesson(null)}>Use my own files</a>
            <button type="button" className="btn sm" onClick={() => void startLesson()}>Do it again</button></>}
        <button type="button" className="btn ghost sm" onClick={() => saveLesson(null)}>{step ? "Stop" : "Close"}</button>
      </div>
    </section>
  );
}
