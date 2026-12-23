/** The server: planning calls, accounts, companies, the live channel and the built web client, in one process. */
import express, { type NextFunction, type Request, type Response } from "express";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { accountRoutes } from "./server/api/accounts.ts";
import { companyRoutes } from "./server/api/companies.ts";
import { engineRoutes } from "./server/api/engine.ts";
import { fromOurPages, headers, readBody, resolveRefs, signInFirst } from "./server/api/request.ts";
import { workspaceRoutes } from "./server/api/workspace.ts";
import { refusalOf } from "./server/checkShape.ts";
import { runDue } from "./server/company/messages.ts";
import { getEngineCacheStats } from "./server/engine/cache.ts";
import { solverPool } from "./server/engine/scalePool.ts";
import { attachRealtimeServer, getRealtimeStats } from "./server/realtime.ts";
import { Refused } from "./server/refused.ts";

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const WEB = path.resolve(import.meta.dirname, "scp", "web");
const INDEX = path.join(WEB, "dist", "index.html");
const STARTED_AT = Date.now();

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(headers);
  app.use("/api", fromOurPages, signInFirst, ...readBody, resolveRefs);

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", version: "0.2.0-node", commit: process.env.SCP_COMMIT ?? "", database: process.env.SCP_DISABLE_PERSIST === "1" ? "memory" : "file",
      up_seconds: Math.floor((Date.now() - STARTED_AT) / 1000), cache: getEngineCacheStats(), pool: solverPool.stats(), realtime: getRealtimeStats() });
  });
  app.use("/api/auth", accountRoutes());
  app.use("/api", companyRoutes(), workspaceRoutes(), engineRoutes());
  app.all("/api/{*splat}", (req, res) => { res.status(404).json({ detail: `Unknown API route (${req.method} ${req.path}).` }); });

  // the web client: hashed files keep, the page itself is always asked for again
  app.use(express.static(path.dirname(INDEX), { index: false, setHeaders: (res, file) => { res.setHeader("Cache-Control", file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache"); } }));
  // the app lives at "/" only (its pages are after the #): any other address is a mistyped one, and says so to search engines
  app.get("/{*splat}", (req, res) => {
    if (!fs.existsSync(INDEX)) return res.status(503).send("The web client is not built yet. Run `npm run build:web` first.");
    if (/\.\w+$/.test(req.path) && req.path !== "/index.html") return res.status(404).type("text").send("There is no such file.");
    return res.status(req.path === "/" || req.path === "/index.html" ? 200 : 404).set("Cache-Control", "no-cache").sendFile(INDEX);
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const detail = refusalOf(err);
    if (detail) return res.status(422).json({ detail });
    if (err instanceof Refused) return res.status(err.status).json({ detail: err.message, ...err.extra });
    const status = Number((err as { status?: unknown } | null)?.status);
    if (status === 413) return res.status(413).json({ detail: "That is more than this server takes at once (50 MB)." });
    if (status >= 400 && status < 500) return res.status(status).json({ detail: "The request could not be read." });
    console.error(`${req.method} ${req.path} failed:`, err);
    return res.status(500).json({ detail: "Something went wrong on the server. Nothing was changed." });
  });
  return app;
}

export function createHttpServer(): http.Server {
  const server = http.createServer(createApp());
  attachRealtimeServer(server);
  return server;
}

function ensureWebDistBuilt(): void {
  if (fs.existsSync(INDEX)) return;
  console.log("The web client is not built yet; building it...");
  execFileSync("npm", ["run", "build:web"], { cwd: import.meta.dirname, stdio: "inherit" });
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  ensureWebDistBuilt();
  createHttpServer().listen(PORT, HOST, () => console.log(`Listening on http://${HOST}:${PORT}`));
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    runDue().catch((e: unknown) => console.error("Scheduled imports failed:", e)).finally(() => { running = false; });
  }, 60_000).unref();
}
