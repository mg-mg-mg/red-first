import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { hash, now, requireFact, validateReceipt, type Finding, type Intent, type Receipt } from "./verify.js";

export function id(s: string): string {
  requireFact(typeof s === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(s) && !s.endsWith(".lock"), "Invalid identifier");
  return s;
}

/** Serialize public-safe structured data; refuses anything that looks like a secret or raw model exchange. */
export function safe(value: unknown): string {
  const json = JSON.stringify(value);
  requireFact(
    typeof json === "string" &&
      !/authorization[" :]+|bearer\s+|gh[pousr]_|github_pat_|sk-[\w-]{18}|-----BEGIN [A-Z ]*PRIVATE KEY|"(?:raw_)?(?:prompt|headers|env|api_key|password|token)"\s*:|https?:\/\/[^/\s"]+@/i.test(
        json,
      ),
    "Unsafe public data",
  );
  return json;
}

export function atomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path + ".tmp", data, { flush: true, mode: 0o600 });
  renameSync(path + ".tmp", path);
}

export const read = (path: string): string => readFileSync(path, "utf8");
export const statePath = (run: string): string => "state/" + id(run) + ".json";
export const LOG_PATH = "runs/night-shift.log";

export type Case = Finding & {
  run_id: string;
  attempt: number;
  branch: string;
  allowed_files: string[];
  phase: string;
  hypothesis: string;
  contract_reference: string;
  expected_behavior: string;
  evidence: Receipt;
  test_commit?: string;
  intent?: Intent;
  repair?: string;
  summary?: string;
};

export type Operation = {
  intent: string;
  input_digest: string;
  started_at: string;
  ref: string;
  completed_at?: string;
  result?: Record<string, string | number | boolean>;
  output_digest?: string;
  attempts?: number;
};

export type State = {
  run_id: string;
  started_at: string;
  until: string;
  max_cases: number | null;
  source_sha: string;
  target_repo: string;
  project_key: string;
  phase: string;
  seq: number;
  active_case: Case | null;
  attempted_keys: string[];
  closed_cases: Receipt[];
  pending_keys: string[];
  next_poll_at: string | null;
  gate_deadline: string | null;
  omega_workflow_id: string | null;
  checkpoint: AgentWorkflowCheckpoint | null;
  operations: Record<string, Operation>;
  candidates: Finding[];
  finished_at?: string;
};

export type Row = {
  ts: string;
  seq: number;
  run_id: string;
  event: string;
  step?: string;
  issue_key?: string;
  attempt?: number;
  [k: string]: unknown;
};

export function rows(run: string): Row[] {
  if (!existsSync(LOG_PATH)) return [];
  return read(LOG_PATH)
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Row)
    .filter((r) => r.run_id === run);
}

export function save(s: State): void {
  atomic(statePath(s.run_id), safe(s) + "\n");
}

export function load(run: string): State {
  const s = JSON.parse(read(statePath(run))) as State;
  requireFact(s.run_id === run && Number.isSafeInteger(s.seq), "State identity mismatch");
  if (s.active_case !== null) id(s.active_case.issue_key);
  const log = rows(run);
  const savedSeq = s.seq;
  const last = log.at(-1);
  if (last !== undefined) s.seq = Math.max(last.seq, s.seq);
  // Reconcile a crash between the log append and the state save in closeActiveCase:
  // the receipt was already written, so finish the closure from it.
  const active = s.active_case;
  if (active !== null) {
    const closed = log.find((r) => r.seq > savedSeq && r.event === "case_closed" && r["issue_key"] === active.issue_key);
    const path = receiptPath(active.issue_key);
    if (closed !== undefined && existsSync(path)) {
      const receipt = JSON.parse(read(path)) as Receipt;
      if (!s.closed_cases.some((r) => r.issue_key === receipt.issue_key && r.run_id === s.run_id)) s.closed_cases.push(receipt);
      if (!s.attempted_keys.includes(active.issue_key)) s.attempted_keys.push(active.issue_key);
      s.phase = "closed";
      s.active_case = null;
      s.checkpoint = null;
    }
  }
  return s;
}

