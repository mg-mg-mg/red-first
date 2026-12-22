import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  chatCompletionsModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import type { AgentSpec, AgentWorkflowCheckpoint, JsonObject, JsonValue, ModelProvider } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { begin, closeActiveCase, record, type Case, type State } from "./state.js";
import type { Sonar } from "./sonar.js";
import type { GitHub, Target } from "./github.js";
import { repair, reproduce, type TirionResult } from "./tirion.js";
import { Refusal, checkPaths, classifyRed, hash, now, requireFact, type Intent, type Result } from "./verify.js";

import { Transient } from "./sonar.js";

export type Ports = {
  sonar: Sonar;
  github: GitHub;
  target: Target;
  runTirion: (dir: string, prompt: string, seconds: number) => Promise<TirionResult>;
  runFocused: (dir: string, file: string) => Promise<{ exit: number; tests: Result[] }>;
  runSuite: (dir: string, command: string) => Promise<{ exit: number; pass: number; fail: number }>;
  clock: () => Date;
};

export type Stop = { verdict: "SKIPPED" | "BLOCKED"; reason: string };

type Ctx = { state: State; ports: Ports; stop: Stop | null };

const TEST_DIR = "tests/red-first-repro";
export const testPathFor = (issueKey: string): string => TEST_DIR + "/" + issueKey + ".test.js";

export function parseJsonReply(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function readIntent(c: Case, reply: string): Intent {
  const obj = parseJsonReply(reply);
  const name = obj?.["name"];
  const stimulus = obj?.["stimulus"];
  const expected = obj?.["expected"];
  if (typeof name === "string" && name.trim().length > 0 && typeof stimulus === "string" && typeof expected !== "object" && expected !== null && expected !== undefined) {
    return { name: name.trim().slice(0, 120), stimulus: stimulus.slice(0, 400), expected: expected as string | number | boolean };
  }
  // Deterministic fallback when the model reply is unusable: a strict-equality probe on the reported behaviour.
  return { name: "red-first " + c.issue_key, stimulus: c.message, expected: c.message };
}

/** Close the case with a terminal verdict and persist its receipt. */
export function closeCase(ctx: Ctx, verdict: "SKIPPED" | "BLOCKED", reason: string): Stop {
  const trimmed = reason.slice(0, 500);
  closeActiveCase(ctx.state, verdict, trimmed);
  ctx.stop = { verdict, reason: trimmed };
  return ctx.stop;
}

/** Run a tool step body; a refusal becomes an honest BLOCKED receipt, a Transient error propagates for retry. */
async function guard(ctx: Ctx, fn: () => Promise<JsonObject>): Promise<JsonObject> {
  if (ctx.stop !== null) return { stopped: true, verdict: ctx.stop.verdict };
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Transient) throw e;
    const reason = e instanceof Error ? e.message : String(e);
    const stop = closeCase(ctx, "BLOCKED", reason);
    return { stopped: true, verdict: stop.verdict, reason: stop.reason };
  }
}

function budgetSeconds(ctx: Ctx, capSeconds: number): number {
  const until = Date.parse(ctx.state.until);
  const left = Math.floor((until - ctx.ports.clock().getTime()) / 1000) - 5;
  return Math.min(capSeconds, left);
}

export function buildModel(): ModelProvider {
  if (process.env["RED_FIRST_FAKE_MODEL"] === "1") {
    let turn = 0;
    return scriptedModel({
      id: "night-model",
      turns: [
        () => '{"expected_behavior":"sortedAmounts returns numbers in ascending order","hypothesis":"sortedAmounts([10, 9])[0] should be 9"}',
        () => '{"name":"red-first regression","stimulus":"sortedAmounts([10, 9])[0]","expected":9}',
        () => "Fix the reported expression in the source file.",
        () => "Red-First investigated one issue and recorded the outcome.",
      ].map((fn, i) => () => {
        turn = i + 1;
        void turn;
        return fn();
      }),
    });
  }
  const apiKey = process.env["MODEL_API_KEY"] ?? process.env["SUBQ_API_KEY"] ?? "";
  return chatCompletionsModel({
    id: "night-model",
    baseUrl: process.env["MODEL_BASE_URL"] ?? "https://api.subq.ai/v1",
    model: process.env["MODEL_NAME"] ?? "subq-savant-1.4",
    apiKey,
  });
}

