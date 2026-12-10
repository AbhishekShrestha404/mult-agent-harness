import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Harness } from '../src/harness.ts';
import { Workspace } from '../src/workspace.ts';
import type { Model, Role, Runner } from '../src/types.ts';
const plan = { summary: 'mock app', stack: 'node', tasks: ['four files'], acceptanceCriteria: ['passes'] };
const files = ['package.json', 'README.md', 'src/app.js', 'test/app.test.js'].map(path => ({ path, content: path }));
const runner: Runner = { async install() { return { name: 'install', ok: true, output: '' }; }, async check(name) { return { name, ok: true, output: '' }; } };
export async function benchmark(strategy: 'sequential' | 'batched', delayMs = 5) {
  const dir = await mkdtemp(join(tmpdir(), 'harness-benchmark-'));
  try {
    const ws = new Workspace(dir); await ws.initialize();
    const actions = strategy === 'sequential' ? files.map(file => ({ action: 'write', files: [file] })) : [{ action: 'batch', operations: files.map(file => ({ action: 'write', files: [file] })) }];
    const queue: Record<Role, unknown[]> = { planner: [plan], developer: [...actions, { action: 'done', summary: 'built' }], reviewer: [{ action: 'review', approved: true, feedback: [] }] };
    let requests = 0, tokens = 0, cost = 0, latency = 0, operations = 0, retries = 0, fallbacks = 0;
    const model: Model = { async complete(role) {
      const started = performance.now(); requests++;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      latency += performance.now() - started; tokens += 100; cost += 0.001;
      return JSON.stringify(queue[role].shift());
    } };
    const start = performance.now();
    const result = await new Harness(model, ws, runner, event => {
      if (event.type === 'tool' && event.action !== 'batch') operations++;
      if (event.type === 'model_retry') retries++;
      if (event.type === 'model_fallback') fallbacks++;
    }).run('build', async () => true);
    if (result.status !== 'approved') throw new Error('Benchmark scenario did not complete.');
    return { strategy, durationMs: Math.round(performance.now() - start), llmRequests: requests,
      averageRequestLatencyMs: Math.round(latency / requests), tokenConsumption: tokens, toolOperations: operations,
      retries, fallbacks, reportedApiCostUsd: Number(cost.toFixed(3)) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
if (process.argv[1]?.endsWith('compare.ts')) {
  const results = [await benchmark('sequential'), await benchmark('batched')];
  console.log(JSON.stringify(results, null, 2));
}
