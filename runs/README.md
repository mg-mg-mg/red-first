# runs/

Public, machine-readable evidence produced by real shifts. Everything here is written by `src/state.ts`
(`runs/night-shift.log`, `runs/receipts/<issueKey>.json`, `runs/morning-report.md`) — nothing is hand-edited.

- `night-shift.log` — append-only JSONL: one row per event (`run_started`, `tick_started`, `issue_selected`,
  `checkpoint_saved`, `tirion_started/completed`, `red_verified`, `green_verified`, `pr_opened`, `gate_checked`,
  `merged`, `case_closed`, `retry_scheduled`, `no_work`, `error`, `resumed`, `run_finished`).
- `receipts/<issueKey>.json` — one Repair Receipt per closed case (VERIFIED, PENDING_VERIFICATION, SKIPPED, BLOCKED).
- `morning-report.md` — the morning handover rendered from the receipts and the log.
- `pull-the-plug.log` — a separate live pull-the-plug demonstration (never the qualifying shift itself).
