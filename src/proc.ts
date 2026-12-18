import { spawn } from "node:child_process";
import { parseTap } from "./tap.js";
import type { Result } from "./verify.js";

type ProcOut = { exit: number; stdout: string; stderr: string };

/** Run a program without a shell, with a credential-free environment and a hard timeout. */
export function runProcess(command: string, args: string[], cwd: string, timeoutMs = 120_000): Promise<ProcOut> {
  return new Promise((resolve) => {
    const env: Record<string, string> = {};
    for (const key of ["PATH", "LANG", "LC_ALL", "TZ"]) {
      const v = process.env[key];
      if (v !== undefined) env[key] = v;
    }
    env["HOME"] = cwd;
    env["NODE_NO_WARNINGS"] = "1";
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    child.once("error", () => resolve({ exit: 127, stdout, stderr }));
    child.once("close", (code) => resolve({ exit: code ?? 124, stdout, stderr }));
  });
}

/** Run one test file with `node --test` and parse its TAP result. */
export async function runFocused(dir: string, file: string): Promise<{ exit: number; tests: Result[] }> {
  const out = await runProcess(process.execPath, ["--test", "--test-reporter=tap", file], dir, 120_000);
  const tap = parseTap(out.stdout);
  return { exit: out.exit, tests: tap.tests };
}

/** Run the project's full test command (TEST_CMD) through the shell and read its TAP footer. */
export async function runSuite(dir: string, command: string): Promise<{ exit: number; pass: number; fail: number }> {
  const out = await runProcess("/bin/sh", ["-c", command], dir, 300_000);
  const tap = parseTap(out.stdout);
  if (tap.total === 0) {
    return { exit: out.exit, pass: out.exit === 0 ? 1 : 0, fail: out.exit === 0 ? 0 : 1 };
  }
  return { exit: out.exit, pass: tap.pass, fail: tap.fail };
}
