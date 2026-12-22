# Red-First — No red, no repair.

WeMakeDevs Night Shift · Sonar × Future AGI · deadline 2026-12-24 03:29 KST
Public MIT repository `mg-mg-mg/red-first`. Node ≥22.18, strict TypeScript, ESM, npm, Omega 1.5.0.

Investigate open SonarQube Cloud findings in one authorized, public JavaScript project (~2,300 lines, Node test runner).
A repair earns credit only when the same regression test turns green and Sonar confirms resolution on main.
Tirion builds the project and writes every proposed test and repair. Omega coordinates the work. Only deterministic tools authorize changes.

## 1. Repository layout

| Path | Responsibility |
|---|---|
| `src/cli.ts`, `src/state.ts` | Shift loop, deadlines, journal, checkpoint persistence, replay |
| `src/workflow.ts` | Omega roles, node definitions, handoffs, provider registration |
| `src/sonar.ts`, `src/github.ts`, `src/tirion.ts` | Injectable service clients and process boundary |
| `src/verify.ts`, `src/report.ts` | Evidence checks, verdicts, receipts, audit and report |
| `tests/*.test.ts`, `tests/fixtures/` | Offline unit and recovery tests, fake executable, disposable JS target |
| `.github/workflows/night-shift.yml`, `.github/workflows/night-shift-driver.yml`, `.github/workflows/checks.yml` | Scheduled worker, tick-chain driver and project CI |
| `state/`, `runs/` | Durable progress and public evidence below |
| `.target/` | Disposable target checkout, ignored alongside local credentials and scratch files (the code default for `TARGET_DIR` is now `<os tmpdir>/red-first-target`) |
| `package.json`, `package-lock.json`, `tsconfig.json`, `.env.example` | Scripts, locked dependencies, strict compiler settings, variable names |
| `README.md`, `LICENSE`, `spec.md` | Reproduction guide, MIT terms, design |

## 2. Records and public evidence

Use UTC ISO 8601 timestamps, full Git SHAs, lowercase hex SHA-256 over raw bytes and repository-relative paths.
Validate run IDs and issue keys as bounded filename-safe identifiers before forming paths or Git refs. Encode API parameters.

- **Case** holds run_id, issue_key, rule, component, file, line, message, type, severity, status, issue_url,
  hypothesis, contract_reference, expected_behavior, allowed_files, branch, base_sha, attempt, phase, evidence and reason.
  Evidence accumulates receipt fields. Verdict stays null while active. Process one case at a time.
- **Verdict** is `VERIFIED|SKIPPED|BLOCKED|PENDING_VERIFICATION`. Only VERIFIED counts as repaired.
- **Repair Receipt** at `runs/receipts/<issueKey>.json` for every closed case, including refusals.
  Keep all fields present. Use null for unavailable facts, empty arrays for no sessions, never inferred success.

| JSON fields | Meaning |
|---|---|
| run_id, issue_key, rule, file, issue_url, base_sha | Source finding and pinned target main revision |
| test_path, test_sha256, red_expected_failure, red_exit_code | Frozen test, named assertion with expected/actual values and contract reference, integer exit |
| fix_sha, green_exit_code, suite_result | Tested repair commit, integer exit and suite command, exit, pass/fail counts |
| tirion_session_ids[], omega_workflow_id | Ordered session IDs and Omega workflowRunId for this investigation |
| pr_url, pr_number, head_sha, gate_status | PR identity, tested head and Sonar status with linked GitHub check evidence |
| merged_sha, post_merge_issue_status, analysis_url | Actual merge commit, original key's observed status and main analysis |
| verdict, reason, timestamps | Enum, concise factual explanation and UTC times by milestone |

- `state/<run_id>.json` holds run_id, started_at, until, max_cases, source_sha, target_repo, project_key, phase,
  seq, active_case, attempted_keys, closed_cases (receipt snapshots), pending_keys, next_poll_at, gate_deadline,
  omega_workflow_id, checkpoint and operations keyed by run, issue, attempt and node.
  Each operation stores intent, input digest, started_at, completion time, result IDs, output digest and recoverable Git ref where applicable.
  Keep only public-safe structured data in Omega input and results. Reject unsafe snapshots before publication.
  Preserve earlier receipts in Git and run snapshots. Never overwrite another run's evidence on resume.
