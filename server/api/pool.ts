/**
 * The threads that calculate. The main thread only reads requests, saves companies and keeps the live channel open, so
 * a plan that takes ten seconds holds up nobody but the person who asked for it.
 *
 * - Someone's next question goes to the thread that answered their last one, where the plan is already worked out.
 * - One person can't take every thread: the last free one is kept for somebody else.
 * - A calculation that takes too long, or more memory than a thread may have, is stopped and says so.
 */
import os from "node:os";
import { Worker } from "node:worker_threads";
import { Refused } from "../refused.ts";
import type { Job, Reply } from "./worker.ts";

const MB = 1024 * 1024, LONGEST = 200, LONGEST_EACH = 30, STARTUP_MS = 30_000;
const setting = (name: string, usual: number) => { const n = Number(process.env[name]); return process.env[name] && Number.isFinite(n) && n > 0 ? n : usual; };
const memory = () => { const limit = process.constrainedMemory(); return limit > 0 && limit < os.totalmem() ? limit : os.totalmem(); };
/** One thread for each processor but one, up to four, and no more than one thread per 1024 MB of available memory. */
const usualThreads = () => Math.max(1, Math.min(4, os.availableParallelism() - 1, Math.floor(memory() / (1024 * MB))));
const maxThreadsForMemory = () => Math.max(1, Math.floor(memory() / (384 * MB)) - 1);

/** `who`: the person, or a signed-out address; `about`: the company or browser whose data it is. */
export interface From { who: string; about: string }
interface Waiting { job: Job; from: From; resolve: (r: Reply) => void; reject: (e: Error) => void }
interface Thread { worker: Worker; ready: boolean; lost: boolean; last: string; now: Waiting | null; timer: NodeJS.Timeout | null; readyTimer: NodeJS.Timeout | null; cache: Reply["cache"] }

export class Pool {
  private readonly size: number;
  private readonly seconds: number;
  private threads: Thread[] = [];
  private queue: Waiting[] = [];
  private closed = false;
  private next = 1;
  private done = 0;
  private stopped = 0;
  private busyMs = 0;

  constructor(size = Math.round(setting("SCP_THREADS", usualThreads())), seconds = setting("SCP_CALCULATION_SECONDS", 120)) {
    const cap = maxThreadsForMemory();
    this.size = Math.max(1, Math.min(size, cap));
    this.seconds = seconds;
  }

  /** `gone` gets the function to call when nobody waits for the answer any more. */
  run(from: From, job: Omit<Job, "id">, gone?: (stop: () => void) => void): Promise<Reply> {
    if (this.closed) return Promise.reject(new Refused("The server is stopping. Try again in a moment.", 503));
    if (this.queue.length >= LONGEST || this.queue.filter((w) => w.from.who === from.who).length >= LONGEST_EACH) return Promise.reject(new Refused("The server is busy with other calculations. Try again in a minute.", 503));
    return new Promise((resolve, reject) => {
      const w: Waiting = { job: { ...job, id: this.next++ }, from, resolve, reject };
      this.queue.push(w);
      gone?.(() => {
        const i = this.queue.indexOf(w);
        if (i >= 0) { this.queue.splice(i, 1); reject(new Refused("Nobody is waiting for this any more.", 499)); return; }
        const t = this.threads.find((x) => x.now === w);
        if (t) {
          this.stopped++;
          this.lose(t, new Refused("Nobody is waiting for this any more.", 499));
        }
      });
      this.start();
    });
  }

  /** Have a thread ready before the first question. */
  warm(): void { if (!this.closed && !this.threads.length) this.open(); }

  stats() {
    const sum = (k: "hits" | "misses") => this.threads.reduce((s, t) => s + t.cache[k], 0);
    return { threads: this.size, active: this.threads.filter((t) => t.now).length, queued: this.queue.length, completed: this.done, stopped: this.stopped,
      avg_ms: this.done ? Math.round(this.busyMs / this.done) : 0, reused: { hits: sum("hits"), misses: sum("misses") } };
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = this.threads;
    this.threads = [];
    for (const w of this.queue.splice(0)) w.reject(new Refused("The server is stopping.", 503));
    for (const t of all) {
      t.lost = true;
      if (t.readyTimer) { clearTimeout(t.readyTimer); t.readyTimer = null; }
      const w = t.now;
      this.free(t);
      w?.reject(new Refused("The server is stopping.", 503));
    }
    await Promise.all(all.map((t) => t.worker.terminate()));
  }