export function agentSpecs(): AgentSpec[] {
  return [
    {
      id: "scout",
      name: "Scout",
      instructions: "You triage one open SonarQube issue and describe the expected behaviour and a test hypothesis. Reply with JSON only.",
      model: "night-model",
      temperature: 1,
      tools: [],
    },
    {
      id: "reproducer",
      name: "Reproducer",
      instructions: "You design one strict-equality regression test intent for a SonarQube issue. Reply with JSON only.",
      model: "night-model",
      temperature: 1,
      tools: [],
    },
    {
      id: "repairer",
      name: "Repairer",
      instructions: "You plan the smallest source change that fixes a verified failing regression test. Reply with a short plan only.",
      model: "night-model",
      temperature: 1,
      tools: [],
    },
    {
      id: "verifier",
      name: "Verifier",
      instructions: "You write one factual sentence summarizing a closed repair case for the morning report.",
      model: "night-model",
      temperature: 1,
      tools: [],
    },
  ];
}

export function caseInput(c: Case): Record<string, string | number> {
  return {
    run_id: c.run_id,
    issue_key: c.issue_key,
    attempt: c.attempt,
    rule: c.rule,
    file: c.file,
    line: c.line,
    test_path: c.evidence.test_path ?? testPathFor(c.issue_key),
    issue: JSON.stringify({ key: c.issue_key, rule: c.rule, type: c.type, severity: c.severity, file: c.file, line: c.line, message: c.message }),
  };
}