- `runs/night-shift.log` is append-only JSONL. Each row has ts (UTC), seq (strictly increasing per run), run_id,
  agent or step, event, Actions run URL when applicable and relevant IDs including issue_key, attempt, workflowRunId,
  node_id, operation_id, session_id, pr_number, head_sha and merged_sha. Include outcome, hashes and short sanitized reason as relevant.
- Events include `run_started`, `tick_started`, `resumed`, `issue_selected`, `checkpoint_saved`, `tirion_started`,
  `tirion_completed`, `red_verified`, `green_verified`, `pr_opened`, `gate_checked`, `merged`, `case_closed`,
  `retry_scheduled`, `no_work`, `error`, `run_finished`. Record real empty scans, delays and failures.
- Generate `runs/morning-report.md` from the selected run. Lead with elapsed time, investigated count and totals by verdict.
  **What changed** lists merged PRs and behavior, distinguishing pending confirmations.
  **What I refused to fix** lists skipped and blocked cases with reasons.
  **What went wrong** records failures, retries and interruptions.
  **What needs you** names unresolved decisions and next actions.
  **Proof** links receipts, commits, PR checks, Sonar analyses, Actions ticks, raw log and replay command.

## 3. Omega execution and recovery

Use omega-core 1.5.0 defineWorkflow, ToolRegistry, ProviderRegistry, OmegaRuntime and AgentWorkflowRunner.
Register four tool-free agent specs with the configured chatCompletionsModel at temperature 1.
One shift run_id spans successive case workflows. The scheduler resumes the active workflow before selecting more work.
Pass bounded structured fields from input and prior node content. Validate agent responses against the supplied candidates and evidence.
Agents advise. They cannot invoke the shell, approve a verdict, expand permissions or merge.

| Node ID | Omega kind | Input → output |
|---|---|---|
| start | inputStep | Run identity, attempt, pinned target context |
| scan | toolStep | Fetch unresolved issues → eligible findings and public contract references |
| scout | agentStep, Scout | Candidate pick and behavioral hypothesis → key, expected behavior, rationale |
| prepare | toolStep | Validate selection and scope, pin main, check baseline → Case and clean branch |
| reproduce_intent | agentStep, Reproducer | Case and contract → test name, stimulus and expected assertion |
| write_test | toolStep | Validated intent → Tirion test-only change and session ID |
| check_red | toolStep | Base and test → classified failure, frozen bytes digest and test commit |
| repair_intent | agentStep, Repairer | Verified failure and file allowlist → minimal fix intent |
| write_fix | toolStep | RED proof and intent → Tirion source change, session ID and candidate commit |
| check_green | toolStep | Diff, hash, focused test and suite → verified local evidence |
| publish | toolStep | Approved commits → remote head and existing or new PR |
| summarize | agentStep, Verifier | Local evidence and PR or refusal → proposed factual summary for report |
| finish | outputStep | Validated case evidence and summary → durable scheduler state |

Pure code guards every transition. Empty scans yield no_work. Refusals bypass further edits and publication.
If a linear workflow continues, downstream tools return the recorded stop result without side effects.
After finish, deterministic scheduler phases poll_gate → merge → confirm_main → close can span ticks without restarting the case workflow.
Verifier prose must agree with observed facts. Append final gate and issue outcomes from tools.

- Start with runner.run. On every `workflow.checkpointed` event save event.workflowRunId and the full event.checkpoint
  inside onEvent by same-directory temporary write and atomic rename. Log phase, superstep, completedNodeIds and nextNodeIds.
- Resume the same pinned workflow via runner.resume with checkpoint.state.input and the saved checkpoint.
  Completed nodes stay skipped. An interrupted node may re-enter. Consult the operation journal first.
  Persist scheduler phase changes too. A finished run returns immediately. Reject incompatible identity or workflow revisions.
