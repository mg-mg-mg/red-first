import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { atomic, rows, type State } from "./state.js";
import { validateReceipt, type Receipt, type Verdict } from "./verify.js";

export const REPORT_PATH = "runs/morning-report.md";

function minutes(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return String(Math.floor(m / 60)) + "h " + String(m % 60).padStart(2, "0") + "m";
}

export function renderReport(s: State): string {
  const started = Date.parse(s.started_at);
  const ended = Date.parse(s.finished_at ?? new Date().toISOString());
  const r = rows(s.run_id);
  const counts: Record<Verdict, number> = { VERIFIED: 0, SKIPPED: 0, BLOCKED: 0, PENDING_VERIFICATION: 0 };
  for (const c of s.closed_cases) if (c.verdict !== null) counts[c.verdict] += 1;
  const lines: string[] = [];
  lines.push("# Red-First Morning Report — " + s.run_id, "");
  lines.push(
    "**Elapsed** " + minutes(ended - started) + " (" + s.started_at + " → " + (s.finished_at ?? "in progress") + ") · **Target** `" +
      s.target_repo + "` · **SonarQube project** `" + s.project_key + "` · **Investigated** " + String(r.length > 0 ? s.attempted_keys.length : 0) + " issue(s)",
  );
  lines.push("", "| Verdict | Count |", "|---|---:|");
  for (const k of ["VERIFIED", "PENDING_VERIFICATION", "SKIPPED", "BLOCKED"] as const) lines.push("| " + k + " | " + String(counts[k]) + " |");
  lines.push("");

  lines.push("## What changed", "");
  const changed = s.closed_cases.filter((c) => c.verdict === "VERIFIED" || c.verdict === "PENDING_VERIFICATION");
  const mergedAny = s.closed_cases.some((c) => c.merged_sha !== null);
  if (changed.length === 0 && !mergedAny) lines.push("- Nothing was merged. Every investigated issue is listed under *What I refused to fix*.");
  for (const c of s.closed_cases.filter((c) => c.verdict === "BLOCKED" && c.merged_sha !== null)) {
    lines.push("- **MERGED, then BLOCKED** `" + c.issue_key + "` — PR #" + String(c.pr_number) + " merged (`" + String(c.merged_sha).slice(0, 10) + "…`) — " + c.reason);
  }
  for (const c of changed) {
    lines.push(
      "- **" + c.verdict + "** `" + c.issue_key + "` (" + c.rule + " in `" + c.file + "`) — PR #" + String(c.pr_number) + " " + (c.pr_url ?? "") +
        " · test `" + (c.test_path ?? "") + "` sha256 `" + (c.test_sha256 ?? "").slice(0, 12) + "…`" +
        (c.merged_sha !== null ? " · merged `" + c.merged_sha.slice(0, 10) + "…`" : ""),
    );
  }
  lines.push("");

  lines.push("## What I refused to fix", "");
  const refused = s.closed_cases.filter((c) => c.verdict === "SKIPPED" || c.verdict === "BLOCKED");
  if (refused.length === 0) lines.push("- No refusal was recorded in this shift.");
  for (const c of refused) lines.push("- **" + String(c.verdict) + "** `" + c.issue_key + "` (" + c.rule + " in `" + c.file + "`) — " + c.reason);
  lines.push("");

  lines.push("## What went wrong", "");
  const rough = r.filter((x) => ["error", "retry_scheduled", "resumed", "no_work"].includes(x.event));
  if (rough.length === 0) lines.push("- No error, retry, resume or empty scan was recorded.");
  for (const x of rough) {
    lines.push("- " + x.ts + " · `" + x.event + "`" + (x.issue_key !== undefined ? " · " + x.issue_key : "") + (typeof x.reason === "string" ? " — " + x.reason : ""));
  }
  lines.push("");

  lines.push("## What needs you", "");
  const pending = s.closed_cases.filter((c) => c.verdict === "PENDING_VERIFICATION");
  if (pending.length === 0 && s.active_case === null) lines.push("- Nothing: the shift closed cleanly.");
  for (const c of pending) lines.push("- Confirm `" + c.issue_key + "`: merged, waiting for main analysis / issue resolution evidence (" + (c.pr_url ?? "") + ").");
  if (s.active_case !== null) lines.push("- Case `" + s.active_case.issue_key + "` was still open when the shift ended (" + s.active_case.phase + ").");
  lines.push("");

  lines.push("## Proof", "");
  lines.push("- Receipts: `runs/receipts/<issueKey>.json` (one per closed case).");
  lines.push("- Raw log: `runs/night-shift.log` (JSONL, " + String(r.length) + " rows).");
  lines.push("- Replay / audit: `npm run verify-run -- --run-id " + s.run_id + "`.");
  lines.push("");
  return lines.join("\n");
}