  private start(): void {
    if (this.closed) return;
    for (let i = 0; i < this.queue.length;) {
      const thread = this.threadFor(this.queue[i].from);
      if (!thread) { i++; continue; }
      this.give(thread, this.queue.splice(i, 1)[0]);
    }
  }

  private threadFor({ who, about }: From): Thread | null {
    const idle = this.threads.filter((t) => !t.now), spare = this.size - this.threads.length;
    if (idle.length + spare === 0) return null;
    const theirs = this.threads.filter((t) => t.now?.from.who === who).length;
    if (this.size > 1 && theirs >= this.size - 1) return null;
    return idle.find((t) => t.last === about) ?? idle.find((t) => !t.last) ?? (spare > 0 ? this.open() : idle[0]);
  }

  private open(): Thread {
    const oldGenMb = Math.min(4096, Math.max(128, Math.floor(memory() / MB / (this.size + 1))));
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: oldGenMb } });
    const t: Thread = { worker, ready: false, lost: false, last: "", now: null, timer: null, readyTimer: null, cache: { hits: 0, misses: 0 } };
    worker.unref();   // a thread with nothing to do keeps no process alive
    t.readyTimer = setTimeout(() => {
      if (t.ready || t.lost || this.closed) return;
      console.error(`A calculation thread did not become ready within ${STARTUP_MS / 1000} seconds`);
      this.lose(t, new Refused("A calculation thread did not start in time. Try again.", 503));
    }, STARTUP_MS);
    t.readyTimer.unref();
    worker.on("message", (r: Reply | "ready") => {
      if (t.lost) return;
      if (r === "ready") {
        t.ready = true;
        if (t.readyTimer) { clearTimeout(t.readyTimer); t.readyTimer = null; }
        this.time(t);
        return;
      }
      const w = t.now; t.cache = r.cache; this.free(t); w?.resolve(r); this.start();
    });
    worker.on("error", (e: Error & { code?: string }) => {
      if (t.lost || this.closed) return;
      const full = e.code === "ERR_WORKER_OUT_OF_MEMORY";
      if (!full) console.error("A calculation thread failed:", e);
      this.lose(t, full ? new Refused("This needs more memory than the server gives one calculation. Shorten the horizon or the history, then try again. Nothing was changed.", 503)
        : new Refused("Something went wrong on the server. Nothing was changed.", 500));
    });
    worker.on("exit", (code) => {
      if (t.lost || this.closed) return;
      if (code !== 0) console.error(`A calculation thread exited unexpectedly (code ${code})`);
      this.lose(t, new Refused("A calculation thread stopped unexpectedly. Nothing was changed.", 500));
    });
    this.threads.push(t);
    return t;
  }

  private give(t: Thread, w: Waiting): void {
    const began = performance.now(), { resolve } = w;
    w.resolve = (r) => { this.done++; this.busyMs += performance.now() - began; resolve(r); };
    t.now = w; t.last = w.from.about;
    t.worker.ref();
    this.time(t);
    t.worker.postMessage(w.job);
  }

  /** The limit is for the calculation: a new thread's own start, seconds on a slow machine, doesn't count. */
  private time(t: Thread): void {
    const w = t.now;
    if (!t.ready || !w) return;
    t.timer = setTimeout(() => {
      this.stopped++;
      console.error(`${w.job.path} was stopped after ${this.seconds} seconds`);
      this.lose(t, new Refused(`This calculation took longer than ${this.seconds} seconds and was stopped. Nothing was changed.`, 503));
    }, this.seconds * 1000);
  }

  private free(t: Thread): void { if (t.timer) clearTimeout(t.timer); t.timer = null; t.now = null; t.worker.unref(); }

  /** The thread is gone: whoever waited is told, and the next question gets a new one. */
  private lose(t: Thread, why: Error): void {
    if (t.lost) return;
    t.lost = true;
    if (t.readyTimer) { clearTimeout(t.readyTimer); t.readyTimer = null; }
    const w = t.now;
    this.free(t);
    this.threads = this.threads.filter((x) => x !== t);
    void t.worker.terminate();
    w?.reject(why);
    this.start();
  }
}

export const pool = new Pool();
