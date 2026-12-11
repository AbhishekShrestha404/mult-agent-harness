# Full-stack Agent Harness

A small, provider-configurable CLI for greenfield full-stack web apps. The harness itself contains no restaurant-specific business logic. A restaurant menu manager is a suggested first application, not a prebuilt app.

## Workflow

1. Planner creates a structured backlog with task IDs, descriptions, dependencies, acceptance criteria, assigned role and priority.
2. The scheduler selects ready tasks by priority after their dependencies complete. Independent tasks with nonoverlapping file ownership and shared contracts can run concurrently in separate Git worktrees. Structured plans run without routine approval. Legacy string-task plans retain their approval step.
3. The assigned Frontend Developer, Backend Developer, Database Engineer or generic Developer works on one task using bounded file tools. The Planner may also assign independent QA or review-only tasks. Unsupported specialist categories route to the generic Developer when that agent supports them.
4. An independent QA Engineer receives the task's acceptance criteria and a structured developer handoff, creates automated tests, and reports findings. Findings return to the assigned developer. The harness protects QA test files and the npm test script from subsequent agent edits.
5. The harness installs dependencies and runs QA integrity and task tests in Docker. An unchanged dependency manifest reuses a successful install. A read-only Code Reviewer checks the task and actual results. Failed checks or review return to the developer, then bounded automatic replanning.
6. Successfully reviewed tasks receive a worktree Git commit. The harness merges them in priority order, runs integration tests, and marks each task complete only after a successful merge. A failed integration rolls back and retries that task on the latest integrated commit. Completed tasks unblock dependents. After all tasks complete, the harness validates required files and runs install, test, build and smoke checks in Docker, followed by a final review.
7. Completed and unresolved task states, checks, token use and reported cost appear in the final report.

The [agent registry](src/agents.ts) defines IDs, roles, prompts, tool permissions, supported task categories, model settings and limits. Registering another agent does not require changing the scheduler. Agents receive compact task handoffs rather than complete conversation histories. Handoffs record the objective, project context, dependencies, modified files, API and database contracts, validation results and outstanding issues; they persist in the backlog and checkpoint. The orchestration logic is deterministic TypeScript. A single model may serve all agents or each agent can use a separate model on the same API endpoint.

## Requirements

- Node.js 22.13+ (built-in experimental TypeScript stripping; no harness npm dependencies)
- Local Docker engine, running under a regular non-root user, and `node:22-bookworm` image
- A model endpoint implementing a Chat Completions-compatible API and model credentials

```sh
docker pull node:22-bookworm
npm test
export LLM_BASE_URL='https://your-provider.example/v1'
export LLM_API_KEY='your-api-key'
export LLM_MODEL='your-model-id'
```

The URLs and values above are placeholders: replace them with your provider's actual settings. Do not commit keys. Alternatively copy `.env.example` to `.env`, fill it in, and use `node --env-file=.env --experimental-strip-types src/cli.ts` instead of `npm start --`.

### Model configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `LLM_BASE_URL` | Chat Completions API base URL | Required |
| `LLM_API_KEY` | API key | Required |
| `LLM_MODEL` | Shared primary model | Required unless every agent has an override |
| `<AGENT>_MODEL` | Primary model for one agent | Existing `DEVELOPER_MODEL` or `REVIEWER_MODEL` for corresponding specialists, then `LLM_MODEL` |
| `<AGENT>_FALLBACK_MODELS` | Comma-separated fallback model IDs for one agent, in order | Existing Developer/Reviewer fallbacks for corresponding specialists, otherwise none |
| `LLM_TIMEOUT_SECONDS` | Timeout for each model request | `300` |
| `LLM_MAX_RETRY_ATTEMPTS` | Attempts per model, including the initial request | `3` |
| `LLM_CONNECTION_TIMEOUT_SECONDS` | Time allowed to establish a response | `30` |
| `LLM_FIRST_TOKEN_TIMEOUT_SECONDS` | Time for the first streaming chunk | `90` |
| `LLM_MAX_OUTPUT_TOKENS` | Maximum generated tokens per response | Provider default |
| `LLM_REASONING_EFFORT` | Optional `none`, `minimal`, `low`, `medium`, or `high` | Omitted |
| `LLM_STREAM` | Request Chat Completions streaming | `false` |
| `LLM_MIN_REQUEST_INTERVAL_MS` | Minimum spacing between HTTP attempts | `0` |
| `LLM_FREE_ONLY` | Require OpenRouter and explicit `:free` primary/fallback IDs | `false` |

