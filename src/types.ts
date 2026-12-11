export type Role = string;
export type Message = { role: 'system' | 'user' | 'assistant'; content: string };
import type { TaskSpec } from './tasks.ts';
export type SharedContracts = { api: string[]; database: string[]; types: string[]; directories: string[]; integration: string[] };
export type Plan = { summary: string; stack: string; tasks: string[] | TaskSpec[]; acceptanceCriteria: string[]; contracts?: SharedContracts };
export type Check = { name: string; ok: boolean; output: string };
export type Review = { approved: boolean; feedback: string[] };
export type Action =
  | { action: 'list'; path?: string }
  | { action: 'read'; path: string }
  | { action: 'write'; files: { path: string; content: string }[] }
  | { action: 'install' }
  | { action: 'check'; name: 'test' | 'build' | 'smoke' }
  | { action: 'done'; summary: string }
  | { action: 'blocked'; reason: string; dependencies?: string[] }
  | { action: 'review'; approved: boolean; feedback: string[] };
export type BatchAction = { action: 'batch'; operations: Action[] };
export interface Model { complete(role: Role, messages: Message[]): Promise<string>; setBeforeAttempt?(hook: () => number | undefined): void }
export interface Runner { install(): Promise<Check>; check(name: 'test' | 'build' | 'smoke'): Promise<Check> }
export type EventSink = (event: Record<string, unknown>) => void;