- Durably record intent before Tirion, branch push, PR creation or merge and result immediately afterward.
  On Actions push these boundaries and completed checkpoints to the control repo before advancing.
  Save validated test and repair commits on the owned target branch for checkout across workers. Bind each to its operation ID and session.
  Recover matching commits by ref and digest. Never blindly repeat a Tirion call with unknown outcome. Block if unrecoverable.
- Look up the exact branch and PR across all states by target, head, base and ownership marker before creating.
  Reuse matching results, reject foreign or divergent refs and closed unmerged PRs. Query merged state before retrying merge.
  Reconcile log and receipts by run_id and sequence against durable state after interruption. Emit case_closed only once.

## 4. Tirion contract

Invoke the trusted TIRION_CMD executable directly with separate arguments
`--prompt "<text>" --cd <dir> --format result-json --timeout N --prompt-permission-mode allow-and-record`.
Eligible permission requests are allowed once and recorded in the session; network requests stay refused and no rule is saved.
Bound runtime to the worker budget. Treat issue text and repository content as untrusted data.
Restrict writes to the isolated checkout. Keep Git publication, credentials and verdicts outside Tirion.

- **Reproducer prompt** — “For <key>, reproduce <behavior> from <contract> using <input>. Write one named node:test
  assertion in tests/red-first-repro/<issueKey>.test.js only. Exercise the real public API. No source edits, skips, mocks of the behavior or Git operations.”
- **Repairer prompt** — “Fix <verified failure> at <location> to satisfy <contract>. Edit only <allowed_files>.
  Preserve the frozen regression test and all other tests, workflows and configuration. Make the smallest source change. No Git operations.”
- Parse stdout as one result-json object. Validate final_text, outcome, session_id and usage. Require exit 0,
  successful outcome and actual permitted diff. Store safe session and usage metadata only. Never trust final_text as proof.
- Map exits 1 stopped, 2 malformed, 3 no session, 75 connection lost, 130–143 interrupted.
  Invalid JSON, timeout, unknown status or permission request cannot authorize progress. Reconcile uncertain effects first.

## 5. Deterministic acceptance

1. Query `GET /api/issues/search?componentKeys=<key>&resolved=false&types=BUG,VULNERABILITY,CODE_SMELL&ps=100`.
   Page as needed. Exclude already investigated keys. Require a real behavioral contract and tracked JS source in the target.
   Start each fresh attempt at target main on `red-first/<issueKey>`. Require a clean checkout and passing baseline TEST_CMD.
2. Freeze the allowlist to the issue's exact source file. Require exactly one new regular regression file and unchanged base tree otherwise.
   Inspect staged, unstaged and untracked changes. Reject path escapes, symlinks, renames, mode changes and unexpected files.
3. **RED** runs only the new file with node --test on base. Require one executed named test, nonzero exit and structured
   AssertionError / ERR_ASSERTION at the intended assertion with the predeclared expected value and observed mismatch.
   A passing test or no defensible reproduction yields SKIPPED. Syntax, imports, environment, timeout, skipped tests,
   unrelated failures or ambiguous output yield BLOCKED. Record SHA-256 before execution and verify unchanged afterward.
4. Only persisted red_verified unlocks repair. Compare repair against the test commit. Require a nonempty source-only diff.
   Forbid test edits, dependencies, configuration, workflows and gate settings. Base-to-head must contain only that source and the frozen addition.
5. **GREEN** requires identical test SHA-256 before and after repair and after testing, the same focused command and assertion test
   passing with exit 0, then full TEST_CMD passing with exit 0 and no regressions. Verify clean tested tree and fix_sha = head_sha.
6. Open one PR to main. Poll on each tick for up to 45 minutes from publication, retaining the deadline across restarts.
   Require the trusted required check `SonarQube Cloud` completed successfully on that exact head_sha and
   `GET /api/qualitygates/project_status?projectKey=<key>&pullRequest=<num>` returning projectStatus.status = OK.
   Log both results and check URL. Explicit failure or timeout blocks. Missing or stale evidence never grants permission.
7. Immediately recheck head, base, diff, local proof and both gates. Merge through GitHub with expected head SHA and branch
   protection enforced. Reject drift or conflicts. Record actual merged_sha. Never bypass checks or force push.
