/** A calculation for the person who asked: handed to a thread, and its answer sent on as it comes. */
import type { Request, Response } from "express";
import type { Ask } from "./calls.ts";
import { pool } from "./pool.ts";
import { ipOf, text, who } from "./request.ts";
import { Refused } from "../refused.ts";
import type { ItemRecords } from "../engine/tower.ts";

type Kept = Ask["kept"];

const asking = (req: Request) => {
  const user = who(req).user, address = ipOf(req);
  return { by: user?.email ?? "", zone: text(req.get("x-time-zone")).slice(0, 64), who: user?.id ?? address, about: text(req.get("x-company")) || text(req.get("x-browser-key")) || user?.id || address };
};

export async function answer(req: Request, res: Response, path: string, b: Ask["b"], kept?: Kept, saw?: (records: ItemRecords) => void): Promise<void> {
  const { by, zone, ...from } = asking(req);
  let onClose: (() => void) | null = null;
  let reply;
  try {
    reply = await pool.run(from, { path, ask: { b, q: { ...req.query, ...req.params }, by, zone, kept }, kept: !!res.locals.kept, gzip: !!req.acceptsEncodings("gzip") }, (stop) => {
      onClose = () => { if (!res.writableEnded) stop(); };
      res.on("close", onClose);
    });
  } catch (e) {
    if (e instanceof Refused && e.status === 499 && (res.destroyed || !res.writableEnded)) return;
    throw e;
  } finally {
    if (onClose) res.off("close", onClose);
  }
  if (reply.status < 300 && reply.records) saw?.(reply.records);
  if (res.destroyed) return;
  res.status(reply.status).vary("Accept-Encoding").type(reply.type);
  if (reply.gzipped) res.set("Content-Encoding", "gzip");
  res.send(Buffer.from(reply.body.buffer, reply.body.byteOffset, reply.body.byteLength));
}

/** The answer itself, for a route that does something more with it. `as`: who waits for it, where that isn't the address. */
export async function workedOut<T>(req: Request, path: string, b: Ask["b"], as: { who?: string; about?: string } = {}): Promise<T> {
  const { by, zone, ...mine } = asking(req), from = { ...mine, ...as };
  const reply = await pool.run(from, { path, ask: { b, q: {}, by, zone }, kept: false, gzip: false });
  const out = JSON.parse(Buffer.from(reply.body).toString("utf-8")) as T & { detail?: string };
  if (reply.status >= 300) throw new Refused(typeof out.detail === "string" ? out.detail : "This company's data has a problem. Check it on the Data page.", reply.status);
  return out;
}
