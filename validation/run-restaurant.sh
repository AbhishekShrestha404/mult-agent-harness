#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -f .env ]]; then
  echo 'Create .env from .env.example and set LLM_API_KEY to an OpenRouter key.' >&2
  exit 2
fi
mode="${1:-start}"
settings=(
  LLM_BASE_URL=https://openrouter.ai/api/v1
  LLM_FREE_ONLY=true
  LLM_MODEL=meta/muse-ember-1.1:free
  PLANNER_MODEL=nvidia/nemotron-3-ultra-550b-a55b:free
  PLANNER_FALLBACK_MODELS=meta/muse-ember-1.1:free
  DEVELOPER_MODEL=meta/muse-ember-1.1:free
  DEVELOPER_FALLBACK_MODELS=recursive/flint-v1.1:free
  FRONTEND_DEVELOPER_MODEL=meta/muse-ember-1.1:free
  BACKEND_DEVELOPER_MODEL=meta/muse-ember-1.1:free
  DATABASE_ENGINEER_MODEL=meta/muse-ember-1.1:free
  QA_ENGINEER_MODEL=meta/muse-ember-1.1:free
  REVIEWER_MODEL=meta/muse-ember-1.1:free
  REVIEWER_FALLBACK_MODELS=nvidia/nemotron-3.5-lightning:free
  CODE_REVIEWER_MODEL=meta/muse-ember-1.1:free
  CODE_REVIEWER_FALLBACK_MODELS=nvidia/nemotron-3.5-lightning:free
  LLM_STREAM=true
  LLM_MIN_REQUEST_INTERVAL_MS=3500
  HARNESS_MAX_CONCURRENT_TASKS=2
  HARNESS_MAX_CONCURRENT_MODEL_REQUESTS=1
  HARNESS_MAX_CONCURRENT_DOCKER=2
  LLM_CONNECTION_TIMEOUT_SECONDS=20
  LLM_FIRST_TOKEN_TIMEOUT_SECONDS=60
  LLM_MAX_RETRY_ATTEMPTS=2
  PLANNER_TIMEOUT_SECONDS=180
  DEVELOPER_TIMEOUT_SECONDS=240
  REVIEWER_TIMEOUT_SECONDS=120
  PLANNER_MAX_OUTPUT_TOKENS=3500
  DEVELOPER_MAX_OUTPUT_TOKENS=12000
  REVIEWER_MAX_OUTPUT_TOKENS=3500
  HARNESS_MAX_DURATION_SECONDS=5400
  HARNESS_MAX_LLM_REQUESTS=${VALIDATION_MAX_REQUESTS:-90}
  HARNESS_MAX_TOKENS=500000
  HARNESS_MAX_COST_USD=0.01
  TASK_MAX_ATTEMPTS=2
  TASK_MAX_REPLANS=2
  DEVELOPER_MAX_ITERATIONS=12
  FRONTEND_DEVELOPER_MAX_ITERATIONS=12
  BACKEND_DEVELOPER_MAX_ITERATIONS=12
  DATABASE_ENGINEER_MAX_ITERATIONS=12
  QA_ENGINEER_MAX_ITERATIONS=8
  CODE_REVIEWER_MAX_ITERATIONS=4
  REVIEWER_MAX_ITERATIONS=4
)
if [[ "$mode" == --preflight ]]; then
  exec env "${settings[@]}" node --env-file=.env --input-type=module -e \
    "import {modelConfig} from './src/model.ts'; const c=modelConfig(); console.log(JSON.stringify({freeOnly:c.freeOnly,models:c.models,fallbacks:c.fallbacks,hasKey:!!c.apiKey},null,2));"
fi
if [[ "$mode" == --resume ]]; then
  if [[ $# -ne 2 ]]; then echo 'Usage: bash validation/run-restaurant.sh --resume <run-id>' >&2; exit 2; fi
  exec env "${settings[@]}" node --env-file=.env --experimental-strip-types src/cli.ts --resume "$2"
fi
if [[ $# -ne 0 ]]; then echo 'Usage: bash validation/run-restaurant.sh [--preflight|--resume <run-id>]' >&2; exit 2; fi
workspace="workspaces/restaurant-menu-e2e-$(date +%Y%m%d-%H%M%S)-$$"
exec env "${settings[@]}" node --env-file=.env --experimental-strip-types src/cli.ts \
  --task "$(cat validation/restaurant-menu.prd.md)" \
  --workspace "./$workspace" --allow-network
