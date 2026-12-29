/** Loaded before every test file (see `package.json`). A test that fails before it stops the server it started would leave
 *  it running, and the file, waiting for it, would never end: on 29 December 2026 that held a check on GitHub for six
 *  hours instead of saying what had failed. So whatever is still running when a file's tests are over is stopped.
 *  (Node's own `--test-force-exit` is no way out: it drops results that are not written yet.) */
import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { after } from "node:test";

const running = new Set<ChildProcess>();
subscribe("child_process", (message) => {
  const child = (message as { process: ChildProcess }).process;
  running.add(child);
  child.once("exit", () => running.delete(child));
});
// only in a test file's own process, not in the one that starts them all
if (process.env.NODE_TEST_CONTEXT) after(() => { for (const child of running) child.kill("SIGKILL"); });
