import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Check, Runner } from './types.ts';
import { Semaphore } from './concurrency.ts';

export class LimitedRunner implements Runner {
  private inner: Runner; private slots: Semaphore;
  constructor(inner: Runner, slots: Semaphore) { this.inner = inner; this.slots = slots; }
  async install() { const release = await this.slots.acquire(); try { return await this.inner.install(); } finally { release(); } }
  async check(name: 'test' | 'build' | 'smoke') { const release = await this.slots.acquire(); try { return await this.inner.check(name); } finally { release(); } }
}
export function cleanupStaleContainers(runId: string, command: typeof spawnSync = spawnSync) {
  if (!/^[a-f0-9-]{36}$/i.test(runId)) throw new Error('Invalid run ID for Docker recovery.');
  const list = command('docker', ['ps', '-q', '--filter', `label=agent-harness.run=${runId}`], { encoding: 'utf8', timeout: 10_000 });
  if (list.status !== 0) throw new Error('Could not inspect stale Docker containers.');
  const ids = list.stdout.trim().split(/\s+/).filter(Boolean);
  for (const id of ids) {
    const removed = command('docker', ['rm', '-f', id], { encoding: 'utf8', timeout: 20_000 });
    if (removed.status !== 0) throw new Error(`Could not stop stale Docker container ${id}.`);
  }
  return ids.length;
}

// The model cannot supply shell commands. Only these fixed commands run.
export class DockerRunner implements Runner {
  private root: string;
  private allowNetwork: boolean;
  private resources: { cpus?: number; memoryMb?: number; runId?: string; taskId?: string };
  constructor(root: string, allowNetwork = false, resources: { cpus?: number; memoryMb?: number; runId?: string; taskId?: string } = {}) {
    this.root = root; this.allowNetwork = allowNetwork; this.resources = resources;
    if (resources.cpus !== undefined && (!Number.isFinite(resources.cpus) || resources.cpus <= 0)) throw new Error('Docker CPU limit must be positive.');
    if (resources.memoryMb !== undefined && (!Number.isSafeInteger(resources.memoryMb) || resources.memoryMb < 128)) throw new Error('Docker memory limit must be at least 128 MB.');
    if (resources.runId && !/^[a-f0-9-]{36}$/i.test(resources.runId)) throw new Error('Invalid Docker run label.');
    if (resources.taskId && !/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(resources.taskId)) throw new Error('Invalid Docker task label.');
  }
  async install(): Promise<Check> {
    if (!this.allowNetwork) return { name: 'install', ok: false, output: 'Dependency installation requires explicit --allow-network.' };
    return this.run('install', ['npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund'], true);
  }
  async check(name: 'test' | 'build' | 'smoke'): Promise<Check> {
    if (!['test', 'build', 'smoke'].includes(name)) throw new Error('Invalid check.');
    return this.run(name, ['npm', 'run', name], false);
  }
  private async run(name: string, cmd: string[], network: boolean): Promise<Check> {
    if (this.root.includes(',')) throw new Error('Workspace path must not contain a comma.');
    const container = `agent-harness-${randomUUID()}`;
    const uid = process.getuid?.(); const gid = process.getgid?.();
    const args = ['run', '--rm', '--name', container, '--pull=never', '--network', network ? 'bridge' : 'none',
      ...(this.resources.runId ? ['--label', `agent-harness.run=${this.resources.runId}`] : []),
      ...(this.resources.taskId ? ['--label', `agent-harness.task=${this.resources.taskId}`] : []),
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', `${this.resources.memoryMb || 2048}m`, '--cpus', String(this.resources.cpus || 2),
      '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m', '-e', 'HOME=/tmp', '-e', 'npm_config_cache=/tmp/npm-cache',
      '--mount', `type=bind,source=${this.root},target=/workspace`, '--workdir', '/workspace',
      ...(uid && gid !== undefined ? ['--user', `${uid}:${gid}`] : []), 'node:22-bookworm', ...cmd];
    return new Promise(resolve => {
      const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = ''; let timedOut = false; let done = false;
      const append = (data: Buffer) => { output = (output + data.toString()).slice(-24_000); };
      child.stdout.on('data', append); child.stderr.on('data', append);
      const finish = (ok: boolean, detail = '') => {
        if (done) return; done = true; clearTimeout(timer);
        resolve({ name, ok, output: (output + detail).slice(-24_000) });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        const kill = spawn('docker', ['rm', '-f', container], { stdio: 'ignore' });
        kill.on('error', () => {}); kill.unref();
        child.kill('SIGKILL');
        finish(false, '\nExecution exceeded 180 seconds.');
      }, 180_000);
      child.on('error', e => finish(false, `\nDocker failed to start: ${e.message}`));
      child.on('close', code => finish(code === 0 && !timedOut));
    });
  }
}
