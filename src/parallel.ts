import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { CheckpointStore } from './checkpoint.ts';
import type { Checkpoint } from './checkpoint.ts';
import { Harness } from './harness.ts';
import type { HarnessLimits } from './harness.ts';
import { AgentRegistry } from './agents.ts';
import { RequestGate, Semaphore } from './concurrency.ts';
import { DockerRunner, LimitedRunner } from './runner.ts';
import { Workspace } from './workspace.ts';
import { pathOwned, pathsConflict, schedule, taskSpecs } from './tasks.ts';
import type { TaskRecord } from './tasks.ts';
import type { Check, EventSink, Model, Runner } from './types.ts';

type Counters = { requests: number; tokens: number; cost: number; toolOperations: number; retries: number; failures: number; fallbacks: number;
  agentDurationMs: Record<string, number>; agentTokens: Record<string, number> };
type LeaseStatus = 'running' | 'validated' | 'integrating' | 'merged' | 'failed';
export type TaskLease = { taskId: string; attempt: number; branch: string; worktree: string; startCommit: string;
  workerDir: string; status: LeaseStatus; startedAt: number; finishedAt?: number; mergeCommit?: string;
  issue?: string; accounted?: Counters; mergeBase?: string; mergeDurationMs?: number };
export type ParallelState = { baseBranch: string; initialCommit: string; leases: Record<string, TaskLease>;
  mergeOrder: string[]; activeCount: number; maxActive: number; maxModelsObserved?: number; maxDockerObserved?: number; mergeOverheadMs?: number };
export type ParallelHooks = { save: () => Promise<void>; beforeAttempt: (role: string) => number | undefined; emit: EventSink };
export type ParallelOptions = { maxTasks: number; maxModels: number; maxDocker: number; minRequestIntervalMs: number;
  maxTaskAttempts: number; allowNetwork: boolean; runDir: string; workspace: string;
  maxRounds: number; maxSteps: number; workerLimits: HarnessLimits; registry: AgentRegistry;
  resources?: { cpus?: number; memoryMb?: number };
  createModel: (taskId: string, emit: EventSink, gate: RequestGate) => Model;
  createRunner?: (root: string) => Runner };

function git(root: string, args: string[]) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, env, timeout: 60_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function safeError(error: unknown) {
  const value = error as { message?: string; stderr?: Buffer | string };
  return String(value.stderr || value.message || error).slice(-4_000);
}
function metricsOf(state?: Checkpoint): Counters {
  const m = state?.metrics;
  return { requests: m?.requests || 0, tokens: m?.tokens || 0, cost: m?.cost || 0, toolOperations: m?.toolOperations || 0,
    retries: m?.retries || 0, failures: m?.failures || 0, fallbacks: m?.fallbacks || 0,
    agentDurationMs: m?.agentDurationMs || {}, agentTokens: m?.agentTokens || {} };
}

