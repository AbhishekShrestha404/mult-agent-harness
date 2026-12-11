import { parseArgs } from 'node:util';
import { resolve, basename } from 'node:path';
import { mkdirSync, appendFileSync, writeFileSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { CompatibleModel, modelConfig } from './model.ts';
import { Workspace } from './workspace.ts';
import { DockerRunner } from './runner.ts';
import { Harness } from './harness.ts';
import { CheckpointStore } from './checkpoint.ts';
import { AgentRegistry } from './agents.ts';

async function main() {
  const { values } = parseArgs({ options: {
    task: { type: 'string' }, workspace: { type: 'string' }, resume: { type: 'string' },
    'allow-network': { type: 'boolean' }, yes: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help || (!values.resume && (!values.task || !values.workspace)) || (values.resume && (values.task || values.workspace || values['allow-network']))) {
    console.log('Usage: npm start -- --task "Build an app" --workspace ./workspaces/my-app --allow-network [--yes]\n       npm start -- --resume <run-id> [--yes]');
    process.exitCode = values.help ? 0 : 2; return;
  }
  const config = modelConfig();
  const registry = new AgentRegistry(undefined, config);
  if (process.getuid?.() === 0) throw new Error('Run the harness as a regular non-root user.');
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) throw new Error('A running Docker engine is required.');
  if (spawnSync('docker', ['image', 'inspect', 'node:22-bookworm'], { stdio: 'ignore' }).status !== 0) throw new Error('Run docker pull node:22-bookworm first.');
  const runId = values.resume || randomUUID();
  if (basename(runId) !== runId || !/^[a-f0-9-]{36}$/i.test(runId)) throw new Error('Resume requires a valid run ID.');
  const logDir = resolve('runs', runId);
  const store = new CheckpointStore(logDir);
  const checkpoint = values.resume ? await store.load() : undefined;
  const ws = new Workspace(checkpoint?.workspace || values.workspace!);
  if (checkpoint) {
    if (realpathSync(ws.root) !== ws.root) throw new Error('Checkpoint workspace path changed.');
  } else await ws.initialize();
  if (logDir === ws.root || logDir.startsWith(`${ws.root}/`)) throw new Error('Workspace must not contain the harness runs directory.');
  if (!checkpoint) mkdirSync(logDir, { recursive: false, mode: 0o700 });
  const emit = (event: Record<string, unknown>) => {
    appendFileSync(resolve(logDir, 'events.jsonl'), JSON.stringify({ time: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 });
    if (event.type === 'tool') console.log(`[${event.role}] ${event.action} ${event.ok ? 'OK' : 'FAILED'}`);
    else if (event.type === 'check') console.log(`[check] ${event.name}: ${event.ok ? 'PASS' : 'FAIL'}`);
    else if (event.type === 'progress') console.log(`[progress] ${event.role}: ${event.operation} (round ${event.round})`);
    else if (event.type === 'task') console.log(`[task] ${event.taskId}: ${event.status}${event.completed !== undefined ? ` (${event.completed}/${event.total} completed)` : ''}`);
    else if (event.type !== 'plan') console.log(`[${event.type}] ${JSON.stringify(event).slice(0, 1000)}`);
  };
  emit({ type: 'model_config', models: config.models, fallbacks: config.fallbacks, settings: config.roles, freeOnly: config.freeOnly });
  for (const [role, model] of Object.entries(config.models)) {
    if (model === 'openrouter/free') emit({ type: 'model_warning', role, model, message: 'Free router may select a different underlying model on each request. Set an explicit model ID for stable selection.' });
  }
  console.log(`Workspace: ${ws.root}\nRun logs: ${logDir}`);
  const allowNetwork = checkpoint?.allowNetwork ?? !!values['allow-network'];
  const limit = (name: string) => { const raw = process.env[name]; if (!raw) return undefined; const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0 || (name !== 'HARNESS_MAX_COST_USD' && !Number.isSafeInteger(n))) throw new Error(`${name} must be a positive ${name === 'HARNESS_MAX_COST_USD' ? 'number' : 'integer'}.`);
    return n; };
  const globalIterations = limit('HARNESS_MAX_AGENT_ITERATIONS');
  const iterations = Object.fromEntries(registry.ids().map(id => [id, limit(`${id.toUpperCase()}_MAX_ITERATIONS`) || globalIterations]));
  const limits = { durationMs: (limit('HARNESS_MAX_DURATION_SECONDS') || 0) * 1000 || undefined,
    requests: limit('HARNESS_MAX_LLM_REQUESTS'), tokens: limit('HARNESS_MAX_TOKENS'), cost: limit('HARNESS_MAX_COST_USD'),
    iterations, validateFiles: true, requireQA: true, maxReplans: limit('TASK_MAX_REPLANS') ?? 2 };
  let harness: Harness;
  let current = { role: 'harness', model: '', operation: 'starting', started: Date.now() };
  const observed = (event: Record<string, unknown>) => {
    emit(event); harness?.onModelEvent(event);
    if (event.type === 'model_request') current = { role: String(event.role), model: String(event.model), operation: 'model request', started: Date.now() };
    if (event.type === 'progress' && event.operation !== 'model') current = { role: String(event.role), model: '', operation: String(event.operation), started: Date.now() };
  };
  harness = new Harness(new CompatibleModel(config, observed), ws, new DockerRunner(ws.root, allowNetwork), observed, limit('TASK_MAX_ATTEMPTS') || 3, 28, store, allowNetwork, limits, undefined, registry);
  const heartbeat = setInterval(() => console.log(`[active] ${current.role} ${current.model} ${current.operation}; ${Math.round((Date.now() - current.started) / 1000)}s elapsed`), 15_000);
  let result: Record<string, unknown>;
  try { result = await harness.run(checkpoint?.requirement || values.task!, async plan => {
    console.log('\nProposed plan:\n' + JSON.stringify(plan, null, 2));
    if (values.yes) return true;
    if (!process.stdin.isTTY) throw new Error('Interactive approval requires a terminal; use --yes to explicitly bypass it.');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return /^y(?:es)?$/i.test((await rl.question('Approve this plan? [y/N] ')).trim()); }
    finally { rl.close(); }
  }, checkpoint); } catch (error) {
    try {
      const partial = await store.load();
      if (partial.backlog) writeFileSync(resolve(logDir, 'report.json'), JSON.stringify({ status: 'interrupted',
        tasks: partial.backlog, checks: partial.checks, metrics: partial.metrics, elapsedMs: partial.elapsedMs,
        agentDurationMs: partial.metrics?.agentDurationMs, llmRequests: partial.metrics?.requests,
        tokenConsumption: partial.metrics?.tokens, reportedCostUsd: partial.metrics?.costKnown ? partial.metrics.cost : null,
        retries: partial.metrics?.retries, failures: partial.metrics?.failures,
        validationResults: partial.checks.filter(c => ['test', 'build', 'smoke'].includes(c.name)),
        unresolvedIssues: partial.backlog.filter(t => t.status !== 'completed').map(t => `${t.id}: ${t.issue || t.status}`),
        error: error instanceof Error ? error.message : String(error) }, null, 2), { mode: 0o600 });
    } catch { /* Preserve the original execution error. */ }
    throw error;
  } finally { clearInterval(heartbeat); }
  writeFileSync(resolve(logDir, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  if (result.tasks) writeFileSync(resolve(logDir, 'report.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(`\nResult: ${result.status}. Workspace: ${ws.root}`);
  if (result.status === 'needs-attention') process.exitCode = 1;
}
main().catch(err => { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1; });