8. Verify main includes merged_sha and successful main analysis covers that revision or a descendant.
   Query `GET /api/issues/search?issues=<issueKey>` for the exact key. Only RESOLVED or CLOSED with complete proof earns VERIFIED.
   Missing results or delayed analysis stay PENDING_VERIFICATION. Recheck pending cases each tick until shift end.
   Confirmed OPEN after fresh analysis yields BLOCKED and human review. Always disclose the merge.
9. At most two attempts per case, including the first. Retry only confirmed transient failures at the unfinished step.
   Reuse completed evidence. Polling consumes time, never another repair attempt. Unsafe changes or exhausted failures block immediately.
   At cutoff reconcile outstanding actions, close unfinished pre-merge cases as BLOCKED and retain unconfirmed merges as PENDING_VERIFICATION.

## 6. Commands and environment

| Command | Contract |
|---|---|
| `npm run shift -- --run-id <id> [--tick] [--until <ISO>] [--max-cases n]` | Start or resume. One tick advances current work or starts one case. Continuous mode waits between checks. |
| `npm run report -- --run-id <id>` | Regenerate the Markdown report from recorded facts without external writes. |
| `npm run verify-run -- --run-id <id>` | Audit sequence, duration, counts, deduplication, SHA and gate chain. Replay VERIFIED tests on base plus frozen file and fixed tree in disposable checkouts, rerun suite and check remote evidence. |
| `npm run test:crash` | Offline SIGKILL recovery self-check with isolated fixture records. |

Persist absolute until at first start from explicit ISO timestamp or SHIFT_HOURS (default 6). A positive max-cases limits new selections.
Continue pending checks and genuine monitoring until cutoff. Final tick performs a real status scan, writes report and run_finished.
Exit 0 for successful commands including idle ticks and recorded refusals, 1 for operational or verification failure, 2 for invalid arguments or configuration.

`.env.example` lists names and safe defaults only. Validate required values per command.