`<AGENT>` may be `PLANNER`, `DEVELOPER`, `FRONTEND_DEVELOPER`, `BACKEND_DEVELOPER`, `DATABASE_ENGINEER`, `QA_ENGINEER`, `CODE_REVIEWER`, or legacy `REVIEWER`. Each may override `TIMEOUT_SECONDS`, `CONNECTION_TIMEOUT_SECONDS`, `FIRST_TOKEN_TIMEOUT_SECONDS`, `MAX_RETRY_ATTEMPTS`, `MAX_OUTPUT_TOKENS`, `REASONING_EFFORT`, and `STREAM`. For example, `BACKEND_DEVELOPER_MAX_OUTPUT_TOKENS` and `QA_ENGINEER_TIMEOUT_SECONDS`. The complete list is in [.env.example](.env.example). Optional output and reasoning parameters are dropped and retried once if a provider reports them unsupported. Streaming falls back to JSON parsing when a compatible endpoint returns JSON.

For a reproducible free-model restaurant validation, use [validation/README.md](validation/README.md). Its launcher reads the key from `.env`, pins `:free` model IDs, enforces `LLM_FREE_ONLY=true`, and supplies the restaurant PRD. No paid fallback is configured.

| Budget | Meaning | Default |
| --- | --- | --- |
| `HARNESS_MAX_DURATION_SECONDS` | Cumulative active execution time across resumes | Unlimited |
| `HARNESS_MAX_LLM_REQUESTS` | Actual HTTP attempts, including retries (one call for mock models) | Unlimited |
| `HARNESS_MAX_TOKENS` | Reported token usage | Unlimited |
| `HARNESS_MAX_COST_USD` | Reported API cost | Unlimited |
| `HARNESS_MAX_CONCURRENT_TASKS` | Maximum ready tasks run together; `1` uses the original sequential executor | `2` |
| `HARNESS_MAX_CONCURRENT_MODEL_REQUESTS` | Shared cap on simultaneous worker HTTP requests | `2` |
| `HARNESS_MAX_CONCURRENT_DOCKER` | Shared cap on worker and integration containers | `2` |
| `HARNESS_DOCKER_CPUS` | CPUs allowed per container | `2` |
| `HARNESS_DOCKER_MEMORY_MB` | Memory allowed per container, at least 128 MB | `2048` |
| `HARNESS_MAX_AGENT_ITERATIONS` | Global agent iteration limit | Implementation/QA/review `28`, planner `3` |
| `<AGENT>_MAX_ITERATIONS` | Per-agent iteration limit | Global setting |
| `<AGENT>_MAX_TOKENS` | Per-agent reported token budget across resumes | Unlimited |
| `<AGENT>_MAX_DURATION_SECONDS` | Per-agent cumulative model and tool time across resumes | Unlimited |
| `TASK_MAX_ATTEMPTS` | Development/review attempts per task | `3` |
| `TASK_MAX_REPLANS` | Automatic backlog replans | `2` |

Budget use is saved with the checkpoint. Increase a limit before resuming a run that exhausted it. Parallel workers share the run's request, token, cost and duration budgets; request attempts are admitted one at a time against the shared counter. Token and cost limits depend on provider usage metadata; in-flight requests can exceed a limit before usage arrives, and an unreported cost cannot enforce the cost limit. Per-agent budgets are checked before a model call; a call may finish after crossing its duration or token limit. `LLM_MIN_REQUEST_INTERVAL_MS` applies across parallel worker requests. A provider `Retry-After` delays new worker requests through the shared gate.

Timeouts, network errors, HTTP 408/429/5xx, and empty responses retry with exponential delays of 1, 2, then 4 seconds (capped at 30 seconds). HTTP `Retry-After` on 429/503 extends that delay. Two consecutive timeouts stop attempts on an unhealthy model and use an explicitly configured fallback if present. HTTP 400/401/402/403 and other non-retryable responses fail immediately, including provider errors embedded in an HTTP 200 response. There is no automatic paid-model fallback. A failed run can be resumed after fixing credentials, payment or provider availability.

The 300-second timeout is **per HTTP attempt**, not per agent action or run. Previous elapsed times above 300 seconds could include a second attempt and backoff. The connection and overall deadlines now use wall-clock timers and abort the request; streaming also has a first-chunk deadline. A provider that ignores abort cannot extend the harness wait beyond a deadline.