export function record(s: State, event: string, fields: Record<string, unknown> = {}, publish = false): Row {
  const c = s.active_case;
  const row = {
    ts: now(),
    seq: s.seq + 1,
    run_id: s.run_id,
    step: s.phase,
    event,
    ...(c !== null ? { issue_key: c.issue_key, attempt: c.attempt } : {}),
    ...(s.omega_workflow_id !== null ? { workflowRunId: s.omega_workflow_id } : {}),
    ...(process.env["GITHUB_RUN_ID"] !== undefined
      ? { actions_url: "https://github.com/" + (process.env["GITHUB_REPOSITORY"] ?? "") + "/actions/runs/" + process.env["GITHUB_RUN_ID"] }
      : {}),
    ...fields,
  };
  const line = safe(row);
  mkdirSync("runs", { recursive: true });
  appendFileSync(LOG_PATH, line + "\n", { flush: true });
  s.seq += 1;
  save(s);
  if (publish && process.env["RED_FIRST_PERSIST"] === "1") persist();
  return row as Row;
}

/** Called inside GitHub Actions to push durable state and evidence after a boundary. */
export function persist(): void {
  try {
    execFileSync("bash", [".github/persist.sh"], {
      stdio: "ignore",
      timeout: 60_000,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: process.env["HOME"] ?? "/tmp" },
    });
  } catch {
    // Persistence is retried at the end of the tick; a failure here must not stop the shift.
  }
}

export const receiptPath = (key: string): string => "runs/receipts/" + id(key) + ".json";

export function writeReceipt(r: Receipt): void {
  validateReceipt(r);
  const path = receiptPath(r.issue_key);
  if (existsSync(path)) {
    const prior = JSON.parse(read(path)) as { run_id?: string };
    requireFact(prior.run_id === r.run_id, "Receipt belongs to another run");
  }
  atomic(path, JSON.stringify(JSON.parse(safe(r)) as unknown, null, 2) + "\n");
}

/** Close the active case with a verdict: persist its receipt, account for it, and log case_closed once. */
export function closeActiveCase(s: State, verdict: "SKIPPED" | "BLOCKED" | "VERIFIED" | "PENDING_VERIFICATION", reason: string): void {
  const c = s.active_case;
  requireFact(c !== null, "No active case to close");
  if (c === null) throw new Error("unreachable");
  c.evidence.verdict = verdict;
  c.evidence.reason = reason.slice(0, 500);
  c.evidence.timestamps["closed"] = now();
  writeReceipt(c.evidence);
  if (!s.closed_cases.some((r) => r.issue_key === c.issue_key && r.run_id === s.run_id)) s.closed_cases.push(c.evidence);
  if (!s.attempted_keys.includes(c.issue_key)) s.attempted_keys.push(c.issue_key);
  s.phase = "closed";
  s.active_case = null;
  s.checkpoint = null;
  record(s, "case_closed", { issue_key: c.issue_key, attempt: c.attempt, verdict, reason: reason.slice(0, 200) }, true);
}

/** Idempotency journal for side-effecting steps: one operation per (run, issue, attempt, node). */
export function begin(s: State, node: string, input: unknown) {
  const c = s.active_case;
  requireFact(c !== null, "No active case");
  if (c === null) throw new Error("unreachable");
  const key = [s.run_id, c.issue_key, c.attempt, node].join(":");
  const digest = hash(safe(input));
  const prior = s.operations[key];
  requireFact(prior === undefined || prior.input_digest === digest, "Operation input drift");
  const op: Operation = prior ?? { intent: node, input_digest: digest, started_at: now(), ref: c.branch };
  s.operations[key] = op;
  if (prior === undefined) {
    record(s, node.startsWith("write_") ? "tirion_started" : "intent", { operation_id: key, node_id: node }, true);
  }
  return {
    key,
    prior,
    op,
    done(result: Record<string, string | number | boolean>): void {
      op.result = result;
      op.output_digest = hash(safe(result));
      op.completed_at = now();
      record(s, node.startsWith("write_") ? "tirion_completed" : "result", { operation_id: key, ...result }, true);
    },
  };
}
