import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const hash = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
export const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
export const hex64 = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const now = (): string => new Date().toISOString();

export class Refusal extends Error {}

export function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refusal(reason);
}

/** A repo-relative POSIX path that stays inside the repository. */
export function safePath(p: string): boolean {
  return /^[\w./-]+$/.test(p) && p.split("/").every((seg) => seg.length > 0 && !seg.startsWith("."));
}

/** The changed files must be exactly the allowlist (sorted equality), all safe paths. */
export function checkPaths(changed: string[], allowed: string[]): void {
  requireFact(
    changed.length > 0 &&
      changed.every(safePath) &&
      isDeepStrictEqual(
        [...changed].sort((a, b) => a.localeCompare(b)),
        [...allowed].sort((a, b) => a.localeCompare(b)),
      ),
    "Unexpected file changes",
  );
}

export function gateStatus(data: unknown): string | null {
  const status = (data as { projectStatus?: { status?: unknown } } | null)?.projectStatus?.status;
  return typeof status === "string" ? status : null;
}

export type Intent = { name: string; expected: string | number | boolean; stimulus: string };

export type Result = {
  name: string;
  pass: boolean;
  skipped?: boolean;
  code?: string;
  operator?: string;
  expected?: unknown;
  actual?: unknown;
  frame?: string;
};

/**
 * Classify a run of the new regression test on the unmodified base as
 * RED (a real assertion failure on the intended test), SKIPPED (the test passed
 * on base, so there is no bug to reproduce) or BLOCKED (anything else: syntax,
 * import, environment, timeouts, skipped tests, unrelated failures).
 */
export function classifyRed(exit: number, tests: Result[], intent: Intent, path: string): "RED" | "SKIPPED" | "BLOCKED" {
  const t = tests[0];
  if (!t || tests.length !== 1 || t.skipped === true) return "BLOCKED";
  if (t.name !== intent.name) return "BLOCKED";
  if (exit === 0 && t.pass) return "SKIPPED";
  const sameSignature =
    exit === 1 &&
    !t.pass &&
    t.code === "ERR_ASSERTION" &&
    t.operator === "strictEqual" &&
    t.expected === intent.expected &&
    t.actual !== undefined &&
    t.actual !== t.expected;
  const inTestFile = typeof t.frame === "string" && t.frame.includes("/" + path + ":");
  return sameSignature && inTestFile ? "RED" : "BLOCKED";
}

export type Finding = {
  issue_key: string;
  rule: string;
  file: string;
  issue_url: string;
  component: string;
  line: number;
  message: string;
  type: string;
  severity: string;
  status: string;
};

export type Verdict = "VERIFIED" | "SKIPPED" | "BLOCKED" | "PENDING_VERIFICATION";

export type Gate = { status: string | null; check: string | null; url: string | null; sha: string };

export type ReceiptFinding = Pick<Finding, "issue_key" | "rule" | "file" | "issue_url">;

export function receipt(run_id: string, f: ReceiptFinding, omega_workflow_id: string) {
  return {
    run_id,
    issue_key: f.issue_key,
    rule: f.rule,
    file: f.file,
    issue_url: f.issue_url,
    omega_workflow_id,
    base_sha: null as string | null,
    test_path: null as string | null,
    test_sha256: null as string | null,
    red_expected_failure: null as (Intent & { actual: unknown; contract: string }) | null,
    red_exit_code: null as number | null,
    fix_sha: null as string | null,
    green_exit_code: null as number | null,
    suite_result: null as { command: string; exit: number; pass: number; fail: number } | null,
    tirion_session_ids: [] as string[],
    pr_url: null as string | null,
    pr_number: null as number | null,
    head_sha: null as string | null,
    gate_status: null as Gate | null,
    merged_sha: null as string | null,
    post_merge_issue_status: null as string | null,
    analysis_url: null as string | null,
    verdict: null as Verdict | null,
    reason: "",
    timestamps: { selected: now() } as Record<string, string>,
  };
}

export type Receipt = ReturnType<typeof receipt>;

/** Local proof chain: frozen test, red on base, green on fix, full suite green. */
export function localProof(r: Receipt): boolean {
  const f = r.red_expected_failure;
  const s = r.suite_result;
  return (
    sha(r.base_sha) &&
    sha(r.fix_sha) &&
    r.fix_sha === r.head_sha &&
    r.test_path === "tests/red-first-repro/" + r.issue_key + ".test.js" &&
    hex64(r.test_sha256) &&
    r.red_exit_code === 1 &&
    !!f &&
    !!f.name &&
    !!f.contract &&
    f.actual !== undefined &&
    f.expected !== undefined &&
    f.actual !== f.expected &&
    r.green_exit_code === 0 &&
    !!s &&
    s.exit === 0 &&
    s.pass > 0 &&
    s.fail === 0 &&
    !!s.command &&
    r.tirion_session_ids.length >= 2 &&
    !!r.timestamps["red_verified"] &&
    !!r.timestamps["green_verified"]
  );
}

/** Local proof plus both gates: GitHub check "success" and SonarQube gate OK on the PR head. */
export function gated(r: Receipt): boolean {
  const g = r.gate_status;
  return (
    localProof(r) &&
    !!r.pr_number &&
    !!r.pr_url &&
    !!g &&
    g.sha === r.head_sha &&
    g.status === "OK" &&
    g.check === "success" &&
    !!g.url
  );
}

export function verdict(r: Receipt): Verdict {
  if (!sha(r.merged_sha) || !gated(r)) return "BLOCKED";
  if (!r.analysis_url || !r.post_merge_issue_status) return "PENDING_VERIFICATION";
  return ["RESOLVED", "CLOSED"].includes(r.post_merge_issue_status) ? "VERIFIED" : "BLOCKED";
}

export function validateReceipt(r: Receipt): void {
  const shape = receipt("", r, "");
  requireFact(
    Object.keys(shape).every((k) => Object.hasOwn(r, k)) &&
      !!r.reason &&
      !!r.issue_key &&
      !!r.run_id &&
      !!r.rule &&
      !!r.file &&
      !!r.issue_url &&
      !!r.omega_workflow_id &&
      Array.isArray(r.tirion_session_ids) &&
      Object.values(r.timestamps).every((v) => new Date(v).toISOString() === v) &&
      !!r.timestamps["selected"] &&
      [r.base_sha, r.fix_sha, r.head_sha, r.merged_sha].every((x) => x === null || sha(x)) &&
      (r.test_sha256 === null || hex64(r.test_sha256)) &&
      (r.verdict === "BLOCKED" ||
        (r.verdict === "SKIPPED" && !r.pr_number && !r.merged_sha) ||
        (r.merged_sha !== null && verdict(r) === r.verdict)),
    "Invalid receipt",
  );
}
