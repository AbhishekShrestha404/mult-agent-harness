import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRegistry } from '../src/agents.ts';
import { Harness } from '../src/harness.ts';
import { ParallelExecutor, RunLock, WorktreeManager } from '../src/parallel.ts';
import { RequestGate, Semaphore } from '../src/concurrency.ts';
import { Workspace } from '../src/workspace.ts';
import { CheckpointStore } from '../src/checkpoint.ts';
import type { Model, Runner } from '../src/types.ts';
import { pathsConflict, taskSpecs } from '../src/tasks.ts';
import { CompatibleModel, modelConfig } from '../src/model.ts';
import { cleanupStaleContainers } from '../src/runner.ts';

const tasks = [
  { id: 'S', title: 'Scaffold', description: 'Create package scripts and conventions', dependencies: [],
    acceptanceCriteria: ['Runnable scripts'], assignedRole: 'developer', category: 'general', priority: 5,
    ownedPaths: ['package.json', 'README.md', 'test/S/'] },
  { id: 'F', title: 'Frontend', description: 'Create UI', dependencies: ['S'],
    acceptanceCriteria: ['UI module'], assignedRole: 'frontend_developer', category: 'frontend', priority: 4,
    ownedPaths: ['src/frontend/', 'test/F/'] },
  { id: 'B', title: 'Backend', description: 'Create API', dependencies: ['S'],
    acceptanceCriteria: ['API module'], assignedRole: 'backend_developer', category: 'backend', priority: 3,
    ownedPaths: ['src/backend/', 'test/B/'] },
];
const plan = { summary: 'small app', stack: 'Node', tasks, acceptanceCriteria: ['works'],
  contracts: { api: ['GET /api -> JSON'], database: [], types: [], directories: ['src/frontend, src/backend'], integration: ['npm test runs all task tests'] } };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(fn: (root: string, runDir: string, ws: Workspace, store: CheckpointStore) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'harness-parallel-'));
  const runDir = join(root, 'runs', '11111111-1111-4111-8111-111111111111');
  const ws = new Workspace(join(root, 'app'));
  try { await mkdir(runDir, { recursive: true }); await ws.initialize(); await fn(root, runDir, ws, new CheckpointStore(runDir)); }
  finally { await rm(root, { recursive: true, force: true }); }
}
function mockWorker(taskId: string, state: { active: number; max: number; calls: Record<string, number>; badWrite?: boolean; resolveConflict?: boolean }): Model {
  const local: Record<string, number> = {};
  return { async complete(role, messages) {
    const key = `${taskId}:${role}`; state.calls[key] = (state.calls[key] || 0) + 1; local[role] = (local[role] || 0) + 1;
    if (role === 'code_reviewer' || role === 'reviewer') return JSON.stringify({ action: 'review', approved: true, feedback: [] });
    if (role === 'qa_engineer') return JSON.stringify(local[role] === 1 ?
      { action: 'write', files: [{ path: `test/${taskId}/behavior.test.js`, content: taskId === 'S' ?
        "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; test('scripts', () => assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).scripts.test, 'node --test test/'));" :
        `import { test } from 'node:test'; import assert from 'node:assert/strict'; import { value } from '../../src/${taskId === 'F' ? 'frontend/ui' : 'backend/api'}.js'; test('${taskId}', () => assert.equal(value, '${taskId}'));` }] } :
      { action: 'done', summary: 'Acceptance test created', issues: [] });
    if (state.badWrite && taskId === 'F' && local[role] === 1)
      return JSON.stringify({ action: 'write', files: [{ path: 'src/backend/steal.js', content: 'bad' }] });
    if (state.badWrite && taskId === 'F' && local[role] === 2) assert.match(messages.at(-1)!.content, /outside this task's file ownership/);
    const conflictRetry = state.resolveConflict && taskId === 'F' && messages[1].content.includes('Resolve conflicts');
    if (conflictRetry && local[role] === 1) return JSON.stringify({ action: 'read', path: 'src/frontend/ui.js' });
    if (conflictRetry && local[role] === 2) {
      assert.match(messages.at(-1)!.content, /external/);
      return JSON.stringify({ action: 'write', files: [{ path: 'src/frontend/ui.js', content: "export const value = 'F';\nexport const preserved = 'external';\n" }] });
    }
    if (conflictRetry && local[role] === 3) return JSON.stringify({ action: 'done', summary: 'Preserved integrated change while resolving conflict' });
    const writeCall = state.badWrite && taskId === 'F' ? 2 : 1;
    if (local[role] === writeCall) {
      state.active++; state.max = Math.max(state.max, state.active); await pause(taskId === 'S' ? 3 : 30); state.active--;
      const files = taskId === 'S' ? [
        { path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test test/', build: 'node --version', smoke: 'node --version' } }) },
        { path: 'README.md', content: '# App\n' },
      ] : [{ path: taskId === 'F' ? 'src/frontend/ui.js' : 'src/backend/api.js', content: `export const value = '${taskId}';\n` }];
      return JSON.stringify({ action: 'write', files });
    }
    return JSON.stringify({ action: 'done', summary: `${taskId} complete`, apiContracts: taskId === 'B' ? ['GET /api -> JSON'] : [] });
  } };
}
function setup(ws: Workspace, runDir: string, store: CheckpointStore, options: { failIntegration?: number; badWrite?: boolean; requests?: number; sharedOwnership?: boolean; noContracts?: boolean; injectConflict?: boolean } = {}) {
  const events: Record<string, any>[] = [];
  const state = { active: 0, max: 0, calls: {} as Record<string, number>, badWrite: options.badWrite, resolveConflict: options.injectConflict };
  let integrationTests = 0, harness: Harness;
  let injected = false;
  const emit = (event: Record<string, unknown>) => {
    events.push(event); harness?.onModelEvent(event);
    if (options.injectConflict && !injected && event.type === 'parallel_task_validated' && event.taskId === 'F') {
      injected = true;
      mkdirSync(join(ws.root, 'src', 'frontend'), { recursive: true });
      writeFileSync(join(ws.root, 'src', 'frontend', 'ui.js'), "export const preserved = 'external';\n");
      execFileSync('git', ['-c', 'user.name=Harness', '-c', 'user.email=harness@localhost', 'add', 'src/frontend/ui.js'], { cwd: ws.root });
      execFileSync('git', ['-c', 'user.name=Harness', '-c', 'user.email=harness@localhost', 'commit', '-q', '-m', 'integrated external change'], { cwd: ws.root });
    }
  };
  const makeRunner = (integration: boolean): Runner => ({ async install() { return { name: 'install', ok: true, output: '' }; },
    async check(name) { if (name === 'test' && integration) integrationTests++;
      return { name, ok: !(integration && name === 'test' && integrationTests === options.failIntegration),
        output: integration && name === 'test' && integrationTests === options.failIntegration ? 'integration regression' : '' }; } });
  const runner = makeRunner(true);
  const parallel = new ParallelExecutor({ maxTasks: 2, maxModels: 2, maxDocker: 2, minRequestIntervalMs: 0,
    maxTaskAttempts: 3, allowNetwork: true, runDir, workspace: ws.root, maxRounds: 2, maxSteps: 12,
    workerLimits: { requireQA: true }, registry: new AgentRegistry(), createModel: taskId => mockWorker(taskId, state),
    createRunner: root => root === ws.root ? runner : makeRunner(false) });
  const selectedPlan = { ...plan, tasks: options.sharedOwnership ? tasks.map(task => task.id === 'S' ? task : { ...task, ownedPaths: ['src/', `test/${task.id}/`] }) : tasks,
    ...(options.noContracts ? { contracts: undefined } : {}) };
  const sequentialWorkers = new Map<string, Model>();
  const rootModel: Model = { async complete(role, messages) {
    if (role === 'planner') return JSON.stringify(selectedPlan);
    let id: string | undefined;
    try { id = JSON.parse(messages[1].content).task?.id; } catch { /* Final review has no task. */ }
    if (!id) return JSON.stringify({ action: 'review', approved: true, feedback: [] });
    if (!sequentialWorkers.has(id)) sequentialWorkers.set(id, mockWorker(id, state));
    return sequentialWorkers.get(id)!.complete(role, messages);
  } };
  harness = new Harness(rootModel, ws, runner, emit, 2, 12, store, true,
    { parallel, requireQA: true, validateFiles: true, maxReplans: 0, requests: options.requests }, undefined, new AgentRegistry());
  return { harness, events, state, integrationTests: () => integrationTests };
}

test('ownership validation and conflict detection reject unsafe parallel plans', () => {
  assert.equal(pathsConflict(['src/api/'], ['src/api/file.js']), true);
  assert.equal(pathsConflict(['src/frontend/'], ['src/backend/']), false);
  assert.throws(() => taskSpecs([{ ...tasks[0], ownedPaths: ['../outside'] }]), /Invalid structured task/);
  assert.throws(() => taskSpecs([{ ...tasks[0], ownedPaths: ['.git/config'] }]), /Invalid structured task/);
  assert.throws(() => taskSpecs([{ ...tasks[0], ownedPaths: ['.aws/'] }]), /Invalid structured task/);
  assert.throws(() => taskSpecs([{ ...tasks[0], ownedPaths: ['.harness-contracts.json'] }]), /Invalid structured task/);
});

test('independent specialists run concurrently in worktrees and merge in priority order', async () => fixture(async (_root, runDir, ws, store) => {
  const run = setup(ws, runDir, store, { badWrite: true });
  const result = await run.harness.run('build app', async () => true);
  assert.equal(result.status, 'approved', JSON.stringify(result.unresolvedIssues));
  assert.equal(run.state.max, 2);
  assert.deepEqual(result.tasks.map((task: { id: string; status: string }) => [task.id, task.status]), [['S','completed'],['F','completed'],['B','completed']]);
  assert.deepEqual((await store.load()).parallel?.mergeOrder, ['S','F','B']);
  assert.ok((await store.load()).protectedTests?.['test/F/behavior.test.js']);
  assert.equal(await ws.read('src/frontend/ui.js'), "export const value = 'F';\n");
  assert.equal(await ws.read('src/backend/api.js'), "export const value = 'B';\n");
  await assert.rejects(ws.read('src/backend/steal.js'));
  assert.ok(run.events.some(event => event.type === 'merge_complete' && event.taskId === 'F'));
  assert.ok(result.llmRequests > 0);
}));

test('failed integration rolls back and retries only the affected task', async () => fixture(async (_root, runDir, ws, store) => {
  const run = setup(ws, runDir, store, { failIntegration: 2 });
  const result = await run.harness.run('build app', async () => true);
  assert.equal(result.status, 'approved', JSON.stringify({ issues: result.unresolvedIssues, events: run.events.filter(event => /failure/.test(event.type)) }));
  assert.ok(run.events.some(event => event.type === 'merge_failure' && event.taskId === 'F'));
  assert.deepEqual((await store.load()).parallel?.mergeOrder, ['S','B','F']);
  assert.equal((await store.load()).backlog?.find(task => task.id === 'F')?.attempts, 2);
  assert.equal((await store.load()).backlog?.find(task => task.id === 'B')?.attempts, 1);
  assert.equal(await ws.read('src/backend/api.js'), "export const value = 'B';\n");
}));

test('an owned-file merge conflict returns to the assigned specialist for resolution', async () => fixture(async (_root, runDir, ws, store) => {
  const run = setup(ws, runDir, store, { injectConflict: true });
  const result = await run.harness.run('build app', async () => true);
  assert.equal(result.status, 'approved', JSON.stringify(result.unresolvedIssues));
  assert.ok(run.events.some(event => event.type === 'merge_failure' && event.taskId === 'F' && event.retry));
  assert.ok(run.events.some(event => event.type === 'parallel_task_start' && event.taskId === 'F' && event.attempt === 2 && event.role === 'frontend_developer'));
  assert.match(await ws.read('src/frontend/ui.js'), /preserved = 'external'/);
  assert.deepEqual((await store.load()).parallel?.mergeOrder, ['S','B','F']);
}));

test('overlapping ownership keeps task execution sequential', async () => fixture(async (_root, runDir, ws, store) => {
  const run = setup(ws, runDir, store, { sharedOwnership: true });
  const result = await run.harness.run('build app', async () => true);
  assert.equal(result.status, 'approved');
  assert.equal(run.state.max, 1);
  assert.equal((await store.load()).parallel?.maxActive, 1);
}));

test('a plan without contracts uses the existing sequential executor', async () => fixture(async (_root, runDir, ws, store) => {
  const run = setup(ws, runDir, store, { noContracts: true });
  const result = await run.harness.run('build app', async () => true);
  assert.equal(result.status, 'approved');
  assert.equal((await store.load()).parallel, undefined);
}));

test('resume preserves merged tasks and continues interrupted worktree checkpoints', async () => fixture(async (_root, runDir, ws, store) => {
  const first = setup(ws, runDir, store, { requests: 7 });
  await assert.rejects(first.harness.run('build app', async () => true), /request budget exhausted/);
  const saved = await store.load();
  assert.equal(saved.backlog?.find(task => task.id === 'S')?.status, 'completed');
  assert.deepEqual(saved.parallel?.mergeOrder, ['S']);
  const resumed = setup(ws, runDir, store);
  const result = await resumed.harness.run('build app', async () => false, saved);
  assert.equal(result.status, 'approved', JSON.stringify(result.unresolvedIssues));
  assert.deepEqual((await store.load()).parallel?.mergeOrder, ['S','F','B']);
  assert.equal((await store.load()).parallel?.leases.S.attempt, 1);
  assert.equal((await store.load()).parallel?.leases.F.attempt, 1);
  assert.equal((await store.load()).parallel?.leases.B.attempt, 1);
}));

test('resume recognizes a merge committed before its checkpoint was saved', async () => fixture(async (_root, runDir, ws, store) => {
  const first = setup(ws, runDir, store);
  assert.equal((await first.harness.run('build app', async () => true)).status, 'approved');
  const saved = await store.load();
  const commit = saved.backlog!.find(task => task.id === 'B')!.commit;
  saved.stage = 'task_schedule'; saved.result = undefined;
  saved.backlog!.find(task => task.id === 'B')!.status = 'in_progress';
  saved.parallel!.leases.B.status = 'integrating';
  delete saved.protectedTests?.['test/B/behavior.test.js'];
  await store.save(saved);
  const resumed = setup(ws, runDir, store);
  const result = await resumed.harness.run('build app', async () => false, saved);
  assert.equal(result.status, 'approved');
  assert.equal((await store.load()).backlog!.find(task => task.id === 'B')!.commit, commit);
  assert.ok((await store.load()).protectedTests?.['test/B/behavior.test.js']);
  assert.deepEqual((await store.load()).parallel?.mergeOrder, ['S','F','B']);
}));

test('request gate limits concurrency and a stale task worktree is detected', async () => fixture(async (_root, runDir, ws) => {
  const gate = new RequestGate(1);
  const release = await gate.acquire();
  let entered = false;
  const queued = gate.acquire().then(next => { entered = true; next(); });
  await pause(5); assert.equal(entered, false); release(); await queued;
  const started = Date.now(); gate.defer(25); const afterRateLimit = await gate.acquire();
  assert.ok(Date.now() - started >= 20); afterRateLimit();
  const slots = new Semaphore(2); assert.equal(slots.capacity, 2);
  const manager = new WorktreeManager(ws.root, runDir, '11111111-1111-4111-8111-111111111111');
  const start = manager.initialize(plan.contracts);
  const lease = manager.create('F', 1, start.commit);
  assert.equal(lease.startCommit, start.commit); manager.verify(lease);
  manager.remove(lease);
  assert.throws(() => manager.verify(lease), /Stale or invalid worktree/);
}));

test('shared model gate caps actual HTTP attempts across agents', async () => {
  const config = modelConfig({ LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'key', LLM_MODEL: 'mock' });
  const gate = new RequestGate(1);
  let active = 0, peak = 0;
  const request = async () => {
    active++; peak = Math.max(peak, active); await pause(15); active--;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'done' } }], usage: { total_tokens: 2 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const first = new CompatibleModel(config, () => {}, request as typeof fetch, undefined, gate);
  const second = new CompatibleModel(config, () => {}, request as typeof fetch, undefined, gate);
  const results = await Promise.all([first.complete('planner', [{ role: 'user', content: 'one' }]),
    second.complete('developer', [{ role: 'user', content: 'two' }])]);
  assert.deepEqual(results, ['done','done']); assert.equal(peak, 1);
});

test('run lock rejects duplicate execution and recovers a dead process lock', async () => fixture(async (_root, runDir) => {
  await writeFile(join(runDir, 'execution.lock'), JSON.stringify({ pid: 999999999, startedAt: 0 }));
  const lock = RunLock.acquire(runDir);
  assert.throws(() => RunLock.acquire(runDir), /already active/);
  lock.release();
  const again = RunLock.acquire(runDir); again.release();
}));

test('Docker resume cleanup targets only containers labeled for the current run', () => {
  const calls: string[][] = [];
  const command = ((_program: string, args: string[]) => { calls.push(args);
    return { status: 0, stdout: args[0] === 'ps' ? 'container-a\ncontainer-b\n' : '' }; }) as any;
  const runId = '11111111-1111-4111-8111-111111111111';
  assert.equal(cleanupStaleContainers(runId, command), 2);
  assert.deepEqual(calls, [
    ['ps','-q','--filter',`label=agent-harness.run=${runId}`],
    ['rm','-f','container-a'], ['rm','-f','container-b'],
  ]);
  assert.throws(() => cleanupStaleContainers('../other', command), /Invalid run ID/);
});

test('Git merge conflict restores the prior integrated commit without losing changes', async () => fixture(async (_root, runDir, ws) => {
  const manager = new WorktreeManager(ws.root, runDir, '11111111-1111-4111-8111-111111111111');
  manager.initialize(plan.contracts);
  await writeFile(join(ws.root, 'shared.txt'), 'base\n');
  const git = (root: string, args: string[]) => execFileSync('git', ['-c', 'user.name=Harness', '-c', 'user.email=harness@localhost', ...args], { cwd: root, stdio: 'pipe' });
  git(ws.root, ['add', 'shared.txt']); git(ws.root, ['commit', '-q', '-m', 'shared base']);
  const start = manager.head();
  const a = manager.create('F', 1, start), b = manager.create('B', 1, start);
  await writeFile(join(a.worktree, 'shared.txt'), 'frontend\n');
  git(a.worktree, ['add', 'shared.txt']); git(a.worktree, ['commit', '-q', '-m', 'frontend']);
  await writeFile(join(b.worktree, 'shared.txt'), 'backend\n');
  git(b.worktree, ['add', 'shared.txt']); git(b.worktree, ['commit', '-q', '-m', 'backend']);
  assert.equal((await manager.merge(a, async () => [])).ok, true);
  const integrated = manager.head();
  const conflict = await manager.merge(b, async () => []);
  assert.equal(conflict.ok, false); assert.deepEqual(conflict.conflicts, ['shared.txt']);
  assert.equal(manager.head(), integrated);
  assert.equal(await ws.read('shared.txt'), 'frontend\n');
}));
