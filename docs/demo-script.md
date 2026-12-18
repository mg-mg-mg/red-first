# Red-First demo video — 165 seconds (limit 180 s)

Real screen recording only: the morning report, a real pull request, the real log and a real killed process.
No staged results. Record the Tirion build clip while the task is actually being built.

| Time | Screen | What the viewer hears / sees |
|---|---|---|
| 0:00–0:05 | Morning report top: investigated count, VERIFIED / SKIPPED / BLOCKED | "While you slept, Red-First looked at N SonarQube issues." |
| 0:05–0:10 | Terminal: the frozen regression test fails on the base commit (`not ok … 10 !== 9`) | "It only repairs what it can prove is broken: a failing test first." |
| 0:10–0:15 | Repair Receipt JSON / rendered card: BEFORE ✗ → AFTER ✓ → SONAR ✓ → MAIN ✓ | "No red, no repair." |
| 0:15–0:23 | The refused cases list (SKIPPED reason, BLOCKED reason) | "If it cannot reproduce the bug, it refuses and says so." |
| 0:23–0:30 | Terminal: `npm run shift` agent steps scrolling (Scout → Reproducer → Repairer → Verifier) | "Four Omega agents hand work to each other." |
| 0:30–0:50 | **Tirion** building the project (real session) | "Written with Tirion, Sonar's coding agent." |
| 0:50–1:25 | Omega run: scan → scout → write_test (Tirion) → check_red → write_fix (Tirion) → check_green → publish | Show the handoffs and the headless `tirion --prompt` calls. |
| 1:25–1:55 | **Pull the plug**: kill the process at the checkpoint, restart, first resumed line skips finished steps | "Same run id, same checkpoint: finished steps are not repeated." |
| 1:55–2:20 | GitHub PR: checks show SonarQube Cloud green, merge, main analysis, issue resolved | "Nothing merges until SonarQube passes." |
| 2:20–2:45 | `runs/night-shift.log` timestamps spanning the shift + Actions schedule history | "Six hours, unattended, tick by tick." |
| 2:45–2:45+ | End card: repository URL, `npm run verify-run -- --run-id …` | One command replays the audit. |

Notes
- Keep the first 15 seconds on the Receipt and the red→green evidence; architecture comes after.
- Cut on exact moments (the failing assertion line, the resumed log line, the green check); no music needed.
- If the real shift produced no VERIFIED case, show the refusal receipts honestly and say so.
