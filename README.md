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

Ticks are chained, not left to the schedule alone. When a `night-shift` run completes,
[`.github/workflows/night-shift-driver.yml`](.github/workflows/night-shift-driver.yml) (`workflow_run` on `completed`)
reads the active run id from `state/active.txt` and `state/<id>.json`, sleeps 480 s and dispatches the next
`night-shift.yml` run with that run id; at the run's `until` time it dispatches one final tick to finalize. (In the
2026-12-22 shift every tick was a `workflow_dispatch` run; the `*/15 * * * *` schedule stayed enabled as a fallback.)
`night-shift.yml` keeps `concurrency: night-shift` (no cancellation) and checks out `ref: main` with `fetch-depth: 0`,
so a queued or late worker always runs the newest committed state and a stale tick cannot resume an older checkpoint.

Each tick loads `state/<runId>.json`, resumes the same Omega workflow from its checkpoint, advances the gate/merge/main
check phases, and commits state and public evidence (`state/`, `runs/`) back to `main` via `.github/persist.sh` (fetch +
rebase, bounded retries). `SHIFT_HOURS=6` fixes the cutoff from the first start; the cutoff tick reconciles open work,
writes `runs/morning-report.md` and logs `run_finished`.

* Full JSONL log: [`runs/night-shift.log`](runs/night-shift.log)
* Receipts: [`runs/receipts/`](runs/receipts)
* State of the qualifying shift: [`state/night-2026-12-22d.json`](state/night-2026-12-22d.json)
* Morning report: `runs/morning-report.md` — written by the cutoff tick (not present yet when this file was last
  updated; see the status note under **Evidence**)

> Real-run evidence (UTC window, receipts, PRs, gate checks and the honest disclosures) is recorded under **Evidence**
> below.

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
| `TARGET_DIR` | Local checkout of the target (default `<os tmpdir>/red-first-target`; set it to `.target` for a checkout inside the repo). |
| `TEST_CMD` | Trusted full-suite command, e.g. `node --test game.test.js`. |
| `SHIFT_HOURS` | Shift length from first start (default 6). |
| `MODEL_BASE_URL`, `MODEL_NAME`, `MODEL_API_KEY` | OpenAI-compatible model for the four Omega agents, temperature 1. The code fallback is SubQ (`https://api.subq.ai/v1`, `subq-savant-1.4`). The 2026-12-22 run overrode both with repository Actions Variables: Fireworks `accounts/fireworks/models/deepseek-v4p1-flash` (team Nexus free-tier quota); `config/tirion-settings.toml` points Tirion at the same Fireworks model. |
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
* The 6-hour window is kept by GitHub Actions ticks chained by `night-shift-driver.yml` (`workflow_run` → 480 s sleep →
  `workflow_dispatch`, with the `*/15 * * * *` schedule and `concurrency: night-shift` as guards), not by a resident
  daemon; the log's timestamps and the Actions history are the evidence. Tick spacing is therefore irregular (in the
  2026-12-22 shift the gaps between ticks ranged from 24 s to 11 min, median about 2.5 min); the gaps are visible in
  `runs/night-shift.log`.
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

**Status at 2026-12-22 05:35 UTC (14:35 KST).** The qualifying shift `night-2026-12-22d` is still ticking: it started
2026-12-22 04:07:34 UTC (13:07 KST) with cut-off 10:07:34 UTC (19:07 KST). The cutoff tick will reconcile open work,
write `runs/morning-report.md` and log `run_finished` — that report did not exist yet when this file was last updated.
The numbers below come from the committed log and state (row 95 at 05:28:46 UTC):

```text
$ npm run verify-run -- --run-id night-2026-12-22d
OK   window 2026-12-22T04:07:34.343Z → 2026-12-22T05:28:46.882Z (1h 21m)
OK   log rows 95 · seq 95
OK   closed 1 {"VERIFIED":1}
OK   attempted 1 · active none
verify-run: PASS
```

