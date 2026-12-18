import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTap } from "../src/tap.js";
import {
  checkPaths,
  classifyRed,
  gateStatus,
  hash,
  hex64,
  localProof,
  receipt,
  sha,
  validateReceipt,
  verdict,
  type Receipt,
  type Result,
} from "../src/verify.js";

const TEST_PATH = "tests/red-first-repro/FIXTURE-S2871.test.js";
const INTENT = { name: "sorted returns numeric order", expected: 9, stimulus: "sortedAmounts([10, 9])[0]" };
const FAIL: Result = {
  name: INTENT.name,
  pass: false,
  code: "ERR_ASSERTION",
  operator: "strictEqual",
  expected: 9,
  actual: 10,
  frame: "TestContext.<anonymous> (/tmp/target/" + TEST_PATH + ":6:12)",
};

test("hash, sha and hex64 recognise their shapes", () => {
  assert.equal(hash("a"), "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
  assert.equal(sha("a".repeat(40)), true);
  assert.equal(sha("A".repeat(40)), false);
  assert.equal(hex64(hash("x")), true);
  assert.equal(hex64("abc"), false);
});

test("checkPaths requires exactly the allowlist and safe paths", () => {
  checkPaths(["src/sort.js", TEST_PATH], [TEST_PATH, "src/sort.js"]);
  assert.throws(() => checkPaths(["src/sort.js", TEST_PATH, "package.json"], ["src/sort.js", TEST_PATH]));
  assert.throws(() => checkPaths([".github/workflows/x.yml"], [".github/workflows/x.yml"]));
  assert.throws(() => checkPaths([], ["src/sort.js"]));
});

test("gateStatus reads the projectStatus.status field", () => {
  assert.equal(gateStatus({ projectStatus: { status: "OK" } }), "OK");
  assert.equal(gateStatus({ projectStatus: { status: "ERROR" } }), "ERROR");
  assert.equal(gateStatus({}), null);
  assert.equal(gateStatus(null), null);
});

test("classifyRed: an assertion failure on the intended test is RED", () => {
  assert.equal(classifyRed(1, [FAIL], INTENT, TEST_PATH), "RED");
});

test("classifyRed: a test that passes on the unchanged code is SKIPPED (no bug to reproduce)", () => {
  assert.equal(classifyRed(0, [{ name: INTENT.name, pass: true }], INTENT, TEST_PATH), "SKIPPED");
});

test("classifyRed: syntax errors, wrong values, wrong frames and extra tests are BLOCKED", () => {
  assert.equal(classifyRed(1, [], INTENT, TEST_PATH), "BLOCKED");
  assert.equal(classifyRed(1, [{ ...FAIL, code: "ERR_MODULE_NOT_FOUND" }], INTENT, TEST_PATH), "BLOCKED");
  assert.equal(classifyRed(1, [{ ...FAIL, operator: "notStrictEqual" }], INTENT, TEST_PATH), "BLOCKED");
  assert.equal(classifyRed(1, [{ ...FAIL, expected: 1234 }], INTENT, TEST_PATH), "BLOCKED");
  assert.equal(classifyRed(1, [{ ...FAIL, actual: 9 }], INTENT, TEST_PATH), "BLOCKED");
  assert.equal(classifyRed(1, [{ ...FAIL, frame: "TestContext.<anonymous> (/tmp/target/src/sort.js:6:12)" }], INTENT, TEST_PATH), "BLOCKED");
  assert.equal(classifyRed(1, [{ ...FAIL, skipped: true }], INTENT, TEST_PATH), "BLOCKED");
  assert.equal(classifyRed(1, [FAIL, { ...FAIL, name: "another" }], INTENT, TEST_PATH), "BLOCKED");
  assert.equal(classifyRed(1, [{ ...FAIL, name: "renamed test" }], INTENT, TEST_PATH), "BLOCKED");
});

test("parseTap reads a failing node:test TAP record", () => {
  const tap = [
    "TAP version 13",
    "# Subtest: " + INTENT.name,
    "not ok 1 - " + INTENT.name,
    "  ---",
    "  duration_ms: 1.1",
    "  type: 'test'",
    "  failureType: 'testCodeFailure'",
    "  error: |-",
    "    Expected values to be strictly equal:",
    "    10 !== 9",
    "  code: 'ERR_ASSERTION'",
    "  name: 'AssertionError'",
    "  expected: 9",
    "  actual: 10",
    "  operator: 'strictEqual'",
    "  stack: |-",
    "    TestContext.<anonymous> (/tmp/target/" + TEST_PATH + ":6:12)",
    "    Test.runInAsyncScope (node:async_hooks:214:14)",
    "  ...",
    "1..1",
    "# tests 1",
    "# suites 0",
    "# pass 0",
    "# fail 1",
  ].join("\n");
  const s = parseTap(tap);
  assert.equal(s.total, 1);
  assert.equal(s.fail, 1);
  assert.equal(s.pass, 0);
  assert.equal(s.tests.length, 1);
  assert.deepEqual(s.tests[0], FAIL);
  assert.equal(classifyRed(1, s.tests, INTENT, TEST_PATH), "RED");
});

test("parseTap reads a passing record with no diagnostic block", () => {
  const s = parseTap("TAP version 13\nok 1 - " + INTENT.name + "\n1..1\n# tests 1\n# pass 1\n# fail 0\n");
  assert.equal(s.pass, 1);
  assert.equal(s.tests[0]?.pass, true);
});

function blockedReceipt(): Receipt {
  const r = receipt("run-1", { issue_key: "ISSUE-1", rule: "r", file: "src/a.js", issue_url: "https://example.test/i" }, "wf-1");
  r.verdict = "BLOCKED";
  r.reason = "refused";
  return r;
}

test("validateReceipt accepts a well-formed refusal and rejects a missing reason", () => {
  validateReceipt(blockedReceipt());
  const bad = blockedReceipt();
  bad.reason = "";
  assert.throws(() => validateReceipt(bad));
});

test("localProof needs two Tirion sessions, red on base, green on fix and a green suite", () => {
  const r = blockedReceipt();
  assert.equal(localProof(r), false);
  r.base_sha = "1".repeat(40);
  r.fix_sha = "2".repeat(40);
  r.head_sha = "2".repeat(40);
  r.test_path = "tests/red-first-repro/ISSUE-1.test.js";
  r.test_sha256 = hash("test bytes");
  r.red_exit_code = 1;
  r.red_expected_failure = { ...INTENT, actual: 10, contract: "sonar rule" };
  r.green_exit_code = 0;
  r.suite_result = { command: "node --test", exit: 0, pass: 2, fail: 0 };
  r.tirion_session_ids = ["s1", "s2"];
  r.timestamps["red_verified"] = new Date().toISOString();
  r.timestamps["green_verified"] = new Date().toISOString();
  assert.equal(localProof(r), true);
  assert.equal(gatedProof(r), false);
  r.pr_number = 7;
  r.pr_url = "https://github.com/mg/fixture/pull/7";
  r.gate_status = { status: "OK", check: "success", url: "https://github.com/mg/fixture/runs/1", sha: r.head_sha };
  assert.equal(gatedProof(r), true);
  r.merged_sha = "3".repeat(40);
  assert.equal(verdict(r), "PENDING_VERIFICATION");
  r.analysis_url = "https://sonarcloud.io/activity";
  r.post_merge_issue_status = "RESOLVED";
  assert.equal(verdict(r), "VERIFIED");
});

import { gated as gatedProof } from "../src/verify.js";
