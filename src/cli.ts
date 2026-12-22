import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkout, github } from "./github.js";
import { sonar } from "./sonar.js";
import { runTirion } from "./tirion.js";
import { runFocused, runSuite } from "./proc.js";
import { writeReport } from "./report.js";
import { auditRun } from "./report.js";
import {
  closeActiveCase,
  load,
  record,
  save,
  statePath,
  id,
  writeReceipt,
  type Case,
  type State,
} from "./state.js";
import { gated, now as isoNow, receipt, requireFact, sha, validateReceipt } from "./verify.js";
import { runCaseWorkflow, type Ports } from "./workflow.js";
import type { AgentWorkflowCheckpoint, ModelProvider } from "@future-agi/omega-core";

export type ShiftDeps = {
  ports?: Partial<Ports>;
  model?: ModelProvider;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const flag = (args: string[], name: string): boolean => args.includes(name);

const HOUR = 3_600_000;

function initState(runId: string, args: string[], clock: () => Date): State {
  const untilArg = arg(args, "--until");
  const hours = Number(process.env["SHIFT_HOURS"] ?? 6);
  const until = untilArg ?? new Date(clock().getTime() + hours * HOUR).toISOString();
  if (Number.isNaN(Date.parse(until))) throw new Error("Invalid --until timestamp");
  const maxArg = arg(args, "--max-cases");
  const maxCases = maxArg !== undefined ? Number(maxArg) : null;
  if (maxCases !== null && (!Number.isSafeInteger(maxCases) || maxCases <= 0)) throw new Error("Invalid --max-cases");
  const s: State = {
    run_id: runId,
    started_at: clock().toISOString(),
    until,
    max_cases: maxCases,
    source_sha: "",
    target_repo: process.env["TARGET_REPO"] ?? "",
    project_key: process.env["SONAR_PROJECT_KEY"] ?? "",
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
  record(s, "run_started", { until, max_cases: maxCases ?? 0, target_repo: s.target_repo }, true);
  writeFileSync("state/active.txt", runId + "\n");
  return s;
}

function makePorts(s: State, deps: ShiftDeps): Ports {
  const token = process.env["GH_TOKEN"] ?? process.env["GITHUB_TOKEN"] ?? "";
  const dir = process.env["TARGET_DIR"] ?? join(tmpdir(), "red-first-target");
  const clock = deps.clock ?? (() => new Date());
  const defaults: Ports = {
    sonar: sonar(s.project_key),
    github: github(s.target_repo, token),
    target: checkout(dir, "https://github.com/" + s.target_repo + ".git", token),
    runTirion,
    runFocused,
    runSuite,
    clock,
  };
  return { ...defaults, ...deps.ports };
}

async function pickup(s: State, ports: Ports): Promise<void> {
  if (s.max_cases !== null && s.attempted_keys.length >= s.max_cases) {
    record(s, "no_work", { reason: "max-cases reached" });
    return;
  }
  // Always refresh the open issues before selecting: an issue fixed by an earlier merge must not be picked again.
  s.candidates = await ports.sonar.scan([...s.attempted_keys]);
  const cand = s.candidates.find((x) => !s.attempted_keys.includes(x.issue_key));
  if (cand === undefined) {
    record(s, "no_work", { remaining_candidates: 0 }, true);
    return;
  }
  s.candidates = s.candidates.filter((x) => x.issue_key !== cand.issue_key);
  const c: Case = {
    ...cand,
    run_id: s.run_id,
    attempt: 1,
    branch: "red-first/" + cand.issue_key,
    allowed_files: [cand.file],
    phase: "selected",
    hypothesis: "",
    contract_reference: "SonarQube " + cand.rule + " at " + cand.file + ":" + String(cand.line),
    expected_behavior: cand.message,
    evidence: receipt(s.run_id, cand, "pending"),
  };
  s.active_case = c;
  s.phase = "selected";
  s.checkpoint = null;
  record(s, "issue_selected", { rule: cand.rule, file: cand.file, line: cand.line }, true);
}

async function pollGate(s: State, ports: Ports): Promise<void> {
  const c = s.active_case;
  if (c === null || c.evidence.pr_number === null || c.evidence.head_sha === null) return;
  const deadline = s.gate_deadline !== null ? Date.parse(s.gate_deadline) : ports.clock().getTime() + 45 * 60_000;
  const pr = await ports.github.head(c);
  const check = await ports.github.check(pr.head_sha);
  const gate = await ports.sonar.gate(pr.pr_number);
  const now = ports.clock();
  const record_ = { pr_number: pr.pr_number, head_sha: pr.head_sha, check: check.check ?? "missing", gate: gate ?? "missing", check_url: check.url ?? "" };
  if (pr.merged !== null) {
    // A merge landed before this tick (for example a crash right after the merge): reconcile, never re-merge.
    c.evidence.merged_sha = pr.merged;
    c.evidence.timestamps["merged"] = now.toISOString();
    c.phase = "confirm";
    s.phase = "confirm";
    record(s, "merged", { ...record_, merged_sha: pr.merged, reconciled: true }, true);
    await confirmCase(s, ports);
    return;
  }
  const success = pr.head_sha === c.evidence.head_sha && check.check === "success" && gate === "OK";
  if (success && now.getTime() <= deadline && pr.base_sha === c.evidence.base_sha) {
    c.evidence.gate_status = { status: "OK", check: "success", url: check.url, sha: pr.head_sha };
    c.evidence.timestamps["gate_checked"] = now.toISOString();
    record(s, "gate_checked", { ...record_, outcome: "passed" }, true);
    await mergeCase(s, ports);
    return;
  }
  if (now.getTime() > deadline) {
    record(s, "gate_checked", { ...record_, outcome: "timeout" }, true);
    closeActiveCase(s, "BLOCKED", "SonarQube gate did not pass before the gate deadline");
    return;
  }
  const failing = check.check !== null && ["failure", "cancelled", "timed_out", "action_required", "startup_failure"].includes(check.check);
  if (failing || gate === "ERROR") {
    record(s, "gate_checked", { ...record_, outcome: "failed" }, true);
    closeActiveCase(s, "BLOCKED", "SonarQube gate or required check failed on the PR head");
    return;
  }
  record(s, "gate_checked", { ...record_, outcome: "pending" }, true);
  s.next_poll_at = new Date(now.getTime() + 60_000).toISOString();
}

async function mergeCase(s: State, ports: Ports): Promise<void> {
  const c = s.active_case;
  if (c === null || c.evidence.pr_number === null || c.evidence.head_sha === null) return;
  requireFact(gated(c.evidence), "Gate evidence is incomplete; refusing to merge");
  const pr = await ports.github.head(c);
  requireFact(pr.head_sha === c.evidence.head_sha, "PR head moved since the gate passed");
  requireFact(pr.base_sha === c.evidence.base_sha, "PR base moved since the test was written");
  if (pr.merged !== null) {
    c.evidence.merged_sha = pr.merged;
  } else {
    const merged = await ports.github.merge(c);
    requireFact(sha(merged), "Merge returned no commit");
    c.evidence.merged_sha = merged;
  }
  c.evidence.timestamps["merged"] = ports.clock().toISOString();
  c.phase = "confirm";
  s.phase = "confirm";
  record(s, "merged", { merged_sha: c.evidence.merged_sha, pr_number: c.evidence.pr_number }, true);
  await confirmCase(s, ports);
}

async function confirmCase(s: State, ports: Ports): Promise<void> {
  const c = s.active_case;
  if (c === null || c.evidence.merged_sha === null) return;
  const merged = c.evidence.merged_sha;
  const remoteMain = ports.target.main();
  const analysis = await ports.sonar.analysis();
  // The merge must really be part of main (containment), and the latest main analysis must cover it.
  const containsMerge = remoteMain === merged || ports.target.includes(remoteMain, merged);
  const fresh = analysis !== null && containsMerge && (analysis.sha === merged || analysis.sha === remoteMain);
  if (!fresh) {
    s.next_poll_at = new Date(ports.clock().getTime() + 60_000).toISOString();
    record(s, "main_check", { fresh: false, merged_sha: merged }, true);
    return;
  }
  const status = await ports.sonar.issue(c.issue_key);
  if (status === null) {
    // Issue not returned (delete index lag): keep waiting until the shift cutoff, then PENDING_VERIFICATION.
    s.next_poll_at = new Date(ports.clock().getTime() + 60_000).toISOString();
    record(s, "main_check", { fresh: true, merged_sha: merged, status: "missing" }, true);
    return;
  }
  c.evidence.analysis_url = analysis.url;
  c.evidence.post_merge_issue_status = status;
  if (status === "RESOLVED" || status === "CLOSED") {
    closeActiveCase(s, "VERIFIED", "Frozen test red on base, green on fix; SonarQube gate passed; issue " + status + " on main");
  } else {
    closeActiveCase(s, "BLOCKED", "Issue status is " + status + " after a fresh main analysis — needs human review");
  }
}

async function runWorkflowTick(s: State, ports: Ports, deps: ShiftDeps): Promise<void> {
  const c0 = s.active_case;
  if (c0 === null) return;
  if (s.checkpoint !== null) {
    // A fresh worker has an empty target checkout: restore the pushed branch before resuming.
    let restored = ports.target.restore(c0.branch);
    if (!restored && c0.evidence.base_sha !== null) {
      // The previous attempt stopped before pushing the branch: recreate it at the pinned base.
      ports.target.reopen(c0.branch, c0.evidence.base_sha);
      restored = true;
    }
    record(s, "resumed", { phase: s.checkpoint.phase, superstep: s.checkpoint.superstep, completed: s.checkpoint.completedNodeIds.join(","), next: s.checkpoint.nextNodeIds.join(","), target_restored: restored }, true);
  }
  const res = await runCaseWorkflow({
    state: s,
    ports,
    checkpoint: s.checkpoint,
    model: deps.model ?? (await import("./workflow.js")).buildModel(),
    onCheckpoint: (cp: AgentWorkflowCheckpoint, workflowRunId: string) => {
      s.checkpoint = cp;
      s.omega_workflow_id = workflowRunId;
      if (s.active_case !== null) s.active_case.evidence.omega_workflow_id = workflowRunId;
      record(s, "checkpoint_saved", { phase: cp.phase, superstep: cp.superstep, completed: cp.completedNodeIds.join(","), next: cp.nextNodeIds.join(",") }, true);
    },
  });
  if (s.active_case !== null) s.active_case.evidence.omega_workflow_id = res.workflowRunId;
  if (res.status !== "succeeded") {
    record(s, "error", { reason: ("workflow run ended " + res.status + (res.detail.length > 0 ? ": " + res.detail.slice(0, 300) : "")).slice(0, 350), workflow_status: res.status }, true);
    return;
  }
  record(s, "workflow_finished", { workflow_status: res.status }, true);
  if (s.active_case === null) return; // closed with a verdict (SKIPPED / BLOCKED)
  const c = s.active_case;
  if (typeof res.output === "string") c.summary = res.output.slice(0, 400);
  s.checkpoint = null;
  if (c.phase === "await_gate") {
    await pollGate(s, ports);
  } else {
    record(s, "error", { reason: "workflow finished in unexpected phase " + c.phase }, true);
  }
}

async function advance(s: State, ports: Ports, deps: ShiftDeps): Promise<void> {
  const c = s.active_case;
  if (c === null) {
    await pickup(s, ports);
    if (s.active_case !== null) await runWorkflowTick(s, ports, deps);
    return;
  }
  if (c.phase === "await_gate") {
    await pollGate(s, ports);
    return;
  }
  if (c.phase === "confirm") {
    await confirmCase(s, ports);
    return;
  }
  await runWorkflowTick(s, ports, deps);
}

function finalize(s: State, ports: Ports): void {
  if (s.active_case !== null) {
    if (s.active_case.phase === "confirm") {
      closeActiveCase(s, "PENDING_VERIFICATION", "Merged; main analysis or issue status was not confirmed before the shift ended");
    } else {
      closeActiveCase(s, "BLOCKED", "Shift ended before the case could be verified (" + s.active_case.phase + ")");
    }
  }
  s.finished_at = ports.clock().toISOString();
  s.phase = "finished";
  writeReport(s);
  record(s, "run_finished", { closed: s.closed_cases.length, attempted: s.attempted_keys.length }, true);
  writeReport(s);
}

export async function cmdShift(args: string[], deps: ShiftDeps = {}): Promise<number> {
  const runArg = arg(args, "--run-id");
  if (runArg === undefined) {
    console.error("usage: shift --run-id <id> [--tick] [--until <ISO>] [--max-cases n]");
    return 2;
  }
  const runId = id(runArg);
  const clock = deps.clock ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let s: State;
  try {
    s = existsSync(statePath(runId)) ? load(runId) : initState(runId, args, clock);
  } catch (e) {
    console.error("shift: " + (e instanceof Error ? e.message : String(e)));
    return 2;
  }
  if (s.finished_at !== undefined) return 0;
  const ports = makePorts(s, deps);
  record(s, "tick_started", { tick_mode: flag(args, "--tick") });
  try {
    for (let guard = 0; guard < 10_000; guard++) {
      if (s.finished_at !== undefined) break;
      if (ports.clock().getTime() >= Date.parse(s.until)) {
        finalize(s, ports);
        break;
      }
      const shape = (): string => JSON.stringify([s.phase, s.active_case?.phase ?? null, s.closed_cases.length, s.attempted_keys.length, s.checkpoint?.superstep ?? -1]);
      const before = shape();
      await advance(s, ports, deps);
      save(s);
      if (flag(args, "--tick")) break;
      if (before === shape()) await sleep(5_000);
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    try {
      record(s, "error", { reason: reason.slice(0, 200) }, true);
    } catch {
      // state must stay readable even if the log write fails
    }
    console.error("shift: " + reason);
    return 1;
  }
  return 0;
}

export function cmdReport(args: string[]): number {
  const runArg = arg(args, "--run-id");
  if (runArg === undefined) return 2;
  const s = load(id(runArg));
  writeReport(s);
  console.log(writeReport(s));
  return 0;
}

export function cmdVerifyRun(args: string[]): number {
  const runArg = arg(args, "--run-id");
  if (runArg === undefined) return 2;
  const s = load(id(runArg));
  const audit = auditRun(s);
  for (const line of audit.summary) console.log("OK   " + line);
  for (const p of audit.problems) console.log("FAIL " + p);
  for (const c of s.closed_cases) {
    try {
      validateReceipt(c);
    } catch {
      // already reported by the audit
    }
  }
  console.log(audit.ok ? "verify-run: PASS" : "verify-run: FAIL");
  return audit.ok ? 0 : 1;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "shift") return cmdShift(rest);
  if (cmd === "report") return cmdReport(rest);
  if (cmd === "verify-run") return cmdVerifyRun(rest);
  console.error("usage: cli.ts <shift|report|verify-run> ...");
  return 2;
}

if (import.meta.url === "file://" + process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}

export { isoNow, writeReceipt };