function buildTools(ctx: Ctx, tools: ToolRegistry): void {
  const s = ctx.state;
  const p = ctx.ports;
  const testCmd = process.env["TEST_CMD"] ?? "node --test";

  tools.register(
    tool({
      name: "scan",
      description: "Return the open SonarQube issue candidates for this shift (already scanned by the scheduler, or scanned now).",
      inputSchema: {},
      execute: async () => {
        const c = s.active_case;
        requireFact(c !== null, "No active case");
        if (s.candidates.length === 0) s.candidates = await p.sonar.scan([...s.attempted_keys]);
        return { candidate_count: s.candidates.length };
      },
    }),
  );

  tools.register(
    tool({
      name: "prepare",
      description: "Validate the Scout advice, pin main, create the repair branch and check the baseline suite is green.",
      inputSchema: { advice: "string" },
      execute: async ({ advice }) => {
        requireFact(s.active_case !== null, "No active case");
        const c = s.active_case;
        if (c === null) throw new Error("unreachable");
        const scouted = parseJsonReply(String(advice));
        const eb = scouted?.["expected_behavior"];
        const hyp = scouted?.["hypothesis"];
        if (typeof eb === "string" && eb.trim().length > 0) c.expected_behavior = eb.trim().slice(0, 500);
        if (typeof hyp === "string" && hyp.trim().length > 0) c.hypothesis = hyp.trim().slice(0, 500);
        requireFact(typeof c.file === "string" && c.file.length > 0, "Issue has no source file");
        c.allowed_files = [c.file, testPathFor(c.issue_key)];
        const base = p.target.main();
        requireFact(/^[a-f0-9]{40}$/.test(base), "Cannot pin target main");
        p.target.ensureBranch(c.branch, base);
        const baseline = await p.runSuite(p.target.dir, testCmd);
        requireFact(baseline.exit === 0 && baseline.fail === 0 && baseline.pass > 0, "Baseline test suite is not green");
        c.evidence.base_sha = base;
        c.evidence.timestamps["prepared"] = now();
        c.phase = "prepared";
        record(s, "prepared", { base_sha: base, baseline_pass: baseline.pass }, true);
        return { base_sha: base, baseline_pass: baseline.pass };
      },
    }),
  );

  tools.register(
    tool({
      name: "write_test",
      description: "Hand the regression-test intent to Tirion, validate that only the new test file changed, and commit it.",
      inputSchema: { intent: "string" },
      execute: async ({ intent }) =>
        guard(ctx, async () => {
          requireFact(s.active_case !== null, "No active case");
          const c = s.active_case;
          if (c === null) throw new Error("unreachable");
          const parsed = readIntent(c, String(intent));
          c.intent = parsed;
          c.evidence.test_path = testPathFor(c.issue_key);
          const op = begin(s, "write_test", { intent: parsed, test_path: c.evidence.test_path });
          if (op.prior?.result !== undefined) return op.prior.result;
          if (op.prior !== undefined) {
            op.prior.attempts = (op.prior.attempts ?? 1) + 1;
            requireFact(op.prior.attempts <= 2, "Tirion test-writing call unresolved after two attempts");
            p.target.reset();
            record(s, "retry_scheduled", { node_id: "write_test", attempt: op.prior.attempts }, true);
          }
          const session = await p.runTirion(p.target.dir, reproduce(c), budgetSeconds(ctx, Number(process.env["TIRION_TIMEOUT_SEC"] ?? 900)));
          if (!c.evidence.tirion_session_ids.includes(session.session_id)) c.evidence.tirion_session_ids.push(session.session_id);
          const changes = p.target.changes();
          requireFact(changes.length === 1 && changes[0]?.file === c.evidence.test_path, "Tirion changed files outside the new regression test");
          requireFact(p.target.exists(c.evidence.test_path), "Regression test file was not created");
          c.evidence.test_sha256 = hash(p.target.bytes(c.evidence.test_path));
          const commit = p.target.commitAll("red-first(" + c.issue_key + "): add failing regression test");
          c.test_commit = commit;
          const base = c.evidence.base_sha;
          requireFact(base !== null, "Base revision missing before committing the test");
          const added = p.target.changed(base, commit);
          requireFact(added.length === 1 && added[0]?.file === c.evidence.test_path && added[0]?.status === "A", "The test commit must add exactly the regression test file");
          requireFact(hash(p.target.bytes(c.evidence.test_path)) === c.evidence.test_sha256, "Test bytes on disk differ from the hashed test");
          // Push the branch as soon as it exists so a worker restarted after a crash can restore it.
          p.target.push(c.branch, commit);
          c.evidence.timestamps["test_written"] = now();
          c.phase = "test_written";
          const result = { test_commit: commit, test_sha256: c.evidence.test_sha256, session_id: session.session_id };
          op.done(result);
          return result;
        }),
    }),
  );

  tools.register(
    tool({
      name: "check_red",
      description: "Run the frozen regression test on the unchanged base code and classify the failure (RED / SKIPPED / BLOCKED).",
      inputSchema: {},
      execute: async () =>
        guard(ctx, async () => {
          requireFact(s.active_case !== null, "No active case");
          const c = s.active_case;
          if (c === null || c.intent === undefined || c.evidence.test_path === null) throw new Refusal("No regression test to check");
          const testPath = c.evidence.test_path;
          const run = await p.runFocused(p.target.dir, testPath);
          requireFact(hash(p.target.bytes(testPath)) === c.evidence.test_sha256, "Test file changed during RED run");
          const kind = classifyRed(run.exit, run.tests, c.intent, testPath);
          const first = run.tests[0];
          if (kind === "SKIPPED") {
            const stop = closeCase(ctx, "SKIPPED", "The regression test passed on the unchanged code: no reproducible failure");
            return { stopped: true, verdict: stop.verdict, reason: stop.reason } as JsonObject;
          }
          if (kind !== "RED") {
            const seen =
              first === undefined
                ? "no test result"
                : JSON.stringify({
                    name: first.name,
                    pass: first.pass,
                    skipped: first.skipped === true,
                    code: first.code ?? null,
                    operator: first.operator ?? null,
                    expected: first.expected ?? null,
                    actual: first.actual ?? null,
                    frame: (first.frame ?? "").slice(0, 120),
                  });
            throw new Refusal("No matching assertion failure on base (exit " + String(run.exit) + ", " + seen + ")");
          }
          c.evidence.red_exit_code = run.exit;
          c.evidence.red_expected_failure = {
            name: c.intent.name,
            expected: c.intent.expected,
            stimulus: c.intent.stimulus,
            actual: first?.actual,
            contract: c.contract_reference,
          };
          c.evidence.timestamps["red_verified"] = now();
          c.phase = "red_verified";
          record(s, "red_verified", { test: c.intent.name, expected: c.intent.expected, actual: first?.actual, frame: first?.frame }, true);
          const actual = (first?.actual ?? null) as JsonValue;
          return { verdict: "RED", name: c.intent.name, expected: c.intent.expected, actual };
        }),
    }),
  );

  tools.register(
    tool({
      name: "write_fix",
      description: "Hand the repair plan to Tirion, validate the source-only diff, and commit the fix.",
      inputSchema: { plan: "string" },
      execute: async ({ plan }) =>
        guard(ctx, async () => {
          requireFact(s.active_case !== null, "No active case");
          const c = s.active_case;
          if (c === null || c.evidence.test_path === null || c.evidence.base_sha === null) throw new Refusal("No verified RED to repair");
          c.repair = String(plan).trim().slice(0, 400);
          const op = begin(s, "write_fix", { plan: c.repair, test_sha256: c.evidence.test_sha256 });
          if (op.prior?.result !== undefined) return op.prior.result;
          if (op.prior !== undefined) {
            op.prior.attempts = (op.prior.attempts ?? 1) + 1;
            requireFact(op.prior.attempts <= 2, "Tirion repair call unresolved after two attempts");
            p.target.reset();
            record(s, "retry_scheduled", { node_id: "write_fix", attempt: op.prior.attempts }, true);
          }
          const session = await p.runTirion(p.target.dir, repair(c), budgetSeconds(ctx, Number(process.env["TIRION_TIMEOUT_SEC"] ?? 900)));
          if (!c.evidence.tirion_session_ids.includes(session.session_id)) c.evidence.tirion_session_ids.push(session.session_id);
          const changes = p.target.changes();
          requireFact(changes.length === 1 && changes[0]?.file === c.file && changes[0]?.status === "M", "Tirion changed files outside the allowed source file");
          requireFact(hash(p.target.bytes(c.evidence.test_path)) === c.evidence.test_sha256, "Tirion modified the frozen regression test");
          const fixSha = p.target.commitAll("red-first(" + c.issue_key + "): fix " + c.rule + " in " + c.file);
          const diff = p.target.changed(c.evidence.base_sha, fixSha);
          checkPaths(
            diff.map((d) => d.file),
            [c.file, c.evidence.test_path],
          );
          requireFact(
            diff.some((d) => d.file === c.evidence.test_path && d.status === "A") && diff.some((d) => d.file === c.file && d.status === "M"),
            "Unexpected diff shape between base and fix",
          );
          c.evidence.fix_sha = fixSha;
          p.target.push(c.branch, fixSha);
          c.evidence.timestamps["fix_committed"] = now();
          c.phase = "fix_committed";
          const result = { fix_sha: fixSha, session_id: session.session_id };
          op.done(result);
          return result;
        }),
    }),
  );

  tools.register(
    tool({
      name: "check_green",
      description: "Verify the frozen test passes on the fix, the full suite is green, and the tree is clean.",
      inputSchema: {},
      execute: async () =>
        guard(ctx, async () => {
          requireFact(s.active_case !== null, "No active case");
          const c = s.active_case;
          if (c === null || c.evidence.test_path === null || c.intent === undefined) throw new Refusal("Nothing to verify");
          requireFact(p.target.head() === c.evidence.fix_sha, "Target HEAD is not the recorded fix commit");
          requireFact(hash(p.target.bytes(c.evidence.test_path)) === c.evidence.test_sha256, "Frozen test hash changed before GREEN check");
          const focused = await p.runFocused(p.target.dir, c.evidence.test_path);
          const t = focused.tests[0];
          requireFact(
            focused.exit === 0 && focused.tests.length === 1 && t !== undefined && t.pass && t.skipped !== true && t.name === c.intent.name,
            "Regression test did not pass after repair",
          );
          requireFact(hash(p.target.bytes(c.evidence.test_path)) === c.evidence.test_sha256, "Frozen test hash changed during GREEN check");
          const suite = await p.runSuite(p.target.dir, testCmd);
          requireFact(suite.exit === 0 && suite.fail === 0 && suite.pass > 0, "Full test suite is not green after repair");
          requireFact(p.target.head() === c.evidence.fix_sha, "Target HEAD changed during GREEN check");
          requireFact(hash(p.target.bytes(c.evidence.test_path)) === c.evidence.test_sha256, "Frozen test hash changed after the suite run");
          p.target.clean();
          c.evidence.green_exit_code = focused.exit;
          c.evidence.suite_result = { command: testCmd, exit: suite.exit, pass: suite.pass, fail: suite.fail };
          c.evidence.timestamps["green_verified"] = now();
          c.phase = "green_verified";
          record(s, "green_verified", { pass: suite.pass, fail: suite.fail, exit: suite.exit }, true);
          return { pass: suite.pass, fail: suite.fail };
        }),
    }),
  );

  tools.register(
    tool({
      name: "publish",
      description: "Push the repaired branch and open (or find) exactly one pull request to main.",
      inputSchema: {},
      execute: async () =>
        guard(ctx, async () => {
          requireFact(s.active_case !== null, "No active case");
          const c = s.active_case;
          if (c === null || c.evidence.fix_sha === null || c.evidence.base_sha === null) throw new Refusal("No verified fix to publish");
          if (c.evidence.pr_number !== null) {
            return { pr_number: c.evidence.pr_number, pr_url: c.evidence.pr_url ?? "", head_sha: c.evidence.head_sha ?? "" };
          }
          p.target.push(c.branch, c.evidence.fix_sha);
          const pr = (await p.github.find(c)) ?? (await p.github.create(c));
          c.evidence.pr_number = pr.pr_number;
          c.evidence.pr_url = pr.pr_url;
          c.evidence.head_sha = pr.head_sha;
          c.evidence.timestamps["pr_opened"] = now();
          const timeoutMin = Number(process.env["GATE_TIMEOUT_MIN"] ?? 45);
          s.gate_deadline = new Date(p.clock().getTime() + timeoutMin * 60_000).toISOString();
          c.phase = "await_gate";
          s.phase = "await_gate";
          record(s, "pr_opened", { pr_number: pr.pr_number, pr_url: pr.pr_url, head_sha: pr.head_sha }, true);
          return { pr_number: pr.pr_number, pr_url: pr.pr_url, head_sha: pr.head_sha };
        }),
    }),
  );
}

