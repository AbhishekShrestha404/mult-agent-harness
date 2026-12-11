# Full-stack Agent Harness

A small, provider-configurable CLI for greenfield full-stack web apps. The harness itself contains no restaurant-specific business logic. A restaurant menu manager is a suggested first application, not a prebuilt app.

## Workflow

1. Planner creates a structured backlog with task IDs, descriptions, dependencies, acceptance criteria, assigned role and priority.
2. The scheduler selects the highest priority ready task after its dependencies complete. Structured plans run without routine approval. Legacy string-task plans retain their approval step.
3. The assigned Frontend Developer, Backend Developer, Database Engineer or generic Developer works on one task using bounded file tools. The Planner may also assign independent QA or review-only tasks. Unsupported specialist categories route to the generic Developer when that agent supports them.
4. An independent QA Engineer receives the task's acceptance criteria and a structured developer handoff, creates automated tests, and reports findings. Findings return to the assigned developer. The harness protects QA test files and the npm test script from subsequent agent edits.
5. The harness installs dependencies and runs QA integrity and task tests in Docker. An unchanged dependency manifest reuses a successful install. A read-only Code Reviewer checks the task and actual results. Failed checks or review return to the developer, then bounded automatic replanning.
6. Successfully reviewed tasks receive a local Git commit and unblock dependents. After all tasks complete, the harness validates required files and runs install, test, build and smoke checks in Docker, followed by a final review.
7. Completed and unresolved task states, checks, token use and reported cost appear in the final report.

The [agent registry](src/agents.ts) defines IDs, roles, prompts, tool permissions, supported task categories, model settings and limits. Registering another agent does not require changing the scheduler. Agents share the generated workspace and compact task handoffs, not complete conversation histories. Handoffs record the objective, project context, dependencies, modified files, API and database contracts, validation results and outstanding issues; they persist in the backlog and checkpoint. Task execution remains sequential. The orchestration logic is deterministic TypeScript. A single model may serve all agents or each agent can use a separate model on the same API endpoint.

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
| `HARNESS_MAX_AGENT_ITERATIONS` | Global agent iteration limit | Implementation/QA/review `28`, planner `3` |
| `<AGENT>_MAX_ITERATIONS` | Per-agent iteration limit | Global setting |
| `<AGENT>_MAX_TOKENS` | Per-agent reported token budget across resumes | Unlimited |
| `<AGENT>_MAX_DURATION_SECONDS` | Per-agent cumulative model and tool time across resumes | Unlimited |
| `TASK_MAX_ATTEMPTS` | Development/review attempts per task | `3` |
| `TASK_MAX_REPLANS` | Automatic backlog replans | `2` |

Budget use is saved with the checkpoint. Increase a limit before resuming a run that exhausted it. Token and cost limits depend on provider usage metadata; an unreported cost cannot enforce the cost limit. Per-agent budgets are checked before a model call; a call may finish after crossing its duration or token limit.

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

The generated app is saved in the workspace. Read its generated README and review the source before running it on your host. The harness does not deploy the app or start an externally exposed service. It writes `runs/<uuid>/events.jsonl`, `checkpoint.json`, `backlog.json`, and, after completion, `result.json` and `report.json` outside the app folder. An interrupted structured run also writes a partial `report.json`. The report includes total and per-agent model and tool duration, LLM attempts, reported tokens and cost, retries, model failures, task status, QA results, handoffs, validation results and unresolved issues. The startup event records effective model names and settings without the API key. Task events show status and completed count; a console heartbeat shows the active model and elapsed time every 15 seconds. Private reasoning is never printed. Provider cost metadata may be absent.

## Resume an interrupted run

Find the run ID in the printed `Run logs` path, then run:

```sh
npm start -- --resume <run-id>
```

Use `--yes` on resume only if a legacy plan is awaiting approval and you intend to approve it. Resume reads the original requirement, workspace path, network permission, plan, backlog, task stage, handoffs, QA test protections, completed checks and agent messages from `checkpoint.json`. It does not require an empty workspace or replay completed tasks. Earlier checkpoints lacking the QA flag continue through their legacy workflow. Keep the generated workspace and run directory together. A command interrupted while executing a tool or check may run that operation again; file writes use the same content and are safe to repeat. Git commits are idempotent when there are no new changes. Keep run logs private because checkpoints contain prompts and generated code.

