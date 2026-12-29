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
import { fromOurPages, inlineScriptHashes, makeHeaders, parseTrustProxy, readBody, resolveRefs, shouldCompress, signInFirst, type TrustFn, type TrustProxy } from "./server/api/request.ts";
import { holdAnswers, openFirst } from "./server/api/keeping.ts";
import { workspaceRoutes } from "./server/api/workspace.ts";
import { runDue } from "./server/company/messages.ts";
import { kind, onBroken, passingOnly, reachableAgain, saved, storageTrouble } from "./server/files.ts";
import { attachRealtimeServer, closeRealtime, getRealtimeStats } from "./server/realtime.ts";

const HOST = "0.0.0.0";
const WEB = path.resolve(import.meta.dirname, "scp", "web");
const INDEX = path.join(WEB, "dist", "index.html");
const IS_DEV = process.argv.includes("--dev");

/** Validate startup environment settings upfront so misconfiguration fails fast with a clear message. */
export function validateEnv(env: NodeJS.ProcessEnv = process.env): { port: number; trustProxy: TrustProxy } {
  const rawPort = (env.PORT ?? "").trim();
  let port = 3000;
  if (rawPort) {
    if (!/^\d+$/.test(rawPort)) throw new Error(`Invalid PORT "${rawPort}": must be an integer between 1 and 65535.`);
    port = Number(rawPort);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid PORT "${rawPort}": must be an integer between 1 and 65535.`);
    }
  }
  const rawThreads = (env.SCP_THREADS ?? "").trim();
  if (rawThreads && (!/^\d+$/.test(rawThreads) || Number(rawThreads) < 1)) {
    throw new Error(`Invalid SCP_THREADS "${rawThreads}": must be a positive integer.`);
  }
  const rawSeconds = (env.SCP_CALCULATION_SECONDS ?? "").trim();
  if (rawSeconds && (!Number.isFinite(Number(rawSeconds)) || Number(rawSeconds) <= 0)) {
    throw new Error(`Invalid SCP_CALCULATION_SECONDS "${rawSeconds}": must be a positive number.`);
  }
  const rawGuestMb = (env.SCP_GUEST_MB ?? "").trim();
  if (rawGuestMb && (!Number.isFinite(Number(rawGuestMb)) || Number(rawGuestMb) < 0)) {
    throw new Error(`Invalid SCP_GUEST_MB "${rawGuestMb}": must be a non-negative number.`);
  }
  return { port, trustProxy: parseTrustProxy(env.SCP_TRUST_PROXY) };
}

/** Cache built `index.html` and its inline script CSP hashes in production; re-read on `--dev`. */
let cachedIndex: { raw: string; hashes: string[] } | null = null;
function loadIndex(): { raw: string; hashes: string[] } | null {
  if (!IS_DEV && cachedIndex) return cachedIndex;
  if (!fs.existsSync(INDEX)) return null;
  const raw = fs.readFileSync(INDEX, "utf8");
  const entry = { raw, hashes: inlineScriptHashes(raw) };
  if (!IS_DEV) cachedIndex = entry;
  return entry;
}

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
/** Text is sent packed. Auth and secret-issuing routes are not: their size must say nothing about the secret inside. */
const packed = compression({ filter: (req, res) => shouldCompress((req as Request).originalUrl ?? req.url ?? "") && compression.filter(req, res) });

export function createApp() {
  const app = express();
  app.set("trust proxy", parseTrustProxy());
  app.disable("x-powered-by");
  app.use(makeHeaders(() => loadIndex()?.hashes ?? []), noted, packed);
  app.use("/api", fromOurPages, holdAnswers, signInFirst, openFirst, ...readBody, resolveRefs);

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
    const index = loadIndex();
    if (!index) return res.status(503).send("The web client is not built yet. Run `npm run build:web` first.");
    if (/\.\w+$/.test(req.path) && req.path !== "/index.html") return res.status(404).type("text").send("There is no such file.");
    return res.status(req.path === "/" || req.path === "/index.html" ? 200 : 404).set("Cache-Control", "no-cache").type("html").send(pageAt(index.raw));
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const { status, body } = failureOf(err, `${req.method} ${routeOf(req)}`);
    return res.status(status).json(body);
  });
  return app;
}

export function createHttpServer(): http.Server {
  const app = createApp();
  const server = http.createServer(app);
  attachRealtimeServer(server, app.get("trust proxy fn") as TrustFn);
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
    let exited = false;
    server.close(() => {
      void Promise.allSettled([pool.close(), saved()]).then((results) => {
        if (exited) return;
        exited = true;
        const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        for (const r of failed) console.error("Shutdown flush failed:", r.reason);
        process.exit(failed.length ? 1 : code);
      });
    });
    closeRealtime();
    for (const res of open) res.shouldKeepAlive = false;   // each line is closed once its answer is through
    setTimeout(() => {
      if (exited) return;
      exited = true;
      console.error("Some requests did not finish in time");
      process.exit(1);
    }, patience).unref();
  };
  for (const s of signals) process.on(s, () => stop(s));
  return (why) => stop(why, 1);
}

export function run(): void {
  const { port } = validateEnv();
  const server = createHttpServer();
  const again = stopOn(server);   // whoever runs the server starts it again, from what is kept
  onBroken(again);
  setInterval(() => { void reachableAgain().then((yes) => { if (yes) again("The database can be reached again"); }); }, 60_000).unref();
  server.listen(port, HOST, () => { console.log(`Listening on http://${HOST}:${port}`); pool.warm(); });
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    runDue().then(saved).catch((e: unknown) => console.error("Scheduled imports failed:", e)).finally(() => { running = false; });
  }, 60_000).unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  try {
    validateEnv();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  ensureWebDistBuilt();
  run();
}
