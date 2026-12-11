import type { Action, BatchAction, Check, EventSink, Message, Model, Plan, Review, Runner, SharedContracts } from './types.ts';
import type { Checkpoint } from './checkpoint.ts';
import { CheckpointStore } from './checkpoint.ts';
import { developerPrompt, replanPrompt } from './prompts.ts';
import { Workspace } from './workspace.ts';
import { createHash } from 'node:crypto';
import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createBacklog, GitTaskCheckpointer, pathOwned, schedule, taskSpecs } from './tasks.ts';
import type { TaskRecord, TaskCheckpointer } from './tasks.ts';
import { AgentRegistry } from './agents.ts';
import type { AgentDefinition } from './agents.ts';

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
function planOf(data: Record<string, unknown>, registry: AgentRegistry): Plan {
  if (typeof data.summary !== 'string' || !data.summary.trim() || typeof data.stack !== 'string' || !data.stack.trim() || !Array.isArray(data.tasks) || !data.tasks.length || !strings(data.acceptanceCriteria) || !data.acceptanceCriteria.length) throw new Error('Invalid plan structure.');
  const tasks = strings(data.tasks) ? data.tasks : taskSpecs(data.tasks, registry);
  let contracts: SharedContracts | undefined;
  if (data.contracts !== undefined) {
    const value = data.contracts as Record<string, unknown>;
    if (!value || typeof value !== 'object' || !['api', 'database', 'types', 'directories', 'integration'].every(key => strings(value[key]))) throw new Error('Invalid shared contracts.');
    contracts = value as SharedContracts;
  }
  return { summary: data.summary, stack: data.stack, tasks, acceptanceCriteria: data.acceptanceCriteria, ...(contracts ? { contracts } : {}) };
}
function reviewOf(data: Record<string, unknown>): Review {
  if (typeof data.approved !== 'boolean' || !strings(data.feedback)) throw new Error('Invalid review structure.');
  if (!data.approved && !data.feedback.length) throw new Error('Rejected review needs feedback.');
  return { approved: data.approved, feedback: data.feedback };
}
export type HarnessLimits = { durationMs?: number; requests?: number; tokens?: number; cost?: number;
  iterations?: Record<string, number | undefined>; validateFiles?: boolean; maxReplans?: number;
  requireQA?: boolean; taskOnly?: boolean; allowedWritePaths?: string[]; parallel?: import('./parallel.ts').ParallelExecutor };
