import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from '../src/harness.ts';
import { Workspace } from '../src/workspace.ts';
import { CheckpointStore } from '../src/checkpoint.ts';
import { createBacklog, GitTaskCheckpointer, schedule, taskSpecs } from '../src/tasks.ts';
import type { Role, Runner } from '../src/types.ts';
const spec = (id: string, dependencies: string[] = [], priority = 3) => ({ id, title: id, description: `Implement ${id}`, dependencies, acceptanceCriteria: [`${id} works`], assignedRole: 'developer', priority });
const plan = (tasks: unknown[]) => ({ summary: 'app', stack: 'node', tasks, acceptanceCriteria: ['app works'] });
const runner: Runner = { async install() { return { name: 'install', ok: true, output: '' }; }, async check(name) { return { name, ok: true, output: '' }; } };
async function fixture(fn: (ws: Workspace, store: CheckpointStore, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'task-harness-'));
  try { const ws = new Workspace(join(dir, 'app')); await ws.initialize(); await fn(ws, new CheckpointStore(dir), dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}
const checkpointer = { async checkpoint(task: { id: string }) { return `commit-${task.id}`; } };
test('validates dependency graph and schedules priority deterministically', () => {
  assert.throws(() => taskSpecs([spec('a', ['b']), spec('b', ['a'])]), /cycle/);
  assert.throws(() => taskSpecs([spec('a'), spec('a')]), /Invalid structured task/);
  const backlog = createBacklog(taskSpecs([spec('low', [], 1), spec('high', [], 5), spec('dependent', ['high'], 5)]));
  assert.equal(schedule(backlog)?.id, 'high'); backlog[1].status = 'completed';
  assert.equal(schedule(backlog)?.id, 'dependent');
  backlog[1].status = 'failed'; backlog[2].status = 'pending'; schedule(backlog);
  assert.equal(backlog[2].status, 'blocked');
});
test('executes tasks in dependency order and creates task report', async () => fixture(async (ws, store, dir) => {
  const order: string[] = [];
  const m = { async complete(role: Role, messages: { content: string }[]) {
    if (role === 'planner') return JSON.stringify(plan([spec('frontend', ['backend'], 5), spec('backend', [], 2)]));
    if (role === 'developer') { const task = JSON.parse(messages[1].content).task; order.push(task.id); return JSON.stringify({ action: 'done', summary: `${task.id} done` }); }
    return JSON.stringify({ action: 'review', approved: true, feedback: [] });
  } };
  const result = await new Harness(m, ws, runner, () => {}, 3, 28, store, false, {}, checkpointer).run('build', async () => { throw new Error('structured plan should not request approval'); });
  assert.equal(result.status, 'approved'); assert.deepEqual(order, ['backend', 'frontend']);
  assert.deepEqual(result.tasks.map((t: any) => t.status), ['completed', 'completed']);
  assert.equal(result.tasks[0].commit, 'commit-frontend');
  assert.equal(JSON.parse(await readFile(join(dir, 'backlog.json'), 'utf8')).length, 2);
}));
test('corrects a rejected task before scheduling dependents', async () => fixture(async (ws, store) => {
  let reviews = 0, development = 0;
  const m = { async complete(role: Role) {
    if (role === 'planner') return JSON.stringify(plan([spec('one')]));
    if (role === 'developer') { development++; return JSON.stringify({ action: 'done', summary: 'done' }); }
    reviews++; return JSON.stringify({ action: 'review', approved: reviews !== 1, feedback: reviews === 1 ? ['fix behavior'] : [] });
  } };
  const result = await new Harness(m, ws, runner, () => {}, 3, 28, store, false, {}, checkpointer).run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.equal(development, 2); assert.equal(result.tasks[0].attempts, 2);
}));
test('replans a blocked task and resumes after completed dependency', async () => fixture(async (ws, store) => {
  let plannerCalls = 0; const done: string[] = [];
  const m = { async complete(role: Role, messages: { content: string }[]) {
    if (role === 'planner') { plannerCalls++; return JSON.stringify(plannerCalls === 1 ? plan([spec('feature')]) : { tasks: [spec('feature', ['foundation']), spec('foundation', [], 5)] }); }
    if (role === 'developer') {
      const task = JSON.parse(messages[1].content).task; done.push(task.id);
      return JSON.stringify(task.id === 'feature' && done.length === 1 ? { action: 'blocked', reason: 'Need foundation', dependencies: ['foundation'] } : { action: 'done', summary: 'done' });
    }
    return JSON.stringify({ action: 'review', approved: true, feedback: [] });
  } };
  const result = await new Harness(m, ws, runner, () => {}, 3, 28, store, false, { maxReplans: 2 }, checkpointer).run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.deepEqual(done, ['feature', 'foundation', 'feature']); assert.equal(result.replans, 1);
}));
test('failed task replans while preserving completed task record', async () => fixture(async (ws, store) => {
  let plannerCalls = 0; let reviewCalls = 0; const worked: string[] = [];
  const foundation = spec('foundation'), feature = spec('feature', ['foundation']);
  const m = { async complete(role: Role, messages: { content: string }[]) {
    if (role === 'planner') { plannerCalls++; return JSON.stringify(plannerCalls === 1 ? plan([foundation, feature]) :
      { tasks: [foundation, spec('feature', ['foundation', 'repair']), spec('repair', ['foundation'], 5)] }); }
    if (role === 'developer') { worked.push(JSON.parse(messages[1].content).task.id); return JSON.stringify({ action: 'done', summary: 'done' }); }
    reviewCalls++; return JSON.stringify({ action: 'review', approved: reviewCalls !== 2, feedback: reviewCalls === 2 ? ['needs repair'] : [] });
  } };
  const result = await new Harness(m, ws, runner, () => {}, 1, 28, store, false, { maxReplans: 2 }, checkpointer).run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.deepEqual(worked, ['foundation', 'feature', 'repair', 'feature']);
  assert.equal(result.tasks.find((t: any) => t.id === 'foundation').attempts, 1);
}));
test('resume preserves completed task and current task state', async () => fixture(async (ws, store) => {
  let calls = 0;
  const first = { async complete(role: Role, messages: { content: string }[]) {
    if (role === 'planner') return JSON.stringify(plan([spec('one'), spec('two', ['one'])]));
    if (role === 'reviewer') return JSON.stringify({ action: 'review', approved: true, feedback: [] });
    calls++; if (calls === 2) throw new Error('outage');
    return JSON.stringify({ action: 'done', summary: 'done' });
  } };
  await assert.rejects(new Harness(first, ws, runner, () => {}, 3, 28, store, false, {}, checkpointer).run('build', async () => true), /outage/);
  const saved = await store.load(); assert.equal(saved.backlog?.[0].status, 'completed'); assert.equal(saved.currentTaskId, 'two');
  const roles: Role[] = [];
  const second = { async complete(role: Role) { roles.push(role); return JSON.stringify(role === 'developer' ? { action: 'done', summary: 'done' } : { action: 'review', approved: true, feedback: [] }); } };
  const result = await new Harness(second, ws, runner, () => {}, 3, 28, store, false, {}, checkpointer).run('build', async () => false, saved);
  assert.equal(result.status, 'approved'); assert.deepEqual(roles, ['developer', 'reviewer', 'reviewer']);
}));
test('Git task checkpoint commits generated files without hooks', async () => fixture(async (ws) => {
  await ws.write([{ path: 'app.js', content: 'export const ok = true;' }]);
  await writeFile(join(ws.root, '.env.local'), 'SECRET=never-stage');
  const commit = await new GitTaskCheckpointer(ws.root).checkpoint({ ...spec('one'), status: 'completed', attempts: 1, checks: [], feedback: [] } as any);
  assert.match(commit, /^[a-f0-9]{40}$/);
  const committed = execFileSync('git', ['show', '--format=', '--name-only', 'HEAD'], { cwd: ws.root, encoding: 'utf8' });
  assert.equal(committed.includes('app.js'), true); assert.equal(committed.includes('.env.local'), false);
}));
test('reviewer-assigned inspection task skips developer and remains read only', async () => fixture(async (ws, store) => {
  const inspection = { ...spec('audit'), assignedRole: 'reviewer' };
  const calls: Role[] = [];
  const m = { async complete(role: Role) { calls.push(role); return JSON.stringify(role === 'planner' ? plan([inspection]) : { action: 'review', approved: true, feedback: [] }); } };
  const result = await new Harness(m, ws, runner, () => {}, 3, 28, store, false, {}, checkpointer).run('audit', async () => true);
  assert.equal(result.status, 'approved'); assert.deepEqual(calls, ['planner', 'reviewer', 'reviewer']);
}));
test('task JSON wrapped in prose is accepted and premature test script is deferred', async () => fixture(async (ws, store) => {
  await ws.write([{ path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test test/' } }) }]);
  const checks: string[] = [];
  const countingRunner: Runner = { async install() { checks.push('install'); return { name: 'install', ok: true, output: '' }; },
    async check(name) { checks.push(name); return { name, ok: true, output: '' }; } };
  const m = { async complete(role: Role) { return role === 'planner' ? JSON.stringify(plan([spec('scaffold')])) :
    role === 'developer' ? 'Implemented scaffold.\n{"action":"done","summary":"scaffold ready"}' : JSON.stringify({ action: 'review', approved: true, feedback: [] }); } };
  const result = await new Harness(m, ws, countingRunner, () => {}, 3, 28, store, false, {}, checkpointer).run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.deepEqual(result.tasks[0].checks, []);
  assert.deepEqual(checks, ['install', 'test', 'build', 'smoke']);
}));
test('task with a test script runs deterministic install and test checks', async () => fixture(async (ws, store) => {
  await ws.write([{ path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test', build: 'true', smoke: 'true' } }) }]);
  await ws.write([{ path: 'test/app.test.js', content: "import { test } from 'node:test'; test('placeholder', () => {});" }]);
  const checked: string[] = [];
  const countingRunner: Runner = { async install() { checked.push('install'); await mkdir(join(ws.root, 'node_modules'), { recursive: true }); return { name: 'install', ok: true, output: '' }; },
    async check(name) { checked.push(name); return { name, ok: true, output: '' }; } };
  const m = { async complete(role: Role) { return JSON.stringify(role === 'planner' ? plan([spec('one')]) : role === 'developer' ?
    { action: 'done', summary: 'done' } : { action: 'review', approved: true, feedback: [] }); } };
  const result = await new Harness(m, ws, countingRunner, () => {}, 3, 28, store, false, {}, checkpointer).run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.deepEqual(result.tasks[0].checks.map((c: any) => c.name), ['install', 'test']);
  assert.deepEqual(checked, ['install', 'test', 'test', 'build', 'smoke']);
}));
test('final task report includes per-agent time, usage, retries and failures', async () => fixture(async (ws, store) => {
  let harness: Harness;
  let developerSeen = false;
  const m = { async complete(role: Role) {
    if (role === 'developer' && !developerSeen) {
      developerSeen = true;
      harness.onModelEvent({ type: 'model_failure' }); harness.onModelEvent({ type: 'model_retry' });
    }
    harness.onModelEvent({ type: 'model_response', usage: { total_tokens: 10 }, cost: 0.001 });
    return JSON.stringify(role === 'planner' ? plan([spec('one')]) : role === 'developer' ?
      { action: 'done', summary: 'done' } : { action: 'review', approved: true, feedback: [] });
  } };
  harness = new Harness(m, ws, runner, () => {}, 3, 28, store, false, {}, checkpointer);
  const result = await harness.run('build', async () => true);
  assert.equal(result.status, 'approved'); assert.equal(result.llmRequests, 4);
  assert.equal(result.tokenConsumption, 40); assert.equal(result.reportedCostUsd, 0.004);
  assert.equal(result.retries, 1); assert.equal(result.failures, 1);
  assert.equal(typeof result.agentDurationMs?.developer, 'number');
  assert.deepEqual(result.validationResults.map((c: any) => c.name), ['test', 'build', 'smoke']);
}));