export class RunLock {
  private path: string;
  private constructor(path: string) { this.path = path; }
  static acquire(runDir: string) {
    const path = join(runDir, 'execution.lock');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, 'wx', 0o600);
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() })); closeSync(fd);
        return new RunLock(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let pid = 0;
        try { pid = Number(JSON.parse(readFileSync(path, 'utf8')).pid); } catch { /* Invalid locks require inspection. */ }
        if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid execution lock; inspect the run directory before removing it.');
        try { process.kill(pid, 0); throw new Error(`Run is already active under PID ${pid}.`); }
        catch (check) { if ((check as NodeJS.ErrnoException).code !== 'ESRCH') throw check; }
        unlinkSync(path);
      }
    }
    throw new Error('Unable to acquire run lock.');
  }
  release() { try { unlinkSync(this.path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
}

export class WorktreeManager {
  readonly root: string; readonly runDir: string; readonly runId: string;
  constructor(root: string, runDir: string, runId: string) { this.root = root; this.runDir = runDir; this.runId = runId; }
  initialize(contracts: unknown, allowDirty = false): { branch: string; commit: string } {
    if (!existsSync(join(this.root, '.git'))) {
      git(this.root, ['init', '-q', '-b', 'harness-main']);
      writeFileSync(join(this.root, '.gitignore'), 'node_modules/\ndist/\ncoverage/\n.env\n.env.*\n.npmrc\n', { mode: 0o600 });
      writeFileSync(join(this.root, '.harness-contracts.json'), JSON.stringify(contracts || {}, null, 2), { mode: 0o600 });
      git(this.root, ['add', '--', '.gitignore', '.harness-contracts.json']);
      git(this.root, ['-c', 'user.name=Harness', '-c', 'user.email=harness@localhost', 'commit', '-q', '-m', 'harness: establish shared contracts']);
    }
    if (resolve(git(this.root, ['rev-parse', '--show-toplevel'])) !== resolve(this.root)) throw new Error('Workspace is not the expected Git repository.');
    if (!allowDirty) this.ensureClean();
    return { branch: git(this.root, ['branch', '--show-current']), commit: git(this.root, ['rev-parse', 'HEAD']) };
  }
  ensureClean() { if (git(this.root, ['status', '--porcelain'])) throw new Error('Integration workspace has uncommitted changes.'); }
  head() { return git(this.root, ['rev-parse', 'HEAD']); }
  isAncestor(commit: string) { return spawnSync('git', ['merge-base', '--is-ancestor', commit, 'HEAD'], { cwd: this.root, stdio: 'ignore' }).status === 0; }
  create(taskId: string, attempt: number, startCommit: string): TaskLease {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(taskId) || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Invalid worktree task identity.');
    const branch = `harness/${this.runId}/${taskId}-${attempt}`;
    const worktree = join(this.runDir, 'worktrees', taskId, `attempt-${attempt}`);
    const workerDir = join(this.runDir, 'tasks', taskId, `attempt-${attempt}`);
    mkdirSync(dirname(worktree), { recursive: true, mode: 0o700 });
    mkdirSync(workerDir, { recursive: true, mode: 0o700 });
    if (existsSync(worktree)) {
      if (realpathSync(git(worktree, ['rev-parse', '--show-toplevel'])) !== realpathSync(worktree) || git(worktree, ['branch', '--show-current']) !== branch)
        throw new Error(`Unexpected existing task worktree: ${worktree}`);
    } else {
      git(this.root, ['worktree', 'prune']);
      const branchExists = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: this.root, stdio: 'ignore' }).status === 0;
      git(this.root, branchExists ? ['worktree', 'add', '-q', worktree, branch] : ['worktree', 'add', '-q', '-b', branch, worktree, startCommit]);
    }
    return { taskId, attempt, branch, worktree, workerDir, startCommit, status: 'running', startedAt: Date.now() };
  }
  verify(lease: TaskLease) {
    if (!existsSync(lease.worktree) || realpathSync(git(lease.worktree, ['rev-parse', '--show-toplevel'])) !== realpathSync(lease.worktree) ||
      git(lease.worktree, ['branch', '--show-current']) !== lease.branch) throw new Error(`Stale or invalid worktree for ${lease.taskId}.`);
    if (spawnSync('git', ['merge-base', '--is-ancestor', lease.startCommit, 'HEAD'], { cwd: lease.worktree, stdio: 'ignore' }).status !== 0)
      throw new Error(`Task worktree history changed for ${lease.taskId}.`);
  }
  changedFiles(lease: TaskLease) {
    this.verify(lease);
    if (git(lease.worktree, ['status', '--porcelain'])) throw new Error(`Task worktree has uncommitted changes: ${lease.taskId}.`);
    return git(lease.worktree, ['diff', '--name-only', `${lease.startCommit}..HEAD`]).split('\n').filter(Boolean);
  }
  merged(lease: TaskLease) {
    const result = spawnSync('git', ['merge-base', '--is-ancestor', lease.branch, 'HEAD'], { cwd: this.root, stdio: 'ignore' });
    return result.status === 0;
  }
  rollback(commit: string) {
    if (existsSync(join(this.root, '.git', 'MERGE_HEAD'))) { try { git(this.root, ['merge', '--abort']); } catch { /* Hard reset below restores the known commit. */ } }
    git(this.root, ['reset', '--hard', commit]);
    git(this.root, ['clean', '-fd', '--']);
  }
  async merge(lease: TaskLease, validate: () => Promise<Check[]>): Promise<{ ok: boolean; commit?: string; checks: Check[]; reason?: string; conflicts?: string[] }> {
    if (this.merged(lease)) return { ok: true, commit: this.head(), checks: [] };
    const before = this.head();
    if (git(this.root, ['status', '--porcelain'])) throw new Error('Integration workspace has uncommitted changes.');
    try { git(this.root, ['merge', '--no-ff', '--no-commit', lease.branch]); }
    catch (error) {
      let conflicts: string[] = [];
      try { conflicts = git(this.root, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean); } catch { /* Keep original failure. */ }
      this.rollback(before);
      return { ok: false, checks: [], reason: safeError(error), conflicts };
    }
    let checks: Check[];
    try { checks = await validate(); }
    catch (error) { this.rollback(before); return { ok: false, checks: [], reason: safeError(error) }; }
    if (checks.some(check => !check.ok)) {
      this.rollback(before);
      return { ok: false, checks, reason: checks.filter(check => !check.ok).map(check => `${check.name}: ${check.output}`).join('; ').slice(-4_000) };
    }
    git(this.root, ['add', '-A', '--', '.', ':!node_modules', ':!**/node_modules', ':!dist', ':!**/dist', ':!coverage', ':!**/coverage',
      ':!.env', ':!**/.env', ':!.env.*', ':!**/.env.*', ':!.npmrc', ':!**/.npmrc', ':!.ssh', ':!**/.ssh', ':!.aws', ':!**/.aws']);
    git(this.root, ['-c', 'user.name=Harness', '-c', 'user.email=harness@localhost', 'commit', '-q', '-m', `integrate task ${lease.taskId}`]);
    return { ok: true, commit: this.head(), checks };
  }
  remove(lease: TaskLease) { if (existsSync(lease.worktree)) git(this.root, ['worktree', 'remove', '--force', lease.worktree]); }
}