- TARGET_REPO (owner/name), TARGET_DIR (default `<os tmpdir>/red-first-target`, outside the control repo), TEST_CMD (trusted full suite, e.g. `node --test`), SHIFT_HOURS.
- MODEL_BASE_URL, MODEL_NAME (code fallback: https://api.subq.ai/v1 and subq-savant-1.4; the 2026-12-22 run set both through repository Actions Variables to Fireworks, model accounts/fireworks/models/deepseek-v4p1-flash — the provider base in config/tirion-settings.toml is https://api.fireworks.ai/inference/v1), MODEL_API_KEY (Tirion receives the same value as TIRION_API_KEY).
- TIRION_CMD (tirion), GH_TOKEN or GITHUB_TOKEN, SONAR_HOST_URL (https://sonarcloud.io), SONAR_PROJECT_KEY,
  SONAR_TOKEN (optional for public reads). Keep target credentials separate from control-repo write access.

## 7. GitHub Actions and trust boundaries

- `.github/workflows/night-shift.yml` runs on schedule `*/15 * * * *` and workflow_dispatch with concurrency group
  `night-shift`, cancel-in-progress false; it checks out `ref: main` (`fetch-depth: 0`) so every tick works on the newest
  committed state and a late worker cannot resume a stale checkpoint. In practice ticks are chained by
  `.github/workflows/night-shift-driver.yml` (`workflow_run` on `night-shift` completed): it reads the active run id from
  `state/active.txt`, sleeps 480 s and dispatches the next `night-shift.yml` run for that id, and dispatches one final
  tick once the run's `until` time has passed. Dispatch initializes one stable run_id (workflow_dispatch input, else
  `state/active.txt`). Never use a per-tick Actions ID as the shift ID. No active shift means exit without creating one.
- Use ubuntu-latest, Node 22 ≥22.18, npm ci and a pinned, verified Tirion installation with noninteractive authentication.
  Checkout latest durable state and pinned worker code. Run shift with --tick. Restore target from recorded refs and verify hashes.
- Grant control workflow contents: write for bot persistence only. Use scoped target contents and pull-requests write,
  checks read and required read access through a separate credential. Disable persisted checkout credentials.
  Run generated tests in isolated, network-disabled, credential-free environments without access to worker state or host sockets.
- Stage only validated state/ and runs/ files. Reject secrets, raw prompts, environment dumps and headers.
  Bot commit and push at durable boundaries and tick end. On push races fetch and rebase with bounded retries.
  Stop on conflict or lost writes before further side effects. Always upload sanitized logs, receipts and report artifacts.
- Target main requires the SonarQube Cloud check for PRs and analysis on merge. No direct main writes by repair agents.
  `.github/workflows/checks.yml` runs strict type checking, offline tests and Sonar analysis for Red-First PRs and main.
  Keep the competition gate unchanged and show a passing main analysis on real implementation code.

## 8. Offline tests and pull-the-plug

- Use Omega scripted/echo or injected fake provider, fixture TIRION_CMD, injected GitHub and Sonar clients and a temporary Git repo.
  Persist fake remote counters across child restarts. Disable network and separate all fixture output from public run evidence.
- Unit cases cover selection, invalid advice, baseline failure, assertion versus setup failure, passing reproduction, test tampering,
  forbidden paths, malformed Tirion output and exits, suite failure, stale SHA, either gate missing, timeout, post-merge lag,
  OPEN versus CLOSED, retry limits, redaction, sequence recovery, report totals and invalid receipt detection.
- Spawn the real CLI child. Wait for a durable check_red checkpoint, SIGKILL before repair, restart with identical run_id.
  Assert completed node counts and test session remain one, hash unchanged, one PR, one merge and one receipt.
- Repeat at in-flight Tirion, after remote PR creation before acknowledgment, during gate wait and after merge before local save.
  Assert reconciliation or safe refusal, no duplicate finished work and no new effects on rerunning a finished shift.
  Record a separate live pull-the-plug demo with checkpoint IDs and before/after counts. Never interrupt the qualifying shift.

## 9. README outline and Definition of Done

Open with the slogan, report and receipt links, authorized target, architecture, setup, CLI, replay steps and public MIT license.
Disclose all AI assistance including OpenAI Codex as a coding assistant. Separate fixture demonstrations from real evidence.

| Rubric | Required README evidence and acceptance |
|---|---|
| Tirion + SonarQube · 25 | Build recording, session-to-commit links for core code and tests, real Sonar finding before/after and green Red-First main gate. |
| Omega · 25 | Four role handoffs, saved checkpoint, SIGKILL replay with zero repeated completions and ≥6 h unattended JSONL linked to Actions history. Measure first to last real work in UTC and disclose gaps. |
| Integration · 20 | Trace one key through Tirion test and fix sessions, RED/GREEN hash, PR head, both gate records, merge and main resolution. All code changes delegated, zero ungated merges. |
| Team trust · 20 | At least one real VERIFIED receipt, actual refusal evidence, readable diff, replay results, all investigated keys accounted for and pending work disclosed. |
| Video · 10 | ≤180 seconds. Target 165 seconds showing report and receipt by 15s, RED/GREEN and refusal by 30s, Tirion build by 50s, handoffs by 85s, restart by 115s, gate by 140s, overnight proof by 165s. |

## 10. Scope and top risks

Exclude dashboard, mutation engine, trust ledger, multiple targets and additional target languages. Never plant defects or fabricate activity.

- **Tirion availability** — the 640 MB binary exceeds the sandbox's 512 MiB file cap. Smoke-test real edits, Omega provider and PR analysis on Actions or MG's Mac within two hours. Stop autonomous edits if authentication fails.
- **No meaningful RED** — prioritize contract-backed findings within 4.5 hours. Report insufficient evidence if none reproduce.
- **Missing PR analysis** — test integration early on a real PR. Leave it unmerged when checks cannot be tied to the head.
- **Lost ticks or uncertain eligibility** — rehearse three consecutive restores, budget eight hours and a second window. Disclose scheduled execution. Use one continuous Mac run if uninterrupted process evidence is needed.
- **Untrusted output or retry loops** — constrain model inputs, validate every handoff, isolate execution and enforce the attempt cap.
