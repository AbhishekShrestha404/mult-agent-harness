import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRegistry } from '../src/agents.ts';
import { Harness } from '../src/harness.ts';
import { ParallelExecutor } from '../src/parallel.ts';
import { Workspace } from '../src/workspace.ts';
import { CheckpointStore } from '../src/checkpoint.ts';
import type { EventSink, Model, Runner } from '../src/types.ts';

const latencyMs = Number(process.env.BENCHMARK_PROVIDER_LATENCY_MS || 100);
if (!Number.isSafeInteger(latencyMs) || latencyMs < 0) throw new Error('BENCHMARK_PROVIDER_LATENCY_MS must be a nonnegative integer.');
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const tasks = [
  { id: 'S', title: 'Scaffold', description: 'Set scripts', dependencies: [], acceptanceCriteria: ['Scripts work'], assignedRole: 'developer', category: 'general', priority: 5, ownedPaths: ['package.json','README.md','test/S/'] },
  { id: 'F', title: 'Frontend', description: 'Add UI', dependencies: ['S'], acceptanceCriteria: ['UI works'], assignedRole: 'frontend_developer', category: 'frontend', priority: 4, ownedPaths: ['src/frontend/','test/F/'] },
  { id: 'B', title: 'Backend', description: 'Add API', dependencies: ['S'], acceptanceCriteria: ['API works'], assignedRole: 'backend_developer', category: 'backend', priority: 3, ownedPaths: ['src/backend/','test/B/'] },
  { id: 'D', title: 'Database', description: 'Add schema', dependencies: ['S'], acceptanceCriteria: ['Schema works'], assignedRole: 'database_engineer', category: 'database', priority: 2, ownedPaths: ['src/database/','test/D/'] },
];
const plan = { summary: 'benchmark app', stack: 'Node', tasks, acceptanceCriteria: ['all modules work'],
  contracts: { api: ['GET /api -> JSON'], database: ['items(id integer primary key)'], types: [],
    directories: ['src/frontend, src/backend, src/database'], integration: ['npm test runs all suites'] } };
function answer(role: string, messages: { role: string; content: string }[]) {
  if (role === 'planner') return JSON.stringify(plan);
  if (role === 'reviewer' || role === 'code_reviewer') return JSON.stringify({ action: 'review', approved: true, feedback: [] });
  const context = JSON.parse(messages[1].content);
  const id: string = context.task.id;
  if (messages.length > 2) return JSON.stringify({ action: 'done', summary: `${id} done`, issues: [] });
  if (role === 'qa_engineer') {
    const content = id === 'S' ?
      "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; test('scripts', () => assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).scripts.test, 'node --test test/'));" :
      `import { test } from 'node:test'; import assert from 'node:assert/strict'; import { value } from '../../src/${id === 'F' ? 'frontend/ui' : id === 'B' ? 'backend/api' : 'database/schema'}.js'; test('${id}', () => assert.equal(value, '${id}'));`;
    return JSON.stringify({ action: 'write', files: [{ path: `test/${id}/behavior.test.js`, content }] });
  }
  const files = id === 'S' ? [
    { path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test test/', build: 'node --version', smoke: 'node --version' } }) },
    { path: 'README.md', content: '# Benchmark app\n' },
  ] : [{ path: id === 'F' ? 'src/frontend/ui.js' : id === 'B' ? 'src/backend/api.js' : 'src/database/schema.js', content: `export const value = '${id}';\n` }];
  return JSON.stringify({ action: 'write', files });
}
function mockedModel(emit: EventSink): Model {
  return { async complete(role, messages) {
    const started = Date.now(); await wait(latencyMs);
    const result = answer(role, messages);
    emit({ type: 'model_response', role, requestedModel: 'mock', elapsedMs: Date.now() - started,
      usage: { prompt_tokens: 70, completion_tokens: 30, total_tokens: 100 }, cost: 0.001 });
    return result;
  } };
}
const mockRunner: Runner = { async install() { await wait(2); return { name: 'install', ok: true, output: '' }; },
  async check(name) { await wait(2); return { name, ok: true, output: '' }; } };
async function measure(strategy: 'sequential' | 'parallel') {
  const root = await mkdtemp(join(tmpdir(), `harness-benchmark-${strategy}-`));
  const ws = new Workspace(join(root, 'app'));
  const runDir = join(root, 'runs', '11111111-1111-4111-8111-111111111111');
  try {
    await ws.initialize(); await mkdir(runDir, { recursive: true });
    const events: Record<string, any>[] = []; let harness: Harness;
    const emit: EventSink = event => { events.push(event); harness?.onModelEvent(event); };
    const registry = new AgentRegistry();
    const parallel = strategy === 'parallel' ? new ParallelExecutor({ maxTasks: 3, maxModels: 3, maxDocker: 3,
      minRequestIntervalMs: 0, maxTaskAttempts: 2, allowNetwork: true, runDir, workspace: ws.root,
      maxRounds: 2, maxSteps: 10, workerLimits: { requireQA: true }, registry,
      createModel: (_taskId, sink) => mockedModel(sink), createRunner: () => mockRunner }) : undefined;
    harness = new Harness(mockedModel(emit), ws, mockRunner, emit, 2, 10, new CheckpointStore(runDir), true,
      { requireQA: true, validateFiles: true, maxReplans: 0, parallel }, undefined, registry);
    const started = performance.now();
    const result = await harness.run('build benchmark app', async () => true) as any;
    const responses = events.filter(event => event.type === 'model_response' && event.usage);
    return { strategy, durationMs: Math.round(performance.now() - started), llmRequests: result.llmRequests,
      averageRequestLatencyMs: Math.round(responses.reduce((sum, event) => sum + event.elapsedMs, 0) / responses.length),
      tokenConsumption: result.tokenConsumption, toolOperations: result.metrics.toolOperations,
      mergeOverheadMs: result.parallel?.mergeOverheadMs || 0,
      taskSuccessRate: result.tasks.filter((task: { status: string }) => task.status === 'completed').length / result.tasks.length,
      reportedApiCostUsd: result.reportedCostUsd };
  } finally { await rm(root, { recursive: true, force: true }); }
}
console.log(JSON.stringify({ providerLatencyMs: latencyMs, results: [await measure('sequential'), await measure('parallel')] }, null, 2));
