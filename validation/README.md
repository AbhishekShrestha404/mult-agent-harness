# Restaurant menu end-to-end validation

This run leaves application implementation to the harness. The input is [restaurant-menu.prd.md](restaurant-menu.prd.md); the launcher pins OpenRouter `:free` models and enables `LLM_FREE_ONLY=true`. It uses the existing `.env` for `LLM_API_KEY` and never copies or prints the key. No routine plan approval is needed for structured task plans.

## Prerequisites

- Node.js 22.13+, Git, a running Docker engine, and the `node:22-bookworm` image.
- `.env` containing `LLM_API_KEY` for OpenRouter. The launcher overrides model settings, so other model entries in `.env` are ignored.
- Free space for a new generated workspace. Each start command creates a uniquely named directory under `workspaces/`. Preserve `runs/` and `workspaces/` to resume.
- Available free-model requests. OpenRouter's free variants are rate limited; the default run budget is 90 HTTP attempts, including retries and independent QA/review calls.

From the repository root, check the configuration without exposing the key:

```sh
bash validation/run-restaurant.sh --preflight
npm test
```

Start the complete autonomous workflow with one command:

```sh
bash validation/run-restaurant.sh
```

The CLI prints `Run logs: .../runs/<run-id>`. In another terminal, monitor task and model events:

```sh
tail -F "$(ls -td runs/*/ | head -n 1)events.jsonl"
```

For a deliberate resume check, wait until at least one `[task] ... completed` line appears, press Ctrl-C in the run terminal, then resume using the printed run ID:

```sh
bash validation/run-restaurant.sh --resume <run-id>
```

If the request budget is exhausted, the checkpoint and partial report remain intact. After free quota replenishes, raise the cumulative request limit explicitly and resume:

```sh
VALIDATION_MAX_REQUESTS=90 bash validation/run-restaurant.sh --resume <run-id>
```

This still enforces free models. The larger cumulative limit does not change OpenRouter's own free quota.

Inspect the final report and generated app:

```sh
cat runs/<run-id>/report.json
cat runs/<run-id>/backlog.json
node -p "require('./runs/<run-id>/checkpoint.json').workspace"
```

## Expected evidence

| Capability | Evidence |
| --- | --- |
| Plan and dependencies | `checkpoint.json` plan and `backlog.json` tasks with IDs and dependencies |
| Dependency-aware execution | `parallel_wave` events show ready tasks selected together only after dependencies merge; shared paths force a one-task wave |
| Specialist handoffs | Each task records `assignedRole`, `effectiveAgentId` and a structured `handoff` |
| Independent QA | Task `qaTestFiles` and `qaSummary`; `qa-integrity` and `test` checks pass before review |
| Validation and review | Task `checks` and `review` fields; final `validationResults` includes test, build and smoke |
| Automatic correction | A failed check/review followed by a higher task `attempts` value, if a failure occurs |
| Replanning | `replan` events and `replans` count, if a task is blocked or exhausts attempts |
| Git checkpoints | Completed tasks have commit hashes; use `git -C <workspace-from-checkpoint> log --oneline` |
| Isolated worktrees | `runs/<run-id>/worktrees/` and per-task logs under `tasks/`; `merge_start`/`merge_complete` events |
| Resume | Same run ID and checkpoint advances after `--resume`; completed tasks are not replayed |
| Usage and issues | `report.json` includes `elapsedMs`, `agentDurationMs`, `llmRequests`, `tokenConsumption`, `reportedCostUsd`, `retries`, `failures`, task statuses, checks and `unresolvedIssues` |

A successful run reports `status: "approved"`, every task `completed`, passing final test/build/smoke, and no unresolved issues. It creates a generated README and working application in the workspace. If the provider quota or budget interrupts a run, `status: "interrupted"` is an honest partial result. Correction and replanning are conditional paths; a clean live run cannot prove they occurred. The automated regression tests exercise those paths reproducibly.

`agentDurationMs` counts each agent's model calls and tool operations. Docker installation and verification time is included in `elapsedMs` and appears in check events, but is not attributed to an agent. The free-model launcher permits two independent tasks while limiting model requests to one at a time and pacing attempts. A plan without safe file ownership or shared contracts runs one task at a time.

## Observed first live attempt

Run `766b9941-b850-4a4b-956a-24fafaf41750` used the earlier MVP 4 workflow. It created a 10-task backlog and reached T1's second review. Docker installation succeeded; its first task test failed because the generated scaffold declared a test directory before files existed. The model then fixed the test, and task test passed. OpenRouter returned HTTP 429 during review; the harness retried and used the configured free fallback. The 45-request budget stopped the run before a task completed. Its partial report records 313,874 ms, 45 requests, 143,708 tokens, $0 reported cost, 5 retries and 10 model failures. This does not establish full application success. The validation PRD now requests four or five tasks, and the launcher has a larger budget for the specialist QA/review workflow. A complete MVP 5 live run remains to be measured.
