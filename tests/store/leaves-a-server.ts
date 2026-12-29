/** Not a test of the app: a test that fails and leaves a server running, for `leftover.test.ts`. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";

test("fails with a server still running", async () => {
  const child = spawn(process.execPath, ["-e", "console.log('up'); setTimeout(() => {}, 30_000)"], { stdio: "pipe" });
  await once(child.stdout, "data");
  throw new Error("on purpose");
});
