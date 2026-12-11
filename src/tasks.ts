import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Check, Review } from './types.ts';
import { AgentRegistry } from './agents.ts';

export type TaskStatus = 'pending' | 'ready' | 'in_progress' | 'testing' | 'in_review' | 'completed' | 'failed' | 'blocked';
export type TaskSpec = { id: string; title: string; description: string; dependencies: string[]; acceptanceCriteria: string[]; assignedRole: string; category?: string; priority: number };
export type Handoff = { taskObjective: string; projectContext: string; dependencies: string[]; modifiedFiles: string[];
  apiContracts: string[]; databaseContracts: string[]; validationResults: Check[]; outstandingIssues: string[] };
export type TaskRecord = TaskSpec & { status: TaskStatus; attempts: number; summary?: string; checks: Check[]; review?: Review; feedback: string[]; commit?: string; issue?: string; handoff?: Handoff; qaSummary?: string; qaIssues?: string[]; qaTestFiles?: string[]; effectiveAgentId?: string };
const idPattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/;
export function taskSpecs(raw: unknown, registry: AgentRegistry = new AgentRegistry()): TaskSpec[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 40) throw new Error('Plan requires 1–40 structured tasks.');
  const seen = new Set<string>();
  const tasks = raw.map((item): TaskSpec => {
    if (!item || typeof item !== 'object' || !idPattern.test(item.id) || seen.has(item.id) ||
      typeof item.title !== 'string' || !item.title.trim() || typeof item.description !== 'string' || !item.description.trim() ||
      !Array.isArray(item.dependencies) || !item.dependencies.every((d: unknown) => typeof d === 'string') ||
      !Array.isArray(item.acceptanceCriteria) || !item.acceptanceCriteria.length || !item.acceptanceCriteria.every((c: unknown) => typeof c === 'string' && !!c.trim()) ||
      typeof item.assignedRole !== 'string' || !registry.get(item.assignedRole) || registry.get(item.assignedRole)?.kind === 'plan' ||
      (item.category !== undefined && (typeof item.category !== 'string' || !/^[a-z][a-z0-9_]*$/.test(item.category))) ||
      !Number.isSafeInteger(item.priority) || item.priority < 1 || item.priority > 5) throw new Error('Invalid structured task.');
    const category = item.category || (item.assignedRole === 'reviewer' ? 'review' : registry.get(item.assignedRole)!.categories[0]);
    registry.resolve(item.assignedRole, category);
    seen.add(item.id);
    return { id: item.id, title: item.title, description: item.description, dependencies: [...item.dependencies], acceptanceCriteria: [...item.acceptanceCriteria], assignedRole: item.assignedRole,
      ...(item.category ? { category: item.category } : {}), priority: item.priority };
  });
  const ids = new Set(tasks.map(t => t.id));
  for (const task of tasks) if (task.dependencies.some(dep => dep === task.id || !ids.has(dep))) throw new Error(`Invalid dependency for ${task.id}.`);
  const visiting = new Set<string>(), visited = new Set<string>();
  function visit(id: string) {
    if (visiting.has(id)) throw new Error('Task dependency cycle.');
    if (visited.has(id)) return;
    visiting.add(id); for (const dep of tasks.find(t => t.id === id)!.dependencies) visit(dep);
    visiting.delete(id); visited.add(id);
  }
  for (const task of tasks) visit(task.id);
  return tasks;
}
export function createBacklog(specs: TaskSpec[]): TaskRecord[] { return specs.map(spec => ({ ...spec, status: 'pending', attempts: 0, checks: [], feedback: [] })); }
export function schedule(tasks: TaskRecord[]): TaskRecord | undefined {
  const byId = new Map(tasks.map(t => [t.id, t]));
  for (const task of tasks) {
    if (task.status === 'pending' || task.status === 'ready') {
      if (task.dependencies.some(id => ['failed', 'blocked'].includes(byId.get(id)?.status || ''))) task.status = 'blocked';
      else if (task.dependencies.every(id => byId.get(id)?.status === 'completed')) task.status = 'ready';
    }
  }
  return tasks.filter(t => t.status === 'ready').sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))[0];
}
export interface TaskCheckpointer { checkpoint(task: TaskRecord): Promise<string> }
export class GitTaskCheckpointer implements TaskCheckpointer {
  private root: string;
  constructor(root: string) { this.root = root; }
  async checkpoint(task: TaskRecord): Promise<string> {
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
    const git = (args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args],
      { cwd: this.root, env, timeout: 30_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (!existsSync(join(this.root, '.git'))) git(['init', '-q']);
    const ignore = join(this.root, '.gitignore');
    if (!existsSync(ignore)) writeFileSync(ignore, 'node_modules/\ndist/\ncoverage/\n.env\n.env.*\n.npmrc\n', { mode: 0o600 });
    git(['add', '-A', '--', '.', ':!node_modules', ':!**/node_modules', ':!dist', ':!**/dist', ':!coverage', ':!**/coverage',
      ':!.env', ':!**/.env', ':!.env.*', ':!**/.env.*', ':!.npmrc', ':!**/.npmrc', ':!.ssh', ':!**/.ssh', ':!.aws', ':!**/.aws']);
    if (git(['diff', '--cached', '--name-only'])) git(['-c', 'user.name=Harness', '-c', 'user.email=harness@localhost', 'commit', '-q', '-m', `task ${task.id}: ${task.title.slice(0, 80)}`]);
    return git(['rev-parse', 'HEAD']);
  }
}
