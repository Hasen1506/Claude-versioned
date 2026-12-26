/** The server: planning calls, accounts, companies, the live channel and the built web client, in one process. */
import compression from "compression";
import express, { type NextFunction, type Request, type Response } from "express";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { accountRoutes } from "./server/api/accounts.ts";
import { companyRoutes } from "./server/api/companies.ts";
import { engineRoutes } from "./server/api/engine.ts";
import { failureOf } from "./server/api/failure.ts";
import { pool } from "./server/api/pool.ts";
import { fromOurPages, headers, readBody, resolveRefs, signInFirst } from "./server/api/request.ts";
import { holdAnswers, openFirst } from "./server/api/keeping.ts";
import { workspaceRoutes } from "./server/api/workspace.ts";
import { runDue } from "./server/company/messages.ts";
import { kind, onBroken, passingOnly, reachableAgain, saved, storageTrouble } from "./server/files.ts";
import { attachRealtimeServer, closeRealtime, getRealtimeStats } from "./server/realtime.ts";

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const WEB = path.resolve(import.meta.dirname, "scp", "web");
const INDEX = path.join(WEB, "dist", "index.html");
/** The page as built. Told its own address (SCP_PUBLIC_URL), it also names it: a search engine then lists one address, and a
 *  link shared elsewhere finds its picture, which has to be a whole address. */
export function pageAt(html: string, address = process.env.SCP_PUBLIC_URL ?? ""): string {
  const at = address.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[\w.:/-]+$/.test(at)) return html;
  return html.replace('content="/share.png"', `content="${at}/share.png"`)
    .replace("</head>", `  <link rel="canonical" href="${at}/" />\n  <meta property="og:url" content="${at}/" />\n</head>`);
}
const STARTED_AT = Date.now();

const SLOW_MS = 5_000;
/** The address with its route's names in place of ids and tokens, so the log names nobody. */
const routeOf = (req: Request) => (req.route ? `${req.baseUrl}${String(req.route.path)}` : req.baseUrl || "/");
/** One line for a request that failed here or took long: what, the answer, how long. */
function noted(req: Request, res: Response, next: NextFunction) {
  const began = performance.now();
  res.on("finish", () => {
    const ms = Math.round(performance.now() - began);
    if (res.statusCode >= 500 || ms > SLOW_MS) console.log(`${new Date().toISOString()} ${req.method} ${routeOf(req)} ${res.statusCode} ${ms}ms`);
  });
  next();
}
/** Text is sent packed. Sign-in answers are not: their size must say nothing about the secret inside. */
const packed = compression({ filter: (req, res) => !(req as Request).originalUrl.startsWith("/api/auth") && compression.filter(req, res) });

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(headers, noted, packed);
  app.use("/api", fromOurPages, holdAnswers, openFirst, signInFirst, ...readBody, resolveRefs);

  app.get("/api/health", (_req, res) => {
    const trouble = storageTrouble();
    res.status(trouble ? 503 : 200).json({ status: trouble ? "failing" : "ok", ...(trouble ? { detail: trouble } : {}), version: "0.2.0-node", commit: process.env.SCP_COMMIT ?? "",
      database: passingOnly ? "file, until this server sleeps" : kind, up_seconds: Math.floor((Date.now() - STARTED_AT) / 1000), calculations: pool.stats(), realtime: getRealtimeStats() });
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
    return res.status(req.path === "/" || req.path === "/index.html" ? 200 : 404).set("Cache-Control", "no-cache").type("html").send(pageAt(fs.readFileSync(INDEX, "utf8")));
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const { status, body } = failureOf(err, `${req.method} ${routeOf(req)}`);
    return res.status(status).json(body);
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

/** Asked to stop: no new requests, those under way get eight seconds to finish (Docker allows ten). A save is kept before it
 *  is answered, so nothing that was reported as saved can be lost here. The function returned stops for another reason. */
export function stopOn(server: http.Server, signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT"], patience = 8_000): (why: string) => void {
  let stopping = false;
  const open = new Set<Response>();
  server.on("request", (_req, res: Response) => { open.add(res); res.on("close", () => open.delete(res)); });
  const stop = (signal: string, code = 0) => {
    if (stopping) return code ? undefined : process.exit(1);   // asked twice
    stopping = true;
    console.log(`${signal}: stopping`);
    server.close(() => { void Promise.allSettled([pool.close(), saved()]).then(() => process.exit(code)); });
    closeRealtime();
    for (const res of open) res.shouldKeepAlive = false;   // each line is closed once its answer is through
    setTimeout(() => { console.error("Some requests did not finish in time"); process.exit(code); }, patience).unref();
  };
  for (const s of signals) process.on(s, () => stop(s));
  return (why) => stop(why, 1);
}

export function run(): void {
  const server = createHttpServer();
  const again = stopOn(server);   // whoever runs the server starts it again, from what is kept
  onBroken(again);
  setInterval(() => { void reachableAgain().then((yes) => { if (yes) again("The database can be reached again"); }); }, 60_000).unref();
  server.listen(PORT, HOST, () => { console.log(`Listening on http://${HOST}:${PORT}`); pool.warm(); });
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    runDue().then(saved).catch((e: unknown) => console.error("Scheduled imports failed:", e)).finally(() => { running = false; });
  }, 60_000).unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  ensureWebDistBuilt();
  run();
}
