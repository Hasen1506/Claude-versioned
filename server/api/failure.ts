/** What the person is told when a request fails, the same whether it failed in a route or in a worker. */
import { refusalOf } from "../checkShape.ts";
import { Refused } from "../refused.ts";

export interface Failure { status: number; body: Record<string, unknown> }

/** `where` names the request in the server's own log; a fault in the code is written there and never sent out. */
export function failureOf(err: unknown, where: string): Failure {
  const detail = refusalOf(err);
  if (detail) return { status: 422, body: { detail } };
  if (err instanceof Refused) return { status: err.status, body: { detail: err.message, ...err.extra } };
  const status = Number((err as { status?: unknown } | null)?.status);
  if (status === 413) {
    const limit = Number((err as { limit?: unknown } | null)?.limit);
    const mb = Number.isFinite(limit) && limit > 0 ? Math.round((limit / (1024 * 1024)) * 10) / 10 : 50;
    return { status, body: { detail: `That is more than this server takes at once (${mb} MB).` } };
  }
  if (status >= 400 && status < 500) return { status, body: { detail: "The request could not be read." } };
  console.error(`${where} failed:`, err);
  return { status: 500, body: { detail: "Something went wrong on the server. Nothing was changed." } };
}
