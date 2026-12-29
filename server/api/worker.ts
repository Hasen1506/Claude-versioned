/** One thread that calculates. It keeps what it worked out (`engine/cache.ts`), and nothing of the company's. */
import { parentPort } from "node:worker_threads";
import zlib from "node:zlib";
import { getEngineCacheStats } from "../engine/cache.ts";
import { makePatch, patchIsSmall } from "../../scp/web/src/lib/patch.ts";
import type { ItemRecords } from "../engine/tower.ts";
import { lenient } from "../engine/validate.ts";
import { normalizeDataset } from "../examples.ts";
import { CALLS, INSIDE, Xml, type Ask } from "./calls.ts";
import { readFrom } from "../engine/stocklots.ts";
import { failureOf } from "./failure.ts";
import { isObject, type Json } from "./reading.ts";

/** `kept`: the data is the company as the server keeps it, which may be unfinished; the answer says only what changed in it. */
export interface Job { id: number; path: string; ask: Ask; kept: boolean; gzip: boolean }
export interface Reply { id: number; status: number; type: string; body: Uint8Array; gzipped: boolean; records?: ItemRecords; cache: { hits: number; misses: number } }

const WORTH_PACKING = 2_000;

async function answer({ path, ask, kept }: Job): Promise<{ status: number; type: string; text: string }> {
  try {
    let before: Json | null = null;
    if (kept) {
      const whole = !("dataset" in ask.b);
      let ds = (whole ? ask.b : ask.b.dataset) as Json;
      if (path !== "/validate") ds = normalizeDataset(lenient(ds).clean) as unknown as Json;
      ask.b = whole ? ds : { ...ask.b, dataset: ds };
      before = structuredClone(ds);
    }
    let out = await readFrom(ask.zone ?? "", () => (CALLS[path] ?? INSIDE[path])(ask));
    if (out instanceof Xml) return { status: 200, type: "application/xml; charset=utf-8", text: out.text };
    if (before && isObject(out) && isObject(out.dataset) && "settings" in out.dataset) {
      const patch = makePatch(before, out.dataset);
      if (patchIsSmall(patch, before)) out = { ...out, dataset: null, patch };
    }
    return { status: 200, type: "application/json; charset=utf-8", text: JSON.stringify(out) ?? "null" };
  } catch (e) {
    const { status, body } = failureOf(e, `POST ${path}`);
    return { status, type: "application/json; charset=utf-8", text: JSON.stringify(body) };
  }
}

parentPort!.on("message", async (job: Job) => {
  const { status, type, text } = await answer(job), gzipped = job.gzip && text.length > WORTH_PACKING;
  // packed here, not on the main thread; a copy, so that its memory can be handed over whole
  const body = new Uint8Array(gzipped ? zlib.gzipSync(text, { level: 4 }) : Buffer.from(text)), { hits, misses } = getEngineCacheStats();
  const reply: Reply = { id: job.id, status, type, body, gzipped, records: job.ask.kept?.records, cache: { hits, misses } };
  parentPort!.postMessage(reply, [body.buffer]);
});
parentPort!.postMessage("ready");
