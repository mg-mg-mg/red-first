import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cmdShift, cmdVerifyRun } from "../src/cli.js";
import { makeOffline, setOfflineEnv, type Offline } from "./fixtures/offline.js";

async function shiftTicks(o: Offline, runId: string, ticks: number): Promise<number> {
  let code = 0;
  for (let i = 0; i < ticks; i++) {
    code = await cmdShift(["shift", "--run-id", runId, "--tick"], o.deps);
    if (code !== 0) break;
  }
  return code;
}

function inProject<T>(o: Offline, fn: () => Promise<T>): Promise<T> {
  const old = process.cwd();
  process.chdir(o.root);
  return fn().finally(() => process.chdir(old));
}

test("full RED → GREEN → PR gate → merge → VERIFIED path", async () => {
  const o = makeOffline();
  setOfflineEnv(o, "ok");
  await inProject(o, async () => {
    const runId = "night-ok";
    const code = await shiftTicks(o, runId, 1);
    assert.equal(code, 0);
    const s = JSON.parse(readFileSync(join(o.root, "state", runId + ".json"), "utf8")) as {
      closed_cases: { verdict: string; reason: string; tirion_session_ids: string[]; test_sha256: string; merged_sha: string }[];
      active_case: unknown;
      attempted_keys: string[];
    };
    assert.equal(s.active_case, null);
    assert.equal(s.closed_cases.length, 1);
    const r = s.closed_cases[0];
    assert.ok(r !== undefined);
    assert.equal(r.verdict, "VERIFIED");
    assert.equal(r.tirion_session_ids.length, 2);
    assert.match(r.test_sha256, /^[a-f0-9]{64}$/);
    assert.match(r.merged_sha, /^[a-f0-9]{40}$/);
    assert.deepEqual(s.attempted_keys, ["FIXTURE-S2871"]);
    assert.ok(existsSync(join(o.root, "runs", "receipts", "FIXTURE-S2871.json")));
    const calls = o.calls();
    assert.equal(calls.tirion.length, 2);
    assert.equal(calls.ghCreate, 1);
    assert.equal(calls.ghMerge, 1);
    const events = o.readLog().map((x) => x["event"]);
    for (const e of ["run_started", "issue_selected", "checkpoint_saved", "red_verified", "green_verified", "pr_opened", "gate_checked", "merged", "case_closed"]) {
      assert.ok(events.includes(e), "missing log event " + e);
    }
    assert.equal(events.filter((e) => e === "case_closed").length, 1);
    // The frozen test exists on the target branch and the source holds the fix.
    const testFile = readFileSync(join(o.targetDir, "tests", "red-first-repro", "FIXTURE-S2871.test.js"), "utf8");
    assert.ok(testFile.includes("sortedAmounts([10, 9])[0]"));
    assert.ok(readFileSync(join(o.targetDir, "src", "sort.js"), "utf8").includes("(a, b) => a - b"));
    // A further tick has no new work and repeats no side effect.
    const code2 = await shiftTicks(o, runId, 1);
    assert.equal(code2, 0);
    assert.equal(o.calls().tirion.length, 2);
    assert.equal(o.calls().ghCreate, 1);
    assert.equal(cmdVerifyRun(["verify-run", "--run-id", runId]), 0);
    // Past the cutoff the shift finalizes and writes the morning report.
    o.clock.advanceMinutes(400);
    assert.equal(await shiftTicks(o, runId, 1), 0);
    const report = readFileSync(join(o.root, "runs", "morning-report.md"), "utf8");
    assert.ok(report.includes("What changed"));
    assert.ok(report.includes("What I refused to fix"));
    assert.ok(report.includes("What went wrong"));
    assert.ok(report.includes("VERIFIED"));
    assert.ok(o.readLog().some((x) => x["event"] === "run_finished"));
  });
});

test("a test that passes on the unchanged code is SKIPPED honestly and no PR is opened", async () => {
  const o = makeOffline();
  setOfflineEnv(o, "skip");
  await inProject(o, async () => {
    const runId = "night-skip";
    assert.equal(await shiftTicks(o, runId, 1), 0);
    const s = JSON.parse(readFileSync(join(o.root, "state", runId + ".json"), "utf8")) as {
      closed_cases: { verdict: string; reason: string }[];
    };
    assert.equal(s.closed_cases[0]?.verdict, "SKIPPED");
    assert.match(s.closed_cases[0]?.reason ?? "", /passed on the unchanged code/);
    assert.equal(o.calls().tirion.length, 1);
    assert.equal(o.calls().ghCreate, 0);
  });
});

