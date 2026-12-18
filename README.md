# Red-First — No red, no repair.

**Would you let an AI fix your code while you sleep? We wouldn't — unless it could prove the bug existed first.**

Red-First is a night-shift crew of four Omega agents that investigates open **SonarQube Cloud** findings in a real
codebase. For each finding, the crew first has **Tirion** write a regression test that **fails** on the unchanged code
(the **RED** proof). Only a verified RED lets Tirion attempt a fix. A fix is accepted only when the same test file
(identical SHA-256) turns **GREEN**, the whole suite stays green, the diff stays inside the allowed source file,
**SonarQube's PR quality gate passes**, the pull request is merged, and the original issue disappears from main.
Each closed case earns a machine-readable **Repair Receipt** (`runs/receipts/<issueKey>.json`). Findings that cannot
be reproduced are reported as **SKIPPED**; unsafe or failed attempts are **BLOCKED**. The morning report tells you
what changed, what was refused, what went wrong and what needs you.

> Night Shift (WeMakeDevs × Sonar × Future AGI), December 2026. Built with **Tirion**; agents run on **Omega**
> (`@future-agi/omega-core` 1.5.0). MIT licensed.

## The night crew

| Role | Omega step | What it does |
|---|---|---|
| **Scout** | `scout` (agentStep) | Reads one open SonarQube issue and states the behaviour it implies plus a test hypothesis. |
| **Reproducer** | `reproducer` (agentStep) → `write_test` (Tirion) | Turns the issue into one strict-equality test intent; Tirion writes the regression test only. |
| **Repairer** | `repairer` (agentStep) → `write_fix` (Tirion) | Given the verified failing test, Tirion edits only the reported source file. |
| **Verifier** | `verifier` (agentStep) | Writes the factual one-line summary that lands in the morning report. |

Agents advise. **Pass/fail decisions are deterministic code** (`src/verify.ts`): assertion-failure classification,
test SHA-256 freeze, allowed-path diff check, SonarQube gate parsing, merge preconditions and post-merge issue status.
Agents never call the shell, never merge and never approve a verdict.

## How it works

```text
SonarQube Cloud issues
        │  GET /api/issues/search  (open BUG, VULNERABILITY, CODE_SMELL — tracked JS sources only)
        ▼
     scan → scout → prepare → reproducer → write_test → check_red
                                                   │ RED only
                                                   ▼
                          repairer → write_fix → check_green → publish (PR to main)
                                                                    │
                                    poll each tick: GitHub check + SonarQube PR gate
                                                                    ▼
                                                  merge → confirm on main → Repair Receipt
```

1. **RED first.** `check_red` runs only the new test file with `node --test` on the unchanged code. It must be a named
   assertion failure (`ERR_ASSERTION`, `strictEqual`) of the intended test with the declared expected value, inside the
   new test file. A test that passes is **SKIPPED** (honest: nothing to reproduce). Syntax/import/environment errors,
   skipped tests, wrong values, wrong frames or extra tests are **BLOCKED**.
2. **Frozen test.** The test's SHA-256 is recorded before and after every run. A repair that edits the test is refused.
3. **Source-only fix.** The diff from base to fix must contain exactly the new test file (added) and the issue's source
   file (modified). Anything else is **BLOCKED**.
4. **Gate before merge.** `publish` pushes a deterministic branch `red-first/<issueKey>` and opens (or finds) exactly
   one pull request. Each tick polls the GitHub check run `SonarCloud Code Analysis` on the exact head commit **and**
   `GET /api/qualitygates/project_status?projectKey=…&pullRequest=…` → both must be green; then the PR is merged with
   the expected head SHA (branch protection stays on). A failed check/gate or timeout blocks the merge.
5. **Verified or pending.** After the merge the crew waits for a fresh main analysis and checks the original issue
   key: `RESOLVED`/`CLOSED` = **VERIFIED**; still `OPEN` = **BLOCKED** (needs a human); analysis not ready =
   **PENDING_VERIFICATION**.

