import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from '../src/harness.ts';
import { Workspace } from '../src/workspace.ts';
import { CheckpointStore } from '../src/checkpoint.ts';
import { CompatibleModel, modelConfig } from '../src/model.ts';
import type { Model, Role, Runner } from '../src/types.ts';
const plan = { summary: 'app', stack: 'node', tasks: ['build'], acceptanceCriteria: ['works'] };
const runner: Runner = { async install() { return { name: 'install', ok: true, output: '' }; }, async check(name) { return { name, ok: true, output: '' }; } };
async function fixture(fn: (ws: Workspace, store: CheckpointStore) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'optimization-'));
  try { const ws = new Workspace(join(dir, 'app')); await ws.initialize(); await fn(ws, new CheckpointStore(dir)); }
  finally { await rm(dir, { recursive: true, force: true }); }
}
test('batch executes writes in order, groups reads, and preserves guardrails', async () => fixture(async (ws, store) => {
  const operations = [
    { action: 'write', files: [{ path: 'a.txt', content: 'one' }] },
    { action: 'write', files: [{ path: 'a.txt', content: 'two' }] },
    { action: 'read', path: 'a.txt' }, { action: 'list', path: '.' },
    { action: 'write', files: [{ path: '../escape', content: 'bad' }] },
  ];
  const seen: string[] = [];
  const replies: Record<Role, unknown[]> = { planner: [plan], developer: [{ action: 'batch', operations }, { action: 'done', summary: 'built' }], reviewer: [{ action: 'review', approved: true, feedback: [] }] };
  const model: Model = { async complete(role, messages) { if (role === 'developer' && seen.includes('developer')) {
    const result = JSON.parse(messages.at(-1)!.content); const items = JSON.parse(result.output);
    assert.equal(items[2].output, 'two'); assert.equal(items[4].ok, false);
  } seen.push(role); return JSON.stringify(replies[role].shift()); } };
  const result = await new Harness(model, ws, runner, () => {}, 3, 28, store).run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.equal(await ws.read('a.txt'), 'two');
  assert.deepEqual(seen, ['planner', 'developer', 'developer', 'reviewer']);
  assert.equal((await store.load()).metrics?.toolOperations, 5);
}));
test('request budget saves a resumable checkpoint', async () => fixture(async (ws, store) => {
  const model: Model = { async complete(role) { return JSON.stringify(role === 'planner' ? plan : { action: 'done', summary: 'done' }); } };
  await assert.rejects(new Harness(model, ws, runner, () => {}, 3, 28, store, false, { requests: 1 }).run('build', async () => true), /budget exhausted/);
  const saved = await store.load(); assert.equal(saved.stage, 'development'); assert.equal(saved.metrics?.requests, 1);
  const resumeModel: Model = { async complete(role) { return JSON.stringify(role === 'developer' ? { action: 'done', summary: 'done' } : { action: 'review', approved: true, feedback: [] }); } };
  const result = await new Harness(resumeModel, ws, runner, () => {}, 3, 28, store, false, { requests: 3 }).run('build', async () => false, saved);
  assert.equal(result.status, 'approved');
}));
test('required files and scripts are checked without another model tool call', async () => fixture(async (ws, store) => {
  const calls: Role[] = [];
  const model: Model = { async complete(role) { calls.push(role); return JSON.stringify(role === 'planner' ? plan : role === 'developer' ?
    { action: 'done', summary: 'built' } : { action: 'review', approved: true, feedback: [] }); } };
  const result = await new Harness(model, ws, runner, () => {}, 1, 28, store, false, { validateFiles: true }).run('build', async () => true);
  assert.equal(result.status, 'needs-attention');
  assert.equal(result.checks[0].name, 'required-files'); assert.equal(result.checks[0].ok, false);
  assert.deepEqual(calls, ['planner', 'developer', 'reviewer']);
}));
test('streaming assembles content and records usage', async () => {
  const cfg = modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'free', LLM_STREAM: 'true' });
  const events: Record<string, unknown>[] = [];
  const stream = 'data: {"model":"actual","choices":[{"delta":{"content":"hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}],"usage":{"total_tokens":9,"cost":0.02}}\n\ndata: [DONE]\n\n';
  const model = new CompatibleModel(cfg, e => events.push(e), (async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch);
  assert.equal(await model.complete('planner', [{ role: 'user', content: 'hi' }]), 'hello');
  assert.equal((events.find(e => e.type === 'model_response')?.usage as any).total_tokens, 9);
});
test('unsupported optional model parameter is removed once', async () => {
  const cfg = modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'free', LLM_REASONING_EFFORT: 'low' });
  const payloads: any[] = [];
  const model = new CompatibleModel(cfg, () => {}, (async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)));
    return payloads.length === 1 ? new Response('unsupported reasoning parameter', { status: 400 }) : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  }) as typeof fetch);
  assert.equal(await model.complete('planner', [{ role: 'user', content: 'hi' }]), 'ok');
  assert.equal(payloads.length, 2); assert.equal(payloads[1].reasoning, undefined);
});
test('free-only configuration rejects paid primary and fallback models', () => {
  const base = { LLM_BASE_URL: 'https://openrouter.ai/api/v1', LLM_API_KEY: 'key', LLM_MODEL: 'meta/muse-ember-1.1:free', LLM_FREE_ONLY: 'true' };
  assert.equal(modelConfig(base).freeOnly, true);
  assert.throws(() => modelConfig({ ...base, REVIEWER_MODEL: 'meta/muse-ember' }), /non-free reviewer/);
  assert.throws(() => modelConfig({ ...base, DEVELOPER_FALLBACK_MODELS: 'recursive/flint-v1.1:free,meta/muse-ember' }), /non-free developer/);
  assert.throws(() => modelConfig({ ...base, LLM_BASE_URL: 'https://example.com/v1' }), /OpenRouter endpoint/);
});
test('connection deadline holds even when provider ignores abort', async () => {
  const cfg = modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'free' });
  cfg.roles!.planner.connectionTimeoutMs = 15; cfg.roles!.planner.timeoutMs = 30; cfg.roles!.planner.maxAttempts = 1;
  const model = new CompatibleModel(cfg, () => {}, (async () => new Promise(() => {})) as typeof fetch);
  const started = Date.now();
  await assert.rejects(model.complete('planner', [{ role: 'user', content: 'hi' }]), /connection timeout/);
  assert.ok(Date.now() - started < 200);
});
test('rate-limit retry honors Retry-After', async () => {
  const cfg = modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'free' });
  const delays: number[] = []; let calls = 0;
  const model = new CompatibleModel(cfg, () => {}, (async () => {
    calls++; return calls === 1 ? new Response('', { status: 429, headers: { 'retry-after': '3' } }) :
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  }) as typeof fetch, async ms => { delays.push(ms); });
  assert.equal(await model.complete('planner', [{ role: 'user', content: 'hi' }]), 'ok');
  assert.deepEqual(delays, [3000]);
});
test('minimum request interval paces consecutive calls', async () => {
  const cfg = modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'free', LLM_MIN_REQUEST_INTERVAL_MS: '4000' });
  const waits: number[] = [];
  const model = new CompatibleModel(cfg, () => {}, (async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))) as typeof fetch,
    async ms => { waits.push(ms); });
  await model.complete('planner', [{ role: 'user', content: 'a' }]);
  await model.complete('planner', [{ role: 'user', content: 'b' }]);
  assert.equal(waits.length, 1); assert.ok(waits[0] > 0 && waits[0] <= 4000);
});
test('two consecutive timeouts trigger configured fallback early', async () => {
  const cfg = modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'primary', PLANNER_FALLBACK_MODELS: 'free-backup' });
  cfg.roles!.planner.maxAttempts = 5;
  const requested: string[] = [];
  const model = new CompatibleModel(cfg, () => {}, (async (_url, init) => {
    const name = JSON.parse(String(init?.body)).model; requested.push(name);
    if (name === 'primary') throw new DOMException('timeout', 'TimeoutError');
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  }) as typeof fetch, async () => {});
  assert.equal(await model.complete('planner', [{ role: 'user', content: 'hi' }]), 'ok');
  assert.deepEqual(requested, ['primary', 'primary', 'free-backup']);
});