### Task states and Git checkpoints

The backlog uses `pending`, `ready`, `in_progress`, `testing`, `in_review`, `completed`, `failed` and `blocked`. Tasks run sequentially; the scheduler is a separate deterministic function so a future executor can select multiple ready tasks. A completed dependency unlocks its dependents. A failed or blocked task triggers replanning, which may add prerequisite tasks but must retain completed tasks. Replanning and correction have fixed limits; unresolved work is reported as `needs-attention`.

Git commits are made inside the generated workspace after each approved task, with hooks and signing disabled. The harness excludes common dependency, build and secret paths from staging. The final report contains commit IDs. Git must be available on the host. Git checkpoints record successful task states; they do not replace `checkpoint.json` for resuming an active task.

## Source layout

- `src/cli.ts`: command line, task progress, reports and event logging
- `src/harness.ts`: task execution, agent loops, correction and verification gates
- `src/agents.ts`: extensible agent registry, permissions and specialist prompts
- `src/tasks.ts`: backlog validation, dependency scheduler and Git checkpoints
- `src/prompts.ts`: role-specific instructions
- `src/model.ts`: configurable model API adapter
- `src/checkpoint.ts`: durable execution state
- `benchmark/compare.ts`: mocked sequential-versus-batched benchmark
- `src/workspace.ts`: workspace-scoped file tools
- `src/runner.ts`: restricted Docker command execution
- `src/types.ts`: message and tool contracts
- `test/harness.test.ts`: mock-model/mock-runner tests and workspace path tests
- `test/agents.test.ts`: specialist routing, QA, handoffs, permissions and recovery tests

## Boundaries and limitations

- Only fresh Node/npm projects are supported; React/Vite/Express/SQLite is the proposed default, not mandatory. PostgreSQL, multi-container applications and other runtimes need additional execution support.
- Agents can read/write only the generated workspace using scoped tools. QA can write test files only; reviewers cannot write or execute commands. Docker receives only the generated workspace mount, not the host home, Docker socket or LLM keys. Test/build/smoke execute application-provided npm scripts, so those scripts are untrusted code. Docker isolation is defense in depth, not a hardened hostile-code sandbox. Use a disposable VM for untrusted requirements/dependencies. Network-enabled installation allows dependencies to contact external hosts; `--ignore-scripts` limits lifecycle scripts but does not eliminate supply-chain risk. Do not mount or place secrets in the generated workspace.
- Recent action summaries and bounded tool output reduce repeated context. The initial requirement and plan remain in the agent context, and full state remains in the checkpoint. Summaries may omit details of older actions; the agent can reread files when needed.
- Token and currency budgets use provider reports and may lag until a request completes. Set a provider-side spend cap for strict billing control.
- QA creates separate tests and file hashes protect them after creation, but a passing generated test cannot guarantee full correctness or detect every semantic test bypass. The reviewer is an additional check, not a substitute for human review.
- New CLI runs require QA-created tests and task-level npm test checks before approval. A review-only task may inspect prior checks without editing application code. Final test/build/smoke checks run after the backlog completes. Parallel task execution is not supported yet.
- No database-backed state, visual browser QA, deployment or dashboard yet.
- Automated tests use mock models, HTTP responses and runners. A live model API and Docker run are not part of the test suite.

## Reproducible benchmark

Run `node --experimental-strip-types benchmark/compare.ts`. Both strategies perform the same four file writes with a mocked model that waits 5 ms and reports 100 tokens and $0.001 per request. One measured run:

| Strategy | Duration | LLM requests | Avg. request latency | Tokens | Tool operations | Retries | Fallbacks | Reported cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Sequential | 48 ms | 7 | 6 ms | 700 | 4 | 0 | 0 | $0.007 |
| Batched | 28 ms | 4 | 6 ms | 400 | 4 | 0 | 0 | $0.004 |

The mock holds provider latency and work constant; measured duration varies by machine. Real token use and cost depend on model output, and batching can produce larger individual responses.

## Next milestone

Run a live vertical slice with the specialist workflow and measure task sizing, useful QA tests, correction attempts, Git checkpoints, resume behavior and provider cost. Then consider parallel task execution and visual browser QA before expanding to larger projects.