## Durable progress (Omega) and the pull-the-plug test

* The case is a single Omega workflow built with `defineWorkflow` / `AgentWorkflowRunner`:
  `input → scan → scout → prepare → reproducer → write_test → check_red → repairer → write_fix → check_green → publish → verifier → finish`.
* Every `workflow.checkpointed` event is written atomically (`tmp` + rename) into `state/<runId>.json`.
* A restart resumes with `runner.resume(workflow, { input }, { checkpoint })`: **completed nodes are not re-run**.
* Side effects are idempotent: one operation-journal entry per `(run, issue, attempt, node)`; the PR is looked up before
  it is created; the merge is looked up before it is retried; an interrupted Tirion call is reset and retried at most
  twice, never in parallel.
* The branch is pushed as soon as the test commit exists and again after the fix commit (`write_test`, `write_fix`), so a
  fresh GitHub Actions worker can restore it with `target.restore(branch)` before resuming from its checkpoint.
* Every material check is re-asserted at the point of the irreversible action: before merging, the code re-checks the
  gate evidence (`gated()`), the PR head SHA and the SonarQube check's app provenance (`sonarqubecloud`); after merging,
  the merge commit must be contained in `main` before the main analysis is trusted.
* Locally:

```sh
npm ci
cp .env.example .env       # fill in the values you have
npm run shift -- --run-id local-01        # starts the shift (Ctrl+C / SIGKILL at any point)
npm run shift -- --run-id local-01        # restarts from the saved checkpoint
npm run verify-run -- --run-id local-01   # audits sequence, receipts, verdicts and accounting
npm run test:crash                        # offline SIGKILL → restart self-test (real git, real node --test)
```

`npm run test:crash` kills a real child process in the middle of a Tirion repair call after the RED checkpoint, restarts
it with the same `run_id`, and asserts that writing the regression test happened once, one PR was opened and one
receipt was written.

## Six-hour unattended run

GitHub Actions fires `.github/workflows/night-shift.yml` every 15 minutes (`concurrency: night-shift`, no cancellation).
Each tick loads `state/<runId>.json`, resumes the same Omega workflow from its checkpoint, advances the gate/merge/main
check phases, and commits state and public evidence (`state/`, `runs/`) back to `main`. `SHIFT_HOURS=6` fixes the
cutoff; the cutoff tick reconciles open work, writes `runs/morning-report.md` and logs `run_finished`.

* Full JSONL log: [`runs/night-shift.log`](runs/night-shift.log)
* Receipts: [`runs/receipts/`](runs/receipts)
* Morning report: [`runs/morning-report.md`](runs/morning-report.md)

> Real-run evidence (UTC window, Actions run links, receipts) is recorded under **Evidence** below after the shift.

## Commands and environment

```sh
npm run shift -- --run-id <id> [--tick] [--until <ISO>] [--max-cases n]
npm run report -- --run-id <id>
npm run verify-run -- --run-id <id>
npm run test:crash
npm run typecheck
npm test
```

| Variable | Meaning |
|---|---|
| `TARGET_REPO` | `owner/name` of the public repo the crew may repair (branches + PRs only). |
| `TARGET_DIR` | Local checkout of the target (default `.target`). |
| `TEST_CMD` | Trusted full-suite command, e.g. `node --test game.test.js`. |
| `SHIFT_HOURS` | Shift length from first start (default 6). |
| `MODEL_BASE_URL`, `MODEL_NAME`, `MODEL_API_KEY` | OpenAI-compatible model for the four Omega agents (default SubQ Savant, temperature 1). |
| `TIRION_CMD`, `TIRION_TIMEOUT_SEC` | Tirion executable (default `tirion`) and per-call budget. |
| `GH_TOKEN` / `GITHUB_TOKEN` | Token for target branches and pull requests. |
| `SONAR_HOST_URL`, `SONAR_PROJECT_KEY`, `SONAR_TOKEN` | SonarQube Cloud project of the target (token optional for public reads). |
| `SONAR_CHECK_NAME`, `GATE_TIMEOUT_MIN` | Required check-run name (default `SonarCloud Code Analysis`) and gate deadline (default 45 min). |