export function writeReport(s: State): string {
  const md = renderReport(s);
  mkdirSync("runs", { recursive: true });
  atomic(REPORT_PATH, md);
  return md;
}

export type Audit = { ok: boolean; problems: string[]; summary: string[] };

/** Offline audit of a run: sequence, receipts, verdict proofs and accounting. */
export function auditRun(s: State): Audit {
  const problems: string[] = [];
  const summary: string[] = [];
  const r = rows(s.run_id);
  let seq = 0;
  for (const row of r) {
    if (row.seq <= seq) problems.push("log sequence is not strictly increasing at seq " + String(row.seq));
    seq = Math.max(seq, row.seq);
  }
  const keys = new Set(s.closed_cases.map((c) => c.issue_key));
  for (const c of s.closed_cases) {
    try {
      validateReceipt(c);
    } catch (e) {
      problems.push("receipt " + c.issue_key + " is invalid: " + (e instanceof Error ? e.message : String(e)));
    }
    const path = "runs/receipts/" + c.issue_key + ".json";
    if (!existsSync(path)) problems.push("receipt file missing for " + c.issue_key);
    else {
      const saved = JSON.parse(readFileSync(path, "utf8")) as Receipt;
      if (JSON.stringify(saved) !== JSON.stringify(c)) problems.push("receipt file for " + c.issue_key + " differs from the state snapshot");
    }
    const mine = r.filter((x) => x["issue_key"] === c.issue_key && !(x["attempt"] !== undefined && x["attempt"] !== 1));
    const events = new Set(mine.map((x) => String(x["event"])));
    const required = c.verdict === "VERIFIED"
      ? ["issue_selected", "checkpoint_saved", "red_verified", "green_verified", "pr_opened", "gate_checked", "merged", "case_closed"]
      : ["issue_selected", "case_closed"];
    for (const e of required) if (!events.has(e)) problems.push("VERIFIED receipt " + c.issue_key + " lacks log event " + e);
  }
  for (const k of s.attempted_keys) if (!keys.has(k)) problems.push("attempted issue " + k + " has no closed receipt");
  const closedEvents = r.filter((x) => x.event === "case_closed").map((x) => String(x["issue_key"]));
  if (new Set(closedEvents).size !== closedEvents.length) problems.push("case_closed recorded twice for one issue");
  const prEvents = r.filter((x) => x.event === "pr_opened").map((x) => String(x["issue_key"]));
  if (new Set(prEvents).size !== prEvents.length) problems.push("pr_opened recorded twice for one issue");
  const verified = s.closed_cases.filter((c) => c.verdict === "VERIFIED");
  for (const c of verified) {
    if (!(["RESOLVED", "CLOSED"].includes(c.post_merge_issue_status ?? ""))) problems.push("VERIFIED receipt " + c.issue_key + " lacks a resolved issue status");
  }
  const first = r[0];
  const last = r.at(-1);
  if (first !== undefined && last !== undefined) {
    summary.push("window " + first.ts + " → " + last.ts + " (" + minutes(Date.parse(last.ts) - Date.parse(first.ts)) + ")");
  }
  summary.push("log rows " + String(r.length) + " · seq " + String(seq));
  const counts: Record<string, number> = {};
  for (const c of s.closed_cases) counts[String(c.verdict)] = (counts[String(c.verdict)] ?? 0) + 1;
  summary.push("closed " + String(s.closed_cases.length) + " " + JSON.stringify(counts));
  summary.push("attempted " + String(s.attempted_keys.length) + " · active " + (s.active_case?.issue_key ?? "none"));
  return { ok: problems.length === 0, problems, summary };
}

export type { Receipt };
