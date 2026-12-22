// Pull-the-plug test: run a shift in a child process, SIGKILL it in the middle of a
// repair after a checkpoint, restart it with the same run_id, and check that the
// finished work is not repeated and the case still closes cleanly.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cmdVerifyRun } from "../src/cli.js";
import { HERE, makeOffline, setOfflineEnv, type Offline } from "./fixtures/offline.js";

const CHILD = join(HERE, "child.ts");
const RUN_ID = "night-crash";

function startChild(o: Offline): { child: ChildProcess; exited: Promise<number | null> } {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, "shift", "--run-id", RUN_ID, "--tick"], {
    cwd: o.root,
    env: { ...process.env },
    stdio: "ignore",
  });
  const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
  return { child, exited };
}

async function waitFor(what: string, check: () => boolean, ms = 60_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for " + what);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function tirionCalls(o: Offline): { step: string; hung?: boolean }[] {
  const file = join(o.fixtureDir, "tirion-calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as { step: string; hung?: boolean });
}

test("pull the plug: SIGKILL mid-repair, restart, no finished step repeats", async () => {
  const o = makeOffline();
  setOfflineEnv(o, "hang-fix");
  const first = startChild(o);
  await waitFor(
    "the child to finish the RED checkpoint and hang inside the repair call",
    () => {
      const calls = tirionCalls(o);
      const statePath = join(o.root, "state", RUN_ID + ".json");
      if (!calls.some((c) => c.hung === true) || !existsSync(statePath)) return false;
      const s = JSON.parse(readFileSync(statePath, "utf8")) as { checkpoint: { completedNodeIds: string[] } | null };
      return s.checkpoint !== null && s.checkpoint.completedNodeIds.includes("repairer");
    },
  );
  first.child.kill("SIGKILL");
  const firstExit = await first.exited;
  assert.equal(firstExit, null, "the child was killed by a signal");

  const atKill = JSON.parse(readFileSync(join(o.root, "state", RUN_ID + ".json"), "utf8")) as {
    checkpoint: { completedNodeIds: string[]; nextNodeIds: string[] } | null;
    active_case: { evidence: { verdict: string | null } } | null;
  };
  assert.ok(atKill.active_case !== null);
  assert.equal(atKill.active_case?.evidence.verdict, null);
  assert.ok(atKill.checkpoint?.completedNodeIds.includes("check_red"));
  assert.deepEqual(atKill.checkpoint?.nextNodeIds, ["write_fix"]);
  assert.equal(tirionCalls(o).filter((c) => c.step === "test").length, 1);
  assert.equal(tirionCalls(o).filter((c) => c.step === "fix").length, 1);

  setOfflineEnv(o, "ok");
  const second = startChild(o);
  const code = await second.exited;
  assert.equal(code, 0, "the restarted shift exits cleanly");

  const s = JSON.parse(readFileSync(join(o.root, "state", RUN_ID + ".json"), "utf8")) as {
    closed_cases: { verdict: string; reason: string }[];
    active_case: unknown;
  };
  assert.equal(s.active_case, null);
  assert.equal(s.closed_cases[0]?.verdict, "VERIFIED");
  assert.match(s.closed_cases[0]?.reason ?? "", /VERIFIED|RESOLVED|CLOSED/);

  const calls = tirionCalls(o);
  assert.equal(calls.filter((c) => c.step === "test").length, 1, "writing the regression test is never repeated");
  assert.equal(calls.filter((c) => c.step === "fix").length, 2, "the interrupted repair is retried once");

  const log = o.readLog();
  const count = (e: string) => log.filter((x) => x["event"] === e).length;
  assert.equal(count("red_verified"), 1, "RED verification happened once");
  assert.equal(count("pr_opened"), 1, "one pull request");
  assert.equal(count("case_closed"), 1, "one receipt");
  assert.ok(count("resumed") >= 1, "the restart was logged as a resume");
  assert.equal(count("retry_scheduled"), 1, "the interrupted repair was reconciled once");
  // The completed nodes before the crash (scan, scout, prepare, reproducer, write_test, check_red, repairer) were not re-run.
  const firstAfterResume = log.findIndex((x) => x["event"] === "resumed");
  assert.ok(firstAfterResume >= 0);
  const after = log.slice(firstAfterResume).map((x) => x["event"]);
  assert.ok(!after.includes("red_verified"));
  assert.ok(!after.includes("issue_selected"));

  const oldCwd = process.cwd();
  process.chdir(o.root);
  try {
    assert.equal(cmdVerifyRun(["verify-run", "--run-id", RUN_ID]), 0);
  } finally {
    process.chdir(oldCwd);
  }
});

test("pull the plug: SIGKILL mid-test-write, a fresh worker recreates the unpushed branch and finishes", async () => {
  const o = makeOffline();
  setOfflineEnv(o, "hang-test");
  const first = startChild(o);
  await waitFor(
    "the child to finish the prepare checkpoint and hang inside the test-writing call",
    () => {
      const calls = tirionCalls(o);
      const statePath = join(o.root, "state", RUN_ID + ".json");
      if (!calls.some((c) => c.hung === true) || !existsSync(statePath)) return false;
      const s = JSON.parse(readFileSync(statePath, "utf8")) as {
        checkpoint: { nextNodeIds: string[] } | null;
        active_case: { phase: string } | null;
      };
      return s.checkpoint !== null && s.checkpoint.nextNodeIds[0] === "write_test" && s.active_case?.phase === "prepared";
    },
  );
  first.child.kill("SIGKILL");
  assert.equal(await first.exited, null, "the child was killed by a signal");

  // A restarted worker starts with an empty checkout: the target branch was never pushed.
  rmSync(o.targetDir, { recursive: true, force: true });

  setOfflineEnv(o, "ok");
  const second = startChild(o);
  assert.equal(await second.exited, 0, "the restarted shift exits cleanly");

  const s = JSON.parse(readFileSync(join(o.root, "state", RUN_ID + ".json"), "utf8")) as {
    closed_cases: { verdict: string }[];
    active_case: unknown;
  };
  assert.equal(s.active_case, null);
  assert.equal(s.closed_cases[0]?.verdict, "VERIFIED");

  const calls = tirionCalls(o);
  assert.equal(calls.filter((c) => c.step === "test").length, 2, "the interrupted test write is retried once");
  const log = o.readLog();
  const count = (e: string) => log.filter((x) => x["event"] === e).length;
  assert.equal(count("retry_scheduled"), 1);
  assert.equal(count("case_closed"), 1);
  assert.ok(log.some((x) => x["event"] === "resumed" && x["target_restored"] === true));
});