For OpenRouter, `openrouter/free` can select different underlying models between calls. The event log records both the requested model and the model reported in each response. Set explicit model IDs for stable selection; use explicit `:free` IDs if you want to remain on free models. Check your provider's model names and pricing before adding fallbacks.

## First run

```sh
npm start -- \
  --task 'Build a restaurant menu manager: React frontend, Express API, SQLite persistence, CRUD for menu items, validation, tests, and a README.' \
  --workspace ./workspaces/restaurant-menu \
  --allow-network
```

Structured task plans run autonomously. Legacy plans containing string tasks still prompt for approval; `--yes` bypasses that legacy prompt. Use an empty directory for each new run. `--allow-network` explicitly permits dependency installation with internet access; the normal test/build/smoke commands still have no network. Dependency installation is a required final verification check, so omitting the flag prevents a successful run.

The generated app is saved in the workspace. Read its generated README and review the source before running it on your host. The harness does not deploy the app or start an externally exposed service. It writes `runs/<uuid>/events.jsonl`, `checkpoint.json`, `backlog.json`, and, after completion, `result.json` and `report.json` outside the app folder. Parallel runs also write `tasks/<task-id>/attempt-<n>/events.jsonl` and checkpoints, plus isolated worktrees under `worktrees/`. An interrupted structured run writes a partial `report.json`. The report includes total and per-agent model and tool duration, LLM attempts, reported tokens and cost, retries, model failures, task status and duration, QA results, handoffs, validation results, merge order/overhead and unresolved issues. The startup event records effective model names and settings without the API key. Task events show active work, dependency IDs, merge status and completed count; a console heartbeat shows active agents, models and elapsed time every 15 seconds. Private reasoning is never printed. Provider cost metadata may be absent.

## Resume an interrupted run

Find the run ID in the printed `Run logs` path, then run:

```sh
npm start -- --resume <run-id>
```

Use `--yes` on resume only if a legacy plan is awaiting approval and you intend to approve it. Resume reads the original requirement, workspace path, network permission, plan, backlog, task stage, handoffs, QA test protections, completed checks, worktree leases and agent messages from `checkpoint.json` and per-task checkpoints. It does not require an empty workspace or replay completed merges. A run lock rejects a second active process and recovers a lock from a dead process; Docker containers labeled with that run ID are stopped before resuming. Missing or mismatched worktrees are reported rather than silently rebuilt from incomplete files. Earlier checkpoints lacking the QA or parallel flag continue through their legacy workflow. Keep the generated workspace and run directory together. A command interrupted while executing a tool or check may run that operation again; file writes use the same content and are safe to repeat. Git commits and merges are checked for prior completion. Keep run logs private because checkpoints contain prompts and generated code.

### Task states and Git checkpoints

The backlog uses `pending`, `ready`, `in_progress`, `testing`, `in_review`, `completed`, `failed` and `blocked`. The planner supplies shared API, database, type, directory and integration contracts and each task's `ownedPaths` (exact relative files or directory prefixes ending in `/`). The scheduler checks dependency cycles, chooses ready tasks by priority and ID, and runs only tasks with nonoverlapping ownership together. Plans without contracts or ownership run one task at a time. Agents may write only their task's owned paths and task-specific QA test directory in parallel mode. A completed merge unlocks dependents. A failed or blocked task triggers bounded retries and replanning, which must retain completed tasks. Unresolved work is reported as `needs-attention`.

Sequential task commits are made inside the generated workspace. Parallel tasks branch from a known integrated commit, run in worktrees under the private run directory, and are merged into the generated workspace after task validation. The harness checks file ownership before merging, runs install and npm test after a tentative merge, and rolls back a failed integration. A conflict affecting owned files sends the task back to its assigned developer on the latest integrated commit; other conflicts remain unresolved. Hooks and signing are disabled. Common dependency, build and secret paths are excluded from staging. The final report contains task and integration commit IDs. Git must be available on the host. Git checkpoints do not replace JSON checkpoints for resuming an active task.

## Source layout

