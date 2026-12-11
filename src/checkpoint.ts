import { readFile, writeFile, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Check, Message, Plan, Review, SharedContracts } from './types.ts';
import type { TaskRecord } from './tasks.ts';

export type Stage = 'planning' | 'approval' | 'development' | 'qa' | 'checks' | 'review' | 'task_schedule' | 'task_replan' | 'complete';
export type Checkpoint = {
  version: 1; requirement: string; workspace: string; allowNetwork: boolean; stage: Stage;
  plan?: Plan; approved: boolean; round: number; feedback: string[]; checks: Check[];
  summary?: string; review?: Review; messages: Message[]; step: number; planAttempts: number;
  result?: Record<string, unknown>;
  taskSummary?: string[]; startedAt?: number; elapsedMs?: number;
  metrics?: { requests: number; tokens: number; cost: number; costKnown: boolean; toolOperations: number;
    retries?: number; failures?: number; fallbacks?: number; agentDurationMs?: Record<string, number>; agentTokens?: Record<string, number> };
  backlog?: TaskRecord[]; currentTaskId?: string; replans?: number;
  replanAttempts?: number; taskCheckNames?: ('qa-integrity' | 'install' | 'test')[];
  installedFingerprint?: string;
  qaEnabled?: boolean; modifiedFiles?: string[]; qaWrittenFiles?: string[];
  protectedTests?: Record<string, string>; protectedTestScript?: string;
  parallelRequested?: boolean;
  externalDependencies?: { id: string; title: string; handoff?: TaskRecord['handoff'] }[];
  sharedContracts?: SharedContracts;
  parallel?: import('./parallel.ts').ParallelState;
};
export class CheckpointStore {
  readonly path: string;
  constructor(runDir: string) { this.path = resolve(runDir, 'checkpoint.json'); }
  async load(): Promise<Checkpoint> {
    const state = JSON.parse(await readFile(this.path, 'utf8')) as Checkpoint;
    if (state.version !== 1 || !state.requirement || !state.workspace || !state.stage || !Array.isArray(state.messages)) throw new Error('Invalid checkpoint.');
    return state;
  }
  async save(state: Checkpoint): Promise<void> {
    const temporary = `${this.path}.tmp`;
    await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(temporary, this.path);
    if (state.backlog) {
      const backlogPath = resolve(this.path, '..', 'backlog.json');
      await writeFile(`${backlogPath}.tmp`, JSON.stringify(state.backlog, null, 2), { mode: 0o600 });
      await rename(`${backlogPath}.tmp`, backlogPath);
    }
  }
}