export function buildWorkflow() {
  const [scout, reproducer, repairer, verifier] = agentSpecs();
  if (scout === undefined || reproducer === undefined || repairer === undefined || verifier === undefined) {
    throw new Error("agent specs missing");
  }
  return defineWorkflow({
    id: "red-first-case",
    name: "Red-First case",
    steps: [
      inputStep(),
      toolStep("scan", "scan", {}),
      agentStep("scout", scout, {
        input:
          "You are Scout in the Red-First night crew. Read this open SonarQube issue and describe (1) the behaviour it implies and (2) a hypothesis for one strict-equality test that would fail today.\n" +
          "Issue: {{input.issue}}\n" +
          'Reply with one JSON object only: {"expected_behavior": string, "hypothesis": string}',
      }),
      toolStep("prepare", "prepare", { arguments: { advice: "{{nodes.scout.content}}" } }),
      agentStep("reproducer", reproducer, {
        input:
          "You are Reproducer. Turn this issue into one regression-test intent.\n" +
          "Issue: {{input.issue}}\n" +
          "Scout advice: {{nodes.scout.content}}\n" +
          'Reply with one JSON object only: {"name": string, "stimulus": string, "expected": string|number|boolean}',
      }),
      toolStep("write_test", "write_test", { arguments: { intent: "{{nodes.reproducer.content}}" } }),
      toolStep("check_red", "check_red", {}),
      agentStep("repairer", repairer, {
        input:
          "You are Repairer. Given this verified failing regression test, write a short fix plan (40 words max) for the source file.\n" +
          "Failure: {{nodes.check_red.content}}\n" +
          "Source file: {{input.file}} (rule {{input.rule}})\n" +
          "Reply with the plan text only.",
      }),
      toolStep("write_fix", "write_fix", { arguments: { plan: "{{nodes.repairer.content}}" } }),
      toolStep("check_green", "check_green", {}),
      toolStep("publish", "publish", {}),
      agentStep("verifier", verifier, {
        input:
          "You are Verifier. Write one factual sentence for the morning report about this case.\n" +
          "Facts: issue {{input.issue_key}} in {{input.file}}; local verdict {{nodes.check_green.content}}; pull request {{nodes.publish.content}}\n" +
          "Reply with the sentence only.",
      }),
      outputStep("finish", { inputFrom: "nodes.verifier.content" }),
    ],
  }).workflow;
}

