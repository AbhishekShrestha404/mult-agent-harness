import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRegistry } from '../src/agents.ts';
import { modelConfig } from '../src/model.ts';
import { taskSpecs } from '../src/tasks.ts';
import { Harness } from '../src/harness.ts';
import { Workspace } from '../src/workspace.ts';
import { CheckpointStore } from '../src/checkpoint.ts';
import type { Runner } from '../src/types.ts';
const task = (role = 'backend_developer', category = 'backend') => ({ id: 'api', title: 'API', description: 'Build API', category, dependencies: [], acceptanceCriteria: ['API validates inputs'], assignedRole: role, priority: 5 });
const plan = (role?: string, category?: string) => ({ summary: 'app', stack: 'Node', tasks: [task(role, category)], acceptanceCriteria: ['works'] });
const runner: Runner = { async install() { return { name: 'install', ok: true, output: '' }; }, async check(name) { return { name, ok: true, output: '' }; } };
async function fixture(fn: (ws: Workspace, store: CheckpointStore) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'harness-agents-'));
  try { const ws = new Workspace(join(dir, 'app')); await ws.initialize(); await fn(ws, new CheckpointStore(dir)); }
  finally { await rm(dir, { recursive: true, force: true }); }
}
const checkpointer = { async checkpoint() { return 'commit'; } };
test('registry routes specialists and unsupported category to generic developer', () => {
  const registry = new AgentRegistry();
  assert.equal(registry.resolve('frontend_developer', 'frontend').id, 'frontend_developer');
  assert.equal(registry.resolve('frontend_developer', 'database').id, 'developer');
  assert.throws(() => taskSpecs([task('unknown', 'backend')], registry), /Invalid structured task/);
  assert.throws(() => taskSpecs([task('planner', 'planning')], registry), /Invalid structured task/);
  assert.throws(() => registry.register({ id: 'unsafe', role: 'unsafe', kind: 'review', systemPrompt: 'x', permissions: ['write'], categories: ['review'] }), /read-only/);
});
test('specialists inherit legacy model overrides and support independent settings', () => {
  const cfg = modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'global',
    DEVELOPER_MODEL: 'legacy-dev', REVIEWER_MODEL: 'legacy-review', BACKEND_DEVELOPER_MODEL: 'backend',
    QA_ENGINEER_MAX_OUTPUT_TOKENS: '2048', CODE_REVIEWER_TIMEOUT_SECONDS: '45' });
  assert.equal(cfg.models.frontend_developer, 'legacy-dev');
  assert.equal(cfg.models.backend_developer, 'backend');
  assert.equal(cfg.models.qa_engineer, 'legacy-review');
  assert.equal(cfg.models.code_reviewer, 'legacy-review');
  assert.equal(cfg.roles?.qa_engineer.maxOutputTokens, 2048);
  assert.equal(cfg.roles?.code_reviewer.timeoutMs, 45_000);
});
test('registry accepts a new agent without changing harness routing', async () => fixture(async (ws, store) => {
  const registry = new AgentRegistry();
  registry.register({ id: 'docs_engineer', role: 'docs_engineer', kind: 'implement', systemPrompt: 'Write docs with JSON actions.', permissions: ['list','read','write'], categories: ['docs'] });
  const cfg = modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'base', DOCS_ENGINEER_MODEL: 'docs-model' }, registry.ids());
  assert.equal(cfg.models.docs_engineer, 'docs-model');
  const calls: string[] = [];
  const model = { async complete(role: string) { calls.push(role); return JSON.stringify(role === 'planner' ? plan('docs_engineer', 'docs') :
    role === 'docs_engineer' ? { action: 'done', summary: 'documented' } : { action: 'review', approved: true, feedback: [] }); } };
  const result = await new Harness(model, ws, runner, () => {}, 3, 28, store, false, {}, checkpointer, registry).run('docs', async () => true);
  assert.equal(result.status, 'approved'); assert.deepEqual(calls, ['planner','docs_engineer','reviewer','reviewer']);
}));
test('specialist handoff, independent QA, and reviewer permissions', async () => fixture(async (ws, store) => {
  const calls: string[] = []; let developerStep = 0, qaStep = 0, reviewStep = 0;
  const model = { async complete(role: string, messages: { content: string }[]) {
    calls.push(role);
    if (role === 'planner') return JSON.stringify(plan());
    if (role === 'backend_developer') {
      developerStep++;
      if (developerStep === 1) return JSON.stringify({ action: 'write', files: [
        { path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test test/' } }) },
        { path: 'app.js', content: 'export const api = true;' },
      ] });
      return JSON.stringify({ action: 'done', summary: 'API built', apiContracts: ['GET /api/items -> []'], databaseContracts: ['items(id, name)'] });
    }
    if (role === 'qa_engineer') {
      const context = JSON.parse(messages[1].content);
      assert.equal(context.developerHandoff.apiContracts[0], 'GET /api/items -> []');
      qaStep++;
      if (qaStep === 1) return JSON.stringify({ action: 'write', files: [{ path: 'app.js', content: 'bad' }] });
      if (qaStep === 2) { assert.match(messages.at(-1)!.content, /QA may write only test files/);
        return JSON.stringify({ action: 'write', files: [{ path: 'test/api.test.js', content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { api } from '../app.js'; test('API', () => assert.equal(api, true));" }] }); }
      return JSON.stringify({ action: 'done', summary: 'API test added', issues: [] });
    }
    reviewStep++;
    if (reviewStep === 1) return JSON.stringify({ action: 'write', files: [{ path: 'app.js', content: 'bad' }] });
    if (reviewStep === 2) assert.match(messages.at(-1)!.content, /cannot use write/);
    return JSON.stringify({ action: 'review', approved: true, feedback: [] });
  } };
  const result = await new Harness(model, ws, runner, () => {}, 3, 28, store, false, { requireQA: true }, checkpointer).run('build', async () => true);
  assert.equal(result.status, 'approved');
  assert.ok(calls.includes('backend_developer')); assert.ok(calls.includes('qa_engineer')); assert.ok(calls.includes('code_reviewer'));
  assert.equal(await ws.read('app.js'), 'export const api = true;');
  const record = (await store.load()).backlog![0];
  assert.deepEqual(record.handoff?.apiContracts, ['GET /api/items -> []']);
  assert.ok(record.handoff?.modifiedFiles.includes('test/api.test.js'));
  assert.deepEqual(record.handoff?.validationResults.map(c => c.name), ['qa-integrity', 'install', 'test']);
  assert.ok((await store.load()).protectedTests?.['test/api.test.js']);
}));
test('QA finding returns to specialist and protects independent tests', async () => fixture(async (ws, store) => {
  let developerCall = 0, qaCall = 0; const feedback: string[] = [];
  const model = { async complete(role: string, messages: { content: string }[]) {
    if (role === 'planner') return JSON.stringify(plan());
    if (role === 'backend_developer') {
      developerCall++;
      if (developerCall === 1) return JSON.stringify({ action: 'write', files: [
        { path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test test/' } }) },
        { path: 'app.js', content: 'v1' },
      ] });
      if (developerCall === 2) return JSON.stringify({ action: 'done', summary: 'v1' });
      if (developerCall === 3) { feedback.push(...JSON.parse(messages[1].content).feedback);
        return JSON.stringify({ action: 'write', files: [{ path: 'test/api.test.js', content: 'weakened' }] }); }
      if (developerCall === 4) { assert.match(messages.at(-1)!.content, /QA-protected test/);
        return JSON.stringify({ action: 'write', files: [{ path: 'package.json', content: JSON.stringify({ scripts: { test: 'true' } }) }] }); }
      if (developerCall === 5) { assert.match(messages.at(-1)!.content, /QA-protected test script/);
        return JSON.stringify({ action: 'write', files: [{ path: 'app.js', content: 'fixed' }] }); }
      return JSON.stringify({ action: 'done', summary: 'fixed' });
    }
    if (role === 'qa_engineer') {
      qaCall++;
      return JSON.stringify(qaCall === 1 ? { action: 'write', files: [{ path: 'test/api.test.js', content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { api } from '../app.js'; test('API', () => assert.equal(api, true));" }] } :
        { action: 'done', summary: 'QA checked', issues: qaCall === 2 ? ['Missing validation'] : [] });
    }
    return JSON.stringify({ action: 'review', approved: true, feedback: [] });
  } };
  const result = await new Harness(model, ws, runner, () => {}, 3, 28, store, false, { requireQA: true }, checkpointer).run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.equal(result.tasks[0].attempts, 2);
  assert.deepEqual(feedback, ['Missing validation']); assert.equal(await ws.read('app.js'), 'fixed');
  assert.match(await ws.read('test/api.test.js'), /test\('API'/);
}));
test('specialist token budget saves its task for resume', async () => fixture(async (ws, store) => {
  const env = { LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'base', BACKEND_DEVELOPER_MAX_TOKENS: '10' };
  const registry = new AgentRegistry(undefined, modelConfig(env), env);
  let harness: Harness;
  const first = { async complete(role: string) {
    if (role === 'planner') return JSON.stringify(plan());
    harness.onModelEvent({ type: 'model_response', role, usage: { total_tokens: 10 }, cost: 0 });
    return JSON.stringify({ action: 'list', path: '.' });
  } };
  harness = new Harness(first, ws, runner, () => {}, 3, 28, store, false, {}, checkpointer, registry);
  await assert.rejects(harness.run('build', async () => true), /backend_developer token budget exhausted/);
  const saved = await store.load(); assert.equal(saved.currentTaskId, 'api'); assert.equal(saved.stage, 'development');
  assert.equal(saved.metrics?.agentTokens?.backend_developer, 10);
  const resumed = { async complete(role: string) { return JSON.stringify(role === 'backend_developer' ? { action: 'done', summary: 'done' } :
    { action: 'review', approved: true, feedback: [] }); } };
  const result = await new Harness(resumed, ws, runner, () => {}, 3, 28, store, false, {}, checkpointer).run('build', async () => false, saved);
  assert.equal(result.status, 'approved');
}));
test('failed automated QA check returns to specialist before completion', async () => fixture(async (ws, store) => {
  let developerCall = 0, qaCall = 0, testRuns = 0; const feedback: string[] = [];
  const failingRunner: Runner = {
    async install() { return { name: 'install', ok: true, output: '' }; },
    async check(name) { if (name === 'test') testRuns++;
      return { name, ok: name !== 'test' || testRuns > 1, output: name === 'test' && testRuns === 1 ? 'API assertion failed' : '' }; },
  };
  const model = { async complete(role: string, messages: { content: string }[]) {
    if (role === 'planner') return JSON.stringify(plan());
    if (role === 'backend_developer') {
      developerCall++;
      if (developerCall === 1) return JSON.stringify({ action: 'write', files: [
        { path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test test/' } }) },
        { path: 'app.js', content: 'export const api = true;' },
      ] });
      if (developerCall === 3) feedback.push(...JSON.parse(messages[1].content).feedback);
      return JSON.stringify({ action: 'done', summary: 'API built' });
    }
    if (role === 'qa_engineer') { qaCall++;
      return JSON.stringify(qaCall === 1 ?
        { action: 'write', files: [{ path: 'test/api.test.js', content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { api } from '../app.js'; test('API', () => assert.equal(api, true));" }] } :
        { action: 'done', summary: 'Tested API', issues: [] }); }
    return JSON.stringify({ action: 'review', approved: true, feedback: [] });
  } };
  const result = await new Harness(model, ws, failingRunner, () => {}, 3, 28, store, false, { requireQA: true }, checkpointer).run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.equal(testRuns, 3);
  assert.equal(result.tasks[0].attempts, 2);
  assert.ok(feedback.some(line => line.includes('API assertion failed')));
}));
test('a no-op test script is rejected and corrected before QA approval', async () => fixture(async (ws, store) => {
  let developerCall = 0, qaCall = 0;
  const model = { async complete(role: string, messages: { content: string }[]) {
    if (role === 'planner') return JSON.stringify(plan());
    if (role === 'backend_developer') {
      developerCall++;
      if (developerCall === 1) return JSON.stringify({ action: 'write', files: [
        { path: 'package.json', content: JSON.stringify({ scripts: { test: 'true' } }) },
        { path: 'app.js', content: 'export const api = true;' },
      ] });
      if (developerCall === 2) return JSON.stringify({ action: 'done', summary: 'Initial API' });
      if (developerCall === 3) { assert.match(messages[1].content, /no-op script/);
        return JSON.stringify({ action: 'write', files: [{ path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test test/' } }) }] }); }
      return JSON.stringify({ action: 'done', summary: 'Runnable tests' });
    }
    if (role === 'qa_engineer') { qaCall++;
      return JSON.stringify(qaCall === 1 ? { action: 'write', files: [{ path: 'test/api.test.js', content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { api } from '../app.js'; test('API', () => assert.equal(api, true));" }] } :
        { action: 'done', summary: 'Test present', issues: [] }); }
    return JSON.stringify({ action: 'review', approved: true, feedback: [] });
  } };
  const result = await new Harness(model, ws, runner, () => {}, 3, 28, store, false, { requireQA: true }, checkpointer).run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.equal(result.tasks[0].attempts, 2);
  assert.equal(JSON.parse(await ws.read('package.json')).scripts.test, 'node --test test/');
}));
test('resume continues an interrupted specialist QA task without repeating prior writes', async () => fixture(async (ws, store) => {
  const calls: string[] = [];
  const first = { async complete(role: string) { calls.push(role);
    if (role === 'planner') return JSON.stringify(plan());
    if (role === 'backend_developer') return JSON.stringify(calls.filter(r => r === role).length === 1 ?
      { action: 'write', files: [
        { path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test test/' } }) },
        { path: 'app.js', content: 'export const api = true;' },
      ] } : { action: 'done', summary: 'API ready' });
    return JSON.stringify({ action: 'write', files: [{ path: 'test/api.test.js', content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { api } from '../app.js'; test('API', () => assert.equal(api, true));" }] });
  } };
  await assert.rejects(new Harness(first, ws, runner, () => {}, 3, 28, store, false, { requireQA: true, requests: 4 }, checkpointer)
    .run('build', async () => true), /LLM request budget exhausted/);
  const saved = await store.load();
  assert.equal(saved.stage, 'qa'); assert.deepEqual(saved.qaWrittenFiles, ['test/api.test.js']);
  const resumedCalls: string[] = [];
  const resumed = { async complete(role: string) { resumedCalls.push(role);
    return JSON.stringify(role === 'qa_engineer' ? { action: 'done', summary: 'QA complete', issues: [] } :
      { action: 'review', approved: true, feedback: [] });
  } };
  const result = await new Harness(resumed, ws, runner, () => {}, 3, 28, store, false, { requireQA: true }, checkpointer)
    .run('build', async () => false, saved);
  assert.equal(result.status, 'approved');
  assert.deepEqual(resumedCalls, ['qa_engineer', 'code_reviewer', 'code_reviewer']);
  assert.ok((await store.load()).protectedTests?.['test/api.test.js']);
}));
test('review-only tasks cannot complete while an automated check fails', async () => fixture(async (ws, store) => {
  const reviewTask = task('code_reviewer', 'review');
  const model = { async complete(role: string) {
    return JSON.stringify(role === 'planner' ? { ...plan(), tasks: [reviewTask] } :
      { action: 'review', approved: true, feedback: [] });
  } };
  const failing: Runner = { async install() { return { name: 'install', ok: true, output: '' }; },
    async check(name) { return { name, ok: name !== 'test', output: name === 'test' ? 'Regression failed' : '' }; } };
  const result = await new Harness(model, ws, failing, () => {}, 3, 28, store, false, { requireQA: true, maxReplans: 0 }, checkpointer)
    .run('review', async () => true);
  assert.equal(result.status, 'needs-attention');
  assert.equal(result.tasks[0].status, 'failed');
  assert.ok(result.tasks[0].checks.some((check: { name: string; ok: boolean }) => check.name === 'test' && !check.ok));
}));
