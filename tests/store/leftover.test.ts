/** On 29 December 2026 a failed storage test left its server running, and the check on GitHub hung for six hours instead of
 *  saying what had failed. The test commands themselves have to end, whatever a test leaves behind. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts as Record<string, string>;

for (const name of ["test", "test:store"]) {
  test(`npm run ${name}: a failed test that leaves a server running is reported at once`, { timeout: 25_000 }, async () => {
    const args = scripts[name].split(" ").filter((a) => a.startsWith("--"));    // the command as it is, on one file
    const { NODE_TEST_CONTEXT: _inner, ...env } = process.env, from = Date.now();
    const child = spawn(path.join(root, "node_modules/.bin/tsx"), [...args, path.join(root, "tests/store/leaves-a-server.ts")], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    try {
      let said = "";
      child.stdout.on("data", (d) => { said += d; });
      const code = await new Promise<number | null>((done, late) => { child.once("exit", done); setTimeout(() => late(new Error("it hangs")), 20_000).unref(); });
      assert.equal(code, 1);
      assert.match(said, /on purpose/);
      assert.ok(Date.now() - from < 20_000);
    } finally { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* all gone */ } }
  });
}