## Known limits (stated honestly)

* The four Omega agents only *advise*. The Reproducer's intent is shape-checked (`name`, `stimulus`, `expected`) and the
  RED classifier proves the assertion shape and expected value — it does not prove that the stimulus exercises the
  exact behaviour described in the issue. If no such failure appears, the case is SKIPPED or BLOCKED, not repaired.
* The SonarQube gate is matched on the PR number, and the GitHub check on the exact head SHA + check name + app slug
  (`sonarqubecloud`); the PR gate response carries no analysis revision, so the two are tied together by the PR head
  SHA and timing, not by an analysis id.
* If a worker is killed after `commitAll` but before the operation journal records completion, the interrupted Tirion
  call is reset and retried once; the rare double-commit window is reported as BLOCKED rather than silently repeated.
* The 6-hour window is kept by the GitHub Actions schedule (a tick every 15 minutes, `concurrency: night-shift`), not
  by a resident daemon; the log's timestamps and the Actions history are the evidence.
* The `verify-run` audit is offline: it checks the state snapshot, log sequence, receipt files (byte-for-byte against
  state) and the required event chain, not the remote GitHub/SonarQube state again.

## Built with Tirion · other AI tools

* **Tirion** (Sonar's coding agent) is the build tool named by the hackathon, and it is also the only writer of proposed
  test/repair changes at run time (headless `tirion --prompt … --cd … --format result-json`).
* Other AI tools used while building this repository: **OpenAI Codex** (coding assistant for parts of the implementation
  and review). Listed here as the rules require.
* No secrets are committed; the Tirion provider profile in `config/tirion-settings.toml` reads its key from the
  environment variable `MODEL_API_KEY`.

## Evidence

| Rubric (100) | Evidence |
|---|---|
| **Tirion + SonarQube · 25** | Tirion build session log and commits: _pending real run_ · SonarQube Cloud project link and main-branch quality gate: _pending_ · findings fixed with before/after URLs: `runs/receipts/` |
| **Omega · 25** | Roles and handoffs: `src/workflow.ts` (13-node Omega workflow) · checkpoints: `state/<runId>.json` + `checkpoint_saved` rows in `runs/night-shift.log` · SIGKILL replay: `npm run test:crash` and `runs/pull-the-plug.log` · ≥6 h unattended window: `runs/night-shift.log` + Actions history |
| **Tools together · 20** | Every code change in a case is a Tirion result (`tirion_session_ids`), every merge requires the SonarQube check + PR gate (`gate_status`, `merged_sha`) — trace one issue key from receipt → PR → gate → main resolution |
| **Would a real team run it · 20** | At least one real **VERIFIED** receipt, real **SKIPPED/BLOCKED** refusals with reasons, frozen test hashes, replay command, morning report |
| **Demo video · 10** | 165-second script: [`docs/demo-script.md`](docs/demo-script.md) |

## Repository layout

```text
src/cli.ts        shift / report / verify-run scheduler
src/workflow.ts   Omega agents, tools, 13-node workflow, checkpoint save + resume
src/verify.ts     deterministic RED classifier, hashes, allowlist, gate/verdict/receipt rules
src/tap.ts        node:test TAP parser
src/sonar.ts      SonarQube Cloud API client (issues, PR gate, main analysis, issue status)
src/github.ts     target git checkout + pull request / check-run / merge client
src/tirion.ts     headless Tirion runner and prompt builders
src/state.ts      durable state, operation journal, JSONL log, Repair Receipts
src/report.ts     morning report renderer and run audit
tests/            offline unit, workflow and pull-the-plug crash tests + fixtures
config/           Tirion provider profile (no secrets)
state/, runs/     durable state and public evidence
spec.md           design specification (decisions, schemas, rules)
```

## License

MIT — see [LICENSE](LICENSE).
