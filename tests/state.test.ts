import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { atomic, begin, id, load, receiptPath, record, safe, save, writeReceipt, type State } from "../src/state.js";
import { receipt } from "../src/verify.js";

function state(runId: string): State {
  return {
    run_id: runId,
    started_at: new Date().toISOString(),
    until: new Date(Date.now() + 3_600_000).toISOString(),
    max_cases: null,
    source_sha: "",
    target_repo: "mg/fixture",
    project_key: "fixture",
    phase: "init",
    seq: 0,
    active_case: null,
    attempted_keys: [],
    closed_cases: [],
    pending_keys: [],
    next_poll_at: null,
    gate_deadline: null,
    omega_workflow_id: null,
    checkpoint: null,
    operations: {},
    candidates: [],
  };
}

function inTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "red-first-state-"));
  const old = process.cwd();
  process.chdir(dir);
  try {
    fn(dir);
  } finally {
    process.chdir(old);
  }
}

test("id accepts filename-safe identifiers only", () => {
  assert.equal(id("night-2026-12-21"), "night-2026-12-21");
  assert.throws(() => id("a/b"));
  assert.throws(() => id("run.lock"));
  assert.throws(() => id(""));
});

test("safe refuses values that look like secrets or raw model exchange", () => {
  assert.equal(safe({ ok: 1 }), '{"ok":1}');
  assert.throws(() => safe({ headers: { Authorization: "Bearer abc" } }));
  assert.throws(() => safe({ note: "ghp_abcdefghijklmnopqrstuvwxyz0123" }));
  assert.throws(() => safe({ prompt: "raw" }));
  assert.throws(() => safe({ where: "https://user:pass@example.test/x" }));
});

test("atomic writes replace a file completely", () => {
  inTmp((dir) => {
    atomic(join(dir, "a", "b.txt"), "first");
    atomic(join(dir, "a", "b.txt"), "second");
    assert.equal(readFileSync(join(dir, "a", "b.txt"), "utf8"), "second");
  });
});

test("record appends strictly increasing sequence rows and load restores them", () => {
  inTmp(() => {
    const s = state("run-a");
    record(s, "run_started", {});
    record(s, "no_work", {});
    save(s);
    const back = load("run-a");
    assert.equal(back.seq, 2);
    const lines = readFileSync("runs/night-shift.log", "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal((JSON.parse(lines[0] ?? "{}") as { seq: number }).seq, 1);
    assert.equal((JSON.parse(lines[1] ?? "{}") as { seq: number }).seq, 2);
  });
});

test("writeReceipt refuses to overwrite another run's receipt", () => {
  inTmp(() => {
    const r = receipt("run-a", { issue_key: "ISSUE-1", rule: "r", file: "src/a.js", issue_url: "https://example.test/i" }, "wf-1");
    r.verdict = "BLOCKED";
    r.reason = "refused";
    writeReceipt(r);
    assert.ok(readFileSync(receiptPath("ISSUE-1"), "utf8").includes("ISSUE-1"));
    const other = { ...r, run_id: "run-b" };
    assert.throws(() => writeReceipt(other), /another run/);
  });
});

test("begin rejects an operation whose input drifted between restarts", () => {
  inTmp(() => {
    const s = state("run-b");
    s.active_case = {
      issue_key: "ISSUE-1",
      rule: "r",
      file: "src/a.js",
      issue_url: "https://example.test/i",
      component: "fixture:src/a.js",
      line: 1,
      message: "m",
      type: "CODE_SMELL",
      severity: "MAJOR",
      status: "OPEN",
      run_id: "run-b",
      attempt: 1,
      branch: "red-first/ISSUE-1",
      allowed_files: ["src/a.js"],
      phase: "selected",
      hypothesis: "",
      contract_reference: "c",
      expected_behavior: "e",
      evidence: receipt("run-b", { issue_key: "ISSUE-1", rule: "r", file: "src/a.js", issue_url: "https://example.test/i" }, "wf"),
    };
    const op = begin(s, "write_test", { intent: "a" });
    op.done({ ok: true });
    assert.deepEqual(begin(s, "write_test", { intent: "a" }).prior?.result, { ok: true });
    assert.throws(() => begin(s, "write_test", { intent: "b" }), /input drift/);
  });
});