export class Harness {
  private model: Model; private ws: Workspace; private runner: Runner; private emit: EventSink;
  private maxRounds: number; private maxSteps: number; private store?: CheckpointStore; private allowNetwork: boolean;
  private checkpointer: TaskCheckpointer;
  private registry: AgentRegistry;
  private active?: Checkpoint; private baseElapsed = 0; private sessionStart = 0; private hasAttemptHook = false;
  private limits: HarnessLimits;
  constructor(model: Model, ws: Workspace, runner: Runner, emit: EventSink = () => {},
    maxRounds = 3, maxSteps = 28, store?: CheckpointStore, allowNetwork = false,
    limits: HarnessLimits = {},
    checkpointer?: TaskCheckpointer, registry: AgentRegistry = new AgentRegistry()) {
    this.model = model; this.ws = ws; this.runner = runner; this.emit = emit;
    this.maxRounds = maxRounds; this.maxSteps = maxSteps; this.store = store; this.allowNetwork = allowNetwork; this.limits = limits;
    this.checkpointer = checkpointer || new GitTaskCheckpointer(ws.root);
    this.registry = registry;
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
  private beforeParallelRequest(role: string) {
    const agent = this.registry.get(role);
    if (agent?.maxTokens && (this.active?.metrics?.agentTokens?.[role] || 0) >= agent.maxTokens) throw new Error(`${role} token budget exhausted; checkpoint saved.`);
    if (agent?.maxDurationMs && (this.active?.metrics?.agentDurationMs?.[role] || 0) >= agent.maxDurationMs) throw new Error(`${role} duration budget exhausted; checkpoint saved.`);
    return this.beforeRequest();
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
    if (Number.isFinite(tokens)) {
      this.active.metrics!.tokens += tokens;
      const role = String(event.role || 'unknown');
      this.active.metrics!.agentTokens![role] = (this.active.metrics!.agentTokens![role] || 0) + tokens;
    }
    const cost = Number(event.cost);
    if (event.cost !== null && event.cost !== undefined && Number.isFinite(cost)) { this.active.metrics!.cost += cost; this.active.metrics!.costKnown = true; }
  }
  private async complete(role: string, messages: Message[]) {
    const agent = this.registry.get(role);
    if (agent?.maxTokens && (this.active?.metrics?.agentTokens?.[role] || 0) >= agent.maxTokens) throw new Error(`${role} token budget exhausted; checkpoint saved.`);
    if (agent?.maxDurationMs && (this.active?.metrics?.agentDurationMs?.[role] || 0) >= agent.maxDurationMs) throw new Error(`${role} duration budget exhausted; checkpoint saved.`);
    if (!this.hasAttemptHook) this.beforeRequest(); else this.budget();
    this.emit({ type: 'progress', role, operation: 'model', step: this.active?.step, round: this.active?.round });
    const started = Date.now();
    try { return await this.model.complete(role, messages); }
    finally { if (this.active) this.active.metrics!.agentDurationMs![role] = (this.active.metrics!.agentDurationMs![role] || 0) + Date.now() - started; }
  }
  async run(requirement: string, approve: (plan: Plan) => Promise<boolean>, resumed?: Checkpoint) {
    const state: Checkpoint = resumed || { version: 1, requirement, workspace: this.ws.root, allowNetwork: this.allowNetwork,
      stage: 'planning', approved: false, round: 1, feedback: [], checks: [], messages:
      [{ role: 'system', content: this.plannerSystemPrompt() }, { role: 'user', content: requirement }], step: 0, planAttempts: 0,
      qaEnabled: !!this.limits.requireQA, parallelRequested: !!this.limits.parallel };
    if (state.workspace !== this.ws.root || state.requirement !== requirement) throw new Error('Checkpoint does not match workspace or requirement.');
    state.metrics ||= { requests: 0, tokens: 0, cost: 0, costKnown: false, toolOperations: 0 };
    state.metrics.retries ||= 0; state.metrics.failures ||= 0; state.metrics.fallbacks ||= 0;
    state.metrics.agentDurationMs ||= { planner: 0, developer: 0, reviewer: 0 };
    state.metrics.agentTokens ||= {};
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
          state.plan = planOf(parse(raw), this.registry);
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
        if (this.limits.parallel && await this.limits.parallel.runWave(state, {
          save: () => this.save(state), beforeAttempt: role => this.beforeParallelRequest(role), emit: this.emit,
        })) { await this.save(state); continue; }
        const next = schedule(state.backlog!);
        if (next) {
          next.status = 'in_progress'; next.attempts++; state.currentTaskId = next.id; state.round = next.attempts;
          state.startedAt = Date.now();
          state.checks = []; state.summary = undefined; state.review = undefined; state.taskSummary = [];
          const agent = this.registry.resolve(next.assignedRole, next.category || (next.assignedRole === 'reviewer' ? 'review' : this.registry.get(next.assignedRole)!.categories[0]));
          next.effectiveAgentId = agent.id;
          state.stage = agent.kind === 'review' ? (state.qaEnabled ? 'checks' : 'review') : agent.kind === 'qa' ? 'qa' : 'development';
          if (agent.kind === 'review') next.status = 'in_review';
          if (agent.kind === 'qa') next.status = 'testing';
          if (agent.kind === 'review' && state.qaEnabled) state.taskCheckNames = ['qa-integrity', 'install', 'test'];
          state.modifiedFiles = []; state.qaWrittenFiles = [];
          state.messages = this.agentMessages(agent.systemPrompt, agent.kind === 'review' ? this.reviewContext(state) :
            agent.kind === 'qa' ? this.qaContext(state) : this.developmentContext(state));
          state.step = 0;
          this.emit({ type: 'task', taskId: next.id, title: next.title, status: next.status, completed: state.backlog!.filter(t => t.status === 'completed').length, total: state.backlog!.length });
          await this.save(state); continue;
        }
        if (state.backlog!.every(t => t.status === 'completed')) {
          if (this.limits.taskOnly) { state.result = this.taskReport(state, 'approved'); state.stage = 'complete'; await this.save(state); continue; }
          state.currentTaskId = undefined; state.stage = 'checks'; state.checks = []; state.round = 1;
          await this.save(state); continue;
        }
        if ((state.replans || 0) < (this.limits.maxReplans ?? 2)) {
          state.stage = 'task_replan'; state.replanAttempts = 0;
          state.messages = this.agentMessages(this.replanSystemPrompt(), { requirement: state.requirement, plan: state.plan, backlog: state.backlog });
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
          const data = parse(raw); const specs = taskSpecs(data.tasks, this.registry); const old = new Map(state.backlog!.map(t => [t.id, t]));
          for (const id of old.keys()) if (!specs.some(s => s.id === id)) throw new Error(`Replan omitted existing task ${id}.`);
          for (const task of state.backlog!.filter(t => t.status === 'completed')) {
            const replacement = specs.find(s => s.id === task.id);
            const previous = { id: task.id, title: task.title, description: task.description, dependencies: task.dependencies,
              acceptanceCriteria: task.acceptanceCriteria, assignedRole: task.assignedRole,
              ...(task.category ? { category: task.category } : {}), ...(task.ownedPaths ? { ownedPaths: task.ownedPaths } : {}), priority: task.priority };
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
      if (state.stage === 'development' || state.stage === 'qa' || state.stage === 'review') {
        const reviewing = state.stage === 'review';
        const qa = state.stage === 'qa';
        const agent = this.activeAgent(state);
        if (state.step >= (this.limits.iterations?.[agent.id] || agent.maxIterations || this.maxSteps) && state.messages.at(-1)?.role !== 'assistant') {
          if (reviewing) state.review = { approved: false, feedback: ['Reviewer exceeded its step limit without a decision.'] };
          else if (qa) { this.returnToDeveloper(state, ['QA exceeded its step limit without creating a valid test.']); await this.save(state); continue; }
          else state.summary = 'Developer reached step limit; implementation may be incomplete. Review actual files and checks.';
          await this.advance(state); continue;
        }
        const pending = state.messages.at(-1);
        const raw = pending?.role === 'assistant' ? pending.content : await this.complete(agent.id, state.messages);
        if (pending?.role !== 'assistant') {
          state.messages.push({ role: 'assistant', content: raw }); state.step++;
          // Save the received response before executing its action. An interrupted action may be repeated; writes are idempotent.
          await this.save(state);
        }
        try {
          const data = parse(raw);
          if (qa && data.action === 'done') {
            if (!state.qaWrittenFiles?.length && !this.currentTask(state)?.qaTestFiles?.length && state.qaEnabled) throw new Error('QA must create at least one new test file for this task.');
            await this.protectQaTests(state);
            if (state.qaEnabled && (!state.protectedTestScript || /^(?:true|:|exit\s+0|echo(?:\s+.*)?)\s*;?$/i.test(state.protectedTestScript.trim()))) {
              this.returnToDeveloper(state, ['Add an npm test script that runs the QA tests; a no-op script is not valid.']); await this.save(state); continue;
            }
            const issues = strings(data.issues) ? data.issues : [];
            const task = this.currentTask(state)!; task.qaSummary = typeof data.summary === 'string' ? data.summary : '';
            task.qaIssues = issues;
            if (issues.length) { this.returnToDeveloper(state, issues); await this.save(state); continue; }
            await this.advance(state); continue;
          }
          if (!reviewing && !qa && data.action === 'done') {
            if (typeof data.summary !== 'string' || !data.summary.trim()) throw new Error('Missing summary.');
            this.recordHandoff(state, data);
            state.summary = data.summary; await this.advance(state); continue;
          }
          if (!reviewing && !qa && data.action === 'blocked' && state.currentTaskId) {
            const task = this.currentTask(state)!;
            if (typeof data.reason !== 'string' || !data.reason.trim()) throw new Error('Blocked task needs a reason.');
            task.status = 'blocked'; task.issue = data.reason; this.finishTaskClock(state, task); state.currentTaskId = undefined; state.stage = 'task_replan';
            state.replanAttempts = 0; state.messages = this.agentMessages(this.replanSystemPrompt(), { requirement: state.requirement, plan: state.plan, backlog: state.backlog, discoveredDependencies: data.dependencies });
            this.emit({ type: 'task', taskId: task.id, status: task.status, issue: task.issue }); await this.save(state); continue;
          }
          if (reviewing && data.action === 'review') {
            state.review = reviewOf(data); await this.advance(state); continue;
          }
          const operationStarted = Date.now();
          const result = await (data.action === 'batch' ? this.batch(data as BatchAction, agent, state) : this.act(data as Action, agent, state))
            .finally(() => { state.metrics!.agentDurationMs![agent.id] = (state.metrics!.agentDurationMs![agent.id] || 0) + Date.now() - operationStarted; });
          if (data.action !== 'batch') state.metrics!.toolOperations++;
          this.emit({ type: 'tool', role: agent.id, step: state.step, action: data.action, ok: result.ok });
          this.recordWrites(state, data as Action | BatchAction, agent, result.output);
          state.messages.push({ role: 'user', content: JSON.stringify(result) });
          const paths = data.action === 'write' ? (data.files || []).map((f: { path: string }) => f.path).join(', ') :
            data.action === 'batch' ? (data.operations || []).flatMap((op: Action) => op.action === 'write' ? op.files.map(f => f.path) : []).join(', ') :
            typeof data.path === 'string' ? data.path : '';
          state.taskSummary!.push(`${agent.id} ${data.action}${paths ? ` (${paths})` : ''}: ${result.ok ? 'ok' : `failed ${result.output.slice(-500)}`}`);
          state.taskSummary = state.taskSummary!.slice(-12);
          if (state.messages.length > 14) state.messages = [state.messages[0], state.messages[1],
            { role: 'user', content: `Earlier operations: ${state.taskSummary.join('; ')}` }, ...state.messages.slice(-10)];
        } catch (error) { state.messages.push({ role: 'user', content: JSON.stringify({ ok: false, error: (error as Error).message }) }); }
        await this.save(state); continue;
      }
      if (state.stage === 'checks') {
        const names = state.currentTaskId ? state.taskCheckNames || [] : this.limits.validateFiles ?
          [...(state.qaEnabled ? ['qa-integrity'] : []), 'required-files', 'install', 'test', 'build', 'smoke'] as const : ['install', 'test', 'build', 'smoke'] as const;
        if (state.checks.length < names.length) {
          const name = names[state.checks.length];
          this.emit({ type: 'progress', role: 'harness', operation: name, round: state.round });
          let check: Check;
          if (name === 'required-files') check = await this.requiredFiles();
          else if (name === 'qa-integrity') check = await this.checkProtectedTests(state);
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
        if (state.currentTaskId) {
          const current = this.currentTask(state)!; current.status = 'in_review';
          if (current.handoff) current.handoff.validationResults = [...state.checks];
        }
        state.messages = this.agentMessages(this.activeAgent(state).systemPrompt, this.reviewContext(state));
        state.step = 0; await this.save(state); continue;
      }
      throw new Error(`Invalid checkpoint stage: ${state.stage}`);
    } } catch (error) { await this.save(state); throw error; }
  }
  private agentMessages(prompt: string, context: unknown): Message[] {
    return [{ role: 'system', content: prompt }, { role: 'user', content: JSON.stringify(context) }];
  }
  private agentCatalog() {
    return this.registry.ids().filter(id => this.registry.get(id)?.kind !== 'plan')
      .map(id => `${id}: ${this.registry.get(id)!.categories.join(', ')}`).join('; ');
  }
  private plannerSystemPrompt() { return `${this.registry.get('planner')!.systemPrompt}\nAvailable task agents and categories: ${this.agentCatalog()}.`; }
  private replanSystemPrompt() { return `${replanPrompt}\nAvailable task agents and categories: ${this.agentCatalog()}.`; }
  private currentTask(state: Checkpoint): TaskRecord | undefined { return state.backlog?.find(t => t.id === state.currentTaskId); }
  private finishTaskClock(state: Checkpoint, task: TaskRecord) {
    if (state.startedAt) task.durationMs = (task.durationMs || 0) + Date.now() - state.startedAt;
    state.startedAt = undefined;
  }
  private activeAgent(state: Checkpoint): AgentDefinition {
    const taskAgent = this.currentTask(state)?.effectiveAgentId;
    const id = state.stage === 'review' ?
      (taskAgent && this.registry.get(taskAgent)?.kind === 'review' ? taskAgent : state.qaEnabled ? 'code_reviewer' : 'reviewer') :
      state.stage === 'qa' ? (taskAgent && this.registry.get(taskAgent)?.kind === 'qa' ? taskAgent : 'qa_engineer') : taskAgent || 'developer';
    const agent = this.registry.get(id); if (!agent) throw new Error(`Missing agent ${id}.`); return agent;
  }
  private qaContext(state: Checkpoint) {
    const task = this.currentTask(state)!;
    return { project: state.plan?.summary, stack: state.plan?.stack, contracts: state.sharedContracts || state.plan?.contracts,
      task: { id: task.id, title: task.title, description: task.description, acceptanceCriteria: task.acceptanceCriteria },
      dependencies: state.externalDependencies || state.backlog!.filter(t => task.dependencies.includes(t.id)).map(t => ({ id: t.id, handoff: t.handoff })),
      developerHandoff: task.handoff, previousValidation: task.checks, protectedTests: Object.keys(state.protectedTests || {}),
      testDirectory: `test/${task.id}/` };
  }
  private recordHandoff(state: Checkpoint, data: Record<string, unknown>) {
    const task = this.currentTask(state); if (!task) return;
    task.handoff = { taskObjective: `${task.title}: ${task.description}`, projectContext: `${state.plan?.summary} (${state.plan?.stack})`,
      dependencies: state.externalDependencies?.map(dep => dep.id) || [...task.dependencies], modifiedFiles: [...new Set(state.modifiedFiles || [])],
      apiContracts: strings(data.apiContracts) ? data.apiContracts : [],
      databaseContracts: strings(data.databaseContracts) ? data.databaseContracts : [],
      validationResults: [...state.checks], outstandingIssues: strings(data.outstandingIssues) ? data.outstandingIssues : [] };
  }
  private recordWrites(state: Checkpoint, action: Action | BatchAction, agent: AgentDefinition, output: string) {
    const operations = action.action === 'batch' ? action.operations : [action];
    let successful = new Set(operations.map((_, i) => i));
    if (action.action === 'batch') {
      try { successful = new Set((JSON.parse(output) as { index: number; ok: boolean }[]).filter(r => r.ok).map(r => r.index)); }
      catch { successful.clear(); }
    }
    for (const [index, operation] of operations.entries()) if (successful.has(index) && operation.action === 'write') {
      for (const file of operation.files) {
        const target = agent.kind === 'qa' ? (state.qaWrittenFiles ||= []) : (state.modifiedFiles ||= []);
        if (!target.includes(file.path)) target.push(file.path);
      }
    }
  }
  private returnToDeveloper(state: Checkpoint, issues: string[]) {
    const task = this.currentTask(state)!; task.qaIssues = issues;
    if (task.handoff) task.handoff.outstandingIssues.push(...issues);
    if (task.attempts >= this.maxRounds) {
      task.status = 'failed'; task.issue = issues.join('; '); this.finishTaskClock(state, task); state.currentTaskId = undefined;
      state.stage = 'task_replan'; state.replanAttempts = 0;
      state.messages = this.agentMessages(this.replanSystemPrompt(), { requirement: state.requirement, plan: state.plan, backlog: state.backlog });
    } else {
      task.attempts++; task.status = 'in_progress'; task.feedback = issues;
      if (this.registry.get(task.effectiveAgentId || '')?.kind !== 'implement') task.effectiveAgentId = 'developer';
      const agent = this.registry.get(task.effectiveAgentId!)!;
      state.stage = 'development'; state.round = task.attempts; state.step = 0;
      state.messages = this.agentMessages(agent.systemPrompt, this.developmentContext(state));
      state.qaWrittenFiles = [];
    }
    this.emit({ type: 'qa_finding', taskId: task.id, issues });
  }
  private reviewContext(state: Checkpoint) {
    const task = this.currentTask(state);
    return task ? { task: { id: task.id, title: task.title, description: task.description, acceptanceCriteria: task.acceptanceCriteria },
      summary: state.summary, checks: state.checks, handoff: task.handoff, qaSummary: task.qaSummary, qaIssues: task.qaIssues,
      completedDependencies: state.externalDependencies || state.backlog!.filter(t => task.dependencies.includes(t.id)).map(t => ({ id: t.id, handoff: t.handoff })),
      contracts: state.sharedContracts || state.plan?.contracts } :
      { requirement: state.requirement, plan: state.plan, summary: state.summary, checks: state.checks, round: state.round };
  }
  private taskReport(state: Checkpoint, status: string) {
    const tasks = state.backlog!.map(({ id, title, category, assignedRole, effectiveAgentId, status, attempts, checks, review, commit, issue, handoff, qaSummary, qaIssues, durationMs }) =>
      ({ id, title, category, assignedRole, effectiveAgentId, status, attempts, checks, review, commit, issue, handoff, qaSummary, qaIssues, durationMs }));
    return { status, plan: state.plan, tasks, checks: state.checks, review: state.review, metrics: state.metrics,
      elapsedMs: this.baseElapsed + Date.now() - this.sessionStart, agentDurationMs: state.metrics?.agentDurationMs,
      llmRequests: state.metrics?.requests, tokenConsumption: state.metrics?.tokens,
      reportedCostUsd: state.metrics?.costKnown ? state.metrics.cost : null,
      retries: state.metrics?.retries, failures: state.metrics?.failures, fallbacks: state.metrics?.fallbacks,
      validationResults: state.checks.filter(c => ['test', 'build', 'smoke'].includes(c.name)), replans: state.replans || 0,
      parallel: state.parallel ? { maxActiveTasks: state.parallel.maxActive, maxActiveModelRequests: state.parallel.maxModelsObserved,
        maxActiveDockerContainers: state.parallel.maxDockerObserved, mergeOverheadMs: state.parallel.mergeOverheadMs,
        mergeOrder: state.parallel.mergeOrder } : undefined,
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
  private async protectQaTests(state: Checkpoint) {
    state.protectedTests ||= {};
    const task = this.currentTask(state);
    for (const path of state.qaWrittenFiles || []) {
      state.protectedTests[path] = createHash('sha256').update(await this.ws.read(path)).digest('hex');
      if (task) {
        task.qaTestFiles ||= []; if (!task.qaTestFiles.includes(path)) task.qaTestFiles.push(path);
        if (task.handoff && !task.handoff.modifiedFiles.includes(path)) task.handoff.modifiedFiles.push(path);
      }
    }
    try { const pkg = JSON.parse(await this.ws.read('package.json'));
      if (typeof pkg.scripts?.test === 'string' && pkg.scripts.test.trim() &&
        !/^(?:true|:|exit\s+0|echo(?:\s+.*)?)\s*;?$/i.test(pkg.scripts.test.trim())) state.protectedTestScript = pkg.scripts.test;
    } catch { /* Developer receives a missing-script finding. */ }
  }
  private async checkProtectedTests(state: Checkpoint): Promise<Check> {
    const issues: string[] = [];
    for (const [path, expected] of Object.entries(state.protectedTests || {})) {
      try { if (createHash('sha256').update(await this.ws.read(path)).digest('hex') !== expected) issues.push(`Changed QA test: ${path}`); }
      catch { issues.push(`Missing QA test: ${path}`); }
    }
    if (state.protectedTestScript) {
      try { const pkg = JSON.parse(await this.ws.read('package.json'));
        if (pkg.scripts?.test !== state.protectedTestScript) issues.push('QA-protected npm test script changed.'); }
      catch { issues.push('QA-protected npm test script missing.'); }
    }
    return { name: 'qa-integrity', ok: issues.length === 0, output: issues.length ? issues.join('; ') : 'QA tests and test script preserved.' };
  }
  private async batch(batch: BatchAction, agent: AgentDefinition, state: Checkpoint): Promise<{ ok: boolean; output: string }> {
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
        if (!op || !['read', 'list', 'write'].includes(op.action)) return { index, action: op?.action || 'invalid', ok: false, output: 'Operation not allowed in batch.' };
        try { const result = await this.act(op, agent, state); return { index, action: op.action, ok: result.ok, output: result.output.slice(0, Math.min(12_000, Math.floor(18_000 / batch.operations.length))) }; }
        catch (e) { return { index, action: op.action, ok: false, output: (e as Error).message }; }
      }));
      results.push(...done); state.metrics!.toolOperations += done.length;
      for (const result of done) this.emit({ type: 'tool', role: agent.id, action: result.action, ok: result.ok, index: result.index });
    }
    return { ok: results.every(r => r.ok), output: JSON.stringify(results) };
  }
  private developmentContext(state: Checkpoint) {
    const task = this.currentTask(state);
    if (task) return { project: state.plan?.summary, stack: state.plan?.stack, contracts: state.sharedContracts || state.plan?.contracts,
      task: { id: task.id, title: task.title, description: task.description, category: task.category, ownedPaths: task.ownedPaths,
        acceptanceCriteria: task.acceptanceCriteria },
      dependencies: state.externalDependencies || state.backlog!.filter(t => task.dependencies.includes(t.id)).map(t => ({ id: t.id, title: t.title, handoff: t.handoff })),
      feedback: task.feedback, recentActions: state.taskSummary };
    return { requirement: state.requirement, plan: state.plan, feedback: state.feedback, round: state.round, recentActions: state.taskSummary };
  }
  private async advance(state: Checkpoint) {
    const task = this.currentTask(state);
    if (task && state.stage === 'development') {
      task.summary = state.summary; task.status = 'testing';
      if (state.qaEnabled) {
        state.stage = 'qa'; state.qaWrittenFiles = []; state.step = 0;
        state.messages = this.agentMessages(this.registry.get('qa_engineer')!.systemPrompt, this.qaContext(state));
        this.emit({ type: 'task', taskId: task.id, status: task.status, agent: 'qa_engineer' }); await this.save(state); return;
      }
    }
    if (task && (state.stage === 'development' || state.stage === 'qa')) {
      task.status = 'testing'; state.stage = 'checks'; state.checks = []; state.messages = []; state.step = 0;
      try { const pkg = JSON.parse(await this.ws.read('package.json'));
        const files = await this.ws.list();
          const hasTests = state.qaEnabled ? !!task?.qaTestFiles?.length :
            files.split('\n').some(path => /(^|\/)test\/|\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$/.test(path));
          state.taskCheckNames = [...(state.qaEnabled ? ['qa-integrity' as const] : []), ...(typeof pkg.scripts?.test === 'string' && hasTests ? ['install' as const, 'test' as const] : [])];
      } catch { state.taskCheckNames = state.qaEnabled ? ['qa-integrity'] : []; }
      this.emit({ type: 'task', taskId: task.id, status: task.status }); await this.save(state); return;
    }
    if (task && state.stage === 'review') {
      const failed = state.checks.filter(c => !c.ok);
      if (failed.length) state.review = { approved: false, feedback: [...state.review!.feedback, ...failed.map(c => `${c.name} failed: ${c.output.slice(-3000)}`)] };
      task.review = state.review; task.checks = state.checks;
      this.emit({ type: 'review', taskId: task.id, round: state.round, ...state.review });
      if (state.review!.approved) {
        task.commit = await this.checkpointer.checkpoint(task); task.status = 'completed'; task.feedback = []; this.finishTaskClock(state, task);
        state.currentTaskId = undefined; state.stage = 'task_schedule'; state.messages = []; state.step = 0;
        this.emit({ type: 'task', taskId: task.id, status: task.status, commit: task.commit,
          completed: state.backlog!.filter(t => t.status === 'completed').length, total: state.backlog!.length });
      } else if (this.registry.get(task.effectiveAgentId || task.assignedRole)?.kind === 'implement' && task.attempts < this.maxRounds) {
        task.feedback = state.review!.feedback; task.attempts++; task.status = 'in_progress';
        if (task.handoff) task.handoff.outstandingIssues.push(...task.feedback);
        const agent = this.registry.get(task.effectiveAgentId || task.assignedRole)!;
        state.round = task.attempts; state.stage = 'development'; state.messages = this.agentMessages(agent.systemPrompt, this.developmentContext(state));
        state.step = 0; state.summary = undefined; state.review = undefined;
        this.emit({ type: 'task', taskId: task.id, status: task.status, attempt: task.attempts });
      } else {
        task.status = 'failed'; task.issue = state.review!.feedback.join('; '); this.finishTaskClock(state, task); state.currentTaskId = undefined;
        state.stage = 'task_replan'; state.replanAttempts = 0;
        state.messages = this.agentMessages(this.replanSystemPrompt(), { requirement: state.requirement, plan: state.plan, backlog: state.backlog });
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
  private async act(action: Action, agent: AgentDefinition, state: Checkpoint): Promise<{ ok: boolean; output: string }> {
    if (!agent.permissions.includes(action.action as any)) throw new Error(`${agent.id} cannot use ${action.action}.`);
    switch (action.action) {
      case 'list': return { ok: true, output: await this.ws.list(action.path) };
      case 'read': return { ok: true, output: (await this.ws.read(action.path)).slice(0, 12_000) };
      case 'write': {
        if (this.limits.allowedWritePaths && action.files.some(f => !pathOwned(f.path, this.limits.allowedWritePaths!))) throw new Error(`Write is outside this task's file ownership: ${action.files.map(f => f.path).join(', ')}.`);
        if (agent.kind === 'qa' && action.files.some(f => !this.testPath(f.path))) throw new Error('QA may write only test files.');
        for (const file of action.files) {
          if (agent.kind === 'qa' && (!/(?:assert\.(?:ok|equal|strictEqual|deepEqual|throws|rejects|match)|expect\(|throw new Error)/.test(file.content) || /assert\.ok\(true\)/.test(file.content)))
            throw new Error('QA test needs a real assertion.');
          if (state.protectedTests?.[file.path]) throw new Error('QA-protected test cannot be overwritten.');
          if (file.path === 'package.json' && state.protectedTestScript) {
            const next = JSON.parse(file.content);
            if (next.scripts?.test !== state.protectedTestScript) throw new Error('The QA-protected test script cannot be changed.');
          }
        }
        return { ok: true, output: await this.ws.write(action.files) };
      }
      case 'install': case 'check': return { ok: false, output: 'Verification runs automatically after development.' };
      default: throw new Error('Unsupported tool action.');
    }
  }
  private testPath(path: string) { return /(^|\/)(test|tests)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(path); }
}
