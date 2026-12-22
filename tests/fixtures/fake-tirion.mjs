#!/usr/bin/env node
// Offline stand-in for the Tirion CLI used only by tests. It speaks the same
// `--prompt/--cd/--format result-json/--timeout/--prompt-permission-mode` flags
// and replies with the same result-json envelope.
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";

const args = process.argv.slice(2);
const val = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const prompt = val("--prompt") ?? "";
const dir = val("--cd") ?? process.cwd();
const mode = process.env.RED_FIRST_TEST_MODE ?? "ok";
const fixtureDir = process.env.RED_FIRST_FIXTURE_DIR ?? dir;

const counter = join(fixtureDir, "tirion-calls.jsonl");
const key = /SonarQube issue ([A-Za-z0-9_-]+)/.exec(prompt)?.[1] ?? "ISSUE";
const isReproduce = prompt.includes("Write one named node:test");
const isRepair = prompt.includes("Fix the source at");
const testName = (() => {
  try {
    return JSON.parse(/Test name: (".*?")\. Stimulus/.exec(prompt)?.[1] ?? '""');
  } catch {
    return "red-first regression";
  }
})();
const expected = (() => {
  try {
    return JSON.parse(/Expected value: (.*?)\.\n/.exec(prompt)?.[1] ?? "null");
  } catch {
    return null;
  }
})();

const logLine = (extra = {}) => appendFileSync(counter, JSON.stringify({ step: isReproduce ? "test" : "fix", key, mode, ...extra }) + "\n");

function writeTest(body) {
  const path = join(dir, "tests", "red-first-repro", key + ".test.js");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function applyFix() {
  const path = join(dir, "src", "sort.js");
  const src = readFileSync(path, "utf8");
  writeFileSync(path, src.replace(/return \[\.\.\.xs\]\.sort\(.*\);/, "return [...xs].sort((a, b) => a - b);"));
}

if (mode === "hang-fix" && isRepair) {
  logLine({ hung: true });
  setTimeout(() => {}, 60_000);
  await new Promise(() => {});
}

if (mode === "hang-test" && isReproduce) {
  logLine({ hung: true });
  setTimeout(() => {}, 60_000);
  await new Promise(() => {});
}

if (isReproduce) {
  if (mode === "skip") {
    writeTest(`import assert from "node:assert/strict";\nimport { test } from "node:test";\n\ntest(${JSON.stringify(testName)}, () => {\n  assert.strictEqual(1, 1);\n});\n`);
  } else if (mode === "syntax") {
    writeTest("import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('red-first regression', () => { assert.strictEqual(sortedAmounts([10, 9])[0], 9); });\n");
  } else {
    writeTest(
      `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { sortedAmounts } from "../../src/sort.js";\n\ntest(${JSON.stringify(testName)}, () => {\n  assert.strictEqual(sortedAmounts([10, 9])[0], ${JSON.stringify(expected)});\n});\n`,
    );
    if (mode === "tamper") {
      applyFix();
    }
  }
} else if (isRepair) {
  if (mode === "badfix") {
    // Does nothing: the regression test stays red, so check_green must BLOCK.
  } else if (mode === "touch-test") {
    writeTest("// attacker edit\n");
  } else {
    applyFix();
  }
}

logLine();
process.stdout.write(
  JSON.stringify({
    final_text: isReproduce ? "Wrote the regression test." : "Applied the fix.",
    outcome: "success",
    session_id: "sess-" + (isReproduce ? "test" : "fix") + "-" + key,
    usage: { input_tokens: 100, output_tokens: 20 },
  }) + "\n",
);
process.exit(0);
