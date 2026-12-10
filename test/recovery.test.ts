import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompatibleModel, modelConfig } from '../src/model.ts';
import { CheckpointStore } from '../src/checkpoint.ts';
import { Harness } from '../src/harness.ts';
import { Workspace } from '../src/workspace.ts';
import type { Role, Runner } from '../src/types.ts';
const config = () => modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'secret', LLM_MODEL: 'free/model', LLM_MAX_RETRY_ATTEMPTS: '3' });
const response = (status: number, content?: string) => new Response(content === undefined ? '' : JSON.stringify({ model: 'actual/model', choices: [{ message: { content } }], usage: { total_tokens: 12, cost: 0 } }), { status });
const messages = [{ role: 'user' as const, content: 'hello' }];
test('retries timeout, rate limits, server errors and empty responses with backoff', async () => {
  const events: Record<string, unknown>[] = []; const delays: number[] = [];
  const sequence = [new DOMException('timeout', 'TimeoutError'), response(429), response(503), response(200, '   '), response(200, 'done')];
  const cfg = config(); cfg.roles!.planner.maxAttempts = 5;
  const model = new CompatibleModel(cfg, e => events.push(e), (async () => {
    const next = sequence.shift(); if (next instanceof Error) throw next; return next!;
  }) as typeof fetch, async ms => { delays.push(ms); });
  assert.equal(await model.complete('planner', messages), 'done');
  assert.deepEqual(delays, [1000, 2000, 4000, 8000]);
  assert.equal(events.filter(e => e.type === 'model_retry').length, 4);
  assert.equal(events.find(e => e.type === 'model_response')?.responseModel, 'actual/model');
  assert.equal(events.find(e => e.type === 'model_response')?.cost, 0);
});
test('payment and authentication errors fail fast without fallback', async () => {
  for (const status of [400, 401, 402, 403]) {
    const cfg = config(); cfg.fallbacks.planner = ['paid/model'];
    let calls = 0;
    const model = new CompatibleModel(cfg, () => {}, (async () => { calls++; return response(status); }) as typeof fetch, async () => {});
    await assert.rejects(model.complete('planner', messages), new RegExp(`HTTP ${status}`));
    assert.equal(calls, 1);
  }
});
test('provider payment error inside HTTP 200 fails fast', async () => {
  const cfg = config(); cfg.fallbacks.planner = ['paid/model'];
  let calls = 0;
  const model = new CompatibleModel(cfg, () => {}, (async () => {
    calls++;
    return new Response(JSON.stringify({ error: { code: 402, message: 'Payment required' } }), { status: 200 });
  }) as typeof fetch, async () => {});
  await assert.rejects(model.complete('planner', messages), /provider_error_402/);
  assert.equal(calls, 1);
});
test('passes configured timeout to each request', async () => {
  const cfg = config(); cfg.roles!.planner.timeoutMs = 12_000;
  const model = new CompatibleModel(cfg, () => {}, (async (_url, init) => {
    assert.ok(init?.signal); assert.equal(init.signal?.aborted, false);
    return response(200, 'ok');
  }) as typeof fetch);
  assert.equal(await model.complete('planner', messages), 'ok');
});
test('uses only configured fallback after transient attempts fail', async () => {
  const cfg = config(); cfg.roles!.planner.maxAttempts = 2; cfg.fallbacks.planner = ['free/backup'];
  const requested: string[] = [];
  const model = new CompatibleModel(cfg, () => {}, (async (_url, init) => {
    const name = JSON.parse(String(init?.body)).model; requested.push(name);
    return name === 'free/backup' ? response(200, 'recovered') : response(503);
  }) as typeof fetch, async () => {});
  assert.equal(await model.complete('planner', messages), 'recovered');
  assert.deepEqual(requested, ['free/model', 'free/model', 'free/backup']);
});
test('validates timeout and retry configuration', () => {
  assert.equal(config().timeoutMs, 300_000);
  assert.throws(() => modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'secret', LLM_MODEL: 'x', LLM_TIMEOUT_SECONDS: '0' }));
});
test('resumes from saved conversation and workspace without replanning or rewriting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-resume-'));
  try {
    const ws = new Workspace(join(dir, 'app')); await ws.initialize();
    const store = new CheckpointStore(dir);
    const plan = { summary: 'app', stack: 'node', tasks: ['build'], acceptanceCriteria: ['works'] };
    const runner: Runner = { async install() { return { name: 'install', ok: true, output: '' }; }, async check(name) { return { name, ok: true, output: '' }; } };
    let developerCalls = 0;
    const first = { async complete(role: Role) {
      if (role === 'planner') return JSON.stringify(plan);
      developerCalls++;
      if (developerCalls === 1) return JSON.stringify({ action: 'write', files: [{ path: 'app.js', content: 'saved' }] });
      throw new Error('transient outage');
    } };
    await assert.rejects(new Harness(first, ws, runner, () => {}, 3, 28, store).run('build', async () => true), /outage/);
    const saved = await store.load();
    assert.equal(saved.stage, 'development'); assert.equal(saved.step, 1);
    assert.equal(await ws.read('app.js'), 'saved');
    const calls: Role[] = [];
    const resumed = { async complete(role: Role) { calls.push(role); return JSON.stringify(role === 'developer' ? { action: 'done', summary: 'done' } : { action: 'review', approved: true, feedback: [] }); } };
    const result = await new Harness(resumed, ws, runner, () => {}, 3, 28, store).run('build', async () => { throw new Error('should not reapprove'); }, saved);
    assert.equal(result.status, 'approved'); assert.deepEqual(calls, ['developer', 'reviewer']);
    assert.equal((await store.load()).stage, 'complete');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('resume skips checks already recorded in checkpoint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-check-resume-'));
  try {
    const ws = new Workspace(join(dir, 'app')); await ws.initialize();
    const store = new CheckpointStore(dir);
    const plan = { summary: 'app', stack: 'node', tasks: ['build'], acceptanceCriteria: ['works'] };
    let installs = 0;
    const firstRunner: Runner = {
      async install() { installs++; return { name: 'install', ok: true, output: '' }; },
      async check() { throw new Error('interrupted check'); },
    };
    const first = { async complete(role: Role) { return JSON.stringify(role === 'planner' ? plan : { action: 'done', summary: 'built' }); } };
    await assert.rejects(new Harness(first, ws, firstRunner, () => {}, 3, 28, store).run('build', async () => true), /interrupted check/);
    const saved = await store.load();
    assert.equal(saved.stage, 'checks'); assert.deepEqual(saved.checks.map(c => c.name), ['install']);
    const secondRunner: Runner = {
      async install() { installs++; throw new Error('install repeated'); },
      async check(name) { return { name, ok: true, output: '' }; },
    };
    const reviewer = { async complete(role: Role) { assert.equal(role, 'reviewer'); return JSON.stringify({ action: 'review', approved: true, feedback: [] }); } };
    const result = await new Harness(reviewer, ws, secondRunner, () => {}, 3, 28, store).run('build', async () => false, saved);
    assert.equal(result.status, 'approved'); assert.equal(installs, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