- `src/cli.ts`: command line, task progress, reports and event logging
- `src/harness.ts`: task execution, agent loops, correction and verification gates
- `src/agents.ts`: extensible agent registry, permissions and specialist prompts
- `src/tasks.ts`: backlog validation, dependency scheduler and Git checkpoints
- `src/parallel.ts`: worktree leases, integration, rollback and resume recovery
- `src/concurrency.ts`: shared model and Docker backpressure
- `src/prompts.ts`: role-specific instructions
- `src/model.ts`: configurable model API adapter
- `src/checkpoint.ts`: durable execution state
- `benchmark/compare.ts`: mocked sequential-versus-batched benchmark
- `src/workspace.ts`: workspace-scoped file tools
- `src/runner.ts`: restricted Docker command execution
- `src/types.ts`: message and tool contracts
- `test/harness.test.ts`: mock-model/mock-runner tests and workspace path tests
- `test/agents.test.ts`: specialist routing, QA, handoffs, permissions and recovery tests
- `test/parallel.test.ts`: worktree isolation, parallel scheduling, merge rollback and resume tests
- `benchmark/parallel.ts`: mocked-provider sequential/parallel comparison

## Boundaries and limitations

- Only fresh Node/npm projects are supported; React/Vite/Express/SQLite is the proposed default, not mandatory. PostgreSQL, multi-container applications and other runtimes need additional execution support.
- Agents can read/write only the generated workspace using scoped tools. QA can write test files only; reviewers cannot write or execute commands. Docker receives only the generated workspace mount, not the host home, Docker socket or LLM keys. Test/build/smoke execute application-provided npm scripts, so those scripts are untrusted code. Docker isolation is defense in depth, not a hardened hostile-code sandbox. Use a disposable VM for untrusted requirements/dependencies. Network-enabled installation allows dependencies to contact external hosts; `--ignore-scripts` limits lifecycle scripts but does not eliminate supply-chain risk. Do not mount or place secrets in the generated workspace.
- Recent action summaries and bounded tool output reduce repeated context. The initial requirement and plan remain in the agent context, and full state remains in the checkpoint. Summaries may omit details of older actions; the agent can reread files when needed.
- Token and currency budgets use provider reports and may lag until a request completes. Set a provider-side spend cap for strict billing control.
- QA creates separate tests and file hashes protect them after creation, but a passing generated test cannot guarantee full correctness or detect every semantic test bypass. The reviewer is an additional check, not a substitute for human review.
- New CLI runs require QA-created tests and task-level npm test checks before approval. A review-only task may inspect prior checks without editing application code. Final test/build/smoke checks run after the backlog completes. Parallel planning depends on accurate `ownedPaths` and contracts; the harness checks path overlap and merge results but cannot prove semantic contract compatibility. A missing worktree with uncommitted changes cannot be reconstructed automatically.
- No database-backed state, visual browser QA, deployment or dashboard yet.
- Automated tests use mock models, HTTP responses and runners. A live model API and Docker run are not part of the test suite.

## Reproducible benchmark

Run `node --experimental-strip-types benchmark/compare.ts`. Both strategies perform the same four file writes with a mocked model that waits 5 ms and reports 100 tokens and $0.001 per request. One measured run:

| Strategy | Duration | LLM requests | Avg. request latency | Tokens | Tool operations | Retries | Fallbacks | Reported cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Sequential | 48 ms | 7 | 6 ms | 700 | 4 | 0 | 0 | $0.007 |
| Batched | 28 ms | 4 | 6 ms | 400 | 4 | 0 | 0 | $0.004 |

The mock holds provider latency and work constant; measured duration varies by machine. Real token use and cost depend on model output, and batching can produce larger individual responses.

Run `npm run benchmark:parallel` to compare the actual sequential and parallel harness paths using mocked model responses, mocked Docker checks and real local Git worktrees/merges. Set `BENCHMARK_PROVIDER_LATENCY_MS=500` to model a slower provider. Measurements on this machine:

| Mock latency | Strategy | Duration | LLM requests | Tokens | Tool operations | Merge overhead | Task success | Reported cost |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 ms | Sequential | 2,959 ms | 22 | 2,200 | 8 | 0 ms | 100% | $0.022 |
| 100 ms | Parallel | 5,501 ms | 22 | 2,200 | 8 | 870 ms | 100% | $0.022 |
| 500 ms | Sequential | 11,838 ms | 22 | 2,200 | 8 | 0 ms | 100% | $0.022 |
| 500 ms | Parallel | 9,636 ms | 22 | 2,200 | 8 | 934 ms | 100% | $0.022 |

At low model latency, worktree and integration overhead outweigh concurrency. At higher latency, independent task calls overlap and reduce wall time. Average measured request latency was about 101 ms and 501 ms respectively. No live provider, Docker or real application was used in this benchmark.

## Next milestone

Run a live vertical slice with the parallel specialist workflow and measure task sizing, useful QA tests, correction attempts, merge overhead, resume behavior and provider cost. Then consider visual browser QA before expanding to larger projects.