export class ParallelExecutor {
  private gate: RequestGate;
  private dockerSlots: Semaphore;
  private manager: WorktreeManager;
  private options: ParallelOptions;
  constructor(options: ParallelOptions) {
    this.options = options;
    if (!Number.isSafeInteger(options.maxTasks) || options.maxTasks < 1) throw new Error('Invalid parallel task limit.');
    this.gate = new RequestGate(options.maxModels, options.minRequestIntervalMs);
    this.dockerSlots = new Semaphore(options.maxDocker);
    this.manager = new WorktreeManager(options.workspace, options.runDir, resolve(options.runDir).split('/').at(-1)!);
  }
  get requestGate() { return this.gate; }
  get activity() { return { modelRequests: this.gate.active, dockerContainers: this.dockerSlots.active }; }
  private workerEvent(lease: TaskLease, hooks: ParallelHooks): EventSink {
    return event => {
      appendFileSync(join(lease.workerDir, 'events.jsonl'), JSON.stringify({ time: new Date().toISOString(), taskId: lease.taskId, ...event }) + '\n', { mode: 0o600 });
      hooks.emit({ taskId: lease.taskId, ...event });
    };
  }
  private workerRunner(root: string, taskId?: string) {
    return new LimitedRunner(this.options.createRunner ? this.options.createRunner(root) :
      new DockerRunner(root, this.options.allowNetwork, { ...this.options.resources,
        runId: this.manager.runId, taskId: taskId || 'integration' }), this.dockerSlots);
  }
  private async account(state: Checkpoint, lease: TaskLease, recoverEvents = false) {
    let worker: Checkpoint;
    try { worker = await new CheckpointStore(lease.workerDir).load(); } catch { return; }
    const now = metricsOf(worker), prior = lease.accounted || metricsOf();
    const parent = state.metrics!;
    // Request and usage events update the live parent. Reconcile only saved worker progress after a restart.
    for (const key of ['toolOperations'] as const) parent[key] += now[key] - prior[key];
    if (recoverEvents) {
      for (const key of ['requests', 'tokens', 'cost', 'retries', 'failures', 'fallbacks'] as const)
        (parent as any)[key] = ((parent as any)[key] || 0) + now[key] - prior[key];
      if (worker.metrics?.costKnown) parent.costKnown = true;
      for (const [role, tokens] of Object.entries(now.agentTokens))
        parent.agentTokens![role] = (parent.agentTokens![role] || 0) + tokens - (prior.agentTokens[role] || 0);
    }
    for (const [role, duration] of Object.entries(now.agentDurationMs))
      parent.agentDurationMs![role] = (parent.agentDurationMs![role] || 0) + duration - (prior.agentDurationMs[role] || 0);
    lease.accounted = now;
  }
  private async applyWorkerProtection(state: Checkpoint, lease: TaskLease) {
    const worker = await new CheckpointStore(lease.workerDir).load();
    state.protectedTests = { ...(state.protectedTests || {}), ...(worker.protectedTests || {}) };
    state.protectedTestScript = worker.protectedTestScript || state.protectedTestScript;
  }
  private async recover(state: Checkpoint, hooks: ParallelHooks) {
    const parallel = state.parallel!;
    for (const lease of Object.values(parallel.leases)) {
      const task = state.backlog!.find(item => item.id === lease.taskId);
      if (!task) continue;
      if (lease.status === 'running' || lease.status === 'validated' || lease.status === 'integrating') await this.account(state, lease, true);
      if (lease.status === 'merged') { task.status = 'completed'; continue; }
      if (lease.status === 'integrating') {
        if (this.manager.merged(lease)) {
          lease.status = 'merged'; lease.mergeCommit = this.manager.head(); task.status = 'completed'; task.commit = lease.mergeCommit;
          await this.account(state, lease); await this.applyWorkerProtection(state, lease); continue;
        }
        if (lease.mergeBase) this.manager.rollback(lease.mergeBase);
        lease.status = 'validated';
      }
      if (lease.status === 'running') {
        try { this.manager.verify(lease); task.status = 'ready'; }
        catch (error) { lease.status = 'failed'; lease.issue = safeError(error); task.status = 'failed'; task.issue = lease.issue; hooks.emit({ type: 'parallel_recovery_failure', taskId: task.id, error: lease.issue }); }
      } else if (lease.status === 'validated') task.status = 'ready';
    }
  }
  private select(state: Checkpoint) {
    schedule(state.backlog!);
    const ready = state.backlog!.filter(task => task.status === 'ready').sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    const chosen: TaskRecord[] = [];
    for (const task of ready) {
      if (chosen.length >= this.options.maxTasks) break;
      if (!chosen.length) { chosen.push(task); continue; }
      if (!state.plan?.contracts || !task.ownedPaths?.length || chosen.some(other => !other.ownedPaths?.length || pathsConflict(task.ownedPaths!, other.ownedPaths!))) continue;
      chosen.push(task);
    }
    return chosen;
  }
  private workerState(parent: Checkpoint, task: TaskRecord, lease: TaskLease): Checkpoint {
    const dependencies = parent.backlog!.filter(item => task.dependencies.includes(item.id)).map(item => ({ id: item.id, title: item.title, handoff: item.handoff }));
    const taskCopy: TaskRecord = { ...task, dependencies: [], status: 'pending', attempts: 0, checks: [], feedback: lease.attempt > 1 ? [task.issue || 'Retry after task or integration failure.'] : [] };
    return { version: 1, requirement: parent.requirement, workspace: lease.worktree, allowNetwork: parent.allowNetwork,
      stage: 'task_schedule', approved: true, round: 1, feedback: [], checks: [], messages: [], step: 0, planAttempts: 1,
      plan: { ...parent.plan!, tasks: [taskCopy] }, backlog: [taskCopy], qaEnabled: parent.qaEnabled,
      sharedContracts: parent.plan?.contracts, externalDependencies: dependencies,
      protectedTests: { ...(parent.protectedTests || {}) }, protectedTestScript: parent.protectedTestScript };
  }
  private allowedForTask(task: TaskRecord) {
    if (!task.ownedPaths?.length) return undefined;
    return [...task.ownedPaths, `test/${task.id}/`, `tests/${task.id}/`,
      ...(pathOwned('package.json', task.ownedPaths) ? ['package-lock.json'] : [])];
  }
  private async execute(state: Checkpoint, task: TaskRecord, lease: TaskLease, hooks: ParallelHooks) {
    this.manager.verify(lease);
    const store = new CheckpointStore(lease.workerDir);
    let worker: Checkpoint;
    try { worker = await store.load(); }
    catch { worker = this.workerState(state, task, lease); await store.save(worker); }
    const holder: { harness?: Harness } = {};
    const parentEmit = this.workerEvent(lease, hooks);
    const emit: EventSink = event => { parentEmit(event); holder.harness?.onModelEvent(event); };
    const model = this.options.createModel(task.id, emit, this.gate);
    if ('setGlobalBeforeAttempt' in model && typeof model.setGlobalBeforeAttempt === 'function')
      (model as Model & { setGlobalBeforeAttempt: (hook: (role: string) => number | undefined) => void }).setGlobalBeforeAttempt(hooks.beforeAttempt);
    else {
      const underlying = model;
      const wrapped: Model = { complete: async (role, messages) => {
        const release = await this.gate.acquire();
        try { hooks.beforeAttempt(role); emit({ type: 'model_request', role, model: 'mock', attempt: 1 });
          const started = Date.now(); const value = await underlying.complete(role, messages);
          emit({ type: 'model_response', role, requestedModel: 'mock', attempt: 1, elapsedMs: Date.now() - started }); return value; }
        finally { release(); }
      } };
      return this.runWorker(state, task, lease, worker, store, wrapped, emit, holder);
    }
    return this.runWorker(state, task, lease, worker, store, model, emit, holder);
  }
  private async runWorker(state: Checkpoint, task: TaskRecord, lease: TaskLease, worker: Checkpoint, store: CheckpointStore, model: Model, emit: EventSink,
    holder: { harness?: Harness }) {
    const allowed = this.allowedForTask(task);
    const limits: HarnessLimits = { ...this.options.workerLimits, taskOnly: true, requireQA: !!state.qaEnabled,
      allowedWritePaths: allowed, maxReplans: 0, parallel: undefined };
    const harness = new Harness(model, new Workspace(lease.worktree), this.workerRunner(lease.worktree, task.id), emit,
      this.options.maxRounds, this.options.maxSteps, store, this.options.allowNetwork, limits, undefined, this.options.registry);
    holder.harness = harness;
    return harness.run(state.requirement, async () => true, worker);
  }
  private async integrateChecks() {
    const ws = new Workspace(this.options.workspace);
    let pkg: { scripts?: Record<string, string> };
    try { pkg = JSON.parse(await ws.read('package.json')); }
    catch { return [{ name: 'integration-test', ok: false, output: 'Missing valid package.json.' }]; }
    if (!pkg.scripts?.test) return [{ name: 'integration-test', ok: false, output: 'Missing npm test script.' }];
    const runner = this.workerRunner(this.options.workspace);
    const install = await runner.install(); if (!install.ok) return [install];
    return [install, await runner.check('test')];
  }
  private async finish(state: Checkpoint, task: TaskRecord, lease: TaskLease, result: Record<string, any>, hooks: ParallelHooks) {
    await this.account(state, lease);
    if (result.status !== 'approved' || result.tasks?.[0]?.status !== 'completed') {
      lease.status = 'failed'; lease.issue = result.unresolvedIssues?.join('; ') || `Task ended ${result.status}`;
      lease.finishedAt = Date.now(); task.durationMs = (task.durationMs || 0) + lease.finishedAt - lease.startedAt;
      task.issue = lease.issue;
      task.status = lease.attempt < this.options.maxTaskAttempts ? 'ready' : 'failed';
      this.manager.remove(lease);
      hooks.emit({ type: 'parallel_task_failure', taskId: task.id, attempt: lease.attempt, error: lease.issue });
      return;
    }
    const changed = this.manager.changedFiles(lease);
    const allowed = this.allowedForTask(task);
    const outside = allowed ? changed.filter(path => !pathOwned(path, allowed)) : [];
    if (outside.length) {
      lease.status = 'failed'; lease.issue = `Task changed unowned files: ${outside.join(', ')}`;
      task.issue = lease.issue; task.status = 'failed';
      this.manager.remove(lease);
      hooks.emit({ type: 'parallel_task_failure', taskId: task.id, attempt: lease.attempt, error: lease.issue }); return;
    }
    lease.status = 'validated'; lease.finishedAt = Date.now();
    const workerTask = result.tasks[0];
    task.handoff = workerTask.handoff; task.qaSummary = workerTask.qaSummary; task.qaIssues = workerTask.qaIssues;
    task.qaTestFiles = workerTask.qaTestFiles; task.review = workerTask.review; task.checks = workerTask.checks;
    if (task.handoff) task.handoff.dependencies = [...task.dependencies];
    hooks.emit({ type: 'parallel_task_validated', taskId: task.id, attempt: lease.attempt,
      durationMs: lease.finishedAt - lease.startedAt, changedFiles: changed });
  }
  private async integrate(state: Checkpoint, task: TaskRecord, lease: TaskLease, hooks: ParallelHooks) {
    lease.status = 'integrating'; lease.mergeBase = this.manager.head(); await hooks.save();
    hooks.emit({ type: 'merge_start', taskId: task.id, branch: lease.branch, baseCommit: lease.mergeBase });
    const started = Date.now();
    const merged = await this.manager.merge(lease, () => this.integrateChecks());
    lease.mergeDurationMs = Date.now() - started;
    state.parallel!.mergeOverheadMs = (state.parallel!.mergeOverheadMs || 0) + lease.mergeDurationMs;
    if (merged.ok) {
      lease.status = 'merged'; lease.mergeCommit = merged.commit; task.status = 'completed'; task.commit = merged.commit;
      task.durationMs = (task.durationMs || 0) + Date.now() - lease.startedAt;
      await this.applyWorkerProtection(state, lease);
      task.checks = [...(task.checks || []), ...merged.checks];
      if (task.handoff) task.handoff.validationResults = [...task.checks];
      state.parallel!.mergeOrder.push(task.id); this.manager.remove(lease);
      hooks.emit({ type: 'merge_complete', taskId: task.id, commit: merged.commit, checks: merged.checks, mergeDurationMs: lease.mergeDurationMs,
        activeModels: this.gate.active, activeDocker: this.dockerSlots.active });
      hooks.emit({ type: 'task', taskId: task.id, status: 'completed', commit: merged.commit,
        completed: state.backlog!.filter(item => item.status === 'completed').length, total: state.backlog!.length });
    } else {
      const conflictOwned = !merged.conflicts?.length || merged.conflicts.every(path => task.ownedPaths?.length && pathOwned(path, task.ownedPaths));
      lease.status = 'failed';
      lease.issue = merged.conflicts?.length ? `Resolve conflicts in ${merged.conflicts.join(', ')} against the integrated base; preserve both sets of changes. ${merged.reason || ''}` : merged.reason;
      task.issue = lease.issue;
      task.durationMs = (task.durationMs || 0) + Date.now() - lease.startedAt;
      task.checks = [...(task.checks || []), ...merged.checks];
      task.status = conflictOwned && lease.attempt < this.options.maxTaskAttempts ? 'ready' : 'failed';
      this.manager.remove(lease);
      hooks.emit({ type: 'merge_failure', taskId: task.id, attempt: lease.attempt, conflicts: merged.conflicts,
        retry: task.status === 'ready', error: merged.reason, checks: merged.checks });
    }
  }
  async runWave(state: Checkpoint, hooks: ParallelHooks): Promise<boolean> {
    if (!state.backlog?.length) return false;
    taskSpecs(state.backlog, this.options.registry);
    if (!state.parallel && (!state.plan?.contracts || !state.backlog.some(task => task.ownedPaths?.length))) {
      hooks.emit({ type: 'parallel_deferred', reason: 'Plan needs shared contracts and task file ownership; using sequential execution.' });
      return false;
    }
    if (!state.parallel) {
      const start = this.manager.initialize(state.plan?.contracts);
      state.parallel = { baseBranch: start.branch, initialCommit: start.commit, leases: {}, mergeOrder: [], activeCount: 0, maxActive: 0 };
      hooks.emit({ type: 'shared_contracts', contracts: state.plan?.contracts || null, baseCommit: start.commit });
      await hooks.save();
    } else {
      const current = this.manager.initialize(state.plan?.contracts, true);
      if (current.branch !== state.parallel.baseBranch || !this.manager.isAncestor(state.parallel.initialCommit))
        throw new Error('Integration branch changed since the parallel run started.');
      await this.recover(state, hooks);
      this.manager.ensureClean();
      hooks.emit({ type: 'parallel_usage_reconciled', totalCostUsd: state.metrics?.cost || 0,
        costKnown: !!state.metrics?.costKnown, llmRequests: state.metrics?.requests || 0 });
    }
    const chosen = this.select(state);
    if (!chosen.length) {
      if (state.backlog.some(task => task.status !== 'completed'))
        hooks.emit({ type: 'parallel_deadlock', tasks: state.backlog.filter(task => task.status !== 'completed').map(task =>
          ({ id: task.id, status: task.status, dependencies: task.dependencies })) });
      return false;
    }
    const work = chosen.map(task => {
      const existing = state.parallel!.leases[task.id];
      const lease = existing?.status === 'running' || existing?.status === 'validated' ? existing :
        this.manager.create(task.id, (existing?.attempt || 0) + 1, this.manager.head());
      state.parallel!.leases[task.id] = lease; task.status = 'in_progress'; task.attempts = lease.attempt;
      hooks.emit({ type: 'parallel_task_start', taskId: task.id, role: task.assignedRole, attempt: lease.attempt,
        branch: lease.branch, startCommit: lease.startCommit, dependencies: task.dependencies,
        dependencyStatus: task.dependencies.map(id => ({ id, status: state.backlog!.find(item => item.id === id)?.status })) });
      return { task, lease };
    });
    state.parallel.activeCount = work.length; state.parallel.maxActive = Math.max(state.parallel.maxActive, work.length);
    hooks.emit({ type: 'parallel_wave', activeCount: work.length, tasks: work.map(item => item.task.id),
      totalCostUsd: state.metrics?.cost || 0 });
    await hooks.save();
    const outcomes = await Promise.allSettled(work.map(async ({ task, lease }) => {
      if (lease.status === 'validated') return { status: 'approved', tasks: [{ status: 'completed' }] };
      return this.execute(state, task, lease, hooks);
    }));
    let fatal: Error | undefined;
    for (let i = 0; i < work.length; i++) {
      const { task, lease } = work[i]; const outcome = outcomes[i];
      if (outcome.status === 'fulfilled') {
        if (lease.status !== 'validated') await this.finish(state, task, lease, outcome.value, hooks);
        if (lease.status === 'validated') await this.integrate(state, task, lease, hooks);
      } else {
        await this.account(state, lease); lease.issue = safeError(outcome.reason);
        const interrupted = /HTTP 40[123]|payment|authentication|Set LLM_|LLM_FREE_ONLY|budget exhausted/i.test(lease.issue);
        if (interrupted) {
          lease.status = 'running'; task.status = 'in_progress';
          hooks.emit({ type: 'parallel_task_interrupted', taskId: task.id, attempt: lease.attempt, error: lease.issue });
          fatal ||= new Error(lease.issue);
        } else {
          lease.status = 'failed'; task.issue = lease.issue; task.status = lease.attempt < this.options.maxTaskAttempts ? 'ready' : 'failed';
          task.durationMs = (task.durationMs || 0) + Date.now() - lease.startedAt;
          this.manager.remove(lease);
          hooks.emit({ type: 'parallel_task_failure', taskId: task.id, attempt: lease.attempt, retry: task.status === 'ready', error: lease.issue });
        }
      }
      await hooks.save();
    }
    state.parallel.activeCount = 0;
    state.parallel.maxModelsObserved = Math.max(state.parallel.maxModelsObserved || 0, this.gate.maxActive);
    state.parallel.maxDockerObserved = Math.max(state.parallel.maxDockerObserved || 0, this.dockerSlots.maxActive);
    await hooks.save();
    if (fatal) throw fatal;
    return true;
  }
}