test("a Tirion change outside the new test file is BLOCKED before any repair", async () => {
  const o = makeOffline();
  setOfflineEnv(o, "tamper");
  await inProject(o, async () => {
    const runId = "night-tamper";
    assert.equal(await shiftTicks(o, runId, 1), 0);
    const s = JSON.parse(readFileSync(join(o.root, "state", runId + ".json"), "utf8")) as {
      closed_cases: { verdict: string; reason: string }[];
    };
    assert.equal(s.closed_cases[0]?.verdict, "BLOCKED");
    assert.match(s.closed_cases[0]?.reason ?? "", /outside the new regression test/);
    assert.equal(o.calls().tirion.length, 1);
    assert.equal(o.calls().ghCreate, 0);
  });
});

test("a run that does not match the intent is BLOCKED (no assertion failure of the declared shape)", async () => {
  const o = makeOffline();
  setOfflineEnv(o, "syntax");
  await inProject(o, async () => {
    const runId = "night-syntax";
    assert.equal(await shiftTicks(o, runId, 1), 0);
    const s = JSON.parse(readFileSync(join(o.root, "state", runId + ".json"), "utf8")) as {
      closed_cases: { verdict: string; reason: string }[];
    };
    assert.equal(s.closed_cases[0]?.verdict, "BLOCKED");
    assert.equal(o.calls().ghCreate, 0);
  });
});

test("a repair that leaves the regression test failing is BLOCKED at check_green", async () => {
  const o = makeOffline();
  setOfflineEnv(o, "badfix");
  await inProject(o, async () => {
    const runId = "night-badfix";
    assert.equal(await shiftTicks(o, runId, 1), 0);
    const s = JSON.parse(readFileSync(join(o.root, "state", runId + ".json"), "utf8")) as {
      closed_cases: { verdict: string; reason: string }[];
    };
    assert.equal(s.closed_cases[0]?.verdict, "BLOCKED");
    assert.equal(o.calls().ghCreate, 0);
  });
});

test("a failing SonarQube gate blocks the merge", async () => {
  const o = makeOffline({ gateResult: "ERROR" });
  setOfflineEnv(o, "ok");
  await inProject(o, async () => {
    const runId = "night-gate";
    assert.equal(await shiftTicks(o, runId, 2), 0);
    const s = JSON.parse(readFileSync(join(o.root, "state", runId + ".json"), "utf8")) as {
      closed_cases: { verdict: string; reason: string }[];
    };
    assert.equal(s.closed_cases[0]?.verdict, "BLOCKED");
    assert.match(s.closed_cases[0]?.reason ?? "", /gate|check failed/);
    assert.equal(o.calls().ghMerge, 0);
  });
});

test("an issue still OPEN after a fresh main analysis is BLOCKED for human review", async () => {
  const o = makeOffline({ issueStatus: "OPEN" });
  setOfflineEnv(o, "ok");
  await inProject(o, async () => {
    const runId = "night-open";
    assert.equal(await shiftTicks(o, runId, 1), 0);
    const s = JSON.parse(readFileSync(join(o.root, "state", runId + ".json"), "utf8")) as {
      closed_cases: { verdict: string; reason: string }[];
    };
    assert.equal(s.closed_cases[0]?.verdict, "BLOCKED");
    assert.match(s.closed_cases[0]?.reason ?? "", /human review/);
  });
});

test("github.find ignores a closed PR left by another run and still rejects this run's closed PR", async () => {
  const { github } = await import("../src/github.js");
  const head = "b".repeat(40);
  const pr = {
    number: 3,
    html_url: "https://github.com/mg/fixture/pull/3",
    state: "closed",
    merged_at: null,
    merge_commit_sha: null,
    mergeable: true,
    body: "<!-- red-first run-old ISSUE-1 -->",
    base: { ref: "main", sha: "a".repeat(40), repo: { full_name: "mg/fixture" } },
    head: { ref: "red-first/ISSUE-1", sha: head, repo: { full_name: "mg/fixture" } },
  };
  const list = [{ ...pr }];
  const request = async () => new Response(JSON.stringify(list), { status: 200, headers: { "content-type": "application/json" } });
  const gh = github("mg/fixture", "token", request as unknown as typeof fetch);
  const c = {
    run_id: "run-new",
    issue_key: "ISSUE-1",
    branch: "red-first/ISSUE-1",
    evidence: { fix_sha: head, head_sha: head },
  } as unknown as Parameters<typeof gh.find>[0];
  assert.equal(await gh.find(c), null);
  list[0] = { ...pr, body: "<!-- red-first run-new ISSUE-1 -->" };
  await assert.rejects(() => gh.find(c), /Foreign, stale or closed PR/);
});