| Rubric (100) | Evidence |
|---|---|
| **Tirion + SonarQube · 25** | No separate Tirion build-session recording is in this repository; the linked Tirion sessions are the runtime headless sessions that wrote every test and fix (table below). Control-project SonarQube Cloud [`mg-mg-mg_red-first`](https://sonarcloud.io/project/overview?id=mg-mg-mg_red-first): main-branch quality gate **OK** (2026-12-22). Target-project [`mg-mg-mg_red-first-target`](https://sonarcloud.io/project/overview?id=mg-mg-mg_red-first-target): 4 issues resolved (3 receipt-backed fixes, plus one same-file S7767 closed as a side effect of the SZ fix; before/after in `runs/receipts/` and the table below); its main gate is **ERROR** — see disclosure 3. |
| **Omega · 25** | Roles and handoffs: `src/workflow.ts` (13-node Omega workflow) · checkpoints: `state/night-2026-12-22d.json` + `checkpoint_saved` rows in `runs/night-shift.log` · SIGKILL replay: `npm run test:crash` 2/2 pass (real git + real `node --test`; a separate live pull-the-plug recording was not made for this run) · unattended window: `runs/night-shift.log` + [Actions history](https://github.com/mg-mg-mg/red-first/actions/workflows/night-shift.yml) — 04:07:34Z → 05:28:46Z so far, cut-off 10:07:34Z (in progress) |
| **Tools together · 20** | Every code change in a case is a Tirion result (`tirion_session_ids`), every merge required the SonarQube check + PR gate (`gate_status`, `merged_sha`). Each row below traces receipt → PR → check run → PR gate → merge → main issue status. Ungated merges: 0. |
| **Would a real team run it · 20** | 3 real **VERIFIED** receipts, 1 real **BLOCKED** refusal (run c `SY`, reason "Foreign, stale or closed PR"), 0 SKIPPED; frozen test SHA-256 per receipt; replay `npm run verify-run -- --run-id night-2026-12-22d`; morning report at cut-off (not yet written). |
| **Demo video · 10** | 165-second script: [`docs/demo-script.md`](docs/demo-script.md) |

### Verified receipts — shift `night-2026-12-22c` / `night-2026-12-22d`

| Receipt | Finding (SonarQube Cloud, target) | PR → merge | Gate evidence | Verified on main | Suite · frozen test SHA-256 |
|---|---|---|---|---|---|
| [`AaKKvcIML2ziKe1M2qSZ`](runs/receipts/AaKKvcIML2ziKe1M2qSZ.json) (SZ), run c | `javascript:S7767` · `games/moonrabbit-market/game/src/config.js:25` · [issue](https://sonarcloud.io/project/issues?id=mg-mg-mg_red-first-target&open=AaKKvcIML2ziKe1M2qSZ) | [#2](https://github.com/mg-mg-mg/red-first-target/pull/2) → `7b43374cc5cc88feab72049d300bc92911f18299` (03:29:08Z · 12:29 KST) | PR gate OK · check [157328247540](https://github.com/mg-mg-mg/red-first-target/runs/157328247540) success | CLOSED 03:31:27Z (12:31 KST) · [analysis](https://sonarcloud.io/project/activity?id=mg-mg-mg_red-first-target&selected=a6609c64-f97c-4b5d-a104-83525b279f78) | `node --test` 7 pass 0 fail · `5c973314…4be2dea` |
| [`AaKKvFoO0l6d7UvX5Px4`](runs/receipts/AaKKvFoO0l6d7UvX5Px4.json) (FOo), run c | `javascript:S7767` · `games/foglight/game/src/rng.js:3` · [issue](https://sonarcloud.io/project/issues?id=mg-mg-mg_red-first-target&open=AaKKvFoO0l6d7UvX5Px4) | [#4](https://github.com/mg-mg-mg/red-first-target/pull/4) → `27b62b444238a6cbac0aa1b6ac2e611318726eda` (04:01:47Z · 13:01 KST) | PR gate OK · check [157347086579](https://github.com/mg-mg-mg/red-first-target/runs/157347086579) success | CLOSED 04:03:31Z (13:03 KST) · [analysis](https://sonarcloud.io/project/activity?id=mg-mg-mg_red-first-target&selected=b5f67aa1-85b6-4dee-a82b-619efba9de34) | `node --test` 8 pass 0 fail · `dc1bdbcd…52c46af` |
| [`AaKKvcG4L2ziKe1M2qSY`](runs/receipts/AaKKvcG4L2ziKe1M2qSY.json) (SY), run d | `javascript:S1656` · `games/tidegate/game/src/main.js:261` · [issue](https://sonarcloud.io/project/issues?id=mg-mg-mg_red-first-target&open=AaKKvcG4L2ziKe1M2qSY) | [#5](https://github.com/mg-mg-mg/red-first-target/pull/5) → `754ea8c3c0763d80d457ca25898783c431ecfcca` (04:18:45Z · 13:18 KST) | PR gate OK · check [157353866499](https://github.com/mg-mg-mg/red-first-target/runs/157353866499) success | CLOSED 04:21:04Z (13:21 KST) · [analysis](https://sonarcloud.io/project/activity?id=mg-mg-mg_red-first-target&selected=1dfdc74a-afda-4e94-ac36-0b4a064b5815) | `node --test` 9 pass 0 fail · `8ca5a77f…63b631f1` |

Tirion sessions: SZ `sess_f7115bec7d757ebe` (test) → `sess_823cd36adc1b14c4` (fix); FOo
`sess_7ae2fb6be67be223` → `sess_71377be9c357b257`; SY `sess_707a656450fe41f4` → `sess_4df4ff0ed55530b0`.
Omega workflow ids: SZ `workflow_run_b014c942-42ec-446e-8db0-6ed0d2b2c100`; FOo `workflow_run_e52fc541-7f5f-4eb6-a991-fa0973c1e94c`;
SY `workflow_run_e668df30-f696-48d9-8b05-7b3ccfc50392`.

### Disclosures — what did not go cleanly (2026-12-22)

1. **Four shift run ids were needed; the first two produced no VERIFIED case.**
   * `night-2026-12-22` (from 00:41 UTC · 09:41 KST): the first agent call failed with SubQ HTTP 402
     `Insufficient credit balance`; its three cases closed BLOCKED (`Tirion stopped`). The model was switched to
     Fireworks through repository Actions Variables and `config/tirion-settings.toml` (`4e6ce4b`).
   * `night-2026-12-22b` (01:41–03:03 UTC · 10:41–12:03 KST): three cases BLOCKED (invalid Tirion result, git checkout
     failure, "No matching assertion failure on base"), 82 log rows, and **never finalized** — no `run_finished`. Its
     state is kept in `state/night-2026-12-22b.json`; its receipts were superseded (`ccf3c7e`) so run c could
     re-investigate the same keys, with the old snapshots kept in the state file.
   * `night-2026-12-22c` (03:10–04:15 UTC · 12:10–13:15 KST): SZ and FOo VERIFIED; SY **BLOCKED** ("Foreign, stale or
     closed PR"). After a `prepare: Existing target branch` error, the resumed case met the orphan branch
     `red-first/AaKKvcG4L2ziKe1M2qSY` from the earlier run and, during the branch cleanup, PR **#3** was closed unmerged
     (03:42:19 UTC · 12:42 KST) instead of being adopted. The attempted fix was reviewed, the PR lookup was scoped to
     this run's ownership marker (`4e1da9a`), and the BLOCKED SY receipt was superseded (`81dd770`) so a fresh attempt
     could record its own outcome — the run c snapshot is kept in `state/night-2026-12-22c.json`.
   * `night-2026-12-22d` (04:07 UTC · 13:07 KST → cut-off 10:07 UTC · 19:07 KST): retried SY and VERIFIED it via PR #5;
     every later tick has logged `no_work` with `remaining_candidates: 0`.
   * Because of the supersession, `npm run verify-run -- --run-id night-2026-12-22c` now reports
     `FAIL receipt file for AaKKvcG4L2ziKe1M2qSY differs from the state snapshot` (the run c state holds the BLOCKED
     snapshot while the receipt file now holds run d's VERIFIED receipt). `verify-run --run-id night-2026-12-22d` is the
     audit of the qualifying shift and passes.
2. **Repair quality differs by finding.** SY (S1656) is a genuine bug fix: `canvas.width = canvas.width` was a no-op
   self-assignment on the error path; the fix measures the container width (`measured()` / `layoutWidth()`) and sizes the
   surface from it. SZ and FOo (both S7767, `| 0` 32-bit coercion) are **not** clean fixes: the Reproducer assumed a
   contract the source never had (a `toInteger` / `truncateSeed` helper), and the patch adds such a helper and makes
   `makeRng` / `mulberry32` return the caller's out-of-range seed on the first draw so its own assertion passes. That
   changes the generator sequence for every seed and exists mainly to satisfy the test. The RED → GREEN → gate → merge →
   CLOSED chain is real, but read SZ and FOo as pipeline evidence, not as exemplary repairs; the Reproducer contract
   check (Known limits, first bullet) is where this would be tightened.
3. **The target repository is not clean after the shift.** Target main has 2 open SonarQube issues, both TypeScript:
   `AaKKvcISL2ziKe1M2qSb` (`typescript:S5850`, `games/moonrabbit-market/main.ts:80`) and
   `AaKKvcISL2ziKe1M2qSc` (`typescript:S6959`, same file line 117). The scan accepts tracked JavaScript sources only, so
   they are ineligible and the crew correctly reports `no_work`. SonarCloud lists 4 resolved issues on the target: the 3
   receipt-backed ones above plus `AaKKvcIML2ziKe1M2qSa` (another S7767 in the same `config.js`), which closed as a side
   effect of the SZ fix and has no receipt of its own. Target main quality gate is **ERROR**
   (`new_reliability_rating` 3, threshold 1; `new_duplicated_lines_density` 3.7%, threshold 3%). The control
   repository's own SonarQube gate is **OK**.
4. **Cleanup and checks.** A temporary diagnostic workflow (`tirion-diag.yml`) was used to debug the headless Tirion
   path and removed in `8b96a6b`. Locally: `npm run typecheck` clean, `npm test` 24/24, `npm run test:crash` 2/2; the
   `checks` workflow succeeded on `8b96a6b` and later main commits.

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