export type CaseRunResult = { status: string; output: JsonValue | null; stop: Stop | null; workflowRunId: string; detail: string };

export async function runCaseWorkflow(args: {
  state: State;
  ports: Ports;
  checkpoint: AgentWorkflowCheckpoint | null;
  model?: ModelProvider;
  onCheckpoint: (checkpoint: AgentWorkflowCheckpoint, workflowRunId: string) => void;
}): Promise<CaseRunResult> {
  const { state, ports } = args;
  const ctx: Ctx = { state, ports, stop: null };
  const tools = new ToolRegistry();
  buildTools(ctx, tools);
  const model = args.model ?? buildModel();
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: agentSpecs(),
    journal: false,
    onEvent: (event) => {
      if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) {
        args.onCheckpoint(event.checkpoint, event.workflowRunId);
      }
    },
  });
  const workflow = buildWorkflow();
  const input = state.active_case !== null ? caseInput(state.active_case) : {};
  const out =
    args.checkpoint !== null
      ? await runner.resume(workflow, { input: (args.checkpoint.state as { input: JsonValue }).input }, { checkpoint: args.checkpoint })
      : await runner.run(workflow, { input });
  const output = (out.output ?? null) as JsonValue | null;
  const failed = out.steps.filter((st) => st.error !== undefined && st.error !== null);
  const detail = failed.map((st) => st.nodeId + ": " + String(st.error)).join(" | ") || String(out.statusReason ?? "");
  return { status: out.status, output, stop: ctx.stop, workflowRunId: out.id, detail };
}
