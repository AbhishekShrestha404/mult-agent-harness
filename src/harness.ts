import type { Action, BatchAction, Check, EventSink, Message, Model, Plan, Review, Runner } from './types.ts';
import type { Checkpoint } from './checkpoint.ts';
import { CheckpointStore } from './checkpoint.ts';
import { developerPrompt, plannerPrompt, replanPrompt, reviewerPrompt } from './prompts.ts';
import { Workspace } from './workspace.ts';
import { createHash } from 'node:crypto';
import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createBacklog, GitTaskCheckpointer, schedule, taskSpecs } from './tasks.ts';
import type { TaskRecord, TaskCheckpointer } from './tasks.ts';

function parse(raw: string): Record<string, unknown> {
  const clean = raw.trim().replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```$/, '');
  let data: unknown;
  try { data = JSON.parse(clean); }
  catch {
    // Some compatible free models wrap the requested JSON in prose. Extract one balanced object.
    let start = clean.indexOf('{'), depth = 0, quoted = false, escaped = false, end = -1;
    if (start < 0) throw new Error('Expected one JSON object.');
    for (let i = start; i < clean.length; i++) {
      const char = clean[i];
      if (escaped) { escaped = false; continue; }
      if (quoted && char === '\\') { escaped = true; continue; }
      if (char === '"') { quoted = !quoted; continue; }
      if (!quoted && char === '{') depth++;
      if (!quoted && char === '}' && --depth === 0) { end = i + 1; break; }
    }
    if (end < 0) throw new Error('Expected one JSON object.');
    data = JSON.parse(clean.slice(start, end));
  }
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('Expected one JSON object.');
  return data;
}
function strings(data: unknown): data is string[] { return Array.isArray(data) && data.every(v => typeof v === 'string' && v.trim().length > 0); }
function planOf(data: Record<string, unknown>): Plan {
  if (typeof data.summary !== 'string' || !data.summary.trim() || typeof data.stack !== 'string' || !data.stack.trim() || !Array.isArray(data.tasks) || !data.tasks.length || !strings(data.acceptanceCriteria) || !data.acceptanceCriteria.length) throw new Error('Invalid plan structure.');
  const tasks = strings(data.tasks) ? data.tasks : taskSpecs(data.tasks);
  return { summary: data.summary, stack: data.stack, tasks, acceptanceCriteria: data.acceptanceCriteria };
}
function reviewOf(data: Record<string, unknown>): Review {
  if (typeof data.approved !== 'boolean' || !strings(data.feedback)) throw new Error('Invalid review structure.');
  if (!data.approved && !data.feedback.length) throw new Error('Rejected review needs feedback.');
  return { approved: data.approved, feedback: data.feedback };
}
export class Harness {
  private model: Model; private ws: Workspace; private runner: Runner; private emit: EventSink;
  private maxRounds: number; private maxSteps: number; private store?: CheckpointStore; private allowNetwork: boolean;
  private checkpointer: TaskCheckpointer;
  private active?: Checkpoint; private baseElapsed = 0; private sessionStart = 0; private hasAttemptHook = false;
  private limits: { durationMs?: number; requests?: number; tokens?: number; cost?: number; iterations?: Partial<Record<'planner' | 'developer' | 'reviewer', number>>; validateFiles?: boolean; maxReplans?: number };
  constructor(model: Model, ws: Workspace, runner: Runner, emit: EventSink = () => {},
    maxRounds = 3, maxSteps = 28, store?: CheckpointStore, allowNetwork = false,
    limits: { durationMs?: number; requests?: number; tokens?: number; cost?: number; iterations?: Partial<Record<'planner' | 'developer' | 'reviewer', number>>; validateFiles?: boolean; maxReplans?: number } = {},
    checkpointer?: TaskCheckpointer) {
    this.model = model; this.ws = ws; this.runner = runner; this.emit = emit;
    this.maxRounds = maxRounds; this.maxSteps = maxSteps; this.store = store; this.allowNetwork = allowNetwork; this.limits = limits;
    this.checkpointer = checkpointer || new GitTaskCheckpointer(ws.root);
    if (model.setBeforeAttempt) { model.setBeforeAttempt(() => this.beforeRequest()); this.hasAttemptHook = true; }
  }
  private async save(state: Checkpoint) { state.elapsedMs = this.baseElapsed + Date.now() - this.sessionStart; await this.store?.save(state); }
  private budget() {
    const state = this.active!; const m = state.metrics!;
    if (this.limits.durationMs && this.baseElapsed + Date.now() - this.sessionStart >= this.limits.durationMs) throw new Error('Execution duration budget exhausted; checkpoint saved.');
    if (this.limits.requests && m.requests >= this.limits.requests) throw new Error('LLM request budget exhausted; checkpoint saved.');
    if (this.limits.tokens && m.tokens >= this.limits.tokens) throw new Error('Token budget exhausted; checkpoint saved.');
    if (this.limits.cost && m.costKnown && m.cost >= this.limits.cost) throw new Error('API cost budget exhausted; checkpoint saved.');
  }
  private beforeRequest() { this.budget(); this.active!.metrics!.requests++;
    return this.limits.durationMs ? this.limits.durationMs - (this.baseElapsed + Date.now() - this.sessionStart) : undefined;
  }
  onModelEvent(event: Record<string, unknown>) {
    if (!this.active) return;
    const metrics = this.active.metrics!;
    if (event.type === 'model_retry') { metrics.retries = (metrics.retries || 0) + 1; return; }
    if (event.type === 'model_failure') { metrics.failures = (metrics.failures || 0) + 1; return; }
    if (event.type === 'model_fallback') { metrics.fallbacks = (metrics.fallbacks || 0) + 1; return; }
    if (event.type !== 'model_response') return;
    const usage = event.usage as Record<string, unknown> | undefined;
    const tokens = Number(usage?.total_tokens ?? (Number(usage?.prompt_tokens || 0) + Number(usage?.completion_tokens || 0)));
    if (Number.isFinite(tokens)) this.active.metrics!.tokens += tokens;
    const cost = Number(event.cost);
    if (event.cost !== null && event.cost !== undefined && Number.isFinite(cost)) { this.active.metrics!.cost += cost; this.active.metrics!.costKnown = true; }
  }
  private async complete(role: 'planner' | 'developer' | 'reviewer', messages: Message[]) {
    if (!this.hasAttemptHook) this.beforeRequest(); else this.budget();
    this.emit({ type: 'progress', role, operation: 'model', step: this.active?.step, round: this.active?.round });
    const started = Date.now();
    try { return await this.model.complete(role, messages); }
    finally { if (this.active) this.active.metrics!.agentDurationMs![role] += Date.now() - started; }
  }
  async run(requirement: string, approve: (plan: Plan) => Promise<boolean>, resumed?: Checkpoint) {
    const state: Checkpoint = resumed || { version: 1, requirement, workspace: this.ws.root, allowNetwork: this.allowNetwork,
      stage: 'planning', approved: false, round: 1, feedback: [], checks: [], messages:
      [{ role: 'system', content: plannerPrompt }, { role: 'user', content: requirement }], step: 0, planAttempts: 0 };
    if (state.workspace !== this.ws.root || state.requirement !== requirement) throw new Error('Checkpoint does not match workspace or requirement.');
    state.metrics ||= { requests: 0, tokens: 0, cost: 0, costKnown: false, toolOperations: 0 };
    state.metrics.retries ||= 0; state.metrics.failures ||= 0; state.metrics.fallbacks ||= 0;
    state.metrics.agentDurationMs ||= { planner: 0, developer: 0, reviewer: 0 };
    state.taskSummary ||= []; this.active = state; this.baseElapsed = state.elapsedMs || 0; this.sessionStart = Date.now();
    await this.save(state);
    try { while (true) {
      if (state.stage === 'complete') return state.result!;
      if (this.limits.durationMs && this.baseElapsed + Date.now() - this.sessionStart >= this.limits.durationMs) this.budget();
      if (state.stage === 'planning') {
        if (state.planAttempts >= (this.limits.iterations?.planner || 3)) throw new Error('Planner failed to produce a valid plan.');
        const raw = await this.complete('planner', state.messages);
        state.planAttempts++;
        try {
          state.plan = planOf(parse(raw));
          if (typeof state.plan.tasks[0] === 'object') {
            state.backlog = createBacklog(state.plan.tasks as TaskRecord[]); state.stage = 'task_schedule'; state.approved = true;
          } else state.stage = 'approval';
          this.emit({ type: 'plan', plan: state.plan });
        } catch {
          state.messages.push({ role: 'assistant', content: raw }, { role: 'user', content: 'Invalid plan JSON. Return the exact required schema.' });
        }
        await this.save(state); continue;
      }
      if (state.stage === 'approval') {
        if (!await approve(state.plan!)) {
          state.result = { status: 'cancelled', plan: state.plan }; state.stage = 'complete'; await this.save(state); continue;
        }
        state.approved = true; state.stage = 'development'; state.messages = this.agentMessages(developerPrompt, this.developmentContext(state));
        state.step = 0; this.emit({ type: 'round', round: state.round }); await this.save(state); continue;
      }
      if (state.stage === 'task_schedule') {
        const next = schedule(state.backlog!);
        if (next) {
          next.status = 'in_progress'; next.attempts++; state.currentTaskId = next.id; state.round = next.attempts;
          state.stage = next.assignedRole === 'reviewer' ? 'review' : 'development';
          if (next.assignedRole === 'reviewer') next.status = 'in_review';
          state.messages = next.assignedRole === 'reviewer' ? this.agentMessages(reviewerPrompt, this.reviewContext(state)) : this.agentMessages(developerPrompt, this.developmentContext(state));
          state.step = 0;
          this.emit({ type: 'task', taskId: next.id, title: next.title, status: next.status, completed: state.backlog!.filter(t => t.status === 'completed').length, total: state.backlog!.length });
          await this.save(state); continue;
        }
        if (state.backlog!.every(t => t.status === 'completed')) {
          state.currentTaskId = undefined; state.stage = 'checks'; state.checks = []; state.round = 1;
          await this.save(state); continue;
        }
        if ((state.replans || 0) < (this.limits.maxReplans ?? 2)) {
          state.stage = 'task_replan'; state.replanAttempts = 0;
          state.messages = this.agentMessages(replanPrompt, { requirement: state.requirement, plan: state.plan, backlog: state.backlog });
          await this.save(state); continue;
        }
        for (const task of state.backlog!) if (task.status !== 'completed' && task.status !== 'failed') task.status = 'blocked';
        state.result = this.taskReport(state, 'needs-attention'); state.stage = 'complete'; await this.save(state); continue;
      }
      if (state.stage === 'task_replan') {
        if ((state.replans || 0) >= (this.limits.maxReplans ?? 2)) {
          state.stage = 'task_schedule'; await this.save(state); continue;
        }
        if ((state.replanAttempts || 0) >= 3) {
          state.replans = this.limits.maxReplans ?? 2; state.stage = 'task_schedule'; await this.save(state); continue;
        }
        const raw = await this.complete('planner', state.messages); state.replanAttempts = (state.replanAttempts || 0) + 1;
        try {
          const data = parse(raw); const specs = taskSpecs(data.tasks); const old = new Map(state.backlog!.map(t => [t.id, t]));
          for (const id of old.keys()) if (!specs.some(s => s.id === id)) throw new Error(`Replan omitted existing task ${id}.`);
          for (const task of state.backlog!.filter(t => t.status === 'completed')) {
            const replacement = specs.find(s => s.id === task.id);
            const previous = { id: task.id, title: task.title, description: task.description, dependencies: task.dependencies,
              acceptanceCriteria: task.acceptanceCriteria, assignedRole: task.assignedRole, priority: task.priority };
            if (!replacement || JSON.stringify(replacement) !== JSON.stringify(previous)) throw new Error('Replan must preserve completed tasks.');
          }
          state.backlog = specs.map(spec => {
            const prior = old.get(spec.id);
            return prior?.status === 'completed' ? prior : { ...spec, status: 'pending', attempts: 0, checks: [], feedback: [], issue: prior?.issue } as TaskRecord;
          });
          state.plan = { ...state.plan!, tasks: specs }; state.replans = (state.replans || 0) + 1;
          state.stage = 'task_schedule'; state.messages = [];
          this.emit({ type: 'replan', count: state.replans, total: specs.length });
        } catch (error) {
          state.messages.push({ role: 'assistant', content: raw }, { role: 'user', content: `Invalid replan: ${(error as Error).message}. Return the required schema.` });
        }
        await this.save(state); continue;
      }
      if (state.stage === 'development' || state.stage === 'review') {
        const reviewing = state.stage === 'review';
        if (state.step >= (this.limits.iterations?.[reviewing ? 'reviewer' : 'developer'] || this.maxSteps) && state.messages.at(-1)?.role !== 'assistant') {
          if (reviewing) state.review = { approved: false, feedback: ['Reviewer exceeded its step limit without a decision.'] };
          else state.summary = 'Developer reached step limit; implementation may be incomplete. Review actual files and checks.';
          await this.advance(state); continue;
        }
        const pending = state.messages.at(-1);
        const raw = pending?.role === 'assistant' ? pending.content : await this.complete(reviewing ? 'reviewer' : 'developer', state.messages);
        if (pending?.role !== 'assistant') {
          state.messages.push({ role: 'assistant', content: raw }); state.step++;
          // Save the received response before executing its action. An interrupted action may be repeated; writes are idempotent.
          await this.save(state);
        }
        try {
          const data = parse(raw);
          if (!reviewing && data.action === 'done') {
            if (typeof data.summary !== 'string' || !data.summary.trim()) throw new Error('Missing summary.');
            state.summary = data.summary; await this.advance(state); continue;
          }
          if (!reviewing && data.action === 'blocked' && state.currentTaskId) {
            const task = this.currentTask(state)!;
            if (typeof data.reason !== 'string' || !data.reason.trim()) throw new Error('Blocked task needs a reason.');
            task.status = 'blocked'; task.issue = data.reason; state.currentTaskId = undefined; state.stage = 'task_replan';
            state.replanAttempts = 0; state.messages = this.agentMessages(replanPrompt, { requirement: state.requirement, plan: state.plan, backlog: state.backlog, discoveredDependencies: data.dependencies });
            this.emit({ type: 'task', taskId: task.id, status: task.status, issue: task.issue }); await this.save(state); continue;
          }
          if (reviewing && data.action === 'review') {
            state.review = reviewOf(data); await this.advance(state); continue;
          }
          const operationStarted = Date.now();
          const result = await (data.action === 'batch' ? this.batch(data as BatchAction, reviewing, state) : this.act(data as Action, reviewing))
            .finally(() => { state.metrics!.agentDurationMs![reviewing ? 'reviewer' : 'developer'] += Date.now() - operationStarted; });
          if (data.action !== 'batch') state.metrics!.toolOperations++;
          this.emit({ type: 'tool', role: reviewing ? 'reviewer' : 'developer', step: state.step, action: data.action, ok: result.ok });
          state.messages.push({ role: 'user', content: JSON.stringify(result) });
          const paths = data.action === 'write' ? (data.files || []).map((f: { path: string }) => f.path).join(', ') :
            data.action === 'batch' ? (data.operations || []).flatMap((op: Action) => op.action === 'write' ? op.files.map(f => f.path) : []).join(', ') :
            typeof data.path === 'string' ? data.path : '';
          state.taskSummary!.push(`${reviewing ? 'reviewer' : 'developer'} ${data.action}${paths ? ` (${paths})` : ''}: ${result.ok ? 'ok' : `failed ${result.output.slice(-500)}`}`);
          state.taskSummary = state.taskSummary!.slice(-12);
          if (state.messages.length > 14) state.messages = [state.messages[0], state.messages[1],
            { role: 'user', content: `Earlier operations: ${state.taskSummary.join('; ')}` }, ...state.messages.slice(-10)];
        } catch (error) { state.messages.push({ role: 'user', content: JSON.stringify({ ok: false, error: (error as Error).message }) }); }
        await this.save(state); continue;
      }
      if (state.stage === 'checks') {
        const names = state.currentTaskId ? state.taskCheckNames || [] : this.limits.validateFiles ? ['required-files', 'install', 'test', 'build', 'smoke'] as const : ['install', 'test', 'build', 'smoke'] as const;
        if (state.checks.length < names.length) {
          const name = names[state.checks.length];
          this.emit({ type: 'progress', role: 'harness', operation: name, round: state.round });
          let check: Check;
          if (name === 'required-files') check = await this.requiredFiles();
          else if (name === 'install') {
            const fingerprint = await this.dependencyFingerprint();
            let installedDirectory = false;
            try { installedDirectory = (await lstat(join(this.ws.root, 'node_modules'))).isDirectory(); } catch { /* No installation to reuse. */ }
            check = fingerprint && installedDirectory && fingerprint === state.installedFingerprint ?
              { name: 'install', ok: true, output: 'Dependency manifests unchanged; previous installation reused.' } : await this.runner.install();
            if (check.ok) state.installedFingerprint = await this.dependencyFingerprint();
          } else check = await this.runner.check(name);
          state.checks.push(check); this.emit({ type: 'check', round: state.round, ...check }); await this.save(state); continue;
        }
        state.stage = 'review';
        if (state.currentTaskId) this.currentTask(state)!.status = 'in_review';
        state.messages = this.agentMessages(reviewerPrompt, this.reviewContext(state));
        state.step = 0; await this.save(state); continue;
      }
      throw new Error(`Invalid checkpoint stage: ${state.stage}`);
    } } catch (error) { await this.save(state); throw error; }
  }
  private agentMessages(prompt: string, context: unknown): Message[] {
    return [{ role: 'system', content: prompt }, { role: 'user', content: JSON.stringify(context) }];
  }
  private currentTask(state: Checkpoint): TaskRecord | undefined { return state.backlog?.find(t => t.id === state.currentTaskId); }
  private reviewContext(state: Checkpoint) {
    const task = this.currentTask(state);
    return task ? { task, summary: state.summary, checks: state.checks, acceptanceCriteria: task.acceptanceCriteria,
      completedDependencies: state.backlog!.filter(t => task.dependencies.includes(t.id)).map(t => ({ id: t.id, summary: t.summary })) } :
      { requirement: state.requirement, plan: state.plan, summary: state.summary, checks: state.checks, round: state.round };
  }
  private taskReport(state: Checkpoint, status: string) {
    const tasks = state.backlog!.map(({ id, title, status, attempts, checks, review, commit, issue }) => ({ id, title, status, attempts, checks, review, commit, issue }));
    return { status, plan: state.plan, tasks, checks: state.checks, review: state.review, metrics: state.metrics,
      elapsedMs: this.baseElapsed + Date.now() - this.sessionStart, agentDurationMs: state.metrics?.agentDurationMs,
      llmRequests: state.metrics?.requests, tokenConsumption: state.metrics?.tokens,
      reportedCostUsd: state.metrics?.costKnown ? state.metrics.cost : null,
      retries: state.metrics?.retries, failures: state.metrics?.failures, fallbacks: state.metrics?.fallbacks,
      validationResults: state.checks.filter(c => ['test', 'build', 'smoke'].includes(c.name)), replans: state.replans || 0,
      unresolvedIssues: tasks.filter(t => t.status !== 'completed').map(t => `${t.id}: ${t.issue || t.review?.feedback.join('; ') || t.status}`) };
  }
  private async requiredFiles(): Promise<Check> {
    const missing: string[] = [];
    for (const path of ['package.json', 'README.md']) {
      try { await this.ws.read(path); } catch { missing.push(path); }
    }
    if (!missing.includes('package.json')) {
      try {
        const pkg = JSON.parse(await this.ws.read('package.json'));
        for (const script of ['test', 'build', 'smoke']) if (typeof pkg.scripts?.[script] !== 'string' || !pkg.scripts[script].trim()) missing.push(`package.json script: ${script}`);
      } catch { missing.push('valid package.json'); }
    }
    return { name: 'required-files', ok: !missing.length, output: missing.length ? `Missing required files or scripts: ${missing.join(', ')}` : 'Required files and scripts found.' };
  }
  private async dependencyFingerprint(): Promise<string | undefined> {
    try {
      const hash = createHash('sha256');
      hash.update(await readFile(await this.ws.safe('package.json')));
      try { hash.update(await readFile(await this.ws.safe('package-lock.json'))); } catch { hash.update('no-lockfile'); }
      return hash.digest('hex');
    } catch { return undefined; }
  }
  private async batch(batch: BatchAction, readonly: boolean, state: Checkpoint): Promise<{ ok: boolean; output: string }> {
    if (!Array.isArray(batch.operations) || batch.operations.length < 1 || batch.operations.length > 12) throw new Error('Batch requires 1–12 operations.');
    const files = batch.operations.flatMap(op => op?.action === 'write' && Array.isArray(op.files) ? op.files : []);
    if (files.length > 24 || files.reduce((n, file) => n + Buffer.byteLength(typeof file?.content === 'string' ? file.content : ''), 0) > 1_000_000) throw new Error('Batch file limit exceeded.');
    const results: { index: number; action: string; ok: boolean; output: string }[] = [];
    for (let i = 0; i < batch.operations.length;) {
      const group: { op: Action; index: number }[] = [];
      if (['read', 'list'].includes(batch.operations[i]?.action)) {
        while (i < batch.operations.length && ['read', 'list'].includes(batch.operations[i]?.action)) { group.push({ op: batch.operations[i], index: i }); i++; }
      } else { group.push({ op: batch.operations[i], index: i }); i++; }
      const done = await Promise.all(group.map(async ({ op, index }) => {
        if (!op || !['read', 'list', 'write'].includes(op.action) || (readonly && op.action === 'write')) return { index, action: op?.action || 'invalid', ok: false, output: 'Operation not allowed in batch.' };
        try { const result = await this.act(op, readonly); return { index, action: op.action, ok: result.ok, output: result.output.slice(0, Math.min(12_000, Math.floor(18_000 / batch.operations.length))) }; }
        catch (e) { return { index, action: op.action, ok: false, output: (e as Error).message }; }
      }));
      results.push(...done); state.metrics!.toolOperations += done.length;
      for (const result of done) this.emit({ type: 'tool', role: readonly ? 'reviewer' : 'developer', action: result.action, ok: result.ok, index: result.index });
    }
    return { ok: results.every(r => r.ok), output: JSON.stringify(results) };
  }
  private developmentContext(state: Checkpoint) {
    const task = this.currentTask(state);
    if (task) return { project: state.plan?.summary, stack: state.plan?.stack, task,
      dependencies: state.backlog!.filter(t => task.dependencies.includes(t.id)).map(t => ({ id: t.id, title: t.title, summary: t.summary })),
      feedback: task.feedback, recentActions: state.taskSummary };
    return { requirement: state.requirement, plan: state.plan, feedback: state.feedback, round: state.round, recentActions: state.taskSummary };
  }
  private async advance(state: Checkpoint) {
    const task = this.currentTask(state);
    if (task && state.stage === 'development') {
      task.summary = state.summary; task.status = 'testing'; state.stage = 'checks'; state.checks = []; state.messages = []; state.step = 0;
      try { const pkg = JSON.parse(await this.ws.read('package.json'));
        const files = await this.ws.list();
        const hasTests = files.split('\n').some(path => /(^|\/)test\/|\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$/.test(path));
        state.taskCheckNames = typeof pkg.scripts?.test === 'string' && hasTests ? ['install', 'test'] : [];
      } catch { state.taskCheckNames = []; }
      this.emit({ type: 'task', taskId: task.id, status: task.status }); await this.save(state); return;
    }
    if (task && state.stage === 'review') {
      const failed = state.checks.filter(c => !c.ok);
      if (failed.length) state.review = { approved: false, feedback: [...state.review!.feedback, ...failed.map(c => `${c.name} failed: ${c.output.slice(-3000)}`)] };
      task.review = state.review; task.checks = state.checks;
      this.emit({ type: 'review', taskId: task.id, round: state.round, ...state.review });
      if (state.review!.approved) {
        task.commit = await this.checkpointer.checkpoint(task); task.status = 'completed'; task.feedback = [];
        state.currentTaskId = undefined; state.stage = 'task_schedule'; state.messages = []; state.step = 0;
        this.emit({ type: 'task', taskId: task.id, status: task.status, commit: task.commit,
          completed: state.backlog!.filter(t => t.status === 'completed').length, total: state.backlog!.length });
      } else if (task.assignedRole === 'developer' && task.attempts < this.maxRounds) {
        task.feedback = state.review!.feedback; task.attempts++; task.status = 'in_progress';
        state.round = task.attempts; state.stage = 'development'; state.messages = this.agentMessages(developerPrompt, this.developmentContext(state));
        state.step = 0; state.summary = undefined; state.review = undefined;
        this.emit({ type: 'task', taskId: task.id, status: task.status, attempt: task.attempts });
      } else {
        task.status = 'failed'; task.issue = state.review!.feedback.join('; '); state.currentTaskId = undefined;
        state.stage = 'task_replan'; state.replanAttempts = 0;
        state.messages = this.agentMessages(replanPrompt, { requirement: state.requirement, plan: state.plan, backlog: state.backlog });
        this.emit({ type: 'task', taskId: task.id, status: task.status, issue: task.issue });
      }
      await this.save(state); return;
    }
    if (state.stage === 'development') {
      this.emit({ type: 'development', round: state.round, summary: state.summary });
      state.stage = 'checks'; state.checks = []; state.messages = []; state.step = 0;
    } else {
      const failed = state.checks.filter(c => !c.ok);
      if (failed.length) state.review = { approved: false, feedback: [...state.review!.feedback, ...failed.map(c => `${c.name} failed: ${c.output.slice(-3000)}`)] };
      this.emit({ type: 'review', round: state.round, ...state.review });
      if (state.backlog) {
        state.result = this.taskReport(state, state.review!.approved ? 'approved' : 'needs-attention');
        if (!state.review!.approved) state.result.unresolvedIssues.push(...state.review!.feedback);
        state.stage = 'complete'; await this.save(state); return;
      }
      if (state.review!.approved || state.round >= this.maxRounds) {
        state.result = { status: state.review!.approved ? 'approved' : 'needs-attention', plan: state.plan, checks: state.checks, review: state.review, rounds: state.round };
        state.stage = 'complete';
      } else {
        state.feedback = state.review!.feedback; state.round++; state.summary = undefined; state.review = undefined;
        state.stage = 'development'; state.messages = this.agentMessages(developerPrompt, this.developmentContext(state)); state.step = 0;
        this.emit({ type: 'round', round: state.round });
      }
    }
    await this.save(state);
  }
  private async act(action: Action, readonly: boolean): Promise<{ ok: boolean; output: string }> {
    if (readonly && !['list', 'read'].includes(action.action)) throw new Error('Reviewer only has read access.');
    switch (action.action) {
      case 'list': return { ok: true, output: await this.ws.list(action.path) };
      case 'read': return { ok: true, output: (await this.ws.read(action.path)).slice(0, 12_000) };
      case 'write': return { ok: true, output: await this.ws.write(action.files) };
      case 'install': case 'check': return { ok: false, output: 'Verification runs automatically after development.' };
      default: throw new Error('Unsupported tool action.');
    }
  }
}
