import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// The planner's journeys, on the real server with the built client (run `npm run build:web` first).
const port = Number(process.env.E2E_PORT ?? 8765);
export default defineConfig({
  testDir: "journeys",
  timeout: 60_000,
  expect: { timeout: 20_000 },   // a slow machine answers too: 5 seconds were too short for the first saves on one processor (how fast it answers is not what the journeys check)
  fullyParallel: true,
  workers: process.env.CI ? 3 : 2,
  retries: 0,   // a test that passes the second time is a bug report, not a pass
  use: {
    timezoneId: process.env.E2E_TZ ?? "Asia/Kolkata",   // where the planners are; the server's machine runs in UTC
    baseURL: `http://127.0.0.1:${port}`, trace: "retain-on-failure",
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {},
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    { name: "phone", testMatch: /pages\.spec\.ts/, use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: "node server.ts",
    cwd: "../..",
    env: { PORT: String(port), SCP_DATA_DIR: join(tmpdir(), `scp-e2e-${process.pid}`), SCP_SIGNUP: "open" },
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
